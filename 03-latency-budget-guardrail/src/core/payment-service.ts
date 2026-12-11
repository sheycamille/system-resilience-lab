import type {
  BatchResult,
  PaymentOutcome,
  PaymentRequest,
  PaymentResponse,
  ServiceConfig,
} from './types.ts';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

/**
 * Simulated payment API calling a metadata/ledger dependency.
 *
 * Models the Stripe March 2022 gray failure: a dependency slows down
 * (120 ms -> 3+ seconds), clients retry, retry traffic amplifies load,
 * and uptime/error-rate dashboards stay green while latency SLOs bleed.
 *
 * The service can run in two modes:
 *  - unguarded: naive immediate retries, no latency backpressure -> retry storm
 *  - guarded:   latency-aware backpressure + jittered retries + "payment pending" fallback
 */
export class SimulatedPaymentService {
  private readonly config: ServiceConfig;
  private readonly completedLatencies: number[] = [];
  private readonly windowSize = 64;

  constructor(config: ServiceConfig) {
    this.config = config;
  }

  private dependencyLatencyMs(): number {
    return this.config.dependency.mode === 'degraded'
      ? this.config.dependency.degradedLatencyMs
      : this.config.dependency.healthyLatencyMs;
  }

  /** Deterministic per-attempt timeout decision (no Math.random, so tests are stable). */
  private attemptTimesOut(requestIndex: number, attempt: number): boolean {
    const { dependency } = this.config;
    if (dependency.mode !== 'degraded') return false;
    // The first call of each request exceeds the client timeout and is retried.
    // Subsequent calls succeed. This models a client retrying a slow payment.
    return attempt === 0;
  }

  private rollingP95Ms(): number {
    const window = this.completedLatencies.slice(-this.windowSize);
    return percentile([...window].sort((a, b) => a - b), 95);
  }

  /** Short-circuit new work once the latency budget is breached. */
  private backpressureVerdict(latencySoFarMs: number): PaymentResponse | null {
    const { backpressure } = this.config;
    if (!backpressure.enabled) return null;
    const overBudget = this.rollingP95Ms() > backpressure.p95BudgetMs;
    if (!overBudget) return null;

    if (backpressure.pendingFallback) {
      return {
        requestId: '',
        userId: '',
        statusCode: 202,
        outcome: 'pending',
        latencyMs: latencySoFarMs,
        retryCount: 0,
        reason: 'backpressure_pending_fallback',
      };
    }
    if (backpressure.rejectNewOverBudget) {
      return {
        requestId: '',
        userId: '',
        statusCode: 503,
        outcome: 'timeout',
        latencyMs: latencySoFarMs,
        retryCount: 0,
        reason: 'backpressure_rejected',
      };
    }
    return null;
  }

  async handleRequest(req: PaymentRequest): Promise<PaymentResponse> {
    const pre = this.backpressureVerdict(0);
    if (pre) {
      return { ...pre, requestId: req.requestId, userId: req.userId };
    }

    const { dependency, retryPolicy } = this.config;
    let retryCount = 0;
    let totalLatencyMs = 0;
    let outcome: PaymentOutcome = 'timeout';

    for (let attempt = 0; attempt <= retryPolicy.maxRetries; attempt++) {
      const depLatency = this.dependencyLatencyMs();
      totalLatencyMs += depLatency;

      if (
        this.attemptTimesOut(Number(req.requestId.split('-').pop() ?? '0'), attempt) &&
        retryCount < retryPolicy.maxRetries
      ) {
        retryCount += 1;
        // Exponential backoff with bounded jitter (deterministic per attempt).
        const backoff =
          retryPolicy.baseBackoffMs * Math.pow(2, retryCount - 1) +
          (retryPolicy.jitterMs > 0 ? attempt % (retryPolicy.jitterMs + 1) : 0);
        totalLatencyMs += backoff;
        continue;
      }

      outcome = 'completed';
      break;
    }

    this.completedLatencies.push(totalLatencyMs);

    return {
      requestId: req.requestId,
      userId: req.userId,
      statusCode: outcome === 'completed' ? 200 : 504,
      outcome,
      latencyMs: totalLatencyMs,
      retryCount,
      reason:
        outcome === 'completed'
          ? retryCount > 0
            ? 'payment_completed_after_retry'
            : 'payment_completed'
          : 'dependency_timeout_exhausted_retries',
    };
  }

  async handleBatch(requests: PaymentRequest[]): Promise<BatchResult> {
    const responses: PaymentResponse[] = [];
    const concurrency = Math.max(1, this.config.concurrency);
    let cursor = 0;

    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < requests.length) {
        const i = cursor++;
        responses.push(await this.handleRequest(requests[i]));
      }
    });
    await Promise.all(workers);

    const latencies = responses.map((r) => r.latencyMs).sort((a, b) => a - b);
    const p95 = percentile(latencies, 95);
    const p50 = percentile(latencies, 50);
    const timeoutCount = responses.filter((r) => r.outcome === 'timeout').length;
    const rejectedCount = responses.filter((r) => r.statusCode === 503).length;
    const pendingCount = responses.filter((r) => r.outcome === 'pending').length;
    const completedCount = responses.filter((r) => r.outcome === 'completed').length;
    const totalRetryAttempts = responses.reduce((sum, r) => sum + r.retryCount, 0);
    const errorRate = ((timeoutCount + rejectedCount) / responses.length) * 100;

    return {
      responses,
      p95LatencyMs: p95,
      p50LatencyMs: p50,
      errorRatePercent: errorRate,
      timeoutCount,
      rejectedCount,
      pendingCount,
      completedCount,
      totalRetryAttempts,
      budgetBreached: p95 > this.config.backpressure.p95BudgetMs,
    };
  }
}
