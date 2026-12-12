import { REST } from '@discordjs/rest';
import { describe, expect, it, vi } from 'vitest';
import { MessageApi } from '../../src/platforms/message-api.js';
import type { ReactionEvent } from '../../src/types.js';
import { reaction } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

it('mirrors reactions in both directions and removes only the last human reaction, with loop protection', async () => {
  const { bridge, discord, fluxer } = setup();
  fluxer.limits.maxContent = 12;
  const source = msg({ content: 'a'.repeat(21) });
  await bridge.handleMessage(source);
  const emoji = { name: 'wave', id: '123' };
  const react = (event: ReactionEvent) => bridge.handleEvent({ kind: 'reaction', message: event });
  fluxer.emojis.set('wave', 'wave:456');
  const base = { platform: 'discord', channelId: 'D1', id: source.id, emoji, userId: 'human' } as const;
  await react({ ...base, kind: 'add', userId: discord.botUserId() });
  await react({ ...base, kind: 'add' });
  discord.reactorIds = ['discord-bot', 'still-here'];
  await react({ ...base, kind: 'remove' });
  expect(fluxer.reactions).toEqual([{ id: 'fluxer-out-1', emoji: 'wave:456', add: true }]);
  discord.reactorIds = ['discord-bot'];
  await react({ ...base, kind: 'remove' });
  expect(fluxer.reactions[1]).toEqual({ id: 'fluxer-out-1', emoji: 'wave:456', add: false });
  const copy = { platform: 'fluxer', channelId: 'F1', id: 'fluxer-out-2' } as const;
  await react({ ...copy, kind: 'add', emoji: { name: '👋' }, userId: 'human' });
  await react({ ...copy, kind: 'clear' });
  expect(discord.reactions).toEqual([
    { id: source.id, emoji: '👋', add: true },
    { id: source.id, emoji: '👋', add: false },
  ]);
});

describe('reactions', () => {
  const thumbs = { name: '👍' };

  it('keeps the mirrored reaction while another part of the copy still has one', async () => {
    const { bridge, discord, fluxer } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(15) });
    await bridge.handleMessage(source);
    const part1 = fluxerMsg({ id: 'fluxer-out-1' });
    const part2 = fluxerMsg({ id: 'fluxer-out-2' });
    await bridge.handleEvent(reaction(part1, 'add', thumbs, 'u1'));
    await bridge.handleEvent(reaction(part2, 'add', thumbs, 'u2'));
    await bridge.handleEvent(reaction(part1, 'remove', thumbs, 'u1'));
    expect(discord.reactions.filter((item) => !item.add)).toEqual([]);
    await bridge.handleEvent(reaction(part2, 'remove', thumbs, 'u2'));
    expect(discord.reactions.at(-1)).toEqual({ id: source.id, emoji: '👍', add: false });
  });

  it('does not echo its own reactions in either direction', async () => {
    const { bridge, discord, fluxer } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    const copy = fluxerMsg({ id: 'fluxer-out-1' });
    await bridge.handleEvent(reaction(source, 'add', thumbs, 'human'));
    await bridge.handleEvent(reaction(copy, 'add', thumbs, 'fluxer-bot'));
    await bridge.handleEvent(reaction(copy, 'remove', thumbs, 'fluxer-bot'));
    expect(fluxer.reactions).toHaveLength(1);
    expect(discord.reactions).toEqual([]);
  });

  it('removes only the cleared emoji on REMOVE_EMOJI', async () => {
    const { bridge, fluxer } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    await bridge.handleEvent(reaction(source, 'add', thumbs, 'u'));
    await bridge.handleEvent(reaction(source, 'add', { name: '👋' }, 'u'));
    await bridge.handleEvent(reaction(source, 'clear-emoji', thumbs));
    expect(fluxer.reactions.slice(2)).toEqual([{ id: 'fluxer-out-1', emoji: '👍', add: false }]);
  });

  it('only logs IDs when the custom emoji does not exist on the other side', async () => {
    const { bridge, fluxer, state } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    await bridge.handleEvent(reaction(source, 'add', { name: 'secretemoji', id: '9' }, 'u'));
    expect(fluxer.reactions).toEqual([]);
    expect(state.logs).toEqual(['reaction emoji unavailable discord msg=' + source.id]);
  });
});

it('does not resolve or add an emoji again when another user reacts', async () => {
  const { bridge, fluxer } = setup();
  const source = msg();
  await bridge.handleMessage(source);
  let lookups = 0;
  fluxer.messages.matchingEmoji = async () => {
    lookups++;
    return 'wave:42';
  };
  const emoji = { name: 'wave', id: '32' };
  await bridge.handleEvent(reaction(source, 'add', emoji, 'first'));
  await bridge.handleEvent(reaction(source, 'add', emoji, 'second'));
  expect(lookups).toBe(1);
  expect(fluxer.reactions).toEqual([{ id: 'fluxer-out-1', emoji: 'wave:42', add: true }]);
});

it('reconciles an add coalesced with a remove when another human still reacts', async () => {
  const { bridge, discord, fluxer } = setup();
  const source = msg();
  await bridge.handleMessage(source);
  const emoji = { name: '👍' };
  discord.reactorIds = ['human-a'];
  await Promise.all([
    bridge.handleEvent(reaction(source, 'add', emoji, 'human-a')),
    bridge.handleEvent(reaction(source, 'remove', emoji, 'human-b')),
  ]);
  expect(fluxer.reactions).toEqual([{ id: 'fluxer-out-1', emoji: '👍', add: true }]);
});

it.each([10014, 'UNKNOWN_EMOJI'])('refreshes a stale custom emoji and saves the replacement ID (%s)', async (code) => {
  const { bridge, fluxer, store } = setup();
  const rest = new REST();
  fluxer.messages = new MessageApi(rest);
  const get = vi
    .spyOn(rest, 'get')
    .mockResolvedValueOnce([{ id: 'old', name: 'wave' }])
    .mockResolvedValueOnce([{ id: 'new', name: 'wave' }]);
  const put = vi
    .spyOn(rest, 'put')
    .mockRejectedValueOnce(Object.assign(new Error('unknown emoji'), { code }))
    .mockResolvedValueOnce({});
  const source = msg();
  const emoji = { name: 'wave', id: 'source' };
  await bridge.handleMessage(source);
  await fluxer.messages.matchingEmoji('FG', emoji);
  await bridge.handleEvent(reaction(source, 'add', emoji, 'human'));
  expect(put.mock.calls.map(([route]) => route)).toEqual([
    '/channels/F1/messages/fluxer-out-1/reactions/wave%3Aold/@me',
    '/channels/F1/messages/fluxer-out-1/reactions/wave%3Anew/@me',
  ]);
  expect(get).toHaveBeenCalledTimes(2);
  expect(store.mirroredReactions('discord', source.id)).toMatchObject([{ target: 'wave:new' }]);
});
