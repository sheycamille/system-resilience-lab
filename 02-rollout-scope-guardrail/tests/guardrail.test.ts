import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  estimatePathWeight,
  estimateRuleTrafficFraction,
  evaluateRule,
  evaluateRuleSet,
} from '../src/core/evaluator.ts';
import type { Cohort, Region, RolloutRule, RuleSetConfig } from '../src/core/types.ts';
import { auditRuleSetPolicy } from '../src/guardrail/policyCheck.ts';

function loadJson(relPath: string): RuleSetConfig {
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8')) as RuleSetConfig;
}

function cloneConfig(config: RuleSetConfig): RuleSetConfig {
  return structuredClone(config);
}

function mutateInspector(
  base: RuleSetConfig,
  mutate: (rule: RolloutRule, cfg: RuleSetConfig) => void,
): RuleSetConfig {
  const cfg = cloneConfig(base);
  const rule = cfg.rules.find((r) => r.id === 'deep-payload-inspector')!;
  mutate(rule, cfg);
  return cfg;
}

const beforeConfig = loadJson('configs/rules.before.json');
const mutatedConfig = loadJson('configs/rules.mutated.json');
const cappedConfig = loadJson('configs/rules.capped.json');

test('baseline config restricts heavy inspector to ~5% of internal us-east /api/inspect traffic', () => {
  const heavyRule = beforeConfig.rules.find((r) => r.id === 'deep-payload-inspector')!;
  const fraction = estimateRuleTrafficFraction(heavyRule);
  assert.ok(fraction < 0.01, `Expected < 1% overall traffic, got ${(fraction * 100).toFixed(3)}%`);

  // Non-internal cohorts and non-us-east regions must never match the heavy rule
  for (const cohort of ['beta', 'free', 'pro', 'enterprise'] as Cohort[]) {
    const decision = evaluateRule(heavyRule, {
      requestId: `r-${cohort}`,
      userId: 'user-ext-99',
      cohort,
      region: 'us-east',
      path: '/api/inspect',
    });
    assert.equal(decision.matched, false);
  }
  for (const region of ['eu-west', 'ap-south'] as Region[]) {
    const decision = evaluateRule(heavyRule, {
      requestId: `r-${region}`,
      userId: 'user-int-1',
      cohort: 'internal',
      region,
      path: '/api/inspect',
    });
    assert.equal(decision.matched, false);
  }

  // Over 1,000 internal us-east /api/inspect users, ~5% match deterministically
  let matchedCount = 0;
  for (let i = 0; i < 1000; i++) {
    const d = evaluateRule(heavyRule, {
      requestId: `r-${i}`,
      userId: `internal-user-${i}`,
      cohort: 'internal',
      region: 'us-east',
      path: '/api/inspect',
    });
    if (d.matched) matchedCount += 1;
  }
  assert.ok(
    matchedCount >= 25 && matchedCount <= 80,
    `Expected ~50/1000 matched internal users at 5%, got ${matchedCount}`,
  );
});

test('evaluator enforces boundary rollouts, wildcards, monotonic buckets, and highest-cost precedence', () => {
  const baseRule = cloneConfig(beforeConfig).rules.find((r) => r.id === 'deep-payload-inspector')!;

  const sampleReqs = Array.from({ length: 200 }, (_, i) => ({
    requestId: `b-${i}`,
    userId: `boundary-user-${i}`,
    cohort: 'free' as Cohort,
    region: 'eu-west' as Region,
    path: '/api/status',
  }));

  // Empty cohorts/regions + undefined pathPrefix behave as wildcards
  const wildcardAll: RolloutRule = {
    ...baseRule,
    scope: { cohorts: [], regions: [], rolloutPercent: 100 },
  };
  assert.equal(sampleReqs.filter((r) => evaluateRule(wildcardAll, r).matched).length, 200);

  // 0% and disabled rules match 0 requests
  const zeroPct: RolloutRule = { ...wildcardAll, scope: { ...wildcardAll.scope, rolloutPercent: 0 } };
  const disabled: RolloutRule = { ...wildcardAll, enabled: false };
  assert.equal(sampleReqs.filter((r) => evaluateRule(zeroPct, r).matched).length, 0);
  assert.equal(sampleReqs.filter((r) => evaluateRule(disabled, r).matched).length, 0);

  // Monotonic bucketing: every user matched at 5% is also matched at 25%
  const pct5: RolloutRule = { ...wildcardAll, scope: { ...wildcardAll.scope, rolloutPercent: 5 } };
  const pct25: RolloutRule = { ...wildcardAll, scope: { ...wildcardAll.scope, rolloutPercent: 25 } };
  for (const req of sampleReqs) {
    if (evaluateRule(pct5, req).matched) {
      assert.equal(evaluateRule(pct25, req).matched, true);
    }
  }

  // Highest-cost rule wins regardless of rule order in config.rules
  const reversedConfig = cloneConfig(cappedConfig);
  reversedConfig.rules.reverse();
  const multiMatchReq = {
    requestId: 'multi-1',
    userId: 'user-multi',
    cohort: 'internal' as Cohort,
    region: 'us-east' as Region,
    path: '/api/inspect',
  };
  const both100 = mutateInspector(reversedConfig, (rule, cfg) => {
    rule.scope.rolloutPercent = 100;
    cfg.rules.find((r) => r.id === 'session-header-enricher')!.scope.rolloutPercent = 100;
  });
  const decision = evaluateRuleSet(both100, multiMatchReq);
  assert.equal(decision.matched, true);
  assert.equal(decision.rule?.id, 'deep-payload-inspector');
});

test('policy guardrail blocks unapproved scope leak and missing bulkhead cap on mutated fixture', () => {
  const report = auditRuleSetPolicy(beforeConfig, mutatedConfig, { assumedPeakRps: 350 });

  assert.equal(report.passed, false);
  assert.ok(report.criticalCount >= 4, `Expected >=4 critical violations, got ${report.criticalCount}`);

  const codes = new Set(report.findings.map((f) => f.code));
  assert.ok(codes.has('WILDCARD_COHORT_UNAPPROVED'));
  assert.ok(codes.has('AMPLIFICATION_EXCEEDED'));
  assert.ok(codes.has('MISSING_CONCURRENCY_CAP'));
  assert.ok(codes.has('PROJECTED_POOL_SATURATION'));
});

test('policy guardrail allows explicitly approved and concurrency-capped rollout with zero warnings', () => {
  const report = auditRuleSetPolicy(beforeConfig, cappedConfig, { assumedPeakRps: 350 });

  assert.equal(
    report.passed,
    true,
    `Expected capped config to pass policy audit, got: ${report.findings.map((f) => f.code).join(', ')}`,
  );
  assert.equal(report.criticalCount, 0);
  assert.equal(report.warningCount, 0);

  const delta = report.ruleDeltas.find((d) => d.ruleId === 'deep-payload-inspector')!;
  assert.equal(delta.amplificationFactor, 500);
  assert.equal(delta.maxConcurrencyCap, 3);
  assert.ok(delta.projectedPeakWorkers < report.poolMaxWorkers * 0.85);
});

test('isolated mutation tests prove each policy check rejects its specific violation', () => {
  // 1. Widening cohorts to [] without approval -> WILDCARD_COHORT_UNAPPROVED
  const emptyCohort = mutateInspector(beforeConfig, (r) => {
    r.scope.cohorts = [];
    r.approval = null;
  });
  const r1 = auditRuleSetPolicy(beforeConfig, emptyCohort);
  assert.equal(r1.passed, false);
  assert.ok(r1.findings.some((f) => f.code === 'WILDCARD_COHORT_UNAPPROVED'));

  // 2. Jumping rolloutPercent 5% -> 50% (10x > 5x) without approval -> AMPLIFICATION_EXCEEDED
  const pctJump = mutateInspector(beforeConfig, (r) => {
    r.scope.rolloutPercent = 50;
    r.approval = null;
  });
  const r2 = auditRuleSetPolicy(beforeConfig, pctJump);
  assert.equal(r2.passed, false);
  assert.ok(r2.findings.some((f) => f.code === 'AMPLIFICATION_EXCEEDED'));

  // 3. Removing bulkhead cap on approved 25% rollout -> MISSING_CONCURRENCY_CAP
  const droppedCap = mutateInspector(cappedConfig, (r) => {
    delete r.execution.maxConcurrencyCap;
  });
  const r3 = auditRuleSetPolicy(beforeConfig, droppedCap);
  assert.equal(r3.passed, false);
  assert.ok(r3.findings.some((f) => f.code === 'MISSING_CONCURRENCY_CAP'));

  // 4. Oversized bulkhead cap (> 75% of 8 workers) -> OVERSIZED_CONCURRENCY_CAP warning
  const oversizedCap = mutateInspector(cappedConfig, (r) => {
    r.execution.maxConcurrencyCap = 7;
  });
  const r4 = auditRuleSetPolicy(beforeConfig, oversizedCap);
  assert.ok(r4.findings.some((f) => f.code === 'OVERSIZED_CONCURRENCY_CAP' && f.severity === 'warning'));

  // 5. Exceeding approval.maxAllowedAudiencePercent (80% * 0.45 = 36% > 30%) -> APPROVAL_LIMIT_EXCEEDED
  const overApproval = mutateInspector(cappedConfig, (r) => {
    r.scope.rolloutPercent = 80;
  });
  const r5 = auditRuleSetPolicy(beforeConfig, overApproval);
  assert.equal(r5.passed, false);
  assert.ok(r5.findings.some((f) => f.code === 'APPROVAL_LIMIT_EXCEEDED'));
});

test('bypass resistance: blocks 0%->100% jump, /api prefix shrinkage evasion, NaN bounds, blank approval, and cumulative load', () => {
  // 1. 0% baseline -> 100% unapproved cannot bypass AMPLIFICATION_EXCEEDED
  const zeroBase = mutateInspector(beforeConfig, (r) => {
    r.scope.rolloutPercent = 0;
  });
  const unapprovedFromZero = mutateInspector(beforeConfig, (r) => {
    r.scope.cohorts = ['*'];
    r.scope.regions = ['*'];
    r.scope.rolloutPercent = 100;
    r.approval = null;
  });
  const rZero = auditRuleSetPolicy(zeroBase, unapprovedFromZero);
  assert.equal(rZero.passed, false);
  assert.ok(rZero.findings.some((f) => f.code === 'AMPLIFICATION_EXCEEDED'));

  // 2. '/api' (without trailing slash) matches all modeled API routes and blocks via MISSING_PATH_PREFIX
  assert.equal(estimatePathWeight('/api'), 1);
  const noSlashPrefix = mutateInspector(cappedConfig, (r) => {
    r.scope.pathPrefix = '/api';
  });
  const rPrefix = auditRuleSetPolicy(beforeConfig, noSlashPrefix);
  assert.equal(rPrefix.passed, false);
  assert.ok(rPrefix.findings.some((f) => f.code === 'MISSING_PATH_PREFIX' && f.severity === 'critical'));

  // Duplicate cohorts do not inflate estimated fraction
  const dupCohort = mutateInspector(beforeConfig, (r) => {
    r.scope.cohorts = ['internal', 'internal'];
  });
  assert.equal(
    estimateRuleTrafficFraction(dupCohort.rules[0]),
    estimateRuleTrafficFraction(beforeConfig.rules[0]),
  );

  // 3. NaN rolloutPercent is rejected both at runtime and by policy check
  const nanRuleConfig = mutateInspector(beforeConfig, (r) => {
    r.scope.rolloutPercent = Number.NaN;
  });
  assert.equal(
    evaluateRule(nanRuleConfig.rules[0], {
      requestId: 'nan-1',
      userId: 'u-1',
      cohort: 'internal',
      region: 'us-east',
      path: '/api/inspect',
    }).matched,
    false,
  );
  const rNan = auditRuleSetPolicy(beforeConfig, nanRuleConfig);
  assert.equal(rNan.passed, false);
  assert.ok(rNan.findings.some((f) => f.code === 'INVALID_ROLLOUT_SCOPE'));

  // 4. Blank whitespace approval metadata does not authorize wildcard widening
  const blankApproval = mutateInspector(cappedConfig, (r) => {
    r.approval = {
      approvedBy: '   ',
      ticketId: ' ',
      maxAllowedAudiencePercent: 100,
      reason: 'bypass attempt',
    };
  });
  const rBlank = auditRuleSetPolicy(beforeConfig, blankApproval);
  assert.equal(rBlank.passed, false);
  assert.ok(rBlank.findings.some((f) => f.code === 'WILDCARD_COHORT_UNAPPROVED'));

  // 5. Cumulative multi-rule demand > 85% of pool triggers CUMULATIVE_POOL_SATURATION
  // Two rules each projecting ~4.9 workers (< 6.8 individually, ~9.8 combined > 6.8)
  const twoHeavyRules = cloneConfig(cappedConfig);
  twoHeavyRules.rules[0].scope = { cohorts: ['*'], regions: ['*'], rolloutPercent: 56, pathPrefix: '/api/inspect' };
  twoHeavyRules.rules[0].execution = { executionCostMs: 55, maxConcurrencyCap: 5, fallbackOnCap: 'reject_503' };
  twoHeavyRules.rules[0].approval = {
    approvedBy: 'sre',
    ticketId: 'REL-5000',
    maxAllowedAudiencePercent: 50,
    reason: 'test',
  };
  twoHeavyRules.rules[1].scope = { cohorts: ['*'], regions: ['*'], rolloutPercent: 50, pathPrefix: '/api/status' };
  twoHeavyRules.rules[1].execution = { executionCostMs: 50, maxConcurrencyCap: 5, fallbackOnCap: 'reject_503' };
  twoHeavyRules.rules[1].approval = {
    approvedBy: 'sre',
    ticketId: 'REL-5001',
    maxAllowedAudiencePercent: 50,
    reason: 'test',
  };
  const rCum = auditRuleSetPolicy(beforeConfig, twoHeavyRules, { assumedPeakRps: 350 });
  assert.equal(rCum.passed, false);
  const cumCodes = new Set(rCum.findings.map((f) => f.code));
  assert.equal(cumCodes.has('PROJECTED_POOL_SATURATION'), false);
  assert.equal(cumCodes.has('CUMULATIVE_POOL_SATURATION'), true);
});
