import { describe, expect, it } from 'vitest';
import { QueueFullError, RateLimitedError, RequestQueue } from '../../src/platforms/rate-limit.js';

const res = (status: number, headers: Record<string, string> = {}, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers });
function harness(opts: ConstructorParameters<typeof RequestQueue>[0] = {}) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const q = new RequestQueue({
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    ...opts,
  });
  return { q, sleeps };
}
const edgeRes = (status: number, headers: Record<string, string> = {}, body: BodyInit | null = '{}') =>
  new Response(body, { status, headers });
function edgeHarness(opts: ConstructorParameters<typeof RequestQueue>[0] = {}) {
  let t = 5_000_000;
  const sleeps: number[] = [];
  const q = new RequestQueue({
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    ...opts,
  });
  return { q, sleeps, advance: (ms: number) => (t += ms) };
}

describe('RequestQueue', () => {
  it('waits for reset-after once remaining is 0', async () => {
    const { q, sleeps } = harness();
    await q.schedule('k', async () => res(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '2.5' }));
    await q.schedule('k', async () => res(200, { 'x-ratelimit-remaining': '4', 'x-ratelimit-reset-after': '2' }));
    expect(sleeps).toEqual([2500]);
  });

  it('does not wait while requests remain', async () => {
    const { q, sleeps } = harness();
    for (let i = 4; i > 0; i--)
      await q.schedule('k', async () =>
        res(200, { 'x-ratelimit-remaining': String(i), 'x-ratelimit-reset-after': '10' }),
      );
    expect(sleeps).toEqual([]);
  });

  it('on 429 follows x-ratelimit-reset-after, not the shorter retry-after and body (Fluxer)', async () => {
    const { q, sleeps } = harness();
    const answers = [
      res(429, { 'retry-after': '1', 'x-ratelimit-reset-after': '59.687' }, { retry_after: 0.687 }),
      res(200, { 'x-ratelimit-remaining': '59', 'x-ratelimit-reset-after': '60' }),
    ];
    const r = await q.schedule('k', async () => answers.shift()!);
    expect(r.status).toBe(200);
    expect(sleeps).toEqual([59687]);
  });

  it('falls back to retry-after and then to the body', async () => {
    const a = harness();
    const first = [res(429, { 'retry-after': '3' }), res(200)];
    await a.q.schedule('k', async () => first.shift()!);
    expect(a.sleeps).toEqual([3000]);

    const b = harness();
    const second = [res(429, {}, { retry_after: 1.5 }), res(200)];
    await b.q.schedule('k', async () => second.shift()!);
    expect(b.sleeps).toEqual([1500]);
  });

  it('gives up after maxRetries', async () => {
    const { q } = harness({ maxRetries: 2 });
    let calls = 0;
    await expect(
      q.schedule('k', async () => {
        calls++;
        return res(429, { 'x-ratelimit-reset-after': '1' });
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(3);
  });

  it('refuses waits above the cap', async () => {
    const { q } = harness({ maxWaitMs: 5_000 });
    await expect(q.schedule('k', async () => res(429, { 'x-ratelimit-reset-after': '60' }))).rejects.toBeInstanceOf(
      RateLimitedError,
    );
  });

  it('runs one key serially and keys independently', async () => {
    const { q } = harness();
    const order: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end ${name}`);
      return res(200);
    };
    await Promise.all([
      q.schedule('a', slow('a1', 20)),
      q.schedule('a', slow('a2', 1)),
      q.schedule('b', slow('b1', 1)),
    ]);
    expect(order.indexOf('end a1')).toBeLessThan(order.indexOf('start a2'));
    expect(order.indexOf('start b1')).toBeLessThan(order.indexOf('end a1'));
  });

  it('rejects when too many requests are queued, and keeps working after errors', async () => {
    const { q } = harness({ maxPending: 2 });
    const gate = new Promise<void>((r) => setTimeout(r, 20));
    const p1 = q.schedule('k', async () => {
      await gate;
      return res(200);
    });
    const p2 = q.schedule('k', async () => res(200));
    await expect(q.schedule('k', async () => res(200))).rejects.toBeInstanceOf(QueueFullError);
    await Promise.all([p1, p2]);
    expect(q.pendingCount('k')).toBe(0);
    await expect(
      q.schedule('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await q.schedule('k', async () => res(200))).status).toBe(200);
  });
});

describe('RequestQueue: missing or broken headers on success', () => {
  it('never waits when a 200 carries no rate limit headers', async () => {
    const { q, sleeps } = edgeHarness();
    for (let i = 0; i < 5; i++) await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([]);
  });
  it('needs both headers to learn a bucket', async () => {
    const { q, sleeps } = edgeHarness();
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '0' }));
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-reset-after': '30' }));
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([]);
  });
  it('ignores unparsable, negative and infinite values', async () => {
    const { q, sleeps } = edgeHarness();
    for (const [remaining, reset] of [
      ['abc', '5'],
      ['0', 'abc'],
      ['0', '-5'],
      ['0', 'Infinity'],
      ['0', 'NaN'],
      ['', ''],
    ]) {
      await q.schedule('k', async () =>
        edgeRes(200, { 'x-ratelimit-remaining': remaining!, 'x-ratelimit-reset-after': reset! }),
      );
    }
    expect(sleeps).toEqual([]);
  });
  it('does not wait when remaining is 0 but reset-after is 0', async () => {
    const { q, sleeps } = edgeHarness();
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0' }));
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([]);
  });
  it('treats a negative remaining like exhausted', async () => {
    const { q, sleeps } = edgeHarness();
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '-1', 'x-ratelimit-reset-after': '2' }));
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([2000]);
  });
  it('learns buckets from error answers other than 429 as well', async () => {
    const { q, sleeps } = edgeHarness();
    await q.schedule('k', async () => edgeRes(500, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '1' }));
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([1000]);
  });
  it('does not wait once the reset time has already passed', async () => {
    const { q, sleeps, advance } = edgeHarness();
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '2' }));
    advance(2500);
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([]);
  });
});

describe('RequestQueue: 429 without usable headers', () => {
  it('waits one second when nothing usable is given and the body is not JSON', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [edgeRes(429, {}, 'upstream says no'), edgeRes(200)];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps).toEqual([1000]);
  });
  it('waits one second when the headers are garbage and the body has no retry_after', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [
      edgeRes(429, { 'x-ratelimit-reset-after': 'abc', 'retry-after': '-3' }, '{"message":"slow down"}'),
      edgeRes(200),
    ];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps).toEqual([1000]);
  });
  it('ignores a retry_after in the body that is not a number', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [edgeRes(429, {}, '{"retry_after":"2"}'), edgeRes(200)];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps).toEqual([1000]);
  });
  it('uses retry-after when reset-after is broken', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [edgeRes(429, { 'x-ratelimit-reset-after': 'oops', 'retry-after': '4' }), edgeRes(200)];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps).toEqual([4000]);
  });
  it('does not treat an HTTP date in retry-after as seconds', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [edgeRes(429, { 'retry-after': 'Wed, 09 Dec 2026 21:00:00 GMT' }), edgeRes(200)];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps).toEqual([1000]);
  });
  it('gives up with a RateLimitedError after maxRetries even without any headers', async () => {
    const { q, sleeps } = edgeHarness({ maxRetries: 1 });
    let calls = 0;
    await expect(
      q.schedule('k', async () => {
        calls++;
        return edgeRes(429);
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  });
});

describe('RequestQueue: caps, isolation and ordering', () => {
  it('rejects the next request without sending when a known bucket needs more than the cap', async () => {
    const { q } = edgeHarness({ maxWaitMs: 5_000 });
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '60' }));
    let sent = 0;
    await expect(
      q.schedule('k', async () => {
        sent++;
        return edgeRes(200);
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(sent).toBe(0);
    expect(q.pendingCount('k')).toBe(0);
  });
  it('waits exactly the cap and not more', async () => {
    const { q, sleeps } = edgeHarness({ maxWaitMs: 5_000 });
    await q.schedule('k', async () => edgeRes(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '5' }));
    await q.schedule('k', async () => edgeRes(200));
    expect(sleeps).toEqual([5000]);
  });
  it('keeps buckets per key', async () => {
    const { q, sleeps } = edgeHarness();
    await q.schedule('a', async () => edgeRes(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '3' }));
    await q.schedule('b', async () => edgeRes(200));
    expect(sleeps).toEqual([]);
    await q.schedule('a', async () => edgeRes(200));
    expect(sleeps).toEqual([3000]);
  });
  it('runs a burst on one key strictly in submission order', async () => {
    const { q } = edgeHarness();
    const order: number[] = [];
    const jobs = Array.from({ length: 30 }, (_, i) =>
      q.schedule('k', async () => {
        await new Promise((r) => setTimeout(r, (30 - i) % 3));
        order.push(i);
        return edgeRes(200);
      }),
    );
    await Promise.all(jobs);
    expect(order).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(q.pendingCount('k')).toBe(0);
  });
  it('does not count rejected-for-full requests as pending and recovers after the queue drains', async () => {
    const { q } = edgeHarness({ maxPending: 1 });
    const first = q.schedule('k', async () => {
      await new Promise((r) => setTimeout(r, 5));
      return edgeRes(200);
    });
    await expect(q.schedule('k', async () => edgeRes(200))).rejects.toBeInstanceOf(QueueFullError);
    expect(q.pendingCount('k')).toBe(1);
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(q.pendingCount('k')).toBe(0);
    expect((await q.schedule('k', async () => edgeRes(200))).status).toBe(200);
  });
  it('a failure in the middle of a burst does not block or reorder the rest', async () => {
    const { q } = edgeHarness();
    const out = await Promise.allSettled([
      q.schedule('k', async () => edgeRes(200)),
      q.schedule('k', async () => {
        throw new Error('network down');
      }),
      q.schedule('k', async () => edgeRes(201)),
    ]);
    expect(out.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect((out[2] as PromiseFulfilledResult<Response>).value.status).toBe(201);
  });
  it('a 429 on one request delays the queued request behind it', async () => {
    const { q, sleeps } = edgeHarness();
    const answers = [
      edgeRes(429, { 'x-ratelimit-reset-after': '2' }),
      edgeRes(200, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset-after': '5' }),
      edgeRes(200),
    ];
    const a = q.schedule('k', async () => answers.shift()!);
    const b = q.schedule('k', async () => answers.shift()!);
    await Promise.all([a, b]);
    expect(sleeps).toEqual([2000]);
  });
});

describe('regressions', () => {
  it('BUG-14 an empty rate limit header on a 429 is not read as "wait 0 seconds"', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const q = new RequestQueue({
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    const answers = [
      new Response('', { status: 429, headers: { 'x-ratelimit-reset-after': '' } }),
      new Response('{}', { status: 200 }),
    ];
    await q.schedule('k', async () => answers.shift()!);
    expect(sleeps.length).toBe(1);
  });
});
