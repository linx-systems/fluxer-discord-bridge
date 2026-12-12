import type { PlatformName, WebhookRef } from '../types.js';
import type { ChannelApi } from './channel-api.js';
import type { MessageApi } from './message-api.js';
import type { WebhookClient } from './webhook.js';

export interface Webhooks extends Pick<WebhookClient, 'get' | 'edit' | 'remove' | 'execute' | 'channelId'> {}

export interface PlatformLimits {
  maxContent: number;
  maxUploadBytes: number;
  maxFiles: number;
}

export interface PlatformAdapter {
  readonly name: PlatformName;
  readonly channels?: Pick<
    ChannelApi,
    'info' | 'createThread' | 'renameThread' | 'threadName' | 'threadParent' | 'activeThreads' | 'archivedThreads'
  >;
  readonly webhooks: Webhooks;
  readonly messages: Pick<
    MessageApi,
    | 'get'
    | 'list'
    | 'remove'
    | 'matchingEmoji'
    | 'invalidateEmoji'
    | 'reactors'
    | 'react'
    | 'replayHistory'
    | 'replayGet'
  >;
  refreshMedia?(urls: string[]): Promise<string[]>;
  readonly limits: PlatformLimits;
  /** Webhook executes accept message_reference (native reply). See docs/platform-notes.md. */
  readonly webhookReply: boolean;
  /** Unavailable until the gateway is ready. */
  botUserId(): string | undefined;
  createWebhook(channelId: string): Promise<WebhookRef>;
  describeChannel?(channelId: string, guildId: string | undefined, userId: string): Promise<[string, string, string]>;
  deleteWebhook(ref: WebhookRef): Promise<void>;
  /** Plain message from the bot, never pings. */
  sendMessage(channelId: string, content: string): Promise<void>;
  commandHint(sub: string): string;
}
