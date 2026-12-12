import { setImmediate } from 'node:timers/promises';
import { RateLimitError } from '@discordjs/rest';
import { expect, it, vi } from 'vitest';
import { channelEvent } from '../../src/platforms/channel-events.js';
import { DiscordAdapter } from '../../src/platforms/discord.js';
import { FluxerAdapter } from '../../src/platforms/fluxer.js';
import { PERM } from '../../src/platforms/permissions.js';
import type { WebhookClient } from '../../src/platforms/webhook.js';
import { ChannelSync } from '../../src/sync/channels.js';
import { setup } from '../helpers/fakes.js';

function fixture() {
  let now = 100;
  const { store } = setup({}, true, () => now);
  const [link] = store.allLinks();
  const fake = (id: string) => {
    const pinned = new Map<string, number>();
    const state = { topic: id as string | null, type: 0 };
    return {
      pinned,
      state,
      botUserId: () => id,
      channels: {
        typing: vi.fn(async (_channel: string) => {}),
        pins: vi.fn(async () => new Map(pinned)),
        messagePinned: vi.fn(async (_channel: string, message: string) => pinned.has(message)),
        setPin: vi.fn(async (_channel: string, message: string, add: boolean) => {
          if (add) pinned.set(message, now);
          else pinned.delete(message);
        }),
        topic: vi.fn(async () => ({ ...state })),
        setTopic: vi.fn(async (_channel: string, value: string | null) => (state.topic = value)),
      },
    };
  };
  const discord = fake('1000');
  const fluxer = fake('2000');
  const log = vi.fn();
  const sync = new ChannelSync(store, { discord, fluxer }, log, () => now);
  return {
    store,
    link: link!,
    discord,
    fluxer,
    sync,
    log,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

it('mirrors new pins in both directions and only unpins recorded counterparts after a complete read', async () => {
  const { sync, discord, fluxer, store, link, log, advance } = fixture();
  const pin = (platform: 'discord' | 'fluxer') =>
    sync.handle({ kind: 'pins', platform, channelId: link.sides[platform].channelId });
  store.recordMessage(link.id, 'discord', 'old', 'old-copy');
  store.recordMessage(link.id, 'discord', 'd-one', 'f-one');
  store.recordMessage(link.id, 'fluxer', 'f-two', 'd-two');
  store.recordMessage(link.id, 'discord', 'd-one', 'split', { part: 1, uploads: [] });
  discord.pinned.set('old', 99);
  fluxer.pinned.set('split', 105);
  await sync.start(100);
  advance(10);
  discord.pinned.set('d-one', 105);
  fluxer.pinned.set('f-two', 104);
  await Promise.all([pin('discord'), pin('fluxer')]);
  expect(fluxer.channels.setPin.mock.calls).toEqual([['F1', 'f-one', true]]);
  expect(discord.channels.setPin.mock.calls).toEqual([['D1', 'd-two', true]]);
  expect(store.mirroredPins(link.id)).toHaveLength(2);

  discord.pinned.delete('d-one');
  discord.channels.pins.mockRejectedValueOnce(new Error('incomplete'));
  await pin('discord');
  expect(fluxer.pinned.has('f-one')).toBe(true);
  expect(log).toHaveBeenCalledWith('pins sync failed');
  await pin('discord');
  expect(fluxer.channels.setPin).toHaveBeenLastCalledWith('F1', 'f-one', false);
  expect(store.mirroredPins(link.id)).toEqual([{ discord: 'd-two', fluxer: 'f-two' }]);
  store.close();
});

it('isolates failed pin and unpin writes and stops attempting a deleted copy', async () => {
  const { sync, discord, fluxer, store, link, log } = fixture();
  const event = () => sync.handle({ kind: 'pins', platform: 'discord', channelId: 'D1' });
  await sync.start(100);
  for (const id of ['gone', 'forbidden', 'limit', 'tracked']) {
    store.recordMessage(link.id, 'discord', id, id + '-copy');
  }
  store.recordMessage(link.id, 'fluxer', 'healthy', 'healthy-copy');
  discord.pinned.set('gone', 100);
  discord.pinned.set('forbidden', 100);
  discord.pinned.set('limit', 100);
  fluxer.pinned.set('tracked-copy', 100);
  fluxer.pinned.set('healthy', 100);
  store.setMirroredPin(link.id, { discord: 'tracked', fluxer: 'tracked-copy' }, true);
  fluxer.channels.setPin.mockImplementation(async (_channel, message) => {
    if (message === 'gone-copy') throw { status: 404, code: 10008 };
    if (message === 'limit-copy') throw { status: 400, code: 30003 };
    throw { status: 403, code: 50013 };
  });

  await event();
  await event();
  expect(fluxer.channels.setPin.mock.calls.filter(([, id]) => id === 'gone-copy')).toHaveLength(1);
  expect(fluxer.channels.setPin).toHaveBeenCalledWith('F1', 'limit-copy', true);
  expect(fluxer.channels.setPin).toHaveBeenCalledWith('F1', 'tracked-copy', false);
  expect(discord.pinned.has('healthy-copy')).toBe(true);
  expect(store.mirroredPins(link.id)).toHaveLength(2);
  expect(store.mirroredPins(link.id)).toContainEqual({ discord: 'tracked', fluxer: 'tracked-copy' });
  expect(store.mirroredPins(link.id)).toContainEqual({ discord: 'healthy-copy', fluxer: 'healthy' });
  expect(log).toHaveBeenCalledTimes(1);
  store.close();
});

it.each(['discord', 'fluxer'] as const)('requires a message-level unpin confirmation on %s', async (from) => {
  const { sync, discord, fluxer, store, link } = fixture();
  const sides = { discord, fluxer };
  const to = from === 'discord' ? 'fluxer' : 'discord';
  const event = () => sync.handle({ kind: 'pins', platform: from, channelId: link.sides[from].channelId });
  store.recordMessage(link.id, from, 'source', 'copy');
  await sync.start(100);
  sides[from].pinned.set('source', 100);
  await event();
  sides[from].channels.pins.mockResolvedValue(new Map());
  await event();
  sides[from].channels.messagePinned.mockRejectedValueOnce({ status: 403 });
  sides[from].pinned.delete('source');
  await event();
  expect(sides[to].pinned.has('copy')).toBe(true);
  expect(store.mirroredPins(link.id)).toHaveLength(1);
  await event();
  expect(sides[to].pinned.has('copy')).toBe(false);
  expect(store.mirroredPins(link.id)).toHaveLength(0);
  store.close();
});

it.each(['already pinned', 'unreadable'] as const)(
  'leaves a target pin alone when the message is %s',
  async (state) => {
    const { sync, discord, fluxer, store, link } = fixture();
    const event = () => sync.handle({ kind: 'pins', platform: 'discord', channelId: 'D1' });
    store.recordMessage(link.id, 'discord', 'source', 'copy');
    await sync.start(100);
    discord.pinned.set('source', 100);
    fluxer.pinned.set('copy', 99);
    fluxer.channels.pins.mockResolvedValueOnce(new Map());
    if (state === 'unreadable') fluxer.channels.messagePinned.mockRejectedValueOnce({ status: 403 });

    await event();
    expect(fluxer.channels.messagePinned).toHaveBeenCalledWith('F1', 'copy');
    expect(fluxer.channels.setPin).not.toHaveBeenCalled();
    expect(store.mirroredPins(link.id)).toEqual([]);

    discord.pinned.delete('source');
    await event();
    expect(fluxer.pinned.has('copy')).toBe(true);
    store.close();
  },
);

it('catches an early pin when the outbox records part zero and ignores unrelated mappings', async () => {
  const { sync, discord, fluxer, store, link } = fixture();
  let delivery = Promise.resolve();
  store.onMessageMapped = (id, from, source, copy) => {
    delivery = sync.messageMapped(id, from, source, copy);
  };
  await sync.start(100);
  discord.pinned.set('early', 100);
  await sync.handle({ kind: 'pins', platform: 'discord', channelId: 'D1' });
  const reads = discord.channels.pins.mock.calls.length;
  store.recordOutboxPart(0, link.id, 'discord', 'unrelated', 'other', { part: 0, uploads: [] }, false, false, false);
  store.recordOutboxPart(0, link.id, 'discord', 'early', 'split', { part: 1, uploads: [] }, false, false, false);
  await delivery;
  expect(discord.channels.pins).toHaveBeenCalledTimes(reads);
  store.recordOutboxPart(0, link.id, 'discord', 'early', 'copy', { part: 0, uploads: [] }, false, false, false);
  await delivery;
  expect(discord.channels.pins).toHaveBeenCalledTimes(reads + 1);
  expect(fluxer.pinned.has('copy')).toBe(true);
  store.close();
});

it('relays typing independently with a per-target cooldown and filters bots and the bridge itself', async () => {
  const { sync, discord, fluxer, store, link, advance } = fixture();
  const type = (userId: string, bot: boolean | undefined, platform: 'discord' | 'fluxer' = 'discord') =>
    sync.handle({ kind: 'typing', platform, channelId: link.sides[platform].channelId, userId, bot });
  await type('1000', true);
  await type('1111', true);
  await type('1111', undefined);
  expect(fluxer.channels.typing).not.toHaveBeenCalled();
  await Promise.all([type('1111', false), type('1112', false), type('2222', false, 'fluxer')]);
  expect(fluxer.channels.typing).toHaveBeenCalledTimes(1);
  expect(discord.channels.typing).toHaveBeenCalledWith('D1');

  advance(8000);
  store.updateSettings(link.id, { bots: true });
  await type('1112', true);
  expect(fluxer.channels.typing).toHaveBeenCalledTimes(2);
  store.close();
});

it('baselines topics on enable, ignores unchanged updates and echoes, truncates and clears', async () => {
  const { sync, discord, fluxer, store, link } = fixture();
  const update = (platform: 'discord' | 'fluxer', topic: string | null) =>
    sync.handle({ kind: 'topic', platform, channelId: link.sides[platform].channelId, topic });
  await sync.start(100);
  store.updateSettings(link.id, { topic: true });
  await sync.settingsChanged(link.id, 'topic');
  await update('discord', discord.state.topic);
  expect(fluxer.channels.setTopic).not.toHaveBeenCalled();
  discord.state.topic = 'a'.repeat(1023) + '💬';
  await update('discord', discord.state.topic);
  expect(fluxer.channels.setTopic).toHaveBeenCalledWith('F1', 'a'.repeat(1023));
  await update('fluxer', fluxer.state.topic);
  expect(discord.channels.setTopic).not.toHaveBeenCalled();
  fluxer.state.topic = null;
  await update('fluxer', null);
  expect(discord.channels.setTopic).toHaveBeenCalledWith('D1', null);
  store.close();
});

it.each(['final change', '1000'])('keeps the latest source topic (%s) during a PATCH and its echo', async (latest) => {
  const { sync, discord, fluxer, store, link } = fixture();
  store.updateSettings(link.id, { topic: true });
  await sync.start(100);
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  const update = (platform: 'discord' | 'fluxer', topic: string | null | undefined) =>
    sync.handle({ kind: 'topic', platform, channelId: link.sides[platform].channelId, topic });
  fluxer.channels.setTopic.mockImplementationOnce(async (_channel, topic) => {
    fluxer.state.topic = topic;
    started.resolve();
    await response.promise;
    return topic;
  });
  discord.state.topic = 'intermediate';
  const first = update('discord', 'intermediate');
  await started.promise;
  discord.state.topic = latest;
  const second = update('discord', latest);
  const echo = update('fluxer', 'intermediate');
  const partialEcho = update('fluxer', undefined);
  response.resolve();
  await Promise.all([first, second, echo, partialEcho]);
  await update('fluxer', latest);
  expect(fluxer.state.topic).toBe(latest);
  expect(fluxer.channels.setTopic.mock.calls).toEqual([
    ['F1', 'intermediate'],
    ['F1', latest],
  ]);
  expect(discord.channels.setTopic).not.toHaveBeenCalled();
  store.close();
});

it.each([
  ['fluxer', 'new topic'],
  ['fluxer', undefined],
  ['discord', '1000'],
  ['discord', undefined],
] as const)('keeps the topic retry after a %s update with topic %s', async (platform, topic) => {
  const { sync, discord, fluxer, store, link } = fixture();
  store.updateSettings(link.id, { topic: true });
  await sync.start(100);
  discord.channels.setTopic.mockRejectedValueOnce(
    new RateLimitError({
      timeToReset: 1000,
      retryAfter: 1000,
      limit: 1,
      method: 'PATCH',
      hash: 'test',
      url: 'https://example.test',
      route: '/channels/:id',
      majorParameter: 'D1',
      global: false,
      sublimitTimeout: 0,
      scope: 'user',
    }),
  );
  fluxer.state.topic = 'new topic';
  const delivery = sync.handle({ kind: 'topic', platform: 'fluxer', channelId: 'F1', topic: 'new topic' });
  try {
    await setImmediate();
    expect(discord.channels.setTopic).toHaveBeenCalledTimes(1);
    const update = sync.handle({ kind: 'topic', platform, channelId: link.sides[platform].channelId, topic });
    await setImmediate();
    expect(discord.channels.setTopic).toHaveBeenCalledTimes(1);
    await Promise.all([delivery, update]);
    expect(discord.channels.setTopic.mock.calls).toEqual([
      ['D1', 'new topic'],
      ['D1', 'new topic'],
    ]);
    expect(discord.state.topic).toBe('new topic');
  } finally {
    await sync.stop();
    store.close();
  }
});

it('extracts channel references and guild typing identity from dispatch payloads', () => {
  expect(
    channelEvent('discord', 'TYPING_START', {
      channel_id: '123',
      user_id: '456',
      member: { user: { id: '456', bot: true } },
    }),
  ).toEqual({ kind: 'typing', channelId: '123', userId: '456', bot: true, platform: 'discord' });
  expect(channelEvent('fluxer', 'CHANNEL_UPDATE', { id: '123', topic: null })).toEqual({
    kind: 'topic',
    channelId: '123',
    topic: null,
    platform: 'fluxer',
  });
});

it.each(['discord', 'fluxer'] as const)('checks history permissions and pin routes on %s', async (platform) => {
  const limits = { maxContent: 2000, maxUploadBytes: 1000, maxFiles: 10 };
  const webhooks = {} as WebhookClient;
  const adapter =
    platform === 'discord'
      ? new DiscordAdapter('fake', webhooks, limits, [])
      : new FluxerAdapter('fake', 'https://fluxer.com/api/v1', webhooks, limits, [], true);
  let permissions = PERM.VIEW_CHANNEL;
  let pinned: unknown = false;
  const t = (s: number) => new Date(s).toISOString();
  const entry = (id: string, time: number) => ({ message: { id }, pinned_at: t(time) });
  let nextItems = [entry('102', 2), entry('103', 2), entry('104', 1)];
  const get = vi.spyOn(adapter.rest, 'get').mockImplementation(async (route, options) => {
    switch (route) {
      case '/guilds/5':
        return { owner_id: '1' };
      case '/guilds/5/members/6':
        return { roles: [] };
      case '/guilds/5/roles':
        return [{ id: '5', permissions: String(permissions) }];
      case '/channels/7':
        return { guild_id: '5', permission_overwrites: [] };
      case '/channels/7/messages/101':
        return { id: '101', channel_id: '7', pinned };
      case '/channels/7/messages/pins':
        return options?.query?.get('before') === t(3)
          ? { has_more: false, items: nextItems }
          : { has_more: true, items: [entry('101', 3), entry('102', 2)] };
      default:
        throw new Error('unexpected route');
    }
  });
  await expect(adapter.channels.pins('7', '5', '6')).rejects.toThrow('pin history is unavailable');
  expect(get.mock.calls.map(([route]) => route)).not.toContain('/channels/7/messages/pins');
  permissions |= PERM.READ_MESSAGE_HISTORY;
  await expect(adapter.channels.pins('7', '5', '6')).resolves.toEqual(
    new Map([
      ['101', 3],
      ['102', 2],
      ['103', 2],
      ['104', 1],
    ]),
  );
  nextItems = [entry('104', 1)];
  await expect(adapter.channels.pins('7', '5', '6')).rejects.toThrow('incomplete pin history');

  await expect(adapter.channels.messagePinned('7', '101')).resolves.toBe(false);
  pinned = undefined;
  await expect(adapter.channels.messagePinned('7', '101')).rejects.toThrow('invalid message pin state');

  const put = vi.spyOn(adapter.rest, 'put').mockResolvedValue(undefined);
  const remove = vi.spyOn(adapter.rest, 'delete').mockResolvedValue(undefined);
  const route = '/channels/7/' + (platform === 'discord' ? 'messages/pins' : 'pins') + '/101';
  await adapter.channels.setPin('7', '101', true);
  await adapter.channels.setPin('7', '101', false);
  expect(put).toHaveBeenCalledWith(route);
  expect(remove).toHaveBeenCalledWith(route);
});
