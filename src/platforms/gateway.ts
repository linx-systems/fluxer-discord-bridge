// Fluxer's READY payload breaks the discord.js Client, so use @discordjs/ws directly.

import type { REST } from '@discordjs/rest';
import { type SessionInfo, WebSocketManager, WebSocketShardEvents } from '@discordjs/ws';
import { errMessage } from '../errors.js';

export interface Dispatch {
  t: string;
  // biome-ignore lint/suspicious/noExplicitAny: Discord and Fluxer send different payload shapes, which are read untyped
  d: Record<string, any>;
}

export async function connectGateway(opts: {
  rest: REST;
  token: string;
  intents: number;
  version: string;
  voiceEncryptionCapable?: boolean;
  onClose?: () => void;
  onDispatch: (e: Dispatch) => void;
  onError: (msg: string) => void;
  onManager: (ws: WebSocketManager) => void;
  onFatalClose?: (code: number) => void;
}): Promise<WebSocketManager> {
  // The default session store is process-wide (keyed by shard id), so two managers would resume each other's session.
  const sessions = new Map<number, SessionInfo>();
  const identifyProperties = {
    os: process.platform,
    browser: 'fluxer-discord-bridge',
    device: 'fluxer-discord-bridge',
    ...(opts.voiceEncryptionCapable ? { e2ee_capable: true } : {}),
  };
  const ws = new WebSocketManager({
    identifyProperties,
    token: opts.token,
    intents: opts.intents,
    rest: opts.rest,
    version: opts.version,
    shardCount: 1,
    retrieveSessionInfo: (shardId) => sessions.get(shardId) ?? null,
    updateSessionInfo: (shardId, info) => {
      if (info) sessions.set(shardId, info);
      else sessions.delete(shardId);
    },
  });
  opts.onManager(ws);
  let resolveReady!: () => void;
  let rejectFatal!: (error: Error) => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const fatal = new Promise<never>((_, reject) => {
    rejectFatal = reject;
  });
  let failed = false;
  ws.on(WebSocketShardEvents.Dispatch, (payload) => {
    if (failed) return;
    opts.onDispatch(payload as unknown as Dispatch);
    if (payload.t === 'READY') resolveReady();
  });
  ws.on(WebSocketShardEvents.Error, (e) => opts.onError(`gateway error: ${errMessage(e)}`));
  ws.on(WebSocketShardEvents.Closed, (code) => {
    opts.onClose?.();
    opts.onError(`gateway closed: ${code}`);
    // @discordjs/ws emits Closed before handling the fatal cases, including during connect.
    if (failed || (code !== 4004 && (code < 4010 || code > 4014))) return;
    failed = true;
    rejectFatal(new Error(`fatal gateway close: ${code}`));
    queueMicrotask(() => opts.onFatalClose?.(code));
  });
  await Promise.race([Promise.all([ws.connect(), ready]), fatal]);
  return ws;
}
