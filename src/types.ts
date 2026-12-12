export const PLATFORMS = ['discord', 'fluxer'] as const;
export type PlatformName = (typeof PLATFORMS)[number];

export const PLATFORM_LABEL: Record<PlatformName, string> = { discord: 'Discord', fluxer: 'Fluxer' };

export const otherPlatform = (p: PlatformName): PlatformName => (p === 'discord' ? 'fluxer' : 'discord');

export interface IncomingAttachment {
  id?: string;
  url: string;
  filename: string;
  size: number;
  contentType?: string;
  stickerName?: string;
}

export interface MentionedUser {
  id: string;
  name: string;
}

export interface ReplyPreview {
  authorName: string;
  content: string;
}

/** A message from either platform, reduced to what the bridge needs. */
export interface IncomingMessage {
  platform: PlatformName;
  id: string;
  channelId: string;
  guildId?: string;
  authorId: string;
  authorName: string;
  authorAvatarUrl?: string;
  authorIsBot: boolean;
  webhookId?: string;
  content: string;
  attachments: IncomingAttachment[];
  mentions: MentionedUser[];
  embeds?: unknown[];
  stickers?: Array<{ id: string; name: string; format?: number; animated?: boolean; mediaBase?: string }>;
  editedTimestamp?: string | null;
  replyToId?: string;
  replyPreview?: ReplyPreview;
}

export interface WebhookRef {
  id: string;
  token: string;
  threadId?: string;
}

/** Marks a replayed message (catch-up or backfill), sent silently. Backfill also stamps the original time. */
export interface ReplayOptions {
  originalTime?: number;
}

export interface LinkSettings {
  enabled: boolean;
  voice: boolean;
  /** Voice runs only once both platforms have approved. */
  voiceConsent?: Partial<Record<PlatformName, true>>;
  attachments: boolean;
  replies: boolean;
  /** Append the platform name to the shown username, e.g. "Alice (Discord)". */
  tag: boolean;
  edits: boolean;
  deletes: boolean;
  embeds: boolean;
  reactions: boolean;
  bots: boolean;
  pins: boolean;
  typing: boolean;
  topic: boolean;
  threads: boolean;
  catchup: boolean;
}

export const DEFAULT_SETTINGS: LinkSettings = {
  enabled: true,
  voice: false,
  attachments: true,
  replies: true,
  tag: false,
  edits: true,
  deletes: true,
  embeds: true,
  reactions: true,
  bots: false,
  pins: true,
  typing: true,
  topic: false,
  threads: true,
  catchup: true,
};

export interface Link {
  id: number;
  settings: LinkSettings;
  /** Set on thread and forum-post links: the id of the channel link they belong to. */
  parentId?: number;
  /** Platform that still has to create the counterpart thread or forum post. */
  pendingForum?: PlatformName;
  pendingThread?: PlatformName;
  /** A forum creation POST was attempted, so its outcome may be unknown. */
  forumStarted?: boolean;
  sides: Record<PlatformName, { channelId: string; guildId?: string; webhook: WebhookRef }>;
}

export interface MessageLocation {
  platform: PlatformName;
  guildId?: string;
  channelId: string;
  id: string;
}

export interface Emoji {
  name: string;
  id?: string;
}

export interface ReactionEvent extends MessageLocation {
  kind: 'add' | 'remove' | 'clear' | 'clear-emoji';
  emoji?: Emoji;
  userId?: string;
}

export type MessageEvent =
  | { kind: 'edit'; message: IncomingMessage }
  | { kind: 'delete'; message: MessageLocation }
  | { kind: 'bulk-delete'; platform: PlatformName; guildId?: string; channelId: string; ids: string[] }
  | { kind: 'reaction'; message: ReactionEvent };

export interface BackfillResult {
  queued: number;
  reason?: string;
}

export interface CommandContext {
  noticeChannelId?: string;
  messageId?: string;
  platform: PlatformName;
  channelId: string;
  guildId?: string;
  userId: string;
  /** Resolves whether the caller may manage the bridge (guild permissions or allowlist). */
  isAdmin: () => Promise<boolean>;
}
