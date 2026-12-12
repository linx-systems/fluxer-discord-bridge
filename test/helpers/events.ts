import { DEFAULT_MEDIA, dispatchMessageEvent } from '../../src/platforms/normalize.js';
import type { Bridge } from '../../src/relay/bridge.js';
import type {
  Emoji,
  IncomingMessage,
  MessageEvent,
  MessageLocation,
  PlatformName,
  ReactionEvent,
} from '../../src/types.js';

export const file = (id: string) => ({
  id,
  url: 'https://cdn.discordapp.com/' + id + '.png',
  filename: id + '.png',
  size: 10,
});

export const edit = (message: IncomingMessage): MessageEvent => ({
  kind: 'edit',
  message: { ...message, editedTimestamp: '2026-12-09T22:00:00Z' },
});

export const remove = ({ platform, channelId, id }: MessageLocation): MessageEvent => ({
  kind: 'delete',
  message: { platform, channelId, id },
});

export const reaction = (
  { platform, channelId, id }: MessageLocation,
  kind: ReactionEvent['kind'],
  emoji?: Emoji,
  userId?: string,
): MessageEvent => ({ kind: 'reaction', message: { platform, channelId, id, kind, emoji, userId } });

/** Dispatch the same batch event that app.ts receives from the gateway. */
export async function bulkDelete(
  bridge: Bridge,
  platform: PlatformName,
  channelId: string,
  ids: string[],
): Promise<void> {
  const running: Promise<void>[] = [];
  dispatchMessageEvent(platform, 'MESSAGE_DELETE_BULK', { channel_id: channelId, ids }, DEFAULT_MEDIA, (event) =>
    running.push(bridge.handleEvent(event)),
  );
  await Promise.all(running);
}

export function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
