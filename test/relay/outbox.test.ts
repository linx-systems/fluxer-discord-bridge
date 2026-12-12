import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { sourceHash } from '../../src/content/message-content.js';
import { WebhookError } from '../../src/errors.js';
import { QueueFullError } from '../../src/platforms/rate-limit.js';
import { Bridge } from '../../src/relay/bridge.js';
import { renderedHash } from '../../src/relay/outbox.js';
import { Store } from '../../src/store/store.js';
import { bulkDelete, edit, file, gate, remove, tick } from '../helpers/events.js';
import { FakeAdapter, fluxerMsg, msg, setup } from '../helpers/fakes.js';

const clock = () => {
  let time = Date.now();
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
};

describe('durable outbox', () => {
  it('resumes when the request queue was full', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg();
    fluxer.failNext.push(new QueueFullError());
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    expect(store.outboxSource(1, 'discord', source.id)?.marker).toBeUndefined();
    time.advance(5_000);
    await bridge.drainOutbox();
    expect(fluxer.sent).toHaveLength(1);
    expect(store.outboxDirections()).toEqual([]);
  });

  it.each([true, false])('reconciles an ambiguous POST (found: %s)', async (found) => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg();
    const timestamp = new Date(time.now()).toISOString();
    fluxer.failNext.push(new Error('timeout'));
    fluxer.messages.list = vi.fn(async () =>
      found
        ? [
            {
              id: 'existing',
              timestamp,
              content: 'hello ',
              webhook_id: 'fwh',
              attachments: [],
            },
          ]
        : [],
    );
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    expect(store.outboxSource(1, 'discord', source.id)?.marker).toBeDefined();
    time.advance(29_999);
    await bridge.drainOutbox();
    expect(fluxer.messages.list).not.toHaveBeenCalled();
    time.advance(1);
    await bridge.drainOutbox();
    expect(fluxer.sent).toHaveLength(found ? 0 : 1);
    expect(store.parts(1, 'discord', source.id)[0]?.id).toBe(found ? 'existing' : 'fluxer-out-1');
    expect(store.outboxDirections()).toEqual([]);
  });

  it('resumes a multipart message at the missing part without downloading uploaded files', async () => {
    const time = clock();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('png'));
    const { bridge, discord, fluxer, store } = setup({ fetchImpl }, true, time.now);
    fluxer.limits.maxContent = 20;
    const source = msg({ content: 'a'.repeat(20) + 'b'.repeat(20) + 'c'.repeat(11), attachments: [file('a')] });
    fluxer.onExecute = (_, params) => {
      if (params.content === 'b'.repeat(20)) throw new WebhookError(503);
    };
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    expect(fluxer.sent.map((part) => part.content)).toEqual(['a'.repeat(20)]);
    fluxer.onExecute = undefined;
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(fluxer.sent.map((part) => part.content)).toEqual(['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(11)]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.parts(1, 'discord', source.id)[0]?.uploads).toHaveLength(1);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('patches a sent part and resumes with the changed source after partial delivery', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(25) });
    let requests = 0;
    fluxer.onExecute = () => {
      if (++requests === 2) throw new WebhookError(503);
    };
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    const update = { ...source, content: 'b'.repeat(15) };
    discord.sources.set(source.id, update);
    await bridge.handleEvent(edit(update));
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(fluxer.edits.map(({ params }) => params.content)).toEqual(['b'.repeat(10)]);
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['a'.repeat(10), 'bbbbb']);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('reconciles an interrupted edit before a create with matching content can send', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg();
    fluxer.limits.maxContent = 10;
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    fluxer.failNext.push(new Error('timeout'));
    const update = { ...source, content: 'a'.repeat(15) };
    discord.sources.set(source.id, update);
    await bridge.handleEvent(edit(update));
    const later = msg({ content: 'aaaaa' });
    discord.sources.set(later.id, later);
    await bridge.handleMessage(later);
    expect(fluxer.sent).toHaveLength(1);
    expect(store.outboxSource(1, 'discord', later.id)?.marker).toBeUndefined();
    fluxer.messages.list = async () => [
      {
        id: 'existing-edit-part',
        timestamp: new Date(time.now()).toISOString(),
        content: 'aaaaa',
        webhook_id: 'fwh',
        attachments: [],
      },
    ];
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(fluxer.sent).toHaveLength(2);
    expect(store.parts(1, 'discord', source.id).map(({ id }) => id)).toEqual(['fluxer-out-1', 'existing-edit-part']);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('uses the saved split when part one used an attachment link fallback', async () => {
    const time = clock();
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('png'));
    const { bridge, discord, fluxer } = setup({ fetchImpl }, true, time.now);
    const source = msg({ content: 'a'.repeat(70), attachments: [file('image')] });
    fluxer.limits.maxContent = 30;
    discord.sources.set(source.id, source);
    await bridge.handleMessage(source);
    const expected = fluxer.sent.map(({ content }) => content);
    fluxer.sent.length = 0;
    fluxer.limits.maxFiles = 0;
    let calls = 0;
    fluxer.onExecute = () => {
      if (++calls === 2) throw new WebhookError(503);
    };
    const fallback = { ...source, id: 'fallback' };
    discord.sources.set(fallback.id, fallback);
    await bridge.handleMessage(fallback);
    fluxer.onExecute = undefined;
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(expected).toHaveLength(3);
    expect(fluxer.sent.map(({ content }) => content).join('')).toContain('image.png');
    expect(fluxer.sent.filter(({ content }) => content === 'a'.repeat(30))).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('drops a permanent failure and refuses to resend when target history is forbidden', async () => {
    const time = clock();
    const { bridge, fluxer, state, store } = setup({}, true, time.now);
    fluxer.failNext.push(new WebhookError(403), new Error('timeout'));
    await bridge.handleMessage(msg({ content: 'private text' }));
    expect(store.outboxDirections()).toEqual([]);
    await bridge.handleMessage(msg({ content: 'private text' }));
    time.advance(30_000);
    fluxer.messages.list = async () => {
      throw new WebhookError(403);
    };
    await bridge.drainOutbox();
    expect(fluxer.sent).toEqual([]);
    expect(store.outboxDirections()).toEqual([]);
    expect(state.logs).toHaveLength(2);
    expect(
      state.logs.every(
        (line) => line.includes('HTTP 403') && !line.includes('private text') && !line.includes('Alice'),
      ),
    ).toBe(true);
  });

  it.each([
    [20, 503],
    [60, 503],
    [60, 500],
  ])('keeps six creates in order after a %i-minute HTTP %i outage', async (minutes, status) => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    fluxer.onExecute = () => {
      throw new WebhookError(status);
    };
    const sources = Array.from({ length: 6 }, (_, index) => msg({ content: String(index) }));
    for (const source of sources) {
      discord.sources.set(source.id, source);
      await bridge.handleMessage(source);
      time.advance(30_000);
      await bridge.drainOutbox();
    }
    for (let seconds = 180; seconds < minutes * 60; seconds += 5) {
      time.advance(5_000);
      await bridge.drainOutbox();
    }
    const failures = store.outboxSource(1, 'discord', sources[0]!.id)?.poisonFailures;
    if (status === 500) expect(failures).toBeGreaterThanOrEqual(10);
    else expect(failures).toBe(0);
    expect(fluxer.sent).toEqual([]);
    fluxer.onExecute = undefined;
    time.advance(30_000);
    await bridge.drainOutbox();
    time.advance(300_000);
    await bridge.drainOutbox();
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['0', '1', '2', '3', '4', '5']);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('keeps creates with ten confirmed failures until two hours old, then delivers the healthy backlog in order', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store, state } = setup({}, true, time.now);
    const sources = ['private 500', 'private network', 'first', 'second'].map((content) => msg({ content }));
    const first = sources[0]!;
    fluxer.onExecute = (_, params) => {
      if (params.content === first.content) throw new WebhookError(500);
      if (params.content === 'private network') throw new Error('private data from request');
    };
    for (const source of sources) {
      discord.sources.set(source.id, source);
      await bridge.handleMessage(source);
    }
    const age = 2 * 3600_000;
    const start = time.now();
    for (let i = 0; i < 10; i++) {
      time.advance(300_000);
      await bridge.drainOutbox();
    }
    expect(store.outboxSource(1, 'discord', first.id)?.poisonFailures).toBe(10);
    time.advance(start + age - time.now() - 1);
    await bridge.drainOutbox();
    expect(state.logs).toEqual([]);
    expect(fluxer.sent).toEqual([]);
    for (let i = 0; i <= 10; i++) {
      time.advance(300_000);
      await bridge.drainOutbox();
    }
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['first', 'second']);
    expect(state.logs).toHaveLength(2);
    expect(state.logs.every((line) => line.includes('failure limit') && !line.includes('private'))).toBe(true);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('keeps source 500s on an edit until two hours old', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store, state } = setup({}, true, time.now);
    const source = msg();
    await bridge.handleMessage(source);
    discord.messages.get = vi.fn(async () => {
      throw new WebhookError(500);
    });
    fluxer.onEdit = () => {
      throw new WebhookError(502);
    };
    await bridge.handleEvent(edit({ ...source, content: 'revised' }));
    for (let i = 0; i < 10; i++) {
      time.advance(300_000);
      await bridge.drainOutbox();
    }
    expect(store.outboxSource(1, 'discord', source.id)?.poisonFailures).toBe(10);
    expect(state.logs).toEqual([]);
    time.advance(2 * 3600_000 - 10 * 300_000);
    await bridge.drainOutbox();
    expect(store.outboxDirections()).toEqual([]);
    expect(state.logs).toEqual([expect.stringContaining('failure limit')]);
  });

  it.each([false, true])(
    'keeps a long-backoff marker until retry or cancellation (cancelled: %s)',
    async (cancelled) => {
      const time = clock();
      const { bridge, discord, fluxer, store } = setup({}, true, time.now);
      const source = msg();
      discord.sources.set(source.id, source);
      fluxer.failNext.push(new WebhookError(503), new WebhookError(503), new WebhookError(503), new Error('timeout'));
      const history = vi.fn(async () => [] as Awaited<ReturnType<typeof fluxer.messages.list>>);
      fluxer.messages.list = history;
      await bridge.handleMessage(source);
      for (const delay of [30_000, 30_000, 60_000]) {
        time.advance(delay);
        await bridge.drainOutbox();
      }
      const marker = store.outboxSource(1, 'discord', source.id)?.marker;
      expect(marker?.time).toBe(time.now());
      if (cancelled) await bridge.handleEvent(remove(source));
      const retryDelay = cancelled ? 30_000 : 300_000;
      time.advance(retryDelay - 1);
      await bridge.drainOutbox();
      expect(history).toHaveBeenCalledTimes(3);
      expect(store.outboxSource(1, 'discord', source.id)?.marker).toEqual(marker);
      history.mockResolvedValueOnce([
        {
          id: 'late-copy',
          timestamp: new Date(time.now()).toISOString(),
          content: 'hello',
          webhook_id: 'fwh',
          attachments: [],
        },
      ]);
      time.advance(1);
      await bridge.drainOutbox();
      expect(history).toHaveBeenCalledTimes(4);
      expect(fluxer.sent).toEqual([]);
      expect(fluxer.removed).toEqual(cancelled ? ['late-copy'] : []);
      expect(store.parts(1, 'discord', source.id).map(({ id }) => id)).toEqual(cancelled ? [] : ['late-copy']);
      expect(store.outboxDirections()).toEqual([]);
    },
  );

  it('keeps a new revision and updates existing parts when the previous POST fails permanently', async () => {
    const { bridge, discord, fluxer, store, state } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(25) });
    const blocked = gate();
    const execute = fluxer.webhooks.execute;
    let requests = 0;
    fluxer.webhooks.execute = async (webhook, params, active, beforePost) => {
      if (++requests !== 2) return execute(webhook, params, active, beforePost);
      beforePost?.();
      await blocked.promise;
      throw new WebhookError(403);
    };
    const sending = bridge.handleMessage(source);
    await tick();
    expect(store.outboxSource(1, 'discord', source.id)?.marker?.part).toBe(1);
    const latest = { ...source, content: 'b'.repeat(15) };
    discord.sources.set(latest.id, latest);
    const editing = bridge.handleEvent(edit(latest));
    blocked.release();
    await Promise.all([sending, editing]);
    expect(fluxer.edits.map(({ id, params }) => [id, params.content])).toEqual([['fluxer-out-1', 'b'.repeat(10)]]);
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['a'.repeat(10), 'bbbbb']);
    expect(store.parts(1, 'discord', source.id).map(({ id }) => id)).toEqual(['fluxer-out-1', 'fluxer-out-2']);
    expect(store.outboxDirections()).toEqual([]);
    expect(state.logs).toEqual([]);
  });

  it('restarts the failure limit for an edited revision', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store, state } = setup({}, true, time.now);
    const source = msg({ content: 'broken' });
    discord.sources.set(source.id, source);
    fluxer.onExecute = (_, params) => {
      if (params.content === source.content) throw new WebhookError(500);
    };
    await bridge.handleMessage(source);
    for (let i = 0; i < 9; i++) {
      time.advance(300_000);
      await bridge.drainOutbox();
    }
    expect(store.outboxSource(1, 'discord', source.id)?.poisonFailures).toBe(9);
    time.advance(2 * 3600_000);
    const fixed = { ...source, content: 'fixed' };
    discord.sources.set(fixed.id, fixed);
    await bridge.handleEvent(edit(fixed));
    await bridge.drainOutbox();
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['fixed']);
    expect(state.logs).toEqual([]);
    expect(store.outboxDirections()).toEqual([]);
  });

  it.each([429, 502, 504])('does not count HTTP %i toward the failure limit', async (status) => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg();
    discord.sources.set(source.id, source);
    fluxer.onExecute = () => {
      throw new WebhookError(status);
    };
    await bridge.handleMessage(source);
    for (let i = 0; i < 10; i++) {
      time.advance(30_000);
      await bridge.drainOutbox();
      time.advance(300_000);
      await bridge.drainOutbox();
    }
    expect(store.outboxSource(1, 'discord', source.id)).toMatchObject({
      attempts: expect.any(Number),
      poisonFailures: 0,
    });
    expect(store.outboxSource(1, 'discord', source.id)!.attempts).toBeGreaterThanOrEqual(10);
  });

  it('only charges a failed POST after a successful history lookup confirms no copy', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg();
    discord.sources.set(source.id, source);
    fluxer.failNext.push(new WebhookError(500));
    fluxer.messages.list = async () => {
      throw new WebhookError(502);
    };
    await bridge.handleMessage(source);
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(store.outboxSource(1, 'discord', source.id)).toMatchObject({ attempts: 1, poisonFailures: 0 });
    fluxer.messages.list = async () => [];
    time.advance(5_000);
    await bridge.drainOutbox();
    expect(fluxer.sent).toHaveLength(1);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('refetches on retry and drops a source deleted without a gateway event', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    discord.messages.get = async () => {
      throw new WebhookError(404, 10008);
    };
    const get = vi.spyOn(discord.messages, 'get');
    fluxer.failNext.push(new QueueFullError());
    const source = msg();
    await bridge.handleMessage(source);
    expect(get).not.toHaveBeenCalled();
    time.advance(5_000);
    await bridge.drainOutbox();
    expect(get).toHaveBeenCalledWith('discord', 'D1', source.id, 'DG');
    expect(fluxer.sent).toEqual([]);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('refetches an unattempted create when the cached event is at least 30 seconds old', async () => {
    const time = clock();
    const { bridge, discord, fluxer } = setup({ deferOutbox: true }, true, time.now);
    const source = msg({ content: 'old' });
    await bridge.handleMessage(source);
    discord.sources.set(source.id, { ...source, content: 'current' });
    time.advance(30_000);
    await bridge.startOutbox();
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['current']);
  });

  it('refetches a create admitted behind other work even if its event is fresh', async () => {
    const time = clock();
    const { bridge, discord, fluxer } = setup({ deferOutbox: true }, true, time.now);
    const head = msg({ content: 'first' });
    const tail = msg({ content: 'stale' });
    const get = vi.spyOn(discord.messages, 'get');
    await bridge.handleMessage(head);
    await bridge.handleMessage(tail);
    discord.sources.set(tail.id, { ...tail, content: 'current' });
    await bridge.startOutbox();
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['first', 'current']);
    expect(get.mock.calls.map(([, , id]) => id)).toEqual([tail.id]);
  });

  it.each(['forbidden', 'inconclusive', 'expired'])(
    'never adopts a candidate for an abandoned send (%s)',
    async (reason) => {
      const time = clock();
      const { bridge, discord, fluxer, store } = setup({}, true, time.now);
      const [first, later] = [msg({ content: 'same' }), msg({ content: 'same' })];
      for (const source of [first, later]) discord.sources.set(source.id, source);
      const timestamp = new Date(time.now()).toISOString();
      const candidate = { id: 'abandoned-copy', timestamp, content: 'same', webhook_id: 'fwh', attachments: [] };
      fluxer.failNext.push(new Error('timeout'), new Error('timeout'));
      await bridge.handleMessage(first);
      const job = store.outboxSource(1, 'discord', first.id)!;
      const marker = job.marker!;
      fluxer.messages.list = async () => {
        if (reason === 'forbidden') throw new WebhookError(403);
        return [candidate, { ...candidate, id: 'another-copy' }];
      };
      time.advance(reason === 'expired' ? 24 * 3600_000 : 30_000);
      await bridge.drainOutbox();
      expect(store.outboxSource(1, 'discord', first.id)).toBeUndefined();
      expect(store.matchesOutboxTombstone(job, marker, Date.parse(timestamp), 300_000)).toBe(true);
      // After an expiry, simulate a delayed accepted copy with a timestamp that still overlaps the later POST.
      const overlapping = { ...candidate, timestamp: new Date(time.now()).toISOString() };
      fluxer.messages.list = async () => [overlapping];
      await bridge.handleMessage(later);
      time.advance(30_000);
      await bridge.drainOutbox();
      expect(store.parts(1, 'discord', later.id)).toEqual([]);
      expect(fluxer.sent).toEqual([]);
      expect(store.outboxDirections()).toEqual([]);
      time.advance(24 * 3600_000 + 1);
      store.prune();
      expect(store.matchesOutboxTombstone(job, marker, Date.parse(timestamp), 300_000)).toBe(false);
    },
  );

  it.each([true, false])(
    'keeps delete intent for all parts after settings change (deletes at event: %s)',
    async (deletes) => {
      const time = clock();
      const { bridge, fluxer, store } = setup({}, true, time.now);
      const source = msg({ content: 'abcdefghijklmno' });
      fluxer.limits.maxContent = 10;
      store.updateSettings(1, { deletes });
      let requests = 0;
      fluxer.onExecute = () => {
        if (++requests === 2) throw new Error('timeout');
      };
      await bridge.handleMessage(source);
      await bridge.handleEvent(remove(source));
      store.updateSettings(1, { enabled: false, deletes: !deletes });
      await bridge.handleEvent(remove(source)); // Duplicate events cannot rewrite the original decision.
      fluxer.messages.list = async () => [
        {
          id: 'accepted-part',
          timestamp: new Date(time.now()).toISOString(),
          content: 'klmno',
          webhook_id: 'fwh',
          attachments: [],
        },
      ];
      time.advance(30_000);
      await bridge.drainOutbox();
      expect(fluxer.removed).toEqual(deletes ? ['fluxer-out-1', 'accepted-part'] : []);
      expect(store.parts(1, 'discord', source.id)).toHaveLength(deletes ? 0 : 2);
    },
  );

  it('reconciles a newer create before an older edit can retry with the same text', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    fluxer.limits.maxContent = 10;
    const source = msg();
    await bridge.handleMessage(source);
    const update = { ...source, content: 'a'.repeat(15) };
    discord.sources.set(source.id, update);
    fluxer.onEdit = () => {
      throw new WebhookError(503);
    };
    await bridge.handleEvent(edit(update));
    const later = msg({ content: 'aaaaa' });
    discord.sources.set(later.id, later);
    fluxer.failNext.push(new Error('timeout'));
    await bridge.handleMessage(later);
    fluxer.onEdit = undefined;
    fluxer.messages.list = async () => [
      {
        id: 'later-copy',
        timestamp: new Date(time.now()).toISOString(),
        content: 'aaaaa',
        webhook_id: 'fwh',
        attachments: [],
      },
    ];
    time.advance(5_000);
    await bridge.drainOutbox();
    expect(fluxer.edits).toEqual([]);
    time.advance(25_000);
    await bridge.drainOutbox();
    expect(store.parts(1, 'discord', later.id).map(({ id }) => id)).toEqual(['later-copy']);
    expect(store.parts(1, 'discord', source.id).map(({ id }) => id)).toEqual(['fluxer-out-1', 'fluxer-out-2']);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('fixes a different mention split on resume even with edits disabled', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    store.updateSettings(1, { edits: false });
    fluxer.limits.maxContent = 12;
    const source = msg({ content: '<@1> abcdefghijklmnopqrstuvwx', mentions: [{ id: '1', name: 'Al' }] });
    const updated = { ...source, mentions: [{ id: '1', name: 'Alexandria' }] };
    discord.sources.set(source.id, updated);
    let executes = 0;
    fluxer.onExecute = () => {
      if (++executes === 2) throw new WebhookError(503);
    };
    await bridge.handleMessage(source);
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(fluxer.edits.map(({ params }) => params.content)).toEqual(['@Alexandria']);
    expect(fluxer.sent.slice(1).map(({ content }) => content)).toEqual(['abcdefghijkl', 'mnopqrstuvwx']);
    expect(store.outboxDirections()).toEqual([]);
  });

  it('applies edits to pending creates and cancels source deletions even when delete mirroring is off', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({ deferOutbox: true }, true, time.now);
    store.updateSettings(1, { edits: false, deletes: false });
    const [single, bulk, revised] = [msg(), msg(), msg()];
    for (const source of [single, bulk, revised]) await bridge.handleMessage(source);
    await bridge.handleEvent(remove(single));
    await bulkDelete(bridge, 'discord', 'D1', [bulk.id]);
    const latest = { ...revised, content: 'latest' };
    discord.sources.set(revised.id, latest);
    await bridge.handleEvent(edit(latest));
    await bridge.startOutbox();
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['latest']);
  });

  it.each([
    'delete',
    'delete disabled',
    'pause',
    'source 403',
    'source 404 without code',
    'source unknown channel',
    'source invalid',
    'source 10008',
    'source string 10008',
    'source UNKNOWN_MESSAGE',
    'source 404 with deletes off',
    'edits off',
  ])('handles an accepted copy when delivery stops (%s)', async (reason) => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg({ content: 'hello world' });
    const editing = reason === 'edits off';
    if (editing) {
      fluxer.limits.maxContent = 10;
      await bridge.handleMessage({ ...source, content: 'hello' });
    }
    fluxer.failNext.push(new Error('timeout'));
    if (editing) {
      await bridge.handleEvent(edit({ ...source, content: 'a'.repeat(15) }));
      store.updateSettings(1, { edits: false });
    } else {
      await bridge.handleMessage(source);
    }
    if (reason.includes('deletes off') || reason === 'delete disabled') store.updateSettings(1, { deletes: false });
    if (reason.startsWith('delete')) await bridge.handleEvent(remove(source));
    if (reason === 'pause') store.updateSettings(1, { enabled: false });
    const code: Record<string, number | string> = {
      'source unknown channel': 10003,
      'source 10008': 10008,
      'source string 10008': '10008',
      'source UNKNOWN_MESSAGE': 'UNKNOWN_MESSAGE',
      'source 404 with deletes off': 'UNKNOWN_MESSAGE',
    };
    if (reason.startsWith('source ')) {
      discord.messages.get = async () => {
        if (reason === 'source invalid') return undefined;
        throw new WebhookError(reason === 'source 403' ? 403 : 404, code[reason]);
      };
    }
    fluxer.messages.list = async () => [
      {
        id: 'accepted',
        timestamp: new Date(time.now()).toISOString(),
        content: editing ? 'aaaaa' : 'hello world',
        webhook_id: 'fwh',
        attachments: [],
      },
    ];
    time.advance(30_000);
    await bridge.drainOutbox();
    const retire =
      reason === 'delete' || ['source 10008', 'source string 10008', 'source UNKNOWN_MESSAGE'].includes(reason);
    expect(fluxer.removed).toEqual(retire ? ['accepted'] : []);
    expect(store.parts(1, 'discord', source.id).some(({ id }) => id === 'accepted')).toBe(!retire);
    expect(store.outboxDirections()).toEqual([]);
  });

  it.each(['pause', 'delete', 'delete disabled'])(
    'honors delete intent when an active POST returns late (%s)',
    async (reason) => {
      const { bridge, fluxer, store } = setup();
      const blocked = gate();
      const execute = fluxer.webhooks.execute;
      fluxer.webhooks.execute = async (...args) => {
        const result = await execute(...args);
        await blocked.promise;
        return result;
      };
      const source = msg();
      const sending = bridge.handleMessage(source);
      await tick();
      if (reason === 'delete disabled') store.updateSettings(1, { deletes: false });
      if (reason === 'pause') store.updateSettings(1, { enabled: false });
      const deletion = reason === 'pause' ? undefined : bridge.handleEvent(remove(source));
      if (reason !== 'pause') store.updateSettings(1, { deletes: reason === 'delete disabled' });
      blocked.release();
      await Promise.all([sending, deletion]);
      expect(fluxer.removed).toEqual(reason === 'delete' ? ['fluxer-out-1'] : []);
      expect(store.parts(1, 'discord', source.id)).toHaveLength(reason === 'delete' ? 0 : 1);
    },
  );

  it('adopts a sanitized copy from the next history page despite four minutes of clock skew', async () => {
    const time = clock();
    const { bridge, discord, fluxer, store } = setup({}, true, time.now);
    const source = msg({ content: 'a\u202eb\fc\nd\te' });
    discord.sources.set(source.id, source);
    const timestamp = new Date(time.now() - 240_000).toISOString();
    fluxer.failNext.push(new Error('timeout'));
    fluxer.messages.list = vi.fn(async (_channel, before) =>
      before
        ? [
            {
              id: 'accepted',
              timestamp,
              content: 'abc\nd\te',
              webhook_id: 'fwh',
              attachments: [],
            },
          ]
        : Array.from({ length: 100 }, (_, i) => ({
            id: String(i),
            timestamp,
            content: '',
            webhook_id: 'other',
            attachments: [],
          })),
    );
    await bridge.handleMessage(source);
    time.advance(30_000);
    await bridge.drainOutbox();
    expect(fluxer.messages.list).toHaveBeenCalledTimes(2);
    expect(fluxer.sent).toEqual([]);
    expect(store.parts(1, 'discord', source.id)[0]?.id).toBe('accepted');
  });

  it('discards unsent work on pause and unlink', async () => {
    const { bridge, fluxer, store } = setup({ deferOutbox: true });
    const [paused, unlinked] = [msg(), msg()];
    await bridge.handleMessage(paused);
    store.updateSettings(1, { enabled: false });
    store.updateSettings(1, { enabled: true });
    expect(store.outboxSource(1, 'discord', paused.id)).toBeUndefined();
    await bridge.handleMessage(unlinked);
    store.deleteLink(1);
    await bridge.startOutbox();
    expect(store.outboxDirections()).toEqual([]);
    expect(fluxer.sent).toEqual([]);
  });

  it('stops without starting the next parts and tolerates a late HTTP result after close', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const blocked = gate();
    const execute = fluxer.webhooks.execute;
    fluxer.webhooks.execute = async (...args) => {
      const result = await execute(...args);
      await blocked.promise;
      return result;
    };
    const sending = bridge.handleMessage(msg({ content: 'a'.repeat(25) }));
    await tick();
    const stopping = bridge.stopOutbox();
    store.close();
    blocked.release();
    await Promise.all([stopping, sending]);
    expect(fluxer.sent).toHaveLength(1);
  });

  it('migrates an old database and reloads pending creates and edits in both directions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-outbox-'));
    const path = join(dir, 'bridge.sqlite');
    const discord = new FakeAdapter('discord', false);
    const fluxer = new FakeAdapter('fluxer', true);
    const opts = {
      bridgeOtherBots: false,
      allowedAttachmentHosts: [],
      commandPrefix: '!',
      textCommandPlatforms: [],
      isAdmin: async () => false,
    };
    const time = clock();
    let store = new Store(path, time.now);
    try {
      const link = store.createLink({
        discord: { channelId: 'D1', webhook: { id: 'dwh', token: 't' } },
        fluxer: { channelId: 'F1', webhook: { id: 'fwh', token: 't' } },
      });
      const edited = msg({ content: 'original' });
      await new Bridge(store, { discord, fluxer }, opts).handleMessage(edited);
      store.close();
      const legacy = new DatabaseSync(path);
      legacy.exec('DROP TABLE outbox');
      legacy.close();
      store = new Store(path, time.now);
      const old = store.parts(link.id, 'discord', edited.id)[0]!;
      const bridge = new Bridge(store, { discord, fluxer }, { ...opts, deferOutbox: true });
      const sources = [msg({ content: 'private text A' }), fluxerMsg({ content: 'private text B' })];
      const update = { ...edited, content: 'private text C' };
      discord.sources.set(update.id, update);
      for (const source of sources) {
        (source.platform === 'discord' ? discord : fluxer).sources.set(source.id, source);
        await bridge.handleMessage(source);
      }
      await bridge.handleEvent(edit(update));
      const interrupted = msg({ content: 'private text D' });
      discord.sources.set(interrupted.id, interrupted);
      await bridge.handleMessage(interrupted);
      const pending = store.outboxSource(link.id, 'discord', interrupted.id)!;
      store.setSendMarker(pending.id, {
        part: 0,
        webhookId: 'fwh',
        time: time.now(),
        contentHash: renderedHash(interrupted.content),
        sourceHash: sourceHash(interrupted),
        uploadKeys: [],
        quoted: false,
        replacement: false,
      });
      fluxer.messages.list = async () => [
        {
          id: 'existing-after-restart',
          timestamp: new Date(pending.createdAt).toISOString(),
          content: interrupted.content,
          attachments: [],
          webhook_id: 'fwh',
        },
      ];
      store.close();
      time.advance(30_000);
      const inspection = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = inspection.prepare('SELECT * FROM outbox').all();
        expect(rows).toHaveLength(4);
        expect(JSON.stringify(rows)).not.toMatch(/private text|Alice/);
      } finally {
        inspection.close();
      }
      store = new Store(path, time.now);
      expect(store.parts(link.id, 'discord', edited.id)[0]).toEqual(old);
      await new Bridge(store, { discord, fluxer }, opts).startOutbox();
      expect(fluxer.sent.map(({ content }) => content)).toEqual(['original', 'private text A']);
      expect(discord.sent.map(({ content }) => content)).toEqual(['private text B']);
      expect(fluxer.edits.map(({ params }) => params.content)).toEqual(['private text C']);
      expect(store.parts(link.id, 'discord', interrupted.id)[0]?.id).toBe('existing-after-restart');
      expect(store.outboxDirections()).toEqual([]);
    } finally {
      if (!store.closed) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
