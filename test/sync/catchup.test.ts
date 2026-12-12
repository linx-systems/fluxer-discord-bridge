import { REST, type ResponseLike } from '@discordjs/rest';
import { expect, it, vi } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { ChannelApi, type ChannelInfo } from '../../src/platforms/channel-api.js';
import { MessageApi, type ReplayEntry } from '../../src/platforms/message-api.js';
import { PERM } from '../../src/platforms/permissions.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';
import type { IncomingMessage, PlatformName } from '../../src/types.js';
import { gate, tick } from '../helpers/events.js';
import { type FakeAdapter, msg, setup } from '../helpers/fakes.js';

const NOW = Date.parse('2026-12-10T17:00:00Z');
const idAt = (time: number) => String(BigInt(time - 1420070400000) << 22n);
const entry = (message: IncomingMessage, time = NOW) => ({ id: message.id, time, message });

function channels(adapter: FakeAdapter) {
  const parent = adapter.name === 'discord' ? 'D1' : 'F1';
  const guildId = adapter.name === 'discord' ? 'DG' : 'FG';
  const known = new Map<string, ChannelInfo>([
    [parent, { id: parent, type: 0, name: parent, guildId, flags: 0, locked: false, tags: [], appliedTags: [] }],
  ]);
  const api = {
    info: vi.fn(async (id: string) => known.get(id)),
    threadParent: vi.fn(async (id: string) => {
      const current = known.get(id);
      return current?.parentId && current.guildId
        ? { parentId: current.parentId, guildId: current.guildId }
        : undefined;
    }),
    archivedThreads: vi.fn(async (_parent: string, _guild: string, _cutoff: number): Promise<ChannelInfo[]> => []),
    activeThreads: vi.fn(async (_guild: string): Promise<ChannelInfo[]> => []),
    createThread: vi.fn(async (channel: ChannelInfo, name: string) => {
      const copy = { ...channel, id: '989', type: 11, parentId: channel.id, name, ownerId: adapter.botUserId() };
      known.set(copy.id, copy);
      return copy;
    }),
  };
  Object.assign(adapter, { channels: api });
  return { ...api, known };
}

function fixture(deferOutbox = false) {
  let now = NOW;
  const base = setup({ deferOutbox, textCommandPlatforms: ['fluxer'] }, true, () => now);
  const d = channels(base.discord);
  const f = channels(base.fluxer);
  const message = (id: string, content: string, overrides: Partial<IncomingMessage> = {}) => {
    const incoming = msg({ id, content, ...overrides });
    const adapter = incoming.platform === 'discord' ? base.discord : base.fluxer;
    adapter.sources.set(id, incoming);
    return incoming;
  };
  return {
    ...base,
    d,
    f,
    message,
    advance: (delta: number) => {
      now += delta;
    },
  };
}

it('baselines on first READY and queues missed messages before live messages on a new READY', async () => {
  const { bridge, discord, fluxer, store, message, advance } = fixture(true);
  const start = gate();
  const old = message(idAt(NOW - 2000), 'already in history');
  const history = vi.spyOn(discord.messages, 'replayHistory').mockImplementationOnce(async () => {
    await start.promise;
    return { entries: [], last: old.id, more: false };
  });
  const firstLive = message(idAt(NOW - 1000), 'first live');
  const pending = bridge.catchup.live(firstLive);
  await tick();
  expect(store.hasOutbox(1, 'discord')).toBe(false);
  const first = bridge.catchup.ready('discord');
  await tick();
  expect(store.hasOutbox(1, 'discord')).toBe(false);
  start.release();
  await Promise.all([first, pending]);
  expect(history.mock.calls[0]?.[4]).toEqual({ kind: 'baseline', before: idAt(NOW) });
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(firstLive.id);

  const missing = message(idAt(NOW + 1000), 'missed');
  const newLive = message(idAt(NOW + 2000), 'live after reconnect');
  const historyGate = gate();
  history.mockImplementationOnce(async () => {
    await historyGate.promise;
    return { entries: [entry(firstLive), entry(missing)], last: missing.id, more: false };
  });
  advance(1500);
  const ready = bridge.catchup.ready('discord');
  const live = bridge.catchup.live(newLive);
  await tick();
  expect(store.outboxSource(1, 'discord', newLive.id)).toBeUndefined();
  historyGate.release();
  await Promise.all([ready, live]);
  expect(history.mock.calls[1]?.[4]).toEqual({ kind: 'catchup', after: firstLive.id, before: idAt(NOW + 1500) });
  expect(store.outboxSource(1, 'discord', missing.id)?.replay).toEqual({});
  await bridge.startOutbox();
  expect(fluxer.sent.map(({ content, silent }) => ({ content, silent }))).toEqual([
    { content: 'first live', silent: undefined },
    { content: 'missed', silent: true },
    { content: 'live after reconnect', silent: undefined },
  ]);
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(newLive.id);
  store.close();
});

it('retries a failed direction, then skips its gap without holding an independent pair', async () => {
  vi.useFakeTimers();
  try {
    const { bridge, store, discord, message, d, advance } = fixture(true);
    const old = idAt(NOW - 5000);
    store.advanceCatchup(1, 'discord', 'D1', old);
    const second = store.createLink({
      discord: { channelId: 'D2', guildId: 'DG', webhook: { id: 'd2', token: 't' } },
      fluxer: { channelId: 'F2', guildId: 'FG', webhook: { id: 'f2', token: 't' } },
    });
    d.known.set('D2', { ...d.known.get('D1')!, id: 'D2' });
    const pending = gate();
    const history = vi.spyOn(discord.messages, 'replayHistory').mockImplementation(async (_from, channel) => {
      if (channel === 'D1') {
        await pending.promise;
        throw new WebhookError(409);
      }
      return { entries: [], last: '0', more: false };
    });
    const pass = bridge.catchup.ready('discord');
    const other = message(idAt(NOW + 1000), 'unaffected', { channelId: 'D2' });
    await bridge.catchup.live(other);
    expect(store.outboxSource(second.id, 'discord', other.id)).toBeDefined();
    const live = message(idAt(NOW + 3000), 'can still relay live');
    const held = bridge.catchup.live(live);
    pending.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.outboxSource(1, 'discord', live.id)).toBeUndefined();
    advance(120_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([pass, held]);
    expect(history.mock.calls.filter(([, channel]) => channel === 'D1').length).toBeGreaterThan(1);
    expect(store.catchupCursor(1, 'discord', 'D1')).toBe(live.id);
    expect(store.outboxSource(1, 'discord', live.id)).toBeDefined();
    store.updateSettings(1, { catchup: false });
    expect(store.catchupCursor(1, 'discord', 'D1')).toBeUndefined();
    store.updateSettings(1, { catchup: true });
    store.advanceCatchup(1, 'discord', 'D1', old);
    store.updateSettings(1, { enabled: false });
    expect(store.catchupCursor(1, 'discord', 'D1')).toBeUndefined();
    store.close();
  } finally {
    vi.useRealTimers();
  }
});

it('advances past the capped range and skips content older than 24 hours', async () => {
  const { bridge, store, discord, message } = fixture(true);
  const old = idAt(NOW - 48 * 3600_000);
  store.advanceCatchup(1, 'discord', 'D1', old);
  const stale = message(idAt(NOW - 25 * 3600_000), 'stale');
  const recent = message(idAt(NOW - 1000), 'recent');
  const history = vi.spyOn(discord.messages, 'replayHistory').mockResolvedValue({
    entries: [entry(stale, NOW - 25 * 3600_000), entry(recent)],
    last: recent.id,
    more: true,
  });
  await bridge.catchup.ready('discord');
  const live = message(idAt(NOW + 1000), 'live');
  await bridge.catchup.live(live);
  expect(history.mock.calls[0]?.[4]).toEqual({
    kind: 'catchup',
    after: String(BigInt(idAt(NOW - 24 * 3600_000)) - 1n),
    before: idAt(NOW),
  });
  expect(store.outboxSource(1, 'discord', stale.id)).toBeUndefined();
  expect(store.outboxSource(1, 'discord', recent.id)).toBeDefined();
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(live.id);
  await bridge.catchup.ready('discord');
  expect(history.mock.calls[1]?.[4]).toEqual({ kind: 'catchup', after: live.id, before: idAt(NOW) });
  store.close();
});

it.each([0, 15])(
  'discovers a new active thread under parent type %s and skips unchanged and retired pairs',
  async (type) => {
    const { bridge, store, discord, fluxer, message, d, f, advance } = fixture(true);
    const starter = idAt(NOW + 6000);
    const execute = fluxer.webhooks.execute;
    fluxer.webhooks.execute = async (webhook, params, active, before) => {
      const sent = await execute(webhook, params, active, before);
      if (params.forum) {
        f.known.set('989', { ...f.known.get('F1')!, id: '989', type: 11, parentId: 'F1', name: params.forum.name });
        const echo = message(starter, 'early forum echo', {
          platform: 'fluxer',
          channelId: '989',
          guildId: 'FG',
          webhookId: webhook.id,
        });
        await bridge.catchup.live(echo);
        expect(store.catchupCursor(1, 'fluxer', '989')).toBeUndefined();
      }
      return { ...sent, channelId: webhook.threadId ?? '989', id: params.forum ? starter : '989' };
    };
    d.known.set('D1', { ...d.known.get('D1')!, type });
    f.known.set('F1', { ...f.known.get('F1')!, type });
    const thread = (n: string, last: string): ChannelInfo => ({
      ...d.known.get('D1')!,
      id: n,
      type: 11,
      parentId: 'D1',
      ownerId: '567',
      lastMessageId: last,
      name: 'Thread',
    });
    const old = thread('123', idAt(NOW - 5000));
    d.activeThreads.mockResolvedValueOnce([old]);
    const history = vi.spyOn(discord.messages, 'replayHistory');
    await Promise.all([bridge.catchup.ready('discord'), bridge.catchup.ready('fluxer')]);
    expect(history.mock.calls.every(([, channel]) => channel === 'D1')).toBe(true);
    expect(store.catchupCursor(1, 'discord', old.id)).toBe(old.lastMessageId);
    advance(10_000);
    const incoming = message(idAt(NOW + 5000), 'outage', { channelId: '124' });
    const fresh = thread(incoming.channelId, incoming.id);
    const retired = thread('125', incoming.id);
    d.known.set(fresh.id, fresh);
    store.retireThread('discord', retired.id);
    d.activeThreads.mockResolvedValueOnce([old, fresh, retired]);
    history.mockImplementation(async (_from, channel) =>
      channel === fresh.id
        ? { entries: [entry(incoming, NOW + 5000)], more: false, last: incoming.id }
        : { entries: [], more: false, last: '0' },
    );
    await bridge.catchup.ready('discord');
    expect(history.mock.calls.filter(([, channel]) => channel !== 'D1').map(([, channel]) => channel)).toEqual([
      fresh.id,
    ]);
    const queued = store.linkByChannel('discord', fresh.id);
    expect(queued?.parentId).toBe(1);
    expect(store.outboxSource(queued!.id, 'discord', incoming.id)?.replay).toEqual({});
    expect(store.linkByChannel('discord', retired.id)).toBeUndefined();
    await bridge.startOutbox();
    expect(fluxer.sent).toMatchObject([
      {
        content: 'outage',
        silent: true,
        ...(type === 15 ? { forum: { name: fresh.name } } : { webhook: { threadId: '989' } }),
      },
    ]);
    expect(store.linkById(queued!.id)?.sides.fluxer.channelId).toBe('989');
    expect(store.catchupCursor(1, 'discord', fresh.id)).toBe(incoming.id);
    const targetCursor = type === 15 ? starter : '989';
    expect(store.catchupCursor(1, 'fluxer', '989')).toBe(targetCursor);
    if (type === 15) {
      const reply = message(idAt(NOW + 8000), 'reply during downtime', {
        platform: 'fluxer',
        channelId: '989',
        guildId: 'FG',
      });
      f.archivedThreads.mockResolvedValueOnce([{ ...f.known.get('989')!, lastMessageId: reply.id }]);
      const history = vi.spyOn(fluxer.messages, 'replayHistory').mockResolvedValue({
        entries: [entry(reply)],
        more: false,
        last: reply.id,
      });
      await bridge.catchup.ready('fluxer');
      await bridge.drainOutbox();
      expect(history.mock.calls[0]?.[4]).toEqual({ kind: 'catchup', after: starter, before: idAt(NOW + 10_000) });
      expect(discord.sent).toMatchObject([{ content: 'reply during downtime', silent: true }]);
    }
    store.close();
  },
);

it('allows only administrators to backfill, persists silence on retry, and never replays pruned source IDs', async () => {
  const { bridge, discord, fluxer, store, state, message, advance } = fixture(true);
  const one = message(idAt(NOW - 10_000), 'old text', { replyToId: 'reply' });
  const two = message(idAt(NOW - 5000), 'newer text');
  const known = message(idAt(NOW - 15_000), 'already mirrored');
  store.recordMessage(1, 'discord', known.id, 'previous-mirror');
  store.recordMessage(1, 'discord', 'reply', 'mapped-reply');
  const history = vi.spyOn(discord.messages, 'replayHistory').mockResolvedValue({
    entries: [entry(known), entry(one, NOW - 10_000), entry(two, NOW - 5000)],
    more: false,
    last: two.id,
  });
  const ctx = bridge.contextFor({ platform: 'discord', guildId: 'DG', channelId: 'D1', userId: 'u' });
  state.admin = false;
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/need permission/);
  state.admin = true;
  expect(await bridge.commands.run(ctx, 'backfill', ['201'])).toMatch(/integer from 1 to 200/);
  expect(history).not.toHaveBeenCalled();
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/Queued 2 messages/);
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/Queued 0 messages.*Nothing new/);
  history.mockRejectedValueOnce(new WebhookError(403)).mockRejectedValueOnce(new WebhookError(429));
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/Missing permission/);
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/rate limited/);
  fluxer.failNext.push(new WebhookError(429));
  await bridge.startOutbox();
  expect(store.outboxSource(1, 'discord', one.id)?.replay).toEqual({ originalTime: NOW - 10_000 });
  advance(5000);
  await bridge.drainOutbox();
  expect(fluxer.sent).toMatchObject([
    { content: 'Original: 2026-12-10 16:59 UTC\nold text', silent: true, replyToMessageId: 'mapped-reply' },
    { content: 'Original: 2026-12-10 16:59 UTC\nnewer text', silent: true },
  ]);
  advance(31 * 24 * 3600_000);
  store.prune();
  expect(store.parts(1, 'discord', one.id)).toEqual([]);
  expect(store.parts(1, 'discord', known.id)).toEqual([]);
  expect(await bridge.commands.run(ctx, 'backfill', ['3'])).toMatch(/Queued 0 messages/);
  store.close();
});

it('uses the Fluxer text command channel and excludes the command itself from its history window', async () => {
  const { bridge, fluxer, store, message } = fixture(true);
  const command = message(idAt(NOW), '!bridge backfill 1', { platform: 'fluxer', channelId: 'F1', guildId: 'FG' });
  const one = message(idAt(NOW - 1000), 'Fluxer history', { platform: 'fluxer', channelId: 'F1', guildId: 'FG' });
  const history = vi.spyOn(fluxer.messages, 'replayHistory').mockResolvedValue({
    entries: [entry(one)],
    more: false,
    last: one.id,
  });
  await bridge.handleMessage(command);
  expect(history).toHaveBeenCalledExactlyOnceWith(
    'fluxer',
    'F1',
    'FG',
    'fluxer-bot',
    {
      kind: 'backfill',
      count: 1,
      before: command.id,
    },
    expect.any(Function),
  );
  expect(store.outboxSource(1, 'fluxer', one.id)?.replay).toEqual({ originalTime: NOW });
  expect(fluxer.texts[0]?.content).toMatch(/Queued 1 message/);
  store.close();
});

it('sends silent webhook requests with notification suppression and disabled reply mentions', async () => {
  const post = vi.fn<typeof fetch>(async () => Response.json({ id: '20', channel_id: '10' }));
  const webhook = new WebhookClient('https://example.test', new RequestQueue(), post);
  await webhook.execute(
    { id: '12', token: 'fake' },
    { username: 'Alice', content: 'history', silent: true, replyToMessageId: '123' },
  );
  expect(JSON.parse(String(post.mock.calls[0]?.[1]?.body))).toMatchObject({
    flags: 4096,
    allowed_mentions: { parse: [], replied_user: false },
    message_reference: { message_id: '123' },
  });
});

it.each(['discord', 'fluxer'] as const)(
  'selects the newest 200 on %s and rejects an incomplete range',
  async (platform: PlatformName) => {
    const ids = Array.from({ length: 205 }, (_, i) => String(1001 + i));
    const live = Array.from({ length: 201 }, (_, i) => String(1206 + i));
    const raw = (id: string) => ({
      id,
      channel_id: '10',
      type: 0,
      author: { id: '11', username: 'A' },
      timestamp: new Date(NOW).toISOString(),
      content: id,
      attachments: [],
    });
    const api = new MessageApi(new REST().setToken('fake'));
    let gap = false;
    let probeFails = false;
    const get = vi.spyOn(REST.prototype, 'get').mockImplementation(async (route, options) => {
      switch (route) {
        case '/guilds/5':
          return { owner_id: '7' };
        case '/guilds/5/members/6':
          return { roles: [] };
        case '/guilds/5/roles':
          return [{ id: '5', permissions: String(PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY) }];
        case '/channels/10':
          return { guild_id: '5', type: 0, permission_overwrites: [] };
        case '/channels/10/messages': {
          const query = options!.query!;
          const limit = Number(query.get('limit'));
          const before = query.get('before');
          if (probeFails && limit === 1) throw new WebhookError(502);
          const available = [...ids, ...live].filter((id) => !before || id < before);
          return (gap && before === '1206' ? available.slice(-10) : available.slice(-limit)).reverse().map(raw);
        }
        default:
          throw new Error('unexpected route');
      }
    });
    try {
      const result = await api.replayHistory(platform, '10', '5', '6', {
        kind: 'catchup',
        after: '1000',
        before: '1206',
      });
      expect(result.entries.map(({ id }: ReplayEntry) => id)).toEqual(ids.slice(-200));
      expect(result).toMatchObject({ last: '1205', more: true });
      probeFails = true;
      const retained = await api.replayHistory(platform, '10', '5', '6', {
        kind: 'catchup',
        after: '1000',
        before: '1206',
      });
      expect(retained.entries).toEqual(result.entries);
      probeFails = false;
      gap = true;
      await expect(
        api.replayHistory(platform, '10', '5', '6', { kind: 'catchup', after: '1000', before: '1206' }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      get.mockRestore();
    }
  },
);

it.each([false, true])('recovers all directions through route and global HTTP 429s (forum=%s)', async (forum) => {
  const { bridge, store, discord, state } = setup({ deferOutbox: true }, false, () => NOW);
  const guild = '5';
  const bot = '6';
  const parents = forum ? ['10', '11'] : ['10', '11', '12'];
  const children = forum ? ['20', '21', '22', '23'] : [];
  const routes = new Map<string, number>();
  const missing = idAt(NOW - 1000);
  const cursor = idAt(NOW - 5000);
  const parentOf = (id: string) => (children.includes(id) ? '11' : undefined);
  const channel = (id: string) => ({
    id,
    name: id,
    guild_id: guild,
    type: parentOf(id) ? 11 : forum && id === '11' ? 15 : 0,
    parent_id: parentOf(id),
    owner_id: '7',
    last_message_id: missing,
    permission_overwrites: [],
    thread_metadata: { archive_timestamp: new Date(NOW - 2000).toISOString() },
  });
  const archived = forum
    ? [
        channel('23'),
        {
          ...channel('24'),
          parent_id: '11',
          type: 11,
          thread_metadata: { archive_timestamp: new Date(NOW - 25 * 3600_000).toISOString() },
        },
      ]
    : [];
  const response = (body: unknown, status = 200) => Response.json(body, { status }) as unknown as ResponseLike;
  let globalUntil = 0;
  let firstLimitedRoute: string | undefined;
  let violatedGlobalWait = false;
  const rateLimited = new Set<string>();
  const rest = new REST({
    api: 'https://history.test',
    version: '10',
    makeRequest: async (url) => {
      const request = new URL(url);
      const path = request.pathname.slice(4);
      routes.set(path, (routes.get(path) ?? 0) + 1);
      if (!globalUntil) {
        firstLimitedRoute = path;
        globalUntil = Date.now() + 30;
        return response({ retry_after: 0.03, global: true }, 429);
      }
      if (Date.now() < globalUntil) violatedGlobalWait = true;
      if (path === '/guilds/5') return response({ owner_id: '7' });
      if (path === '/guilds/5/members/6') return response({ roles: [] });
      if (path === '/guilds/5/roles')
        return response([{ id: guild, permissions: String(PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY) }]);
      if (path === '/guilds/5/threads/active') return response({ threads: children.slice(0, -1).map(channel) });
      if (path === '/channels/11/threads/archived/public') return response({ threads: archived, has_more: true });
      const match = /^\/channels\/(\d+)(\/messages)?$/.exec(path);
      if (!match) return response({ message: 'Unexpected route' }, 404);
      const id = match[1]!;
      if (!match[2]) return response(channel(id));
      if (!rateLimited.has(id)) {
        rateLimited.add(id);
        return response({ retry_after: 0.01 }, 429);
      }
      return response(
        BigInt(request.searchParams.get('before') ?? '0') <= BigInt(missing)
          ? []
          : [
              {
                id: missing,
                channel_id: id,
                type: 0,
                timestamp: new Date(NOW - 1000).toISOString(),
                content: 'missed',
                author: { id: '8', username: 'Alice' },
                attachments: [],
              },
            ],
      );
    },
  }).setToken('fake');
  Object.assign(discord, {
    botUserId: () => bot,
    channels: new ChannelApi(rest, 'discord', 'fake'),
    messages: new MessageApi(rest, undefined, 'fake'),
  });
  const expected = new Map<number, string>();
  for (const id of parents) {
    const link = store.createLink({
      discord: { channelId: id, guildId: guild, webhook: { id: id + '1', token: 't' } },
      fluxer: { channelId: '9' + id, guildId: '50', webhook: { id: '9' + id + '1', token: 't' } },
    });
    if (forum && id === '11') {
      for (const child of children) {
        const pair = store.createThreadLink(link.id, 'discord', child, '9' + child)!;
        store.advanceCatchup(link.id, 'discord', child, cursor);
        expected.set(pair.id, child);
      }
    } else {
      store.advanceCatchup(link.id, 'discord', id, cursor);
      expected.set(link.id, id);
    }
  }
  try {
    await bridge.catchup.ready('discord');
    expect(violatedGlobalWait).toBe(false);
    expect(rateLimited).toEqual(new Set(expected.values()));
    expect(routes.get('/guilds/5/members/6')).toBe(1);
    expect(routes.get('/guilds/5/roles')).toBe(1);
    expect(routes.get('/guilds/5') ?? 0).toBeLessThanOrEqual(2); // One extra if this route hit the global limit.
    for (const id of parents) {
      const route = '/channels/' + id;
      expect(routes.get(route)).toBe(route === firstLimitedRoute ? 2 : 1);
    }
    if (forum) expect(routes.get('/channels/11/threads/archived/public')).toBeUndefined();
    for (const id of expected.keys()) expect(store.outboxSource(id, 'discord', missing)?.replay).toEqual({});
    expect(state.logs.filter((log) => log.includes('skipped'))).toEqual([]);
  } finally {
    store.close();
  }
});

it('retries active discovery while linked thread recovery proceeds independently', async () => {
  vi.useFakeTimers();
  try {
    const { bridge, store, discord, message, d } = fixture(true);
    const cursor = idAt(NOW - 5000);
    const missed = idAt(NOW - 2000);
    store.advanceCatchup(1, 'discord', '', cursor);
    const pair = store.createThreadLink(1, 'discord', '123', '223')!;
    store.advanceCatchup(1, 'discord', '123', cursor);
    const discovered = {
      ...d.known.get('D1')!,
      id: '124',
      type: 11,
      parentId: 'D1',
      ownerId: '42',
      lastMessageId: missed,
    };
    d.known.set(discovered.id, discovered);
    d.activeThreads.mockRejectedValueOnce(new WebhookError(502)).mockResolvedValueOnce([discovered]);
    vi.spyOn(discord.messages, 'replayHistory').mockImplementation(async (_from, channel) => ({
      entries: channel === 'D1' ? [] : [entry(message(missed, 'missed', { channelId: channel }))],
      last: missed,
      more: false,
    }));
    const pass = bridge.catchup.ready('discord');
    await vi.advanceTimersByTimeAsync(0);
    expect(store.outboxSource(pair.id, 'discord', missed)).toBeDefined();
    expect(store.linkByChannel('discord', discovered.id)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    await pass;
    expect(d.activeThreads).toHaveBeenCalledTimes(2);
    const link = store.linkByChannel('discord', discovered.id)!;
    expect(store.outboxSource(link.id, 'discord', missed)).toBeDefined();
    store.close();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps resumed gateway events behind an in-flight replay and advances their cursor', async () => {
  const { bridge, store, discord, fluxer, message, advance } = fixture(true);
  const old = idAt(NOW - 5000);
  store.advanceCatchup(1, 'discord', 'D1', old);
  const blocked = gate();
  const reading = gate();
  const backlog = message(idAt(NOW - 1000), 'first outage');
  const held = message(idAt(NOW + 100), 'live before drop');
  const resumed = message(idAt(NOW + 1000), 'resumed event');
  const history = vi.spyOn(discord.messages, 'replayHistory').mockImplementationOnce(async () => {
    reading.release();
    await blocked.promise;
    return { entries: [entry(backlog)], last: backlog.id, more: false };
  });
  const first = bridge.catchup.ready('discord');
  await reading.promise;
  const beforeDrop = bridge.catchup.live(held);
  advance(2000);
  // A disconnect followed by RESUMED supplies gateway events without another READY.
  const afterResume = bridge.catchup.live(resumed);
  await tick();
  expect(store.outboxDirections()).toEqual([]);
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(old);
  blocked.release();
  await Promise.all([first, beforeDrop, afterResume]);
  await bridge.startOutbox();
  expect(history).toHaveBeenCalledTimes(1);
  expect(fluxer.sent.map(({ content }) => content)).toEqual(['first outage', 'live before drop', 'resumed event']);
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(resumed.id);
  store.close();
});

it('keeps held live behind a second READY and ignores a late failure of the old read', async () => {
  const { bridge, store, discord, fluxer, message, advance } = fixture(true);
  const old = idAt(NOW - 5000);
  store.advanceCatchup(1, 'discord', 'D1', old);
  const blocked = gate();
  const reading = gate();
  const replacement = gate();
  const backlog = message(idAt(NOW - 1000), 'first outage');
  const held = message(idAt(NOW + 100), 'live before drop');
  const missed = message(idAt(NOW + 1000), 'second outage');
  const live = message(idAt(NOW + 3000), 'live after READY');
  const history = vi
    .spyOn(discord.messages, 'replayHistory')
    .mockImplementationOnce(async () => {
      reading.release();
      await blocked.promise;
      throw new WebhookError(403);
    })
    .mockImplementationOnce(async () => {
      await replacement.promise;
      return { entries: [entry(backlog), entry(held), entry(missed)], last: missed.id, more: false };
    });
  const first = bridge.catchup.ready('discord');
  await reading.promise;
  const waiting = bridge.catchup.live(held);
  advance(2000);
  const second = bridge.catchup.ready('discord');
  const newest = bridge.catchup.live(live);
  blocked.release();
  await first;
  await tick();
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(old);
  expect(store.outboxDirections()).toEqual([]);
  expect(history.mock.calls[0]?.[4]).toEqual({ kind: 'catchup', after: old, before: idAt(NOW) });
  expect(history.mock.calls[1]?.[4]).toEqual({ kind: 'catchup', after: old, before: idAt(NOW + 2000) });
  replacement.release();
  await Promise.all([second, waiting, newest]);
  await bridge.startOutbox();
  expect(fluxer.sent.map(({ content }) => content)).toEqual([
    'first outage',
    'live before drop',
    'second outage',
    'live after READY',
  ]);
  expect(store.catchupCursor(1, 'discord', 'D1')).toBe(live.id);
  store.close();
});

it('starts each history deadline after admission to the four-read pool', async () => {
  vi.useFakeTimers();
  try {
    const { bridge, store, discord, message, state } = fixture(true);
    const pairs = Array.from({ length: 10 }, (_, index) => {
      const channel = String(100 + index);
      store.advanceCatchup(1, 'discord', channel, idAt(NOW - 5000));
      return store.createThreadLink(1, 'discord', channel, String(200 + index))!;
    });
    let active = 0;
    let peak = 0;
    const began = Date.now();
    const missed = idAt(NOW - 1000);
    vi.spyOn(discord.messages, 'replayGet').mockImplementation(async (_route, _query, deadline) => {
      if (Date.now() >= deadline!) throw new WebhookError(408);
    });
    vi.spyOn(discord.messages, 'replayHistory').mockImplementation(
      async (_from, channel, _guild, _bot, _range, get) => {
        peak = Math.max(peak, ++active);
        try {
          await new Promise<void>((resolve) => setTimeout(resolve, 45_000));
          await get!(`/channels/${channel}/messages`);
          return {
            entries: channel === 'D1' ? [] : [entry(message(missed, 'missed', { channelId: channel }))],
            last: missed,
            more: false,
          };
        } finally {
          active--;
        }
      },
    );
    const pass = bridge.catchup.ready('discord');
    await vi.advanceTimersByTimeAsync(135_000);
    await pass;
    expect(Date.now() - began).toBeGreaterThan(120_000);
    expect(peak).toBe(4);
    for (const pair of pairs) expect(store.outboxSource(pair.id, 'discord', missed)?.replay).toEqual({});
    expect(state.logs.filter((log) => log.includes('skipped'))).toEqual([]);
    store.close();
  } finally {
    vi.useRealTimers();
  }
});

it('lets a healthy fifth direction recover while four failing directions back off', async () => {
  vi.useFakeTimers();
  const { bridge, store, discord, message, d } = fixture(true);
  try {
    const old = idAt(NOW - 5000);
    store.advanceCatchup(1, 'discord', 'D1', old);
    let healthyId = 0;
    for (let index = 2; index <= 5; index++) {
      const channel = 'D' + index;
      const link = store.createLink({
        discord: { channelId: channel, guildId: 'DG', webhook: { id: 'd' + index, token: 't' } },
        fluxer: { channelId: 'F' + index, guildId: 'FG', webhook: { id: 'f' + index, token: 't' } },
      });
      d.known.set(channel, { ...d.known.get('D1')!, id: channel });
      store.advanceCatchup(link.id, 'discord', channel, old);
      healthyId = link.id;
    }
    const missed = message(idAt(NOW - 1000), 'missed', { channelId: 'D5' });
    const history = vi.spyOn(discord.messages, 'replayHistory').mockImplementation(async (_from, channel) => {
      if (channel !== 'D5') throw new WebhookError(502);
      return { entries: [entry(missed)], last: missed.id, more: false };
    });
    const pass = bridge.catchup.ready('discord');
    await vi.advanceTimersByTimeAsync(0);
    expect(history.mock.calls.map(([, channel]) => channel)).toEqual(['D1', 'D2', 'D3', 'D4', 'D5']);
    expect(store.outboxSource(healthyId, 'discord', missed.id)?.replay).toEqual({});
    expect(store.catchupCursor(1, 'discord', 'D1')).toBe(old);
    bridge.catchup.stop();
    await vi.advanceTimersByTimeAsync(1000);
    await pass;
  } finally {
    store.close();
    vi.useRealTimers();
  }
});
