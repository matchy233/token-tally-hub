export interface BackoffState {
  failures: number;
  nextAllowedAtMs: number;
}

export class BackoffTracker {
  private readonly states = new Map<string, BackoffState>();

  canRun(key: string, nowMs: number): boolean {
    const state = this.states.get(key);
    return !state || nowMs >= state.nextAllowedAtMs;
  }

  recordSuccess(key: string): void {
    this.states.delete(key);
  }

  recordFailure(
    key: string,
    kind: "auth" | "rate_limited" | "transient",
    nowMs: number,
    retryAfterSeconds?: number,
  ): number {
    const prev = this.states.get(key)?.failures ?? 0;
    const failures = prev + 1;

    let delayMs: number;
    if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
      delayMs = retryAfterSeconds * 1000;
    } else if (kind === "auth") {
      // Back off aggressively on auth errors (2m -> 4m -> 8m -> max 30m)
      delayMs = Math.min(30 * 60_000, 120_000 * 2 ** (failures - 1));
    } else if (kind === "rate_limited") {
      // Respect rate limits (1m -> 2m -> 4m -> max 30m)
      delayMs = Math.min(30 * 60_000, 60_000 * 2 ** (failures - 1));
    } else {
      // Network/transient (15s -> 30s -> 1m -> max 10m)
      delayMs = Math.min(10 * 60_000, 15_000 * 2 ** (failures - 1));
    }

    const nextAllowedAtMs = nowMs + delayMs;
    this.states.set(key, { failures, nextAllowedAtMs });
    return delayMs;
  }
}
