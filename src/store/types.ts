import type { PlatformName, ReplayOptions, WebhookRef } from '../types.js';

export interface PairingOrigin {
  noticeChannelId?: string;
  platform: PlatformName;
  channelId: string;
  guildId?: string;
  userId: string;
}

export type RedeemResult =
  | { ok: true; origin: PairingOrigin }
  | { ok: false; reason: 'invalid' | 'same-platform' | 'throttled' | 'busy' };

export interface LinkSideInput {
  channelId: string;
  guildId?: string;
  webhook: WebhookRef;
}

export interface MessagePart {
  id: string;
  part: number;
  hash?: string;
  renderedHash?: string;
  webhookId?: string;
  dirty?: boolean;
  quoted?: boolean;
  uploads: Array<{ key: string; id?: string }>;
}

export interface PendingDeletion {
  linkId: number;
  from: PlatformName;
  sourceId: string;
  id: string;
  webhookId?: string;
  attempts: number;
}

export interface SendLayout {
  chunkBudget: number;
  attachmentLinks: string[];
  embedFallback: boolean;
  attachmentsEnabled: boolean;
}

export interface ThreadAttempt {
  time: number;
  count: number;
}

export interface SendMarker {
  part: number;
  webhookId: string;
  time: number;
  lookupAt?: number;
  lookupFailures?: number;
  countFailure?: boolean;
  contentHash: string;
  renderedHash?: string;
  sourceHash: string;
  forumResult?: { channelId: string; id: string; attachments?: string[] };
  forumParentMismatch?: boolean;
  uploadKeys: string[];
  quoted: boolean;
  replacement: boolean;
  layout?: SendLayout;
}

export interface OutboxJob {
  id: number;
  linkId: number;
  from: PlatformName;
  sourceId: string;
  kind: 'create' | 'edit';
  createdAt: number;
  attempts: number;
  poisonFailures: number;
  nextAttempt: number;
  lastStatus?: number;
  revision: number;
  cancelled: boolean;
  deleteCopy: boolean;
  marker?: SendMarker;
  layout?: SendLayout;
  replay?: ReplayOptions;
}
