import assert from 'node:assert/strict';
import test from 'node:test';
import { SimulatedPaymentService } from '../src/core/payment-service.ts';
import type { ServiceConfig, PaymentRequest } from '../src/core/types.ts';

const BUDGET_MS = 1500;
const HEALTHY_MS = 120;   // Stripe baseline before the March 2022 incident
const DEGRADED_MS = 3000; // Stripe p95 climbed past 3 seconds during the incident

function requests(n: number): PaymentRequest[] {
  return Array.from({ length: n }, (_, i) => ({ requestId: `pay-${i}`, userId: `user-${i}` }));
}

/** Unguarded production state: slow dependency + naive immediate retries, no backpressure. */
function unguardedConfig(totalRequests: number, concurrency: number): ServiceConfig {
  return {
    version: '1.0.0-unguarded',
    dependency: { mode: 'degraded', healthyLatencyMs: HEALTHY_MS, degradedLatencyMs: DEGRADED_MS, timeoutMs: 1000 },
    retryPolicy: { enabled: true, maxRetries: 1, baseBackoffMs: 100, jitterMs: 0 },
    backpressure: { enabled: false, p95BudgetMs: BUDGET_MS, pendingFallback: false, rejectNewOverBudget: false },
    concurrency,
    virtualClock: true,
  };
}

/** Guarded state: same slow dependency, but latency-aware backpressure + pending fallback. */
function guardedConfig(totalRequests: number, concurrency: number): ServiceConfig {
  return {
    version: '1.0.0-guarded',
    dependency: { mode: 'degraded', healthyLatencyMs: HEALTHY_MS, degradedLatencyMs: DEGRADED_MS, timeoutMs: 1000 },
    retryPolicy: { enabled: true, maxRetries: 1, baseBackoffMs: 100, jitterMs: 50 },
    backpressure: { enabled: true, p95BudgetMs: BUDGET_MS, pendingFallback: true, rejectNewOverBudget: false },
    concurrency,
    virtualClock: true,
  };
}

test('healthy baseline stays well under the latency budget with no retries', async () => {
  const svc = new SimulatedPaymentService({
    ...unguardedConfig(40, 8),
    dependency: { mode: 'healthy', healthyLatencyMs: HEALTHY_MS, degradedLatencyMs: DEGRADED_MS, timeoutMs: 1000 },
  });

  const result = await svc.handleBatch(requests(40));

  assert.equal(result.errorRatePercent, 0);
  assert.equal(result.totalRetryAttempts, 0, 'healthy dependency should not trigger any retries');
  assert.ok(result.p95LatencyMs <= HEALTHY_MS, `Expected p95 ~${HEALTHY_MS}ms, got ${result.p95LatencyMs}ms`);
  assert.equal(result.budgetBreached, false);
});

test('unguarded retry storm breaches the latency budget while error rate stays green', async () => {
  const svc = new SimulatedPaymentService(unguardedConfig(40, 8));
  const result = await svc.handleBatch(requests(40));

  // Every payment eventually completes (error rate looks healthy) but only after a retry.
  assert.equal(result.errorRatePercent, 0, 'gray failure: error rate stays near zero');
  assert.equal(
    result.totalRetryAttempts,
    40,
    'retry storm: every checkout retried once, duplicating load on the slow dependency',
  );
  assert.ok(result.responses.every((r) => r.statusCode === 200));

  // Business impact: p95 latency far exceeds the 1500 ms budget -> stalled checkouts.
  assert.equal(result.budgetBreached, true);
  assert.ok(result.p95LatencyMs > BUDGET_MS, `Expected p95 > ${BUDGET_MS}ms, got ${result.p95LatencyMs}ms`);
  assert.ok(result.p95LatencyMs > DEGRADED_MS, 'p95 should reflect the degraded dependency');
});

test('latency-aware backpressure + pending fallback stays within budget with zero 5xx', async () => {
  const svc = new SimulatedPaymentService(guardedConfig(100, 2));
  const result = await svc.handleBatch(requests(100));

  // Guardrail holds: p95 stays under the latency budget despite the slow dependency.
  assert.equal(result.budgetBreached, false);
  assert.ok(result.p95LatencyMs < BUDGET_MS, `Expected p95 < ${BUDGET_MS}ms, got ${result.p95LatencyMs}ms`);
  assert.equal(result.errorRatePercent, 0, 'zero 5xx/timeout errors under load');

  // Graceful degradation: some payments complete, the rest get a fast "payment pending"
  // instead of joining the retry pile on the overloaded dependency.
  assert.ok(result.completedCount > 0, 'some payments still complete');
  assert.ok(result.pendingCount > 0, 'pending fallback used instead of hard failures');
});
