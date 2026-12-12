export interface QueueOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Retries after a 429 before giving up. */
  maxRetries?: number;
  /** Longest single wait in ms; longer waits fail the request instead. */
  maxWaitMs?: number;
  /** Per-key limit covering queued and in-flight requests. */
  maxPending?: number;
}

interface Bucket {
  remaining: number;
  resetAt: number;
}

export class QueueFullError extends Error {}
export class RateLimitedError extends Error {}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Serial request queue per key (one webhook is one key) that follows the platform's rate-limit headers. */
export class RequestQueue {
  private tails = new Map<string, Promise<unknown>>();
  private pending = new Map<string, number>();
  private buckets = new Map<string, Bucket>();
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private maxRetries: number;
  private maxWaitMs: number;
  private maxPending: number;

  constructor(opts: QueueOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.maxRetries = opts.maxRetries ?? 3;
    this.maxWaitMs = opts.maxWaitMs ?? 120_000;
    this.maxPending = opts.maxPending ?? 200;
  }

  pendingCount(key: string): number {
    return this.pending.get(key) ?? 0;
  }

  schedule(key: string, send: () => Promise<Response>): Promise<Response> {
    for (const [bucketKey, bucket] of this.buckets) {
      if (bucket.resetAt <= this.now()) this.buckets.delete(bucketKey);
    }
    const count = this.pending.get(key) ?? 0;
    if (count >= this.maxPending) return Promise.reject(new QueueFullError(`rate limit queue full for ${key}`));
    this.pending.set(key, count + 1);
    const prev = this.tails.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.execute(key, send));
    const settled = run
      .catch(() => undefined)
      .finally(() => {
        const left = (this.pending.get(key) ?? 1) - 1;
        if (left <= 0) {
          this.pending.delete(key);
          if (this.tails.get(key) === settled) this.tails.delete(key);
        } else this.pending.set(key, left);
      });
    this.tails.set(key, settled);
    return run;
  }

  private async waitForBucket(key: string): Promise<void> {
    const b = this.buckets.get(key);
    if (!b) return;
    const wait = b.resetAt - this.now();
    if (b.remaining <= 0 && wait > 0) {
      if (wait > this.maxWaitMs) throw new RateLimitedError(`rate limit wait ${wait}ms exceeds cap`);
      await this.sleep(wait);
    }
  }

  private async execute(key: string, send: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      await this.waitForBucket(key);
      const res = await send();
      const resetAfter = parseSeconds(res.headers.get('x-ratelimit-reset-after'));
      const remaining = parseIntHeader(res.headers.get('x-ratelimit-remaining'));
      if (res.status !== 429) {
        if (remaining !== undefined && resetAfter !== undefined) {
          this.buckets.set(key, { remaining, resetAt: this.now() + resetAfter * 1000 });
        }
        return res;
      }
      // Prefer the bucket reset when present.
      let waitSec = resetAfter ?? parseSeconds(res.headers.get('retry-after'));
      if (waitSec === undefined) {
        const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
        waitSec =
          typeof body?.retry_after === 'number' && Number.isFinite(body.retry_after) && body.retry_after >= 0
            ? body.retry_after
            : 1;
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
      this.buckets.set(key, { remaining: 0, resetAt: this.now() + waitSec * 1000 });
      if (attempt >= this.maxRetries) throw new RateLimitedError(`still rate limited after ${attempt + 1} tries`);
      if (waitSec * 1000 > this.maxWaitMs) throw new RateLimitedError(`rate limit wait ${waitSec}s exceeds cap`);
    }
  }
}

function parseSeconds(v: string | null): number | undefined {
  if (!v?.trim()) return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseIntHeader(v: string | null): number | undefined {
  if (!v?.trim()) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}
