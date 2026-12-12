import type { REST } from '@discordjs/rest';
import type { WebSocketManager } from '@discordjs/ws';
import { Routes } from 'discord-api-types/v10';
import type { IncomingMessage, MessageEvent, PlatformName, WebhookRef } from '../types.js';
import type { PlatformAdapter, PlatformLimits } from './adapter.js';
import { ChannelApi, type ThreadChange } from './channel-api.js';
import { type ChannelEvent, channelEvent } from './channel-events.js';
import { connectGateway, type Dispatch } from './gateway.js';
import { MessageApi } from './message-api.js';
import { dispatchMessageEvent, type MediaBases, normalizeMessage } from './normalize.js';
import { canManageChannel } from './permissions.js';
import type { WebhookClient } from './webhook.js';

export interface PlatformHandlers {
  onThreadEvent?: (change: ThreadChange) => void;
  onChannelEvent?: (event: ChannelEvent) => void;
  onEvent: (event: MessageEvent) => void;
  onMessage: (m: IncomingMessage) => void;
  log: (line: string) => void;
  onFatalClose?: (code: number) => void;
  onVoiceDispatch?: (dispatch: Dispatch) => void;
  onGatewayLost?: () => void;
  onReady?: () => void;
}

export abstract class BaseAdapter<P extends PlatformName> implements PlatformAdapter {
  readonly channels: ChannelApi;
  readonly messages: MessageApi;
  protected readonly adminIds: Set<string>;
  private botId?: string;
  private ws?: WebSocketManager;

  constructor(
    readonly name: P,
    private readonly token: string,
    readonly rest: REST,
    readonly webhooks: WebhookClient,
    readonly limits: PlatformLimits,
    adminIds: string[],
    readonly webhookReply: boolean,
    private readonly media: MediaBases,
    commandPrefix: string,
  ) {
    this.channels = new ChannelApi(rest, name, token);
    this.messages = new MessageApi(rest, media, token);
    this.adminIds = new Set(adminIds);
    this.commandHint = (sub) => `${commandPrefix} ${sub}`;
  }

  botUserId = () => this.botId;
  readonly commandHint: (sub: string) => string;

  async createWebhook(channelId: string): Promise<WebhookRef> {
    const w = (await this.rest.post(Routes.channelWebhooks(channelId), { body: { name: 'Fluxer Bridge' } })) as {
      id: string;
      token: string;
    };
    return { id: w.id, token: w.token };
  }

  async describeChannel(
    channelId: string,
    guildId: string | undefined,
    userId: string,
  ): Promise<[string, string, string]> {
    if (!guildId) throw new Error('missing guild');
    const [channel, guild, member] = (await Promise.all([
      this.rest.get(`/channels/${channelId}`),
      this.rest.get(`/guilds/${guildId}`),
      this.rest.get(`/guilds/${guildId}/members/${userId}`),
    ])) as [{ name: string; guild_id: string }, { name: string }, { nick?: string; user: { username: string } }];
    if (channel.guild_id !== guildId) throw new Error('channel guild mismatch');
    return [channel.name, guild.name, member.nick ?? member.user.username];
  }

  async deleteWebhook(ref: WebhookRef): Promise<void> {
    await this.rest.delete(Routes.webhook(ref.id));
  }

  async sendMessage(channelId: string, content: string): Promise<void> {
    await this.rest.post(Routes.channelMessages(channelId), { body: { content, allowed_mentions: { parse: [] } } });
  }

  async isAdmin(guildId: string | undefined, userId: string, channelId: string): Promise<boolean> {
    if (this.adminIds.has(userId)) return true;
    return canManageChannel((route) => this.rest.get(route), guildId, userId, channelId);
  }

  protected async startGateway(
    h: PlatformHandlers,
    options: { intents: number; version: string; voiceEncryptionCapable?: boolean },
    hooks: {
      /** Runs after the shared READY handling. */
      afterReady?: (data: Dispatch['d']) => void;
      /** Returns true when it consumed the event. */
      handleInteraction?: (event: Dispatch) => boolean;
    } = {},
  ): Promise<void> {
    await connectGateway({
      onManager: (ws) => {
        this.ws = ws;
      },
      onFatalClose: h.onFatalClose,
      onClose: h.onGatewayLost,
      ...options,
      rest: this.rest,
      token: this.token,
      onError: h.log,
      onDispatch: ({ t, d }) => {
        const thread = this.channels.dispatch(t, d);
        if (thread) h.onThreadEvent?.(thread);
        if (t === 'READY') {
          this.botId = d.user.id;
          h.onReady?.();
          h.log(this.name + ' ready');
          hooks.afterReady?.(d);
        } else if (t === 'MESSAGE_CREATE') {
          const m = normalizeMessage(this.name, d as never, this.media);
          if (m) h.onMessage(m);
        } else if (!hooks.handleInteraction?.({ t, d })) {
          dispatchMessageEvent(this.name, t, d, this.media, h.onEvent);
        }
        if (h.onChannelEvent) {
          const event = channelEvent(this.name, t, d);
          if (event) h.onChannelEvent(event);
        }
        h.onVoiceDispatch?.({ t, d });
      },
    });
  }

  sendVoice(guild: string, channel: string | null, connection?: string) {
    void Promise.resolve(
      this.ws?.send(0, {
        op: 4,
        d: {
          guild_id: guild,
          channel_id: channel,
          self_mute: false,
          self_deaf: false,
          ...(connection === undefined ? {} : { connection_id: connection }),
        },
      }),
    ).catch(() => undefined);
  }

  async stop(): Promise<void> {
    await this.ws?.destroy();
  }
}
