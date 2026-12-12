import { REST } from '@discordjs/rest';
import type { WebSocketManager } from '@discordjs/ws';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connectGateway } from '../src/platforms/gateway.js';
import { gate, tick } from './helpers/events.js';
import { msg } from './helpers/fakes.js';

it.each([4004, 4010, 4011, 4012, 4013, 4014])('reports gateway close %i before READY', async (code) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected local gateway address');
  const rest = new REST();
  vi.spyOn(rest, 'get').mockResolvedValue({
    url: `ws://127.0.0.1:${address.port}`,
    shards: 1,
    session_start_limit: { remaining: 1, max_concurrency: 1 },
  });
  server.on('connection', (ws) => ws.close(code));
  const onFatalClose = vi.fn();
  let manager: WebSocketManager | undefined;
  try {
    await expect(
      connectGateway({
        rest,
        token: 'test',
        intents: 0,
        version: '10',
        onDispatch: vi.fn(),
        onError: vi.fn(),
        onManager: (ws) => {
          manager = ws;
        },
        onFatalClose,
      }),
    ).rejects.toThrow(`fatal gateway close: ${code}`);
    expect(onFatalClose).toHaveBeenCalledExactlyOnceWith(code);
  } finally {
    await manager?.destroy();
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

it.each([false, true])(
  'stops intake and closes SQLite after draining or reaching its deadline (%s)',
  async (timeout) => {
    const config = loadConfig({ DISCORD_BOT_TOKEN: 'test', FLUXER_BOT_TOKEN: 'test', BRIDGE_DB: ':memory:' });
    const log = vi.fn();
    const app = createApp(config, log, timeout ? 5 : 10_000);
    const close = vi.spyOn(app.store, 'close');
    const send = gate();
    const handle = vi.spyOn(app.bridge, 'handleMessage').mockImplementation(() => send.promise);
    const discord = vi.spyOn(app.discord, 'start').mockResolvedValue(undefined);
    vi.spyOn(app.fluxer, 'start').mockResolvedValue(undefined);
    await app.start();
    const handlers = discord.mock.calls[0]![0];
    handlers.onReady?.();
    handlers.onMessage(msg());
    await tick();
    const stopping = app.stop();
    try {
      expect(app.stop()).toBe(stopping);
      handlers.onMessage(msg());
      expect(handle).toHaveBeenCalledTimes(1);
      if (!timeout) {
        await tick();
        expect(close).not.toHaveBeenCalled();
        send.release();
      }
      await stopping;
      expect(close).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some(([line]) => line === 'shutdown deadline reached')).toBe(timeout);
    } finally {
      send.release();
      await stopping;
    }
  },
);

it.each(['discord', 'fluxer'] as const)('keeps catch-up running when the %s gateway disconnects', async (from) => {
  const config = loadConfig({ DISCORD_BOT_TOKEN: 'test', FLUXER_BOT_TOKEN: 'test', BRIDGE_DB: ':memory:' });
  const app = createApp(config, vi.fn());
  const discord = vi.spyOn(app.discord, 'start').mockResolvedValue(undefined);
  const fluxer = vi.spyOn(app.fluxer, 'start').mockResolvedValue(undefined);
  const source = from === 'discord' ? '10' : '20';
  app.store.createLink({
    discord: { channelId: '10', guildId: '12', webhook: { id: '13', token: 'test' } },
    fluxer: { channelId: '20', guildId: '22', webhook: { id: '23', token: 'test' } },
  });
  const adapter = app[from];
  vi.spyOn(adapter, 'botUserId').mockReturnValue('9');
  vi.spyOn(adapter.channels, 'info').mockResolvedValue({
    id: source,
    name: 'source',
    type: 0,
    flags: 0,
    locked: false,
    appliedTags: [],
    tags: [],
  });
  vi.spyOn(adapter.channels, 'activeThreads').mockResolvedValue([]);
  const read = gate();
  const reading = gate();
  vi.spyOn(adapter.messages, 'replayHistory').mockImplementation(async () => {
    reading.release();
    await read.promise;
    return { entries: [], last: '0', more: false };
  });
  const handle = vi
    .spyOn(app.bridge, 'handleMessage')
    .mockImplementation(async (_message, accepted) => accepted?.(false));
  try {
    await app.start();
    const handlers = (from === 'discord' ? discord : fluxer).mock.calls[0]![0];
    handlers.onReady?.();
    await reading.promise;
    handlers.onMessage(msg({ platform: from, channelId: source, id: '100' }));
    await tick();
    handlers.onGatewayLost?.();
    handlers.onMessage(msg({ platform: from, channelId: source, id: '101' }));
    await tick();
    expect(handle).not.toHaveBeenCalled();
    read.release();
    await tick();
    expect(handle.mock.calls.map(([message]) => message.id)).toEqual(['100', '101']);
    expect(app.store.catchupCursor(1, from, source)).toBe('101');
  } finally {
    read.release();
    await app.stop();
  }
});

it('logs prune failures and keeps the hourly timer running', async () => {
  vi.useFakeTimers();
  const config = loadConfig({ DISCORD_BOT_TOKEN: 'test', FLUXER_BOT_TOKEN: 'test', BRIDGE_DB: ':memory:' });
  const log = vi.fn();
  const app = createApp(config, log);
  const prune = vi.spyOn(app.store, 'prune').mockImplementationOnce(() => {
    throw new Error('test');
  });
  try {
    await vi.advanceTimersByTimeAsync(2 * 3600_000);
    expect(prune).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith('hourly prune failed');
  } finally {
    await app.stop();
    vi.useRealTimers();
  }
});
