export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxProbes?: number;
  now?: () => number;
}

export interface CircuitBreakerSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  openedAt: number | null;
  totalOpened: number;
}

export class CircuitBreaker {
  readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly now: () => number;

  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private halfOpenProbesInFlight = 0;
  private totalOpened = 0;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 4);
    this.resetTimeoutMs = Math.max(100, options.resetTimeoutMs ?? 15_000);
    this.halfOpenMaxProbes = Math.max(1, options.halfOpenMaxProbes ?? 1);
    this.now = options.now ?? (() => Date.now());
  }

  canExecute(): boolean {
    if (this.state === "closed") {
      return true;
    }

    if (this.state === "open") {
      const elapsed = this.now() - (this.openedAt ?? 0);
      if (elapsed >= this.resetTimeoutMs) {
        this.state = "half_open";
        this.halfOpenProbesInFlight = 1;
        return true;
      }
      return false;
    }

    // half_open
    if (this.halfOpenProbesInFlight < this.halfOpenMaxProbes) {
      this.halfOpenProbesInFlight += 1;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.halfOpenProbesInFlight = 0;
    this.state = "closed";
  }

  recordFailure(): void {
    if (this.state === "half_open") {
      this.halfOpenProbesInFlight = Math.max(0, this.halfOpenProbesInFlight - 1);
      this.tripOpen();
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.tripOpen();
    }
  }

  private tripOpen(): void {
    if (this.state !== "open") {
      this.totalOpened += 1;
    }
    this.state = "open";
    this.openedAt = this.now();
    this.halfOpenProbesInFlight = 0;
  }

  getState(): CircuitState {
    if (this.state === "open" && this.now() - (this.openedAt ?? 0) >= this.resetTimeoutMs) {
      return "half_open";
    }
    return this.state;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      name: this.name,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      totalOpened: this.totalOpened,
    };
  }
}
