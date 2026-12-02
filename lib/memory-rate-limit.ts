/**
 * A limit per key, kept in memory, with the clock passed in.
 *
 * For the routes anyone can call without a session — a cron's ping, later an
 * app's errors, a badge, a wake-up — where `lib/rate-limit.ts` is the wrong
 * tool: it writes a row for every request, so a flood of requests becomes a
 * flood of writes, which is the thing a limit is there to prevent. Here a
 * request costs a map lookup, and nothing reaches the disk.
 *
 * A fixed window per key, like the webhook cap in `lib/notify-throttle.ts`:
 * coarse, and enough — the point is a ceiling, not a smooth rate. A panel
 * restart forgets every window, which errs on the side of letting requests in.
 *
 * The number of keys is bounded: the keys are chosen by whoever sends the
 * requests (an address, a token), and a map nobody prunes would grow for as
 * long as someone kept inventing new ones. Past `maxKeys` the windows already
 * over go first, then the oldest.
 *
 * Pure: no timers and no `Date.now()`. The caller keeps the instance — on
 * `globalThis`, so a reload in development does not reset it — and passes the
 * time. No TypeScript-only syntax (no parameter properties), since the unit
 * suite loads the file with Node's type stripping. Zero imports.
 *
 * Beside it, `InFlightLimit`: not how many a minute, but how many at once.
 */

export interface RateVerdict {
  allowed: boolean;
  /** How many more fit in the current window, after this one. */
  remaining: number;
  /** When the window ends, for `Retry-After`; 0 when allowed. */
  retryAfterMs: number;
}

interface Window {
  start: number;
  count: number;
}

export class MemoryRateLimit {
  readonly max: number;
  readonly windowMs: number;
  readonly maxKeys: number;
  private windows = new Map<string, Window>();

  constructor(opts: { max: number; windowMs: number; maxKeys?: number }) {
    this.max = Math.max(0, Math.floor(opts.max));
    this.windowMs = Math.max(1, opts.windowMs);
    this.maxKeys = Math.max(1, opts.maxKeys ?? 10_000);
  }

  /** Count one request for `key` at `now`, and say whether it fits. */
  hit(key: string, now: number): RateVerdict {
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs || now < window.start) {
      // A new window goes to the end of the map: insertion order is age order.
      this.windows.delete(key);
      window = { start: now, count: 0 };
      this.windows.set(key, window);
      this.prune(now);
    }
    if (window.count < this.max) {
      window.count++;
      return { allowed: true, remaining: this.max - window.count, retryAfterMs: 0 };
    }
    return { allowed: false, remaining: 0, retryAfterMs: Math.max(0, window.start + this.windowMs - now) };
  }

  /** Whether `key` has room left now, without counting anything. */
  wouldAllow(key: string, now: number): boolean {
    const window = this.windows.get(key);
    return !window || now - window.start >= this.windowMs || now < window.start || window.count < this.max;
  }

  /**
   * Give back one request counted for `key` at `at`, once it turned out to be
   * one the limit is not for: a caller counted before it could say who it is,
   * that then did. Nothing when the window it was counted in is over — the
   * one running now never counted it — or when there is nothing to give back.
   */
  refund(key: string, at: number): void {
    const window = this.windows.get(key);
    if (!window || window.count === 0) return;
    if (at < window.start || at - window.start >= this.windowMs) return;
    window.count--;
  }

  /** Forget a key: a token replaced, a check deleted. */
  reset(key: string): void {
    this.windows.delete(key);
  }

  get size(): number {
    return this.windows.size;
  }

  private prune(now: number): void {
    if (this.windows.size <= this.maxKeys) return;
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
    while (this.windows.size > this.maxKeys) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

/** Whole seconds for a `Retry-After` header, never zero. */
export function retryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * How many of something run at once per key — calls to one other server, say
 * — with a ceiling. `enter` takes a place when there is one, and every place
 * taken is given back with `leave`, whatever happened in between. A key with
 * nothing running is forgotten, so the map holds only what runs.
 */
export class InFlightLimit {
  readonly max: number;
  private running = new Map<string, number>();

  constructor(max: number) {
    this.max = Math.max(0, Math.floor(max));
  }

  /** Take a place for `key`: false, and nothing taken, when all of them are. */
  enter(key: string): boolean {
    const now = this.running.get(key) ?? 0;
    if (now >= this.max) return false;
    this.running.set(key, now + 1);
    return true;
  }

  /** Give back a place taken with `enter`. */
  leave(key: string): void {
    const now = this.running.get(key) ?? 0;
    if (now <= 1) this.running.delete(key);
    else this.running.set(key, now - 1);
  }

  count(key: string): number {
    return this.running.get(key) ?? 0;
  }

  get size(): number {
    return this.running.size;
  }
}
