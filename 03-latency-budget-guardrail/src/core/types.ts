export type PaymentOutcome = 'completed' | 'pending' | 'timeout';

export interface MetadataDependency {
  /** 'healthy' = fast baseline, 'degraded' = slow gray failure */
  mode: 'healthy' | 'degraded';
  /** Simulated latency of a successful dependency call (ms) */
  healthyLatencyMs: number;
  /** Simulated latency of a slow dependency call (ms) */
  degradedLatencyMs: number;
  /** Client-side per-call timeout (ms). Calls exceeding this are retried. */
  timeoutMs: number;
}

export interface RetryPolicy {
  enabled: boolean;
  maxRetries: number;
  baseBackoffMs: number;
  jitterMs: number;
}

export interface Backpressure {
  enabled: boolean;
  /** Latency SLO enforced as a first-class signal (ms) */
  p95BudgetMs: number;
  /** Return a fast "payment pending" instead of queuing/retrying */
  pendingFallback: boolean;
  /** Reject new requests outright once over budget */
  rejectNewOverBudget: boolean;
}

export interface ServiceConfig {
  version: string;
  dependency: MetadataDependency;
  retryPolicy: RetryPolicy;
  backpressure: Backpressure;
  concurrency: number;
  virtualClock: boolean;
}

export interface PaymentRequest {
  requestId: string;
  userId: string;
}

export interface PaymentResponse {
  requestId: string;
  userId: string;
  statusCode: 200 | 202 | 503 | 504;
  outcome: PaymentOutcome;
  latencyMs: number;
  retryCount: number;
  reason: string;
}

export interface BatchResult {
  responses: PaymentResponse[];
  p95LatencyMs: number;
  p50LatencyMs: number;
  errorRatePercent: number;
  timeoutCount: number;
  rejectedCount: number;
  pendingCount: number;
  completedCount: number;
  totalRetryAttempts: number;
  budgetBreached: boolean;
}
