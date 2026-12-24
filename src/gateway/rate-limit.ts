// An optional limit on chat requests per client address (ADR-066), off by
// default. The gateway is meant to sit behind one application, where every
// request comes from one address and the limit belongs in the reverse proxy
// (SECURITY.md). This is for a gateway that clients reach directly: one of
// them can then no longer fill the shared detection queue on its own.
//
// A fixed one-minute window per address, in memory: one process, nothing
// shared. The map holds only addresses seen within about the last two
// windows, because expired entries are dropped at most once a window.

import { GatewayError } from './errors.js';

const WINDOW_MS = 60_000;

interface Window {
  readonly start: number;
  count: number;
}

export class RateLimiter {
  readonly #limit: number;
  readonly #now: () => number;
  readonly #windows = new Map<string, Window>();
  #lastSweep: number;

  /** At most `limit` requests per address per minute; `now` is replaced by tests. */
  constructor(limit: number, now: () => number = Date.now) {
    this.#limit = limit;
    this.#now = now;
    this.#lastSweep = now();
  }

  /**
   * Counts one request from `address`. Returns 0 when it is allowed, or the
   * whole seconds until that address may send again (at least 1).
   */
  take(address: string): number {
    const now = this.#now();
    const window = this.#windows.get(address);
    if (window === undefined || now - window.start >= WINDOW_MS) {
      this.#sweep(now);
      this.#windows.set(address, { start: now, count: 1 });
      return 0;
    }
    if (window.count < this.#limit) {
      window.count += 1;
      return 0;
    }
    return Math.max(1, Math.ceil((window.start + WINDOW_MS - now) / 1000));
  }

  /** Addresses currently held; for tests. */
  get size(): number {
    return this.#windows.size;
  }

  #sweep(now: number): void {
    if (now - this.#lastSweep < WINDOW_MS) return;
    this.#lastSweep = now;
    for (const [address, window] of this.#windows) {
      if (now - window.start >= WINDOW_MS) this.#windows.delete(address);
    }
  }
}

/** The 429 a limited request gets: fixed text, OpenAI's code, and when to retry. */
export const rateLimited = (retryAfterSeconds: number): GatewayError =>
  new GatewayError(429, 'rate_limit_exceeded', 'too many requests from this address', {
    'retry-after': String(retryAfterSeconds),
  });
