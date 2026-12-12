import type {
  IncomingAttachment,
  IncomingMessage,
  MentionedUser,
  MessageEvent,
  PlatformName,
  ReactionEvent,
} from '../types.js';

interface RawUser {
  id: string;
  username?: string;
  global_name?: string | null;
  avatar?: string | null;
  bot?: boolean;
}

type RawSticker = { id: string; name: string; format_type?: number; animated?: boolean };

export interface RawMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  type?: number;
  author?: RawUser;
  member?: { nick?: string | null };
  content?: string;
  attachments?: Array<{ id?: string; url: string; filename: string; size?: number; content_type?: string }>;
  mentions?: RawUser[];
  embeds?: unknown[];
  sticker_items?: RawSticker[];
  stickers?: RawSticker[];
  edited_timestamp?: string | null;
  webhook_id?: string;
  message_reference?: { message_id?: string };
  referenced_message?: { author?: RawUser; member?: { nick?: string | null }; content?: string } | null;
}

export interface MediaBases {
  discord: string;
  fluxer: string;
}

export const DEFAULT_MEDIA: MediaBases = {
  discord: 'https://cdn.discordapp.com',
  fluxer: 'https://fluxerusercontent.com',
};

const displayName = (u: RawUser | undefined, nick?: string | null) =>
  nick || u?.global_name || u?.username || 'Unknown';

export function avatarUrl(
  platform: PlatformName,
  user: RawUser,
  media: MediaBases = DEFAULT_MEDIA,
): string | undefined {
  if (user.avatar) {
    const ext = platform === 'discord' && user.avatar.startsWith('a_') ? 'gif' : 'png';
    return `${media[platform]}/avatars/${user.id}/${user.avatar}.${ext}?size=128`;
  }
  if (platform === 'discord') {
    try {
      return `${media.discord}/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// Default (0) and reply (19) messages. System types such as joins and pins are skipped.
const RELAYED_TYPES = new Set([0, 19]);

export function normalizeMessage(
  platform: PlatformName,
  raw: RawMessage,
  media: MediaBases = DEFAULT_MEDIA,
): IncomingMessage | undefined {
  if (!raw.author || (raw.type !== undefined && !RELAYED_TYPES.has(raw.type))) return undefined;
  const attachments: IncomingAttachment[] = (raw.attachments ?? []).map((a) => ({
    ...(a.id === undefined ? {} : { id: a.id }),
    url: a.url,
    filename: a.filename,
    size: a.size ?? 0,
    contentType: a.content_type,
  }));
  const mentions: MentionedUser[] = (raw.mentions ?? []).map((u) => ({ id: u.id, name: displayName(u) }));
  const ref = raw.referenced_message;
  const stickers = raw.sticker_items ?? raw.stickers;
  return {
    platform,
    id: raw.id,
    channelId: raw.channel_id,
    guildId: raw.guild_id,
    authorId: raw.author.id,
    authorName: displayName(raw.author, raw.member?.nick),
    authorAvatarUrl: avatarUrl(platform, raw.author, media),
    authorIsBot: raw.author.bot === true,
    webhookId: raw.webhook_id,
    content: raw.content ?? '',
    attachments,
    mentions,
    ...(raw.embeds === undefined ? {} : { embeds: raw.embeds }),
    ...(Array.isArray(stickers) && {
      stickers: stickers.map((sticker) => ({
        id: sticker.id,
        name: sticker.name,
        format: sticker.format_type,
        ...(platform === 'fluxer' && { animated: sticker.animated === true, mediaBase: media.fluxer }),
      })),
    }),
    ...(raw.edited_timestamp === undefined ? {} : { editedTimestamp: raw.edited_timestamp }),
    replyToId: raw.message_reference?.message_id,
    replyPreview: ref?.author
      ? { authorName: displayName(ref.author, ref.member?.nick), content: ref.content ?? '' }
      : undefined,
  };
}

const REACTION_KINDS: Record<string, ReactionEvent['kind']> = {
  MESSAGE_REACTION_ADD: 'add',
  MESSAGE_REACTION_REMOVE: 'remove',
  MESSAGE_REACTION_REMOVE_ALL: 'clear',
  MESSAGE_REACTION_REMOVE_EMOJI: 'clear-emoji',
};

export function dispatchMessageEvent(
  platform: PlatformName,
  type: string,
  raw: Record<string, unknown>,
  media: MediaBases,
  onEvent: (event: MessageEvent) => void,
): void {
  if (typeof raw.channel_id !== 'string') return;
  const location = {
    platform,
    channelId: raw.channel_id,
    ...(typeof raw.guild_id === 'string' && { guildId: raw.guild_id }),
  };
  if (
    type === 'MESSAGE_UPDATE' &&
    typeof raw.id === 'string' &&
    Array.isArray(raw.attachments) &&
    typeof raw.content === 'string'
  ) {
    const message = normalizeMessage(platform, { ...raw, id: raw.id, channel_id: raw.channel_id } as RawMessage, media);
    if (message) onEvent({ kind: 'edit', message });
  } else if (type === 'MESSAGE_DELETE' && typeof raw.id === 'string') {
    onEvent({ kind: 'delete', message: { ...location, id: raw.id } });
  } else if (type === 'MESSAGE_DELETE_BULK' && Array.isArray(raw.ids)) {
    const ids = raw.ids.filter((id: unknown): id is string => typeof id === 'string');
    if (ids.length) onEvent({ kind: 'bulk-delete', ...location, ids });
  } else if (Object.hasOwn(REACTION_KINDS, type) && typeof raw.message_id === 'string') {
    const kind = REACTION_KINDS[type]!;
    const rawEmoji = raw.emoji as { name?: unknown; id?: unknown } | undefined;
    const emoji =
      typeof rawEmoji?.name === 'string'
        ? { name: rawEmoji.name, id: typeof rawEmoji.id === 'string' ? rawEmoji.id : undefined }
        : undefined;
    if (kind !== 'clear' && !emoji) return;
    if ((kind === 'add' || kind === 'remove') && typeof raw.user_id !== 'string') return;
    onEvent({
      kind: 'reaction',
      message: {
        ...location,
        id: raw.message_id,
        kind,
        emoji,
        userId: typeof raw.user_id === 'string' ? raw.user_id : undefined,
      },
    });
  }
}
