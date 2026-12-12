import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REST } from '@discordjs/rest';
import { expect, it, vi } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { ChannelApi, type ChannelInfo } from '../../src/platforms/channel-api.js';
import { fetchChannelPermissions, PERM } from '../../src/platforms/permissions.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';
import { Bridge } from '../../src/relay/bridge.js';
import { Store } from '../../src/store/store.js';
import { ChannelSync } from '../../src/sync/channels.js';
import type { PlatformName } from '../../src/types.js';
import { codeIn, confirmationIn, type FakeAdapter, msg, setup } from '../helpers/fakes.js';

function info(id: string, type: number, guildId: string, options: Partial<ChannelInfo> = {}): ChannelInfo {
  return { id, type, guildId, name: id, flags: 0, locked: false, appliedTags: [], tags: [], ...options };
}

function installChannels(adapter: FakeAdapter, parent: ChannelInfo) {
  const known = new Map<string, ChannelInfo>([[parent.id, parent]]);
  const api = {
    info: vi.fn(async (id: string) => known.get(id)),
    threadName: vi.fn(async (id: string) => known.get(id)?.name),
    threadParent: vi.fn(async (id: string) => {
      const current = known.get(id);
      return current?.parentId && current.guildId
        ? { parentId: current.parentId, guildId: current.guildId }
        : undefined;
    }),
    createThread: vi.fn(async (channel: ChannelInfo, name: string, anchor?: string) => {
      const thread = info(anchor ?? '900', 11, channel.guildId!, {
        parentId: channel.id,
        name,
        ownerId: adapter.botUserId(),
      });
      known.set(thread.id, thread);
      return thread;
    }),
    renameThread: vi.fn(async (id: string, name: string) => {
      const thread = known.get(id);
      if (thread) known.set(id, { ...thread, name });
    }),
  };
  Object.assign(adapter, { channels: api });
  return { known, ...api };
}

function fixture(types: [number, number] = [0, 0], linked = true, dbPath = ':memory:') {
  let time = Date.now();
  const now = () => time;
  const base = setup({}, linked, now, dbPath);
  const discord = info('D1', types[0], 'DG', { tags: [{ id: '331', name: 'Help', moderated: false }] });
  const fluxer = info('F1', types[1], 'FG', {
    flags: 16,
    tags: [
      { id: '441', name: 'General', moderated: false },
      { id: '442', name: 'HELP', moderated: false },
    ],
  });
  const d = installChannels(base.discord, discord);
  const f = installChannels(base.fluxer, fluxer);
  const source = info('123', 11, 'DG', { parentId: 'D1', ownerId: '777', name: 'Question', appliedTags: ['331'] });
  d.known.set(source.id, source);
  f.known.set('234', info('234', 11, 'FG', { parentId: 'F1', ownerId: '888' }));
  const targetExecute = base.fluxer.webhooks.execute;
  base.fluxer.webhooks.execute = async (webhook, params, active, before) => {
    const sent = await targetExecute(webhook, params, active, before);
    if (params.forum) f.known.set('345', info('345', 11, 'FG', { parentId: 'F1', name: params.forum.name }));
    return {
      ...sent,
      channelId: webhook.threadId ?? (params.forum ? '345' : '456'),
      id: String(100 + base.fluxer.nextId),
    };
  };
  return {
    ...base,
    d,
    f,
    source,
    now,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

it('attaches an anchored thread to the mapped message and keeps its relays, edits and deletes scoped to the child', async () => {
  const { bridge, store, discord, fluxer, f, source } = fixture();
  await bridge.handleMessage(msg({ id: source.id }));
  const parent = store.allLinks()[0]!;
  const anchor = store.pinCounterpart(parent.id, 'discord', source.id);
  const first = msg({ channelId: source.id });
  const second = msg({ channelId: source.id });
  discord.sources.set(second.id, second);
  await Promise.all([bridge.handleMessage(first), bridge.handleMessage(second)]);

  expect(f.createThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'F1' }), source.name, anchor);
  const child = store.linkByChannel('discord', source.id)!;
  expect(child.parentId).toBe(parent.id);
  expect(store.allLinks().map(({ id }) => id)).toEqual([parent.id]);
  expect(fluxer.sent.slice(1).map(({ webhook }) => webhook)).toEqual([
    { id: 'fwh', token: 't', threadId: anchor },
    { id: 'fwh', token: 't', threadId: anchor },
  ]);
  const reverse = vi.spyOn(discord.webhooks, 'execute').mockImplementation(async (_ref, _params, _active, before) => {
    before?.();
    return { id: '666', channelId: source.id };
  });
  await bridge.handleMessage(msg({ platform: 'fluxer', channelId: anchor, guildId: 'FG' }));
  expect(reverse.mock.calls[0]?.[0].threadId).toBe(source.id);
  const edit = vi.spyOn(fluxer.webhooks, 'edit');
  const remove = vi.spyOn(fluxer.webhooks, 'remove');
  await bridge.handleEvent({
    kind: 'edit',
    message: { ...first, content: 'changed', editedTimestamp: new Date().toISOString() },
  });
  await bridge.handleEvent({ kind: 'delete', message: first });
  expect(edit.mock.calls[0]?.[0].threadId).toBe(anchor);
  expect(remove.mock.calls[0]?.[0].threadId).toBe(anchor);
  store.replaceWebhook(parent.id, 'fluxer', { id: 'new', token: 'new-token' });
  expect(store.linkById(child.id)?.sides.fluxer.webhook).toEqual({ id: 'new', token: 'new-token', threadId: anchor });
  store.updateSettings(parent.id, { threads: false });
  await bridge.handleMessage(msg({ channelId: source.id }));
  expect(fluxer.sent).toHaveLength(3);
  store.deleteLink(parent.id);
  expect(store.linkById(child.id)).toBeUndefined();
  expect(store.parts(child.id, 'discord', second.id)).toEqual([]);
  store.close();
});

it('ignores private threads and own threads before pairing, mirrors renames, and detaches without deleting the copy', async () => {
  const { bridge, store, d, f, source, fluxer } = fixture();
  d.known.set('333', { ...source, id: '333', type: 12 });
  d.known.set('444', { ...source, id: '444', ownerId: 'discord-bot' });
  d.known.set('555', { ...source, id: '555', ownerId: 'dwh' });
  for (const channelId of ['333', '444', '555']) await bridge.handleMessage(msg({ channelId }));
  expect(f.createThread).not.toHaveBeenCalled();
  await bridge.handleMessage(msg({ channelId: source.id }));
  expect(f.createThread).toHaveBeenCalledWith(expect.objectContaining({ id: 'F1' }), source.name, undefined);
  const child = store.linkByChannel('discord', source.id)!;
  const target = f.known.get(child.sides.fluxer.channelId)!;
  const renamed = { ...source, name: 'New name' };
  d.known.set(source.id, renamed);
  await bridge.threads.handle('discord', { before: source, after: renamed });
  await bridge.threads.handle('fluxer', { before: target, after: { ...target, name: renamed.name } });
  await bridge.threads.handle('discord', { before: renamed, after: { ...renamed, locked: true } });
  expect(f.renameThread).toHaveBeenCalledExactlyOnceWith(target.id, renamed.name);
  expect(d.renameThread).not.toHaveBeenCalled();

  f.known.set(target.id, { ...target, locked: true });
  await bridge.handleMessage(msg({ channelId: source.id }));
  expect(fluxer.sent).toHaveLength(1);
  await bridge.threads.handle('discord', { deletedId: source.id });
  expect(store.linkById(child.id)).toBeUndefined();
  expect(f.known.has(target.id)).toBe(true);
  expect(fluxer.deleted).toEqual([]);
  store.close();
});

it.each([
  { appliedTags: ['331'], target: ['442'] },
  { appliedTags: [], target: ['441'] },
])(
  'creates a forum post through the outbox with author and destination tags ($target)',
  async ({ appliedTags, target }) => {
    const { bridge, store, fluxer, d, f, source } = fixture([15, 16]);
    d.known.set(source.id, { ...source, appliedTags });
    const first = msg({ channelId: source.id, authorAvatarUrl: 'https://example.test/avatar.png' });
    await bridge.handleMessage(first);
    const child = store.linkByChannel('discord', source.id)!;
    expect(child.pendingForum).toBeUndefined();
    expect(child.sides.fluxer.channelId).toBe('345');
    expect(fluxer.sent[0]).toMatchObject({
      username: 'Alice',
      avatarUrl: first.authorAvatarUrl,
      forum: { name: source.name, tags: target },
      webhook: { id: 'fwh' },
    });
    expect(fluxer.sent[0]?.webhook.threadId).toBeUndefined();
    expect(store.parts(child.id, 'discord', first.id)).toHaveLength(1);
    await bridge.handleMessage(msg({ channelId: source.id }));
    expect(fluxer.sent[1]?.forum).toBeUndefined();
    expect(fluxer.sent[1]?.webhook.threadId).toBe('345');
    expect(f.createThread).not.toHaveBeenCalled();
    store.close();
  },
);

it('queues the first thread messages behind the parent anchor and applies waiting edits and deletes', async () => {
  const { bridge, store, discord, fluxer, f, source, advance } = fixture();
  const anchor = msg({ id: source.id });
  discord.sources.set(anchor.id, anchor);
  fluxer.failNext.push(new WebhookError(429));
  await bridge.handleMessage(anchor);

  const first = msg({ channelId: source.id, content: 'first' });
  const deleted = msg({ channelId: source.id, content: 'deleted' });
  const last = msg({ channelId: source.id, content: 'last' });
  for (const entry of [first, deleted, last]) {
    discord.sources.set(entry.id, entry);
    await bridge.handleMessage(entry);
  }
  const child = store.linkByChannel('discord', source.id)!;
  expect(store.outboxSource(child.id, 'discord', first.id)).toBeDefined();
  expect(f.createThread).not.toHaveBeenCalled();
  const edited = { ...first, content: 'edited', editedTimestamp: new Date().toISOString() };
  discord.sources.set(first.id, edited);
  await bridge.handleEvent({ kind: 'edit', message: edited });
  await bridge.handleEvent({ kind: 'delete', message: deleted });
  expect(store.outboxSource(child.id, 'discord', deleted.id)).toBeUndefined();

  advance(5000);
  // A concurrent drain may observe the parent anchor before it has been recorded.
  await bridge.drainOutbox();
  advance(15_000);
  await bridge.drainOutbox();
  expect(fluxer.sent.map(({ content }) => content)).toEqual(['hello', 'edited', 'last']);
  expect(f.createThread).toHaveBeenCalledTimes(1);
  expect(store.outboxDirections()).toEqual([]);
  store.close();
});

it('persists thread work before the POST and lets the parent deliver while it waits', async () => {
  const { bridge, store, fluxer, f, source } = fixture();
  const thread = msg({ channelId: source.id, content: 'thread' });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const create = f.createThread.getMockImplementation()!;
  f.createThread.mockImplementationOnce(async (...args) => {
    entered.resolve();
    await resume.promise;
    return create(...args);
  });
  const pending = bridge.handleMessage(thread);
  try {
    await entered.promise;
    const link = store.linkByChannel('discord', source.id)!;
    expect(store.outboxSource(link.id, 'discord', thread.id)).toBeDefined();
    await bridge.handleMessage(msg({ content: 'parent' }));
    expect(fluxer.sent.map(({ content }) => content)).toEqual(['parent']);
  } finally {
    resume.resolve();
    await pending;
    store.close();
  }
});

it('drops permanent creation refusals with the source thread ID', async () => {
  const { bridge, store, f, source, state } = fixture();
  f.createThread.mockRejectedValueOnce(new WebhookError(403));
  const first = msg({ channelId: source.id });
  await bridge.handleMessage(first);
  expect(store.outboxDirections()).toEqual([]);
  expect(state.logs).toContainEqual(
    expect.stringContaining(`msg=${first.id} thread=${source.id} attempts=1 (permanent error: HTTP 403)`),
  );
  store.close();
});

it.each([false, true])('retries ambiguous creation only after the safety delay (forum=%s)', async (forum) => {
  const { bridge, store, discord, fluxer, f, source, advance } = fixture(forum ? [15, 15] : [0, 0]);
  const attempt = forum ? vi.spyOn(fluxer.webhooks, 'execute') : f.createThread;
  const first = msg({ channelId: source.id });
  discord.sources.set(first.id, first);
  if (forum) fluxer.failNext.push(new WebhookError(503));
  else f.createThread.mockRejectedValueOnce(new WebhookError(503));
  await bridge.handleMessage(first);
  advance(29_999);
  await bridge.drainOutbox();
  expect(attempt).toHaveBeenCalledTimes(1);
  advance(60_000);
  await bridge.drainOutbox();
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(store.outboxDirections()).toEqual([]);
  expect(fluxer.sent).toHaveLength(1);
  store.close();
});

it.each([false, true])('holds the queue after three ambiguous creations (forum=%s)', async (forum) => {
  const { bridge, store, discord, fluxer, f, source, state, advance } = fixture(forum ? [15, 15] : [0, 0]);
  const first = msg({ channelId: source.id });
  discord.sources.set(first.id, first);
  const attempt = forum ? vi.spyOn(fluxer.webhooks, 'execute') : f.createThread;
  if (forum) fluxer.failNext.push(...Array.from({ length: 3 }, () => new WebhookError(502)));
  else f.createThread.mockRejectedValue(new WebhookError(502));
  await bridge.handleMessage(first);
  for (let i = 0; i < 4; i++) {
    advance(300_000);
    await bridge.drainOutbox();
  }
  expect(attempt).toHaveBeenCalledTimes(3);
  expect(state.logs).toContainEqual(
    expect.stringMatching(/thread=123.*ambiguous (thread|forum) creation limit reached/),
  );
  const child = store.linkByChannel('discord', source.id)!;
  expect(store.outboxSource(child.id, 'discord', first.id)).toBeDefined();
  store.close();
});

it('retries only the forum parent check using the stored POST result', async () => {
  const { bridge, store, discord, fluxer, f, source, advance } = fixture([15, 15]);
  f.threadParent.mockRejectedValueOnce(new WebhookError(502)).mockRejectedValueOnce(new WebhookError(429));
  const attempt = vi.spyOn(fluxer.webhooks, 'execute');
  const first = msg({ channelId: source.id, content: 'first' });
  const next = msg({ channelId: source.id, content: 'next' });
  discord.sources.set(first.id, first);
  discord.sources.set(next.id, next);
  await bridge.handleMessage(first);
  await bridge.handleMessage(next);
  const child = store.linkByChannel('discord', source.id)!;
  expect(store.outboxSource(child.id, 'discord', first.id)?.marker?.forumResult).toMatchObject({
    channelId: '345',
    id: '102',
  });
  expect(store.linkByChannel('fluxer', '345')).toBeUndefined();
  advance(5000);
  await bridge.drainOutbox();
  expect(attempt).toHaveBeenCalledTimes(1);
  expect(f.threadParent).toHaveBeenCalledTimes(2);
  advance(5000);
  await bridge.drainOutbox();
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(attempt.mock.calls[0]?.[1].forum).toBeDefined();
  expect(attempt.mock.calls[1]?.[1].forum).toBeUndefined();
  expect(store.parts(child.id, 'discord', first.id)[0]?.id).toBe('102');
  expect(fluxer.sent.map(({ content }) => content)).toEqual(['first', 'next']);
  expect(store.outboxDirections()).toEqual([]);
  store.close();
});

it.each(['event before GET', 'event during GET', '404 without event'] as const)(
  'retires a deleted pending forum pair after restart (%s)',
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-forum-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const { bridge, store, discord, fluxer, f, source, now, advance, state } = fixture([15, 15], true, dbPath);
    try {
      const post = vi.spyOn(fluxer.webhooks, 'execute');
      f.threadParent.mockRejectedValueOnce(new WebhookError(502));
      await bridge.handleMessage(msg({ channelId: source.id }));
      await bridge.handleMessage(msg({ channelId: source.id }));
      expect(store.outboxDirections()).toHaveLength(1);
      expect(post).toHaveBeenCalledTimes(1);
      store.close();

      const reopened = new Store(dbPath, now);
      try {
        const restarted = new Bridge(
          reopened,
          { discord, fluxer },
          {
            bridgeOtherBots: false,
            allowedAttachmentHosts: [],
            commandPrefix: '!bridge',
            textCommandPlatforms: [],
            isAdmin: async () => true,
            log: (line) => state.logs.push(line),
          },
        );
        const deleted = () => restarted.threads.handle('fluxer', { deletedId: '345' });
        if (mode === 'event before GET') await deleted();
        else
          f.threadParent.mockImplementationOnce(async () => {
            if (mode === 'event during GET') {
              await deleted();
              throw new WebhookError(502);
            }
            throw new WebhookError(404, 10003);
          });

        advance(5000);
        await restarted.drainOutbox();
        await restarted.handleMessage(msg({ channelId: source.id }));
        await deleted();
        expect(f.threadParent).toHaveBeenCalledTimes(mode === 'event before GET' ? 1 : 2);
        expect(post).toHaveBeenCalledTimes(1);
        expect(reopened.linkByChannel('discord', source.id)).toBeUndefined();
        expect(reopened.outboxDirections()).toEqual([]);
        expect(reopened.threadRetired('discord', source.id)).toBe(true);
        expect(reopened.threadRetired('fluxer', '345')).toBe(true);
        expect(state.logs.filter((line) => line.startsWith('retired thread pair'))).toEqual([
          `retired thread pair thread=${source.id}`,
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      if (!store.closed) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(['slow', '502 with the other side writing three seconds later'] as const)(
  'merges concurrent anchored thread queues (%s)',
  async (mode) => {
    const { bridge, store, discord, fluxer, d, f, source, advance } = fixture();
    const mirror = f.known.get('234')!;
    store.recordMessage(1, 'discord', source.id, mirror.id);
    const left = msg({ channelId: source.id, content: 'from Discord' });
    const right = msg({ platform: 'fluxer', channelId: mirror.id, guildId: 'FG', content: 'from Fluxer' });
    discord.sources.set(left.id, left);
    fluxer.sources.set(right.id, right);
    vi.spyOn(discord.webhooks, 'execute').mockImplementation(async (ref, _params, _active, before) => {
      before?.();
      return { id: '765', channelId: ref.threadId! };
    });

    const entered = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    f.createThread.mockImplementationOnce(async () => {
      entered.resolve();
      if (mode === 'slow') await resumed.promise;
      else throw new WebhookError(502);
      return mirror;
    });
    const opening = bridge.handleMessage(left);
    await entered.promise;
    if (mode !== 'slow') {
      await opening;
      advance(3000);
    }
    await bridge.handleMessage(right);
    resumed.resolve();
    await opening;
    advance(2000);
    await bridge.drainOutbox();
    const child = store.linkByChannel('discord', source.id)!;
    expect(store.linkByChannel('fluxer', mirror.id)?.id).toBe(child.id);
    expect(store.childLinks(1)).toHaveLength(1);
    expect(store.outboxDirections()).toEqual([]);
    expect(store.parts(child.id, 'discord', left.id)).toHaveLength(1);
    expect(store.parts(child.id, 'fluxer', right.id)[0]?.id).toBe('765');
    expect(fluxer.sent.map(({ content, webhook }) => [content, webhook.threadId])).toEqual([
      ['from Discord', mirror.id],
    ]);
    expect(d.createThread).not.toHaveBeenCalled();
    store.close();
  },
);

it('checks the returned thread parent after the forum POST before saving or sending follow-ups', async () => {
  const { bridge, store, discord, fluxer, f, source, state, advance } = fixture([15, 15]);
  f.threadParent.mockResolvedValueOnce({ parentId: 'wrong-forum', guildId: 'FG' });
  const first = msg({ channelId: source.id, content: 'first' });
  const next = msg({ channelId: source.id, content: 'next' });
  discord.sources.set(first.id, first);
  discord.sources.set(next.id, next);
  await bridge.handleMessage(first);
  await bridge.handleMessage(next);
  const child = store.linkByChannel('discord', source.id)!;
  expect(child.pendingForum).toBe('fluxer');
  expect(store.linkByChannel('fluxer', '345')).toBeUndefined();
  expect(store.parts(child.id, 'discord', first.id)).toEqual([]);
  expect(store.outboxSource(child.id, 'discord', first.id)?.marker?.forumParentMismatch).toBe(true);
  advance(300_000);
  await bridge.drainOutbox();
  expect(fluxer.sent.map(({ content }) => content)).toEqual(['first']);
  expect(state.logs).toContainEqual(expect.stringMatching(/unexpected parent fluxer thread=345/));
  store.close();
});

it('does not suppress a manual rename matching an expired echo', async () => {
  const { bridge, store, d, f, source, advance } = fixture();
  await bridge.handleMessage(msg({ channelId: source.id }));
  const target = f.known.get('900')!;
  const newName = { ...source, name: 'remembered' };
  d.known.set(source.id, newName);
  await bridge.threads.handle('discord', { before: source, after: newName });
  advance(60_000);
  d.known.set(source.id, { ...source, name: 'different' });
  f.known.set(target.id, { ...target, name: 'remembered' });
  await bridge.threads.handle('fluxer', { before: target, after: { ...target, name: 'remembered' } });
  expect(d.renameThread).toHaveBeenCalledExactlyOnceWith(source.id, 'remembered');
  store.close();
});

it('checks webhook ownership before creating a forum post', async () => {
  const { bridge, store, fluxer, source, state } = fixture([15, 15]);
  vi.spyOn(fluxer.webhooks, 'channelId').mockResolvedValue('some-other-forum');
  const attempt = vi.spyOn(fluxer.webhooks, 'execute');
  await bridge.handleMessage(msg({ channelId: source.id }));
  expect(attempt).not.toHaveBeenCalled();
  expect(store.outboxDirections()).toEqual([]);
  expect(state.logs).toContainEqual(expect.stringMatching(/thread=123.*HTTP 403/));
  store.close();
});

it.each(['discord', 'fluxer'] as const)(
  'retires both thread IDs permanently when %s deletes its side',
  async (side) => {
    const { bridge, store, f, source, state } = fixture();
    await bridge.handleMessage(msg({ channelId: source.id }));
    const child = store.linkByChannel('discord', source.id)!;
    await bridge.threads.handle(side, { deletedId: child.sides[side].channelId });
    // Keep the fake gateway cache to simulate stale data and verify the database tombstone.
    await bridge.handleMessage(msg({ channelId: source.id }));
    expect(state.logs.filter((log) => log.startsWith('retired thread pair'))).toEqual([
      `retired thread pair thread=${child.sides[side].channelId}`,
    ]);
    expect(store.threadRetired('discord', source.id)).toBe(true);
    expect(store.threadRetired('fluxer', child.sides.fluxer.channelId)).toBe(true);
    expect(store.linkById(child.id)).toBeUndefined();
    expect(f.createThread).toHaveBeenCalledTimes(1);
    store.close();
  },
);

it('ignores a stale thread rename echo after two source renames', async () => {
  const { bridge, store, d, f, source } = fixture();
  await bridge.handleMessage(msg({ channelId: source.id }));
  const child = store.linkByChannel('discord', source.id)!;
  const target = f.known.get(child.sides.fluxer.channelId)!;
  const first = { ...source, name: 'first' };
  const last = { ...source, name: 'last' };
  d.known.set(source.id, first);
  await bridge.threads.handle('discord', { before: source, after: first });
  d.known.set(source.id, last);
  await bridge.threads.handle('discord', { before: first, after: last });
  await bridge.threads.handle('fluxer', { before: target, after: { ...target, name: first.name } });
  expect(d.renameThread).not.toHaveBeenCalled();
  expect(f.renameThread.mock.calls).toEqual([
    [target.id, 'first'],
    [target.id, 'last'],
  ]);
  store.close();
});

it('checks only parent pin lists at startup and reconciles a child on its own event', async () => {
  const { store, source } = fixture();
  const parent = store.allLinks()[0]!;
  for (let i = 0; i < 40; i++) store.createThreadLink(parent.id, 'discord', String(1000 + i), String(2000 + i));
  const channels = {
    pins: vi.fn(async (_id: string) => new Map<string, number>()),
    messagePinned: vi.fn(),
    setPin: vi.fn(),
    topic: vi.fn(),
    setTopic: vi.fn(),
    typing: vi.fn(),
  };
  const side = { channels, botUserId: () => 'bot' };
  const sync = new ChannelSync(store, { discord: side, fluxer: side }, () => {});
  await sync.start(100);
  expect(channels.pins.mock.calls).toEqual([
    ['D1', 'DG', 'bot'],
    ['F1', 'FG', 'bot'],
  ]);
  await sync.handle({ kind: 'pins', platform: 'discord', channelId: '1000' });
  expect(channels.pins.mock.calls.slice(2)).toEqual([
    ['1000', 'DG', 'bot'],
    ['2000', 'FG', 'bot'],
  ]);
  expect(store.linkByChannel('discord', source.id)).toBeUndefined();
  store.close();
});

it('pairs forum parents from their threads and sends the confirmation to the invoking thread', async () => {
  const { bridge, store, discord, fluxer } = fixture([15, 16], false);
  const d = bridge.contextFor({ platform: 'discord', guildId: 'DG', channelId: '123', userId: 'u' });
  const f = bridge.contextFor({ platform: 'fluxer', guildId: 'FG', channelId: '234', userId: 'v' });
  const code = codeIn(await bridge.commands.run(d, 'link', []));
  expect(await bridge.commands.run(f, 'link', [code])).toMatch(/Waiting for confirmation/);
  expect(discord.texts[0]?.channelId).toBe('123');
  const confirmation = confirmationIn(discord.texts[0]!.content);
  expect(await bridge.commands.run(d, 'confirm', [confirmation])).toMatch(/Linked/);
  expect(discord.created).toEqual(['D1']);
  expect(fluxer.created).toEqual(['F1']);
  expect(fluxer.texts[0]?.channelId).toBe('234');
  expect(store.allLinks()).toHaveLength(1);
  store.close();
});

it('rejects pairing a forum parent with a text channel', async () => {
  const { bridge, store, discord, f: channels } = fixture([15, 0], false);
  const d = bridge.contextFor({ platform: 'discord', guildId: 'DG', channelId: '123', userId: 'u' });
  const f = bridge.contextFor({ platform: 'fluxer', guildId: 'FG', channelId: 'F1', userId: 'v' });
  const code = codeIn(await bridge.commands.run(d, 'link', []));
  expect(await bridge.commands.run(f, 'link', [code])).toMatch(/only be linked to another forum/);
  expect(discord.texts).toEqual([]);
  expect(store.allLinks()).toEqual([]);
  channels.known.set('F1', info('F1', 15, 'FG'));
  expect(await bridge.commands.run(f, 'link', [code])).toMatch(/Waiting for confirmation/);
  store.close();
});

it('inherits thread permissions from the verified parent including channel overwrites', async () => {
  const replies: Record<string, unknown> = {
    '/guilds/10': { owner_id: '11' },
    '/guilds/10/members/12': { roles: [] },
    '/guilds/10/roles': [{ id: '10', permissions: String(PERM.VIEW_CHANNEL | PERM.SEND_MESSAGES_IN_THREADS) }],
    '/channels/21': { guild_id: '10', type: 11, parent_id: '20' },
    '/channels/20': {
      guild_id: '10',
      type: 0,
      permission_overwrites: [
        { id: '12', type: 1, allow: String(PERM.READ_MESSAGE_HISTORY), deny: String(PERM.SEND_MESSAGES_IN_THREADS) },
      ],
    },
  };
  const get = vi.fn(async (route: string) => replies[route]);
  expect(await fetchChannelPermissions(get, '10', '12', '21')).toBe(PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY);
});

it.each(['discord', 'fluxer'] as const)(
  'uses the parent webhook and thread query on every message operation on %s',
  async (_platform: PlatformName) => {
    const fetcher = vi.fn<typeof fetch>(async (_input, init) =>
      init?.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({ id: '123', channel_id: '456', content: 'hello' }),
    );
    const webhooks = new WebhookClient('https://example.test', new RequestQueue(), fetcher);
    const ref = { id: '111', token: 'fake-token', threadId: '456' };
    const params = { username: 'Alice', content: 'hello' };
    await webhooks.execute(ref, params);
    await webhooks.get(ref, '123', () => true);
    await webhooks.edit(ref, '123', params);
    await webhooks.remove(ref, '123', () => true);
    expect(fetcher.mock.calls.map(([url, init]) => [String(url).split('fake-token')[1], init?.method])).toEqual([
      ['?wait=true&thread_id=456', 'POST'],
      ['/messages/123?thread_id=456', 'GET'],
      ['/messages/123?thread_id=456', 'PATCH'],
      ['/messages/123?thread_id=456', 'DELETE'],
    ]);
    await webhooks.execute({ id: '111', token: 'fake-token' }, { ...params, forum: { name: 'topic', tags: ['12'] } });
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      thread_name: 'topic',
      applied_tags: ['12'],
    });
  },
);

it.each([
  { platform: 'discord', code: 160004 },
  { platform: 'fluxer', code: 'THREAD_ALREADY_CREATED_FOR_MESSAGE' },
] as const)(
  'reuses the existing anchored thread on $platform and caches gateway channels',
  async ({ platform, code }) => {
    const rest = new REST().setToken('fake');
    const api = new ChannelApi(rest, platform, 'fake');
    const cached = { id: '21', name: 'source', type: 11, parent_id: '20', owner_id: '3' };
    api.dispatch('GUILD_CREATE', { id: '10', threads: [cached] });
    const get = vi.spyOn(rest, 'get').mockResolvedValue({ ...cached, id: '22', guild_id: '10' });
    expect(await api.info('21')).toMatchObject({ guildId: '10', parentId: '20' });
    expect(get).not.toHaveBeenCalled();
    const immediate = REST.prototype;
    const post = vi.spyOn(immediate, 'post').mockRejectedValue({ status: 400, code });
    try {
      expect(await api.createThread(info('20', 0, '10'), 'copy', '22')).toMatchObject({ id: '22', parentId: '20' });
      expect(post).toHaveBeenCalledWith('/channels/20/messages/22/threads', { body: { name: 'copy' } });
    } finally {
      post.mockRestore();
    }
    get.mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce({ ...cached, id: '30', guild_id: '10' });
    const [recovered, shared] = await Promise.all([api.info('30'), api.info('30')]);
    expect(recovered).toMatchObject({ id: '30', type: 11 });
    expect(shared).toBe(recovered);
    expect(await api.info('30')).toBe(recovered);
    expect(get.mock.calls.filter(([route]) => route === '/channels/30')).toHaveLength(2);
    api.dispatch('THREAD_DELETE', { id: '21' });
    expect(await api.info('21')).toBeUndefined();
  },
);
