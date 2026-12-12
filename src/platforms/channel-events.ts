import type { PlatformName } from '../types.js';
import { snowflake } from './channel-api.js';

export type ChannelEvent = { platform: PlatformName; channelId: string } & (
  | { kind: 'pins' }
  | { kind: 'topic'; topic: string | null | undefined }
  | { kind: 'typing'; userId: string; bot: boolean | undefined }
);

export function channelEvent(
  platform: PlatformName,
  type: string,
  data: Record<string, unknown>,
): ChannelEvent | undefined {
  const channelId = type === 'CHANNEL_UPDATE' ? data.id : data.channel_id;
  if (!snowflake(channelId)) return;
  const location = { platform, channelId };
  if (type === 'CHANNEL_PINS_UPDATE') return { ...location, kind: 'pins' };
  if (
    type === 'CHANNEL_UPDATE' &&
    (data.topic === null || typeof data.topic === 'string' || data.topic === undefined)
  ) {
    return { ...location, kind: 'topic', topic: data.topic };
  }
  if (type === 'TYPING_START' && snowflake(data.user_id)) {
    const user = (data.member as { user?: { id?: unknown; bot?: boolean } } | undefined)?.user;
    return {
      ...location,
      kind: 'typing',
      userId: data.user_id,
      bot: user?.id === data.user_id ? user.bot === true : undefined,
    };
  }
}
