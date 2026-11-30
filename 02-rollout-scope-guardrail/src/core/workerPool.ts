import type { WorkerPoolConfig } from './types.ts';

interface QueuedTask {
  enqueuedAt: number;
  workMs: number;
  resolve: (result: PoolExecutionResult) => void;
}

interface ActiveVirtualTask {
  finishAt: number;
  workMs: number;
  queueWaitMs: number;
  timedOut: boolean;
  remainingBudget: number;
  resolve?: (result: PoolExecutionResult) => void;
}

export interface PoolExecutionResult {
  status: 'completed' | 'rejected_queue_full' | 'timeout';
  queueWaitMs: number;
  workMs: number;
}

export interface PoolSnapshot {
  activeWorkers: number;
  queuedCount: number;
  maxWorkers: number;
  maxQueueSize: number;
  peakActiveWorkers: number;
  peakQueueDepth: number;
  totalCompleted: number;
  totalRejected: number;
  totalTimedOut: number;
}

export interface WorkerPoolOptions {
  /** Use deterministic simulated clock instead of OS wall-clock setTimeout timers */
  virtualClock?: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Bounded async worker pool modeling shared CPU/downstream capacity,
 * bounded queue backpressure, and request timeouts.
 *
 * Supports both wall-clock timers (for live HTTP requests) and a deterministic
 * discrete-event virtual clock (for non-flaky concurrent load simulations).
 */
export class BoundedWorkerPool {
  private readonly config: WorkerPoolConfig;
  private readonly timeScale: number;
  private readonly virtualClock: boolean;
  private activeWorkers = 0;
  private queue: QueuedTask[] = [];
  private peakActiveWorkers = 0;
  private peakQueueDepth = 0;
  private totalCompleted = 0;
  private totalRejected = 0;
  private totalTimedOut = 0;

  // Virtual-clock discrete-event state
  private simNowMs = 0;
  private virtualTasks: ActiveVirtualTask[] = [];
  private tickScheduled = false;

  constructor(config: WorkerPoolConfig, timeScale = 1, options: WorkerPoolOptions = {}) {
    this.config = config;
    this.timeScale = timeScale;
    this.virtualClock = options.virtualClock ?? timeScale <= 0;
  }

  getSnapshot(): PoolSnapshot {
    return {
      activeWorkers: this.activeWorkers,
      queuedCount: this.queue.length,
      maxWorkers: this.config.maxWorkers,
      maxQueueSize: this.config.maxQueueSize,
      peakActiveWorkers: this.peakActiveWorkers,
      peakQueueDepth: this.peakQueueDepth,
      totalCompleted: this.totalCompleted,
      totalRejected: this.totalRejected,
      totalTimedOut: this.totalTimedOut,
    };
  }

  async execute(workMs: number): Promise<PoolExecutionResult> {
    if (this.virtualClock) {
      return this.executeVirtual(workMs);
    }

    const now = performance.now();

    if (this.activeWorkers < this.config.maxWorkers) {
      return this.runOnWorker(workMs, 0);
    }

    if (this.queue.length >= this.config.maxQueueSize) {
      this.totalRejected += 1;
      return {
        status: 'rejected_queue_full',
        queueWaitMs: 0,
        workMs: 0,
      };
    }

    return new Promise<PoolExecutionResult>((resolve) => {
      this.queue.push({
        enqueuedAt: now,
        workMs,
        resolve,
      });
      if (this.queue.length > this.peakQueueDepth) {
        this.peakQueueDepth = this.queue.length;
      }
    });
  }

  private executeVirtual(workMs: number): Promise<PoolExecutionResult> {
    if (this.activeWorkers < this.config.maxWorkers) {
      return new Promise<PoolExecutionResult>((resolve) => {
        this.startVirtualTask(workMs, 0, resolve);
      });
    }

    if (this.queue.length >= this.config.maxQueueSize) {
      this.totalRejected += 1;
      return Promise.resolve({
        status: 'rejected_queue_full',
        queueWaitMs: 0,
        workMs: 0,
      });
    }

    return new Promise<PoolExecutionResult>((resolve) => {
      this.queue.push({
        enqueuedAt: this.simNowMs,
        workMs,
        resolve,
      });
      if (this.queue.length > this.peakQueueDepth) {
        this.peakQueueDepth = this.queue.length;
      }
      this.scheduleVirtualTick();
    });
  }

  private startVirtualTask(
    workMs: number,
    queueWaitMs: number,
    resolve: (result: PoolExecutionResult) => void,
  ): void {
    this.activeWorkers += 1;
    if (this.activeWorkers > this.peakActiveWorkers) {
      this.peakActiveWorkers = this.activeWorkers;
    }

    const timeoutMs = this.config.requestTimeoutMs;
    if (queueWaitMs >= timeoutMs) {
      this.activeWorkers -= 1;
      this.totalTimedOut += 1;
      resolve({
        status: 'timeout',
        queueWaitMs,
        workMs: 0,
      });
      return;
    }

    const remainingBudget = timeoutMs - queueWaitMs;
    const timedOut = workMs > remainingBudget;
    const runDuration = timedOut ? remainingBudget : workMs;

    this.virtualTasks.push({
      finishAt: this.simNowMs + runDuration,
      workMs,
      queueWaitMs,
      timedOut,
      remainingBudget,
      resolve,
    });
    this.scheduleVirtualTick();
  }

  private scheduleVirtualTick(): void {
    if (this.tickScheduled) {
      return;
    }
    this.tickScheduled = true;
    setImmediate(() => {
      this.tickScheduled = false;
      this.advanceVirtualClock();
    });
  }

  private advanceVirtualClock(): void {
    if (this.virtualTasks.length === 0) {
      return;
    }

    let nextFinish = Infinity;
    for (const task of this.virtualTasks) {
      if (task.finishAt < nextFinish) {
        nextFinish = task.finishAt;
      }
    }

    this.simNowMs = nextFinish;
    const completed: ActiveVirtualTask[] = [];
    const remaining: ActiveVirtualTask[] = [];
    for (const task of this.virtualTasks) {
      if (task.finishAt <= this.simNowMs) {
        completed.push(task);
      } else {
        remaining.push(task);
      }
    }
    this.virtualTasks = remaining;

    for (const task of completed) {
      this.activeWorkers -= 1;
      if (task.timedOut) {
        this.totalTimedOut += 1;
        task.resolve?.({
          status: 'timeout',
          queueWaitMs: task.queueWaitMs,
          workMs: task.remainingBudget,
        });
      } else {
        this.totalCompleted += 1;
        task.resolve?.({
          status: 'completed',
          queueWaitMs: task.queueWaitMs,
          workMs: task.workMs,
        });
      }
    }

    this.drainNextVirtual();
    if (this.virtualTasks.length > 0) {
      this.scheduleVirtualTick();
    }
  }

  private drainNextVirtual(): void {
    const timeoutMs = this.config.requestTimeoutMs;
    while (this.activeWorkers < this.config.maxWorkers && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const waitMs = this.simNowMs - next.enqueuedAt;

      if (waitMs >= timeoutMs) {
        this.totalTimedOut += 1;
        next.resolve({
          status: 'timeout',
          queueWaitMs: waitMs,
          workMs: 0,
        });
        continue;
      }

      this.startVirtualTask(next.workMs, waitMs, next.resolve);
    }
  }

  private async runOnWorker(workMs: number, queueWaitMs: number): Promise<PoolExecutionResult> {
    this.activeWorkers += 1;
    if (this.activeWorkers > this.peakActiveWorkers) {
      this.peakActiveWorkers = this.activeWorkers;
    }

    try {
      const scaledWork = workMs * this.timeScale;
      const scaledTimeout = this.config.requestTimeoutMs * this.timeScale;

      // If queueWait + work exceeds SLA timeout, fail with timeout after waiting remaining budget
      if (queueWaitMs >= scaledTimeout) {
        this.totalTimedOut += 1;
        return {
          status: 'timeout',
          queueWaitMs: queueWaitMs / this.timeScale,
          workMs: 0,
        };
      }

      const remainingBudget = scaledTimeout - queueWaitMs;
      if (scaledWork > remainingBudget) {
        await delay(remainingBudget);
        this.totalTimedOut += 1;
        return {
          status: 'timeout',
          queueWaitMs: queueWaitMs / this.timeScale,
          workMs: remainingBudget / this.timeScale,
        };
      }

      await delay(scaledWork);
      this.totalCompleted += 1;
      return {
        status: 'completed',
        queueWaitMs: queueWaitMs / this.timeScale,
        workMs,
      };
    } finally {
      this.activeWorkers -= 1;
      this.drainNext();
    }
  }

  private drainNext(): void {
    while (this.activeWorkers < this.config.maxWorkers && this.queue.length > 0) {
      const next = this.queue.shift()!;
      const waitMs = performance.now() - next.enqueuedAt;
      const scaledTimeout = this.config.requestTimeoutMs * this.timeScale;

      if (waitMs >= scaledTimeout) {
        this.totalTimedOut += 1;
        next.resolve({
          status: 'timeout',
          queueWaitMs: waitMs / this.timeScale,
          workMs: 0,
        });
        continue;
      }

      void this.runOnWorker(next.workMs, waitMs).then(next.resolve);
    }
  }
}
