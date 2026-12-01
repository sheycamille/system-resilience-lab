import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SimulatedRolloutService } from '../src/core/service.ts';
import type { IncomingRequest, RuleSetConfig, SimulatedResponse } from '../src/core/types.ts';
import { generateSyntheticTraffic, runLoadSaturationTest } from '../src/load/saturationTest.ts';

function loadJson(relPath: string): RuleSetConfig {
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8')) as RuleSetConfig;
}

const beforeConfig = loadJson('configs/rules.before.json');
const mutatedConfig = loadJson('configs/rules.mutated.json');
const cappedConfig = loadJson('configs/rules.capped.json');

test('before (scoped) configuration satisfies latency and 5xx SLOs under concurrent load', async () => {
  const result = await runLoadSaturationTest(beforeConfig, {
    totalRequests: 140,
    concurrency: 28,
    virtualClock: true,
    maxErrorRatePercent: 1.0,
    maxP95LatencyMs: 100,
  });

  assert.equal(result.sloPassed, true, `Expected scoped rollout to pass SLOs: ${result.sloViolations.join('; ')}`);
  assert.equal(result.errorRatePercent, 0);
  assert.ok(result.latencyP95Ms < 30, `Expected low p95 latency (<30ms), got ${result.latencyP95Ms}ms`);
  assert.ok(result.heavyOkCount <= 5, `Expected tiny heavy canary share, got ${result.heavyOkCount}`);
});

test('mutated (scope leak) configuration saturates worker pool and breaches SLOs compared to baseline', async () => {
  const [before, mutated] = await Promise.all([
    runLoadSaturationTest(beforeConfig, {
      totalRequests: 140,
      concurrency: 28,
      virtualClock: true,
      maxErrorRatePercent: 1.0,
      maxP95LatencyMs: 100,
    }),
    runLoadSaturationTest(mutatedConfig, {
      totalRequests: 140,
      concurrency: 28,
      virtualClock: true,
      maxErrorRatePercent: 1.0,
      maxP95LatencyMs: 100,
    }),
  ]);

  assert.equal(mutated.sloPassed, false, 'Expected leaked rollout to breach latency/error SLOs');
  assert.equal(mutated.peakActiveWorkers, mutated.poolMaxWorkers);
  assert.ok(mutated.timeout504Count > 0, `Expected 504 timeouts on pool saturation, got ${mutated.timeout504Count}`);
  assert.ok(mutated.statusErrorCount > 0, 'Expected leaked scope to break baseline /api/status requests');
  assert.ok(mutated.errorRatePercent > before.errorRatePercent);
  assert.ok(mutated.latencyP95Ms > before.latencyP95Ms * 5, 'Expected severe p95 degradation over baseline');
});

test('capped (bulkhead + degrade_fast) configuration absorbs peak concurrency without 5xx errors', async () => {
  const result = await runLoadSaturationTest(cappedConfig, {
    totalRequests: 140,
    concurrency: 28,
    virtualClock: true,
    maxErrorRatePercent: 1.0,
    maxP95LatencyMs: 100,
  });

  assert.equal(result.sloPassed, true, `Expected capped rollout to stay within SLOs: ${result.sloViolations.join('; ')}`);
  assert.equal(result.errorRatePercent, 0);
  assert.equal(result.statusOkCount, result.statusTotalCount);
  assert.ok(result.statusP95Ms < 30, `Expected healthy /api/status p95 < 30ms, got ${result.statusP95Ms}ms`);
  assert.ok(result.heavyOkCount > 0, 'Expected bulkhead to still serve heavy feature requests within cap');
  assert.ok(result.degradedOkCount > 0, 'Expected bulkhead to shed excess heavy calls to fast fallback');
});

test('noisy-neighbor isolation: mutated leaks onto /api/status while capped bulkhead keeps /api/status fast and error-free', async () => {
  const mixedRequests = generateSyntheticTraffic(140);
  const heavyInspectBurst = generateSyntheticTraffic(140, {
    cohorts: { internal: 0.02, beta: 0.08, free: 0.55, pro: 0.25, enterprise: 0.10 },
    regions: { 'us-east': 0.50, 'eu-west': 0.30, 'ap-south': 0.20 },
    inspectPathShare: 0.75,
  });

  async function runMixed(cfg: RuleSetConfig, reqs: IncomingRequest[] = mixedRequests) {
    const svc = new SimulatedRolloutService(cfg, 1, { virtualClock: true });
    let cursor = 0;
    const responses: { req: IncomingRequest; res: SimulatedResponse }[] = [];
    const workers = Array.from({ length: 28 }, async () => {
      while (cursor < reqs.length) {
        const idx = cursor++;
        responses.push({ req: reqs[idx], res: await svc.handleRequest(reqs[idx]) });
      }
    });
    await Promise.all(workers);
    return { svc, responses };
  }

  const leakedRun = await runMixed(mutatedConfig);
  const cappedRun = await runMixed(cappedConfig);

  // Even when pathPrefix stays "/api/inspect", an unguarded heavy burst starves /api/status in the shared pool
  const inspectOnlyLeak: RuleSetConfig = {
    ...structuredClone(mutatedConfig),
    rules: mutatedConfig.rules.map((r) =>
      r.id === 'deep-payload-inspector' ? { ...r, scope: { ...r.scope, pathPrefix: '/api/inspect' } } : r,
    ),
  };
  const sharedPoolStarveRun = await runMixed(inspectOnlyLeak, heavyInspectBurst);
  const cappedUnderHeavyBurst = await runMixed(cappedConfig, heavyInspectBurst);

  const leakedStatus = leakedRun.responses.filter((r) => r.req.path === '/api/status');
  const sharedPoolStatus = sharedPoolStarveRun.responses.filter((r) => r.req.path === '/api/status');
  const cappedStatus = cappedRun.responses.filter((r) => r.req.path === '/api/status');
  const cappedBurstStatus = cappedUnderHeavyBurst.responses.filter((r) => r.req.path === '/api/status');

  // Under mutated (pathPrefix: "/api/"), healthy /api/status traffic is hijacked and suffers 504 timeouts
  assert.ok(
    leakedStatus.some((r) => r.res.statusCode === 504),
    'Expected mutated scope leak to cause 504 timeouts on baseline /api/status route',
  );

  // Even when pathPrefix stays "/api/inspect", unguarded heavy traffic starves /api/status in the shared pool
  assert.ok(
    sharedPoolStatus.some((r) => r.res.statusCode === 504 || r.res.latencyMs >= 100),
    'Expected unguarded /api/inspect flood to starve /api/status via shared worker queue contention',
  );

  // Under capped (pathPrefix: "/api/inspect" + 3-worker bulkhead), 100% of /api/status returns 200 OK
  // without ever hitting deep-payload-inspector, staying fast under both normal and heavy burst mixes
  for (const statusBatch of [cappedStatus, cappedBurstStatus]) {
    assert.ok(statusBatch.length > 0);
    assert.equal(
      statusBatch.every(
        (r) => r.res.statusCode === 200 && r.res.matchedRuleId !== 'deep-payload-inspector',
      ),
      true,
    );
    const maxMs = Math.max(...statusBatch.map((r) => r.res.latencyMs));
    assert.ok(maxMs < 30, `Expected capped /api/status max latency < 30ms, got ${maxMs}ms`);
  }
  assert.ok(
    (cappedRun.svc.getRulePeakActiveCounts()['deep-payload-inspector'] ?? 0) <= 3,
    'Expected active heavy executions to never exceed maxConcurrencyCap=3',
  );
  assert.ok((cappedRun.svc.getRuleDegradedCounts()['deep-payload-inspector'] ?? 0) > 0);
});

test('extreme burst concurrency > (maxWorkers + maxQueueSize) triggers 503 queue-full backpressure', async () => {
  const result = await runLoadSaturationTest(mutatedConfig, {
    totalRequests: 120,
    concurrency: 45, // maxWorkers (8) + maxQueueSize (28) = 36 < 45
    virtualClock: true,
  });

  assert.ok(result.rejected503Count > 0, `Expected 503 queue-full rejections, got ${result.rejected503Count}`);
  assert.equal(result.peakQueueDepth, mutatedConfig.workerPoolConfig.maxQueueSize);
});

test('bulkhead reject_503 sheds excess concurrent calls and releases slots after 504 timeouts', async () => {
  const strictCapConfig: RuleSetConfig = {
    version: '1.0.0-strict-cap',
    description: '2-worker reject_503 bulkhead with tight timeout to test slot release on timeout',
    workerPoolConfig: { maxWorkers: 8, maxQueueSize: 28, requestTimeoutMs: 40 },
    rules: [
      {
        id: 'strict-inspector',
        name: 'Strict Inspector',
        enabled: true,
        scope: { cohorts: ['*'], regions: ['*'], rolloutPercent: 100, pathPrefix: '/api/' },
        execution: { executionCostMs: 55, maxConcurrencyCap: 2, fallbackOnCap: 'reject_503' },
      },
    ],
  };

  const svc = new SimulatedRolloutService(strictCapConfig, 1, { virtualClock: true });
  const burst: IncomingRequest[] = Array.from({ length: 10 }, (_, i) => ({
    requestId: `cap-req-${i}`,
    userId: `cap-user-${i}`,
    cohort: 'free',
    region: 'us-east',
    path: '/api/inspect',
  }));

  const burstRes = await Promise.all(burst.map((req) => svc.handleRequest(req)));
  const timedOut = burstRes.filter((r) => r.outcome === 'timeout_504').length;
  const rejected = burstRes.filter((r) => r.outcome === 'rejected_503').length;

  assert.equal(timedOut, 2, 'Expected the 2 bulkhead-admitted heavy requests to hit 40ms timeout');
  assert.equal(rejected, 8, 'Expected remaining 8 concurrent requests to be shed as rejected_503');
  assert.equal(svc.getRulePeakActiveCounts()['strict-inspector'], 2);

  // Follow-up request must acquire a freed bulkhead slot (hits timeout_504, NOT stuck in rejected_503)
  const followUp = await svc.handleRequest({
    requestId: 'cap-req-followup',
    userId: 'cap-user-followup',
    cohort: 'free',
    region: 'us-east',
    path: '/api/inspect',
  });
  assert.equal(followUp.outcome, 'timeout_504');
});
