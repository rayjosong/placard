import { EmbeddingProviderError } from "../providers/errors.js";

export interface BoundedSemaphoreOptions {
  name: string;
  maxConcurrency: number;
  maxQueueSize: number;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

export interface SemaphoreSnapshot {
  name: string;
  active: number;
  queued: number;
  maxConcurrency: number;
  maxQueueSize: number;
  totalAcquired: number;
  totalRejected: number;
}

export class BoundedSemaphore {
  readonly name: string;
  readonly maxConcurrency: number;
  readonly maxQueueSize: number;

  private active = 0;
  private readonly queue: Waiter[] = [];
  private shuttingDown = false;
  private totalAcquired = 0;
  private totalRejected = 0;
  private drainResolvers: Array<() => void> = [];

  constructor(options: BoundedSemaphoreOptions) {
    this.name = options.name;
    this.maxConcurrency = Math.max(1, options.maxConcurrency);
    this.maxQueueSize = Math.max(0, options.maxQueueSize);
  }

  get activeCount(): number {
    return this.active;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getSnapshot(): SemaphoreSnapshot {
    return {
      name: this.name,
      active: this.active,
      queued: this.queue.length,
      maxConcurrency: this.maxConcurrency,
      maxQueueSize: this.maxQueueSize,
      totalAcquired: this.totalAcquired,
      totalRejected: this.totalRejected,
    };
  }

  async acquire(
    signal?: AbortSignal,
    timeoutMs?: number
  ): Promise<() => void> {
    if (this.shuttingDown) {
      this.totalRejected += 1;
      throw new EmbeddingProviderError(
        `Worker pool "${this.name}" is shutting down`,
        {
          code: "UNAVAILABLE",
          provider: this.name,
          retryable: false,
        }
      );
    }

    if (signal?.aborted) {
      throw new EmbeddingProviderError(
        `Request cancelled while waiting for "${this.name}"`,
        {
          code: "CANCELLED",
          provider: this.name,
          retryable: false,
        }
      );
    }

    if (this.active < this.maxConcurrency) {
      this.active += 1;
      this.totalAcquired += 1;
      return this.createRelease();
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.totalRejected += 1;
      throw new EmbeddingProviderError(
        `Queue saturated for "${this.name}" (${this.queue.length}/${this.maxQueueSize})`,
        {
          code: "UNAVAILABLE",
          provider: this.name,
          retryable: false,
        }
      );
    }

    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = () => {
        removeWaiter();
        reject(
          new EmbeddingProviderError(
            `Request cancelled in queue for "${this.name}"`,
            {
              code: "CANCELLED",
              provider: this.name,
              retryable: false,
            }
          )
        );
      };

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const waiter: Waiter = {
        resolve,
        reject,
        cleanup,
      };

      const removeWaiter = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
        }
        cleanup();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          removeWaiter();
          reject(
            new EmbeddingProviderError(
              `Timed out waiting in queue for "${this.name}" after ${timeoutMs}ms`,
              {
                code: "TIMEOUT",
                provider: this.name,
                retryable: false,
              }
            )
          );
        }, timeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }

      this.queue.push(waiter);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.dispatchNext();
      if (this.active === 0 && this.queue.length === 0) {
        const resolvers = this.drainResolvers.splice(0);
        for (const fn of resolvers) fn();
      }
    };
  }

  private dispatchNext(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.cleanup();
      this.active += 1;
      this.totalAcquired += 1;
      next.resolve(this.createRelease());
    }
  }

  async run<T>(
    fn: () => Promise<T>,
    options?: { signal?: AbortSignal; waitTimeoutMs?: number }
  ): Promise<T> {
    const release = await this.acquire(options?.signal, options?.waitTimeoutMs);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Stops accepting new requests, rejects queued waiters, and waits for
   * active tasks to finish up to `timeoutMs`.
   */
  async shutdown(timeoutMs = 5000): Promise<void> {
    this.shuttingDown = true;

    while (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      waiter.cleanup();
      waiter.reject(
        new EmbeddingProviderError(
          `Worker pool "${this.name}" is shutting down`,
          {
            code: "UNAVAILABLE",
            provider: this.name,
            retryable: false,
          }
        )
      );
    }

    if (this.active === 0) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      this.drainResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
