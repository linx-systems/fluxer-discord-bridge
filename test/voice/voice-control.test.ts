import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Commands } from '../../src/commands.js';
import { Store } from '../../src/store/store.js';
import { VoiceControl } from '../../src/voice/control.js';
import { setup } from '../helpers/fakes.js';

class FakeMedia extends EventEmitter {
  connected = true;
  send = vi.fn();
  kill = vi.fn();
}

const media = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('node:child_process', () => ({ fork: media.fork }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('voice control', () => {
  it('ignores bots, gives the occupied Discord channel the guild slot and backs off after a media crash', async () => {
    vi.useFakeTimers();
    const child = new FakeMedia();
    media.fork.mockReturnValue(child);
    const store = new Store(':memory:');
    const gateway = {
      rest: {} as never,
      botUserId: () => 'local-bot',
      sendVoice: vi.fn(),
      sendMessage: vi.fn(async () => {}),
    };
    const voice = new VoiceControl(store, { discord: gateway, fluxer: gateway }, () => {});
    const webhook = { id: 'hook', token: 'token' };
    const make = (channelId: string) =>
      store.createLink({
        discord: { channelId, guildId: 'DG', webhook },
        fluxer: { channelId: `F${channelId}`, guildId: 'FG', webhook },
      });
    try {
      const first = make('D1');
      const second = make('D2');
      for (const link of [first, second])
        store.updateSettings(link.id, { voice: true, voiceConsent: { discord: true, fluxer: true } });
      voice.dispatch('discord', { t: 'READY', d: {} });
      voice.dispatch('fluxer', { t: 'READY', d: {} });
      const enter = (channel_id: string, user_id: string, bot: boolean) =>
        voice.dispatch('discord', {
          t: 'VOICE_STATE_UPDATE',
          d: { guild_id: 'DG', channel_id, user_id, member: { user: { id: user_id, bot } } },
        });
      enter('D1', 'other-bot', true);
      voice.changed(first.id);
      expect(media.fork).not.toHaveBeenCalled();
      enter('D1', 'human-one', false);
      enter('D2', 'human-two', false);
      voice.changed(first.id);
      expect(media.fork).toHaveBeenCalledTimes(1);
      expect(voice.status(second.id)).toContain('active voice link');
      child.emit('message', { type: 'discord-send', channelId: 'D1' });
      expect(gateway.sendVoice).toHaveBeenCalledWith('DG', 'D1');
      child.emit('exit', 1);
      expect(gateway.sendVoice).toHaveBeenLastCalledWith('DG', null);
      expect(store.linkById(first.id)?.settings.enabled).toBe(true);
      store.updateSettings(second.id, { voice: false });
      await vi.advanceTimersByTimeAsync(500);
      expect(media.fork).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(media.fork).toHaveBeenCalledTimes(2);
      child.emit('message', { type: 'ready', ready: true, revision: 1 });
      await vi.advanceTimersByTimeAsync(30_500);
      child.emit('message', { type: 'ready', ready: false, revision: 1 });
      await vi.advanceTimersByTimeAsync(14_500);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(voice.status(first.id)).toBe('connecting');
      await vi.advanceTimersByTimeAsync(500);
      expect(child.kill).toHaveBeenCalledTimes(2);
      expect(store.linkById(first.id)?.settings.voice).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(media.fork).toHaveBeenCalledTimes(3);
      store.updateSettings(first.id, { voice: false });
      voice.changed(first.id);
      expect(child.kill).toHaveBeenCalledTimes(3);
    } finally {
      await voice.stop();
      store.close();
    }
  });

  it('keeps Discord connected when Fluxer presence changes, then persists a Discord moderator stop', async () => {
    vi.useFakeTimers();
    const child = new FakeMedia();
    media.fork.mockReturnValue(child);
    const store = new Store(':memory:');
    const discord = {
      rest: {} as never,
      botUserId: () => 'discord-bot',
      sendVoice: vi.fn(),
      sendMessage: vi.fn(async () => {}),
    };
    const get = vi.fn(async () => ({ user: { id: 'existing-human' } }));
    const fluxer = {
      rest: { get } as never,
      botUserId: () => 'fluxer-bot',
      sendVoice: vi.fn(),
      sendMessage: vi.fn(async () => {}),
    };
    const voice = new VoiceControl(store, { discord, fluxer }, () => {});
    const webhook = { id: 'hook', token: 'token' };
    const discordOwnState = (channel_id: string | null, mute = false, deaf = false, suppress = false) =>
      voice.dispatch('discord', {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: 'DG', channel_id, user_id: 'discord-bot', mute, deaf, suppress },
      });
    try {
      const link = store.createLink({
        discord: { channelId: 'D', guildId: 'DG', webhook },
        fluxer: { channelId: 'F', guildId: 'FG', webhook },
      });
      store.updateSettings(link.id, { voice: true, voiceConsent: { discord: true, fluxer: true } });
      voice.dispatch('discord', { t: 'READY', d: {} });
      voice.dispatch('fluxer', { t: 'READY', d: {} });
      voice.dispatch('discord', {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: 'DG', channel_id: 'D', user_id: 'human', member: { user: { id: 'human' } } },
      });
      voice.changed(link.id);
      child.emit('message', { type: 'discord-send', channelId: 'D' });
      discordOwnState('D', false, false, true);
      expect(voice.status(link.id)).toContain('audio to discord paused');
      expect(child.send).toHaveBeenCalledWith(
        { type: 'discord-restrictions', value: { mute: true, deaf: false } },
        expect.any(Function),
      );
      discordOwnState('D');
      expect(voice.status(link.id)).not.toContain('paused');
      expect(discord.sendVoice.mock.calls).toEqual([['DG', 'D']]);
      discord.sendMessage.mockClear();
      fluxer.sendMessage.mockClear();
      child.emit('message', { type: 'ready', ready: true, revision: 1 });
      voice.dispatch('fluxer', {
        t: 'GUILD_CREATE',
        d: { id: 'FG', voice_states: [{ channel_id: 'F', user_id: 'existing-human', connection_id: 'existing' }] },
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(get).toHaveBeenCalledWith('/guilds/FG/members/existing-human');
      expect(fluxer.sendVoice).toHaveBeenCalledWith('FG', 'F');
      voice.dispatch('fluxer', {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: 'FG', channel_id: 'F', user_id: 'fluxer-bot', connection_id: 'bot-connection', mute: true },
      });
      voice.dispatch('fluxer', {
        t: 'VOICE_SERVER_UPDATE',
        d: {
          guild_id: 'FG',
          channel_id: 'F',
          connection_id: 'bot-connection',
          endpoint: 'wss://test.invalid',
          token: 'grant',
        },
      });
      expect(child.send.mock.calls.slice(-2).map(([message]) => message.type)).toEqual([
        'fluxer-state',
        'fluxer-server',
      ]);
      expect(voice.status(link.id)).toContain('audio to fluxer paused');
      expect(store.linkById(link.id)?.settings.voice).toBe(true);
      discord.sendMessage.mockClear();
      fluxer.sendMessage.mockClear();
      voice.dispatch('fluxer', {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: 'FG', channel_id: null, user_id: 'existing-human', connection_id: 'existing' },
      });
      await vi.advanceTimersByTimeAsync(4000);
      expect(fluxer.sendVoice).toHaveBeenLastCalledWith('FG', null, 'bot-connection');
      expect(discord.sendVoice.mock.calls).toEqual([['DG', 'D']]);
      expect(child.kill).not.toHaveBeenCalled();
      expect(media.fork).toHaveBeenCalledOnce();

      discordOwnState('D', true, true);
      discordOwnState('D', true, true);
      expect(store.linkById(link.id)?.settings.voice).toBe(true);
      expect(voice.status(link.id)).toContain('audio to discord paused; audio from discord paused');
      expect(discord.sendVoice.mock.calls).toEqual([['DG', 'D']]);
      expect(discord.sendMessage).toHaveBeenCalledOnce();
      expect(fluxer.sendMessage).toHaveBeenCalledOnce();
      discordOwnState('D');
      expect(voice.status(link.id)).not.toContain('paused');
      expect(child.send).toHaveBeenCalledWith(
        { type: 'discord-restrictions', value: { mute: false, deaf: false } },
        expect.any(Function),
      );
      discord.sendMessage.mockClear();
      fluxer.sendMessage.mockClear();
      discordOwnState(null);
      expect(store.linkById(link.id)?.settings).toMatchObject({ voice: false, voiceConsent: { fluxer: true } });
      expect(store.linkById(link.id)?.settings.voiceConsent).not.toHaveProperty('discord');
      expect(discord.sendVoice).toHaveBeenLastCalledWith('DG', null);
      expect(discord.sendMessage).toHaveBeenCalledOnce();
      expect(fluxer.sendMessage).toHaveBeenCalledOnce();
      discordOwnState(null);
      await vi.advanceTimersByTimeAsync(30000);
      expect(media.fork).toHaveBeenCalledOnce();
    } finally {
      await voice.stop();
      store.close();
    }
  });

  it.each([
    'gateway first',
    'media first',
    'gateway only',
    'media only',
    'late gateway',
    'removed by media',
    'gateway loss after exit',
  ])('handles Fluxer exits (%s)', async (order) => {
    vi.useFakeTimers();
    const child = new FakeMedia();
    media.fork.mockReturnValue(child);
    const store = new Store(':memory:');
    const gateway = {
      rest: {} as never,
      botUserId: () => 'bot',
      sendVoice: vi.fn(),
      sendMessage: vi.fn(async () => {}),
    };
    const voice = new VoiceControl(store, { discord: gateway, fluxer: gateway }, () => {});
    const webhook = { id: 'hook', token: 'token' };
    const dispatch = (t: string, d: Record<string, unknown>) => voice.dispatch('fluxer', { t, d });
    try {
      const link = store.createLink({
        discord: { channelId: 'D', guildId: 'DG', webhook },
        fluxer: { channelId: 'F', guildId: 'FG', webhook },
      });
      store.updateSettings(link.id, { voice: true, voiceConsent: { discord: true, fluxer: true } });
      dispatch('READY', { guilds: [{ id: 'FG', voice_states: [] }] });
      dispatch('VOICE_STATE_UPDATE', {
        guild_id: 'FG',
        channel_id: 'F',
        user_id: 'human',
        connection_id: 'human-connection',
        member: { user: { id: 'human' } },
      });
      voice.changed(link.id);
      await vi.advanceTimersByTimeAsync(0);
      dispatch('VOICE_SERVER_UPDATE', {
        guild_id: 'FG',
        channel_id: 'F',
        connection_id: 'bot-connection',
        endpoint: 'wss://test.invalid',
        token: 'grant',
      });
      child.emit('message', { type: 'ready', ready: true, revision: 1 });
      const mediaExit = () =>
        child.emit('message', {
          type: 'failure',
          fluxerConnection: 'bot-connection',
          fluxerRemoved: order === 'removed by media',
          reason: 'Fluxer disconnected',
        });
      expect(child.send.mock.calls.at(-1)?.[0].type).toBe('fluxer-server');
      const own = (connection_id: string) =>
        dispatch('VOICE_STATE_UPDATE', {
          guild_id: 'FG',
          channel_id: 'F',
          user_id: 'bot',
          connection_id,
        });
      own('other-connection');
      expect(child.send.mock.calls.at(-1)?.[0].type).toBe('fluxer-server');
      own('bot-connection');
      expect(child.send.mock.calls.at(-1)?.[0]).toEqual({
        type: 'fluxer-state',
        connection: 'bot-connection',
        value: { mute: false, deaf: false },
      });
      if (order === 'media first' || order === 'media only' || order === 'late gateway' || order === 'removed by media')
        mediaExit();
      expect(store.linkById(link.id)?.settings.voice).toBe(true);
      const state = (channel_id: string | null) =>
        dispatch('VOICE_STATE_UPDATE', {
          guild_id: 'FG',
          channel_id,
          user_id: 'bot',
          connection_id: 'bot-connection',
        });
      if (order === 'late gateway') {
        await vi.advanceTimersByTimeAsync(4000);
        expect(media.fork).toHaveBeenCalledOnce();
      }
      if (order === 'removed by media') {
        await vi.advanceTimersByTimeAsync(11_000);
        expect(voice.status(link.id)).toContain('Fluxer paused');
        expect(media.fork).toHaveBeenCalledOnce();
      }
      if (order !== 'media only') {
        state(null);
        expect(voice.status(link.id)).toContain('Fluxer paused');
      }
      if (order === 'gateway loss after exit') {
        voice.gatewayLost('fluxer');
        dispatch('READY', { guilds: [{ id: 'FG' }] });
      }
      if (order === 'gateway first') mediaExit();

      await vi.advanceTimersByTimeAsync(3000);
      expect(store.linkById(link.id)?.settings).toMatchObject({
        voice: true,
        voiceConsent: { discord: true, fluxer: true },
      });
      expect(child.kill).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1000);
      if (order === 'media only') {
        expect(media.fork).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(7000);
        expect(gateway.sendVoice).toHaveBeenCalledWith('FG', null, 'bot-connection');
        expect(media.fork).toHaveBeenCalledTimes(2);
      } else {
        expect(voice.status(link.id)).toContain('Fluxer paused');
        expect(media.fork).toHaveBeenCalledOnce();
        expect(gateway.sendMessage).toHaveBeenCalledTimes(2);
        if (order === 'gateway loss after exit') return;
        if (order === 'gateway only') {
          for (const patch of [
            { enabled: false },
            { enabled: true },
            { voice: false, voiceConsent: { fluxer: true } },
            { voice: true, voiceConsent: { discord: true, fluxer: true } },
          ] as const) {
            store.updateSettings(link.id, patch);
            voice.changed(link.id);
          }
          expect(voice.status(link.id)).toContain('Fluxer paused');
          expect(media.fork).toHaveBeenCalledOnce();
          // Turning voice off and approving it again rejoins without emptying the channel.
          store.updateSettings(link.id, { voice: false, voiceConsent: {} });
          voice.changed(link.id);
          store.updateSettings(link.id, { voice: true, voiceConsent: { discord: true, fluxer: true } });
          voice.changed(link.id);
          await vi.advanceTimersByTimeAsync(1000);
          expect(voice.status(link.id)).not.toContain('Fluxer paused');
          expect(media.fork).toHaveBeenCalledTimes(2);
          return;
        }
        dispatch('VOICE_STATE_UPDATE', {
          guild_id: 'FG',
          channel_id: null,
          user_id: 'human',
          connection_id: 'human-connection',
        });
        await vi.advanceTimersByTimeAsync(4000);
        expect(voice.status(link.id)).toBe('waiting for participants');
        dispatch('VOICE_STATE_UPDATE', {
          guild_id: 'FG',
          channel_id: 'F',
          user_id: 'human',
          connection_id: 'human-connection',
          member: { user: { id: 'human' } },
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(media.fork).toHaveBeenCalledTimes(2);
      }
    } finally {
      const stopped = voice.stop();
      await vi.advanceTimersByTimeAsync(2000);
      await stopped;
      store.close();
    }
  });

  it('drops an encrypted Fluxer grant without passing it to the media process', async () => {
    const child = new FakeMedia();
    media.fork.mockReturnValue(child);
    const store = new Store(':memory:');
    const gateway = {
      rest: {} as never,
      botUserId: () => 'local-bot',
      sendVoice: vi.fn(),
      sendMessage: vi.fn(async () => {}),
    };
    vi.useFakeTimers();
    const voice = new VoiceControl(store, { discord: gateway, fluxer: gateway }, () => {});
    const webhook = { id: 'hook', token: 'token' };
    try {
      const link = store.createLink({
        discord: { channelId: 'D', guildId: 'DG', webhook },
        fluxer: { channelId: 'F', guildId: 'FG', webhook },
      });
      store.updateSettings(link.id, { voice: true, voiceConsent: { discord: true, fluxer: true } });
      voice.dispatch('discord', { t: 'READY', d: {} });
      voice.dispatch('fluxer', { t: 'READY', d: {} });
      voice.dispatch('fluxer', {
        t: 'VOICE_STATE_UPDATE',
        d: { guild_id: 'FG', channel_id: 'F', user_id: 'one', member: { user: { id: 'one' } } },
      });
      voice.changed(link.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(gateway.sendVoice).toHaveBeenCalledWith('FG', 'F');
      voice.dispatch('fluxer', {
        t: 'VOICE_SERVER_UPDATE',
        d: {
          guild_id: 'FG',
          channel_id: 'F',
          connection_id: 'c',
          endpoint: 'wss://test.invalid',
          token: 'grant',
          e2ee_key: 'key',
        },
      });
      await vi.advanceTimersByTimeAsync(1300);
      expect(child.send.mock.calls.some(([message]) => message.type === 'fluxer-server')).toBe(false);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(gateway.sendVoice).toHaveBeenLastCalledWith('FG', null, 'c');
      expect(voice.status(link.id)).toContain('encrypted');
    } finally {
      await voice.stop();
      store.close();
    }
  });

  it('requires validation, announces activation on both sides and stops on disable', async () => {
    const { store, discord, fluxer, bridge } = setup();
    try {
      const validate = vi
        .fn<() => Promise<string | undefined>>()
        .mockResolvedValueOnce('Connect and Speak required')
        .mockResolvedValue(undefined);
      const changed = vi.fn();
      const commands = new Commands(store, { discord, fluxer }, async () => true, undefined, undefined, {
        validate,
        changed,
        status: () => 'connected',
      });
      const ctx = bridge.contextFor({ platform: 'discord', channelId: 'D1', guildId: 'DG', userId: 'user' });
      expect(await commands.run(ctx, 'config', ['voice', 'on'])).toBe('Connect and Speak required');
      expect(store.linkByChannel('discord', 'D1')?.settings.voice).toBe(false);
      expect(await commands.run(ctx, 'config', ['voice', 'on'])).toContain('Waiting for Fluxer');
      expect(store.linkByChannel('discord', 'D1')?.settings.voice).toBe(false);
      expect(await commands.run(ctx, 'status', [])).toContain('approval missing: Fluxer');
      const fluxerContext = { ...ctx, platform: 'fluxer' as const, channelId: 'F1' };
      expect(await commands.run(fluxerContext, 'config', ['voice', 'on'])).toBe('voice is now on.');
      expect(discord.texts.at(-1)?.content).toContain('never recorded');
      expect(fluxer.texts.at(-1)?.content).toContain('never recorded');
      expect(await commands.run(ctx, 'status', [])).toContain('Voice: connected');
      await commands.run(ctx, 'config', ['enabled', 'off']);
      expect(changed).toHaveBeenCalledTimes(3);
      expect(discord.texts.at(-1)?.content).toContain('no longer relayed');
      expect(fluxer.texts.at(-1)?.content).toContain('no longer relayed');
      await commands.run(fluxerContext, 'config', ['voice', 'off']);
      expect(store.linkByChannel('discord', 'D1')?.settings.voiceConsent).toEqual({});
    } finally {
      store.close();
    }
  });
});
