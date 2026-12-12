import type { PlatformAdapter } from '../../src/platforms/adapter.js';
import type { ExecuteParams } from '../../src/platforms/webhook.js';
import { Bridge, type BridgeOptions } from '../../src/relay/bridge.js';
import { Store } from '../../src/store/store.js';
import type { IncomingMessage, PlatformName, WebhookRef } from '../../src/types.js';

export interface Sent extends ExecuteParams {
  webhook: WebhookRef;
}

/** In-memory platform: records what the bridge sends, no network. */
export class FakeAdapter implements PlatformAdapter {
  sent: Sent[] = [];
  texts: Array<{ channelId: string; content: string }> = [];
  created: string[] = [];
  deleted: WebhookRef[] = [];
  nextId = 1;
  edits: Array<{ id: string; params: ExecuteParams; retain?: string[] }> = [];
  removed: string[] = [];
  botRemoved: string[] = [];
  emojis = new Map<string, string>();
  reactorIds: string[] = [];
  reactions: Array<{ id: string; emoji: string; add: boolean }> = [];
  /** Errors thrown by the next executes, one per call. */
  failNext: Error[] = [];
  onEdit?: () => void;
  onRemove?: () => void;
  refreshMedia?: (urls: string[]) => Promise<string[]>;
  sources = new Map<string, IncomingMessage>();
  messages: PlatformAdapter['messages'] = {
    replayGet: async () => {
      throw new Error('unexpected replay request');
    },
    replayHistory: async () => ({ entries: [], last: '0', more: false }),
    get: async (_platform, _channel, id) => this.sources.get(id),
    list: async () => [],
    remove: async (_channel, id) => {
      this.botRemoved.push(id);
    },
    matchingEmoji: async (_guild, emoji) => (emoji.id ? this.emojis.get(emoji.name) : emoji.name),
    invalidateEmoji: () => {},
    reactors: async () => this.reactorIds,
    react: async (_channel, id, emoji, add) => {
      this.reactions.push({ id, emoji, add });
    },
  };
  /** Called first on every execute; may throw to simulate API errors. */
  onExecute?: (webhook: WebhookRef, p: ExecuteParams) => void;
  /** Override what createWebhook returns (token tests). */
  webhookFactory?: (n: number) => WebhookRef;
  limits = { maxContent: 2000, maxUploadBytes: 1000, maxFiles: 10 };
  currentContent = new Map<string, string>();
  webhooks: PlatformAdapter['webhooks'] = {
    channelId: async () => (this.name === 'discord' ? 'D1' : 'F1'),
    get: async (_webhook: WebhookRef, id: string) => ({ content: this.currentContent.get(id) ?? '' }),
    edit: async (_webhook: WebhookRef, id: string, params: ExecuteParams, retain?: string[]) => {
      this.onEdit?.();
      this.edits.push({ id, params: { ...params, files: params.files && [...params.files] }, retain });
      return {
        id,
        channelId: 'x',
        attachments: [...(retain ?? []), ...(params.files ?? []).map((_, i) => id + '-edit-file-' + i)],
      };
    },
    remove: async (_webhook: WebhookRef, id: string) => {
      this.onRemove?.();
      this.removed.push(id);
    },
    execute: async (webhook: WebhookRef, p: ExecuteParams, active?: () => boolean, beforePost?: () => void) => {
      if (active && !active()) throw new Error('link inactive');
      beforePost?.();
      const failure = this.failNext.shift();
      if (failure) throw failure;
      this.onExecute?.(webhook, p);
      this.sent.push({ ...p, webhook });
      const id = this.name + '-out-' + this.nextId++;
      return { id, channelId: 'x', attachments: (p.files ?? []).map((_, i) => id + '-file-' + i) };
    },
  };
  constructor(
    readonly name: PlatformName,
    readonly webhookReply: boolean,
  ) {}
  botUserId = () => `${this.name}-bot`;
  commandHint = (s: string) => (this.name === 'discord' ? `/bridge ${s}` : `!bridge ${s}`);
  async createWebhook(channelId: string): Promise<WebhookRef> {
    this.created.push(channelId);
    return this.webhookFactory
      ? this.webhookFactory(this.created.length)
      : { id: `${this.name}-wh-${this.created.length}`, token: 'tok' };
  }
  async deleteWebhook(ref: WebhookRef) {
    this.deleted.push(ref);
  }
  async sendMessage(channelId: string, content: string) {
    this.texts.push({ channelId, content });
  }
}

export function setup(over: Partial<BridgeOptions> = {}, linked = true, now?: () => number, dbPath = ':memory:') {
  const store = new Store(dbPath, now);
  const discord = new FakeAdapter('discord', false);
  const fluxer = new FakeAdapter('fluxer', true);
  const state = { admin: true, logs: [] as string[] };
  const bridge = new Bridge(
    store,
    { discord, fluxer },
    {
      bridgeOtherBots: false,
      allowedAttachmentHosts: ['cdn.discordapp.com'],
      commandPrefix: '!bridge',
      textCommandPlatforms: ['fluxer'],
      isAdmin: async () => state.admin,
      fetchImpl: async () => new Response(new Uint8Array(10), { headers: { 'content-type': 'image/png' } }),
      log: (l) => state.logs.push(l),
      ...over,
    },
  );
  if (linked) {
    store.createLink({
      discord: { channelId: 'D1', guildId: 'DG', webhook: { id: 'dwh', token: 't' } },
      fluxer: { channelId: 'F1', guildId: 'FG', webhook: { id: 'fwh', token: 't' } },
    });
  }
  return { store, discord, fluxer, bridge, state };
}

let n = 0;
export const msg = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  platform: 'discord',
  id: `m${++n}`,
  channelId: 'D1',
  guildId: 'DG',
  authorId: 'u1',
  authorName: 'Alice',
  authorIsBot: false,
  content: 'hello',
  attachments: [],
  mentions: [],
  ...over,
});

export const fluxerMsg = (over: Partial<IncomingMessage> = {}) =>
  msg({ platform: 'fluxer', channelId: 'F1', guildId: 'FG', ...over });
export const codeIn = (s: string) => /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(s)![1]!;

export const confirmationIn = (s: string) => /confirm (?:code:)?([a-f0-9-]{36})/.exec(s)![1]!;
