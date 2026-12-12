import { Commands, type VoiceCommands } from '../commands.js';
import { sourceHash } from '../content/message-content.js';
import { errMessage } from '../errors.js';
import { limitLines } from '../log-limit.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { emojiKey } from '../platforms/message-api.js';
import type { Store } from '../store/store.js';
import { Catchup } from '../sync/catchup.js';
import { ThreadSync } from '../sync/threads.js';
import {
  type CommandContext,
  type IncomingMessage,
  type Link,
  type MessageEvent,
  type MessageLocation,
  otherPlatform,
  type PlatformName,
  type ReplayOptions,
} from '../types.js';
import { Deletions } from './deletions.js';
import { Delivery } from './delivery.js';
import { Outbox } from './outbox.js';
import { Reactions } from './reactions.js';

export interface BridgeOptions {
  /** Relay messages from other bots and webhooks (ours are never relayed). */
  bridgeOtherBots: boolean;
  allowedAttachmentHosts: string[];
  /** Text-command prefix on platforms without slash commands. */
  commandPrefix: string;
  /** Platforms that take text commands in channels instead of slash commands. */
  textCommandPlatforms: PlatformName[];
  /** Resolves whether a user may manage the bridge (guild permissions or allowlist). */
  isAdmin: (platform: PlatformName, msg: { guildId?: string; userId: string; channelId: string }) => Promise<boolean>;
  voice?: VoiceCommands;
  channelSettingsChanged?: (id: number, key: 'pins' | 'topic' | 'enabled') => void;
  deferOutbox?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Activity lines (receipt, relay, commands): platforms, IDs and sizes only, never content or names. */
  trace?: (line: string) => void;
}

// Queued reaction changes. Beyond this, new ones are dropped with a log line.
const MAX_PENDING_CHANGES = 256;
type Change = Extract<MessageEvent, { kind: 'reaction' }>;
// One entry per message and emoji. A newer event replaces `event`, so only the latest state is mirrored.
type QueuedChange = { event: Change; done: Promise<void> };

/** Entry point for platform events. Routes them to the outbox, deletions, reactions and thread sync. */
export class Bridge {
  readonly commands: Commands;
  readonly threads: ThreadSync;
  readonly catchup: Catchup;
  private readonly delivery: Delivery;
  private readonly limitedLog: (line: string) => void;
  private readonly mutationTails = new Map<string, Promise<void>>();
  private readonly pendingChanges = new Map<string, QueuedChange>();
  private changeCount = 0;
  private readonly outbox: Outbox;
  private readonly deletions: Deletions;
  private readonly reactions: Reactions;
  private readonly eventTails = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly opts: BridgeOptions,
  ) {
    this.limitedLog = limitLines((line) => this.log(line), 120, 60_000);
    this.reactions = new Reactions(store, adapters, this.limitedLog);
    this.deletions = new Deletions(store, adapters, this.reactions, this.limitedLog, this.mutate.bind(this));
    this.threads = new ThreadSync(store, adapters, this.limitedLog);
    this.delivery = new Delivery(
      store,
      adapters,
      this.threads,
      opts,
      () => this.outbox.isStopped(),
      (line) => this.log(line),
    );
    this.outbox = new Outbox(
      store,
      adapters,
      this.threads,
      async (link, msg, job) => {
        const current = () => !store.closed && store.outboxJob(job.id);
        const cancelled = () => {
          const latest = current();
          return !latest || latest.linkId !== link.id || latest.cancelled;
        };
        const parts = store.parts(link.id, msg.platform, msg.id);
        let cleanup: Promise<void> | undefined;
        try {
          // Runs under the destination's mutation chain, so edits and reactions cannot interleave with this delivery.
          await this.mutate(link.id, otherPlatform(msg.platform), async () => {
            if (cancelled() || this.outbox.isStopped()) return;
            const prepared = await this.threads.prepare(
              link,
              msg.platform,
              () => {
                const row = current();
                return (
                  !!row &&
                  !row.cancelled &&
                  row.revision === job.revision &&
                  !this.outbox.isStopped() &&
                  this.store.linkById(link.id)?.settings.enabled === true
                );
              },
              job.createdAt,
            );
            if (!prepared) return;
            if (link.pendingThread && !prepared.pendingThread && !prepared.pendingForum) {
              void this.outbox
                .drainDirection(prepared.id, otherPlatform(msg.platform))
                .catch(() => this.limitedLog('thread delivery failed'));
            }
            // A retried create whose source changed in the meantime goes out as an edit of the parts already delivered.
            const changed = parts.some(
              (part) => part.dirty || (part.hash !== undefined && part.hash !== sourceHash(msg)),
            );
            await this.delivery.relay(prepared, msg, cancelled, job, {
              edit: job.kind === 'edit' || changed,
              onCleanup: () => {
                const to = otherPlatform(msg.platform);
                if (!this.deletions.isRunning(to)) cleanup = this.deletions.drain(to);
              },
            });
          });
        } finally {
          await cleanup;
        }
      },
      (link, msg) =>
        !this.isOwnOutput(msg) && (!(msg.authorIsBot || msg.webhookId) || link.settings.bots || opts.bridgeOtherBots),
      (line) => this.log(line),
      !opts.deferOutbox,
    );
    this.catchup = new Catchup(store, adapters, this, (line) => this.log(line));
    this.commands = new Commands(
      store,
      adapters,
      (target) => opts.isAdmin(target.platform, target),
      opts.log,
      opts.trace,
      opts.voice,
      opts.channelSettingsChanged,
      (context, count) => this.catchup.backfill(context, count),
    );
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  /** Loop protection: never relay what the bridge wrote itself. */
  isOwnOutput(msg: IncomingMessage): boolean {
    const own = this.adapters[msg.platform].botUserId();
    if (own && msg.authorId === own) return true;
    if (msg.webhookId && this.store.isOwnWebhook(msg.platform, msg.webhookId)) return true;
    if (this.store.isBridgedCopy(msg.platform, msg.id)) return true;
    return false;
  }

  async handleMessage(msg: IncomingMessage, accepted?: (full: boolean) => void): Promise<void> {
    if (!this.isOwnOutput(msg) && this.isTextCommand(msg)) {
      accepted?.(false);
      await this.textCommand(msg);
      return;
    }
    const result = await this.queueMessage(msg);
    accepted?.(result.status === 'full');
    if (result.link && result.status === 'queued') await this.drainDirection(result.link.id, msg.platform);
  }

  private isTextCommand(msg: IncomingMessage): boolean {
    const prefix = this.opts.commandPrefix;
    const content = msg.content.trim();
    return (
      this.opts.textCommandPlatforms.includes(msg.platform) &&
      !msg.authorIsBot &&
      !msg.webhookId &&
      (content === prefix || content.startsWith(prefix + ' '))
    );
  }

  async queueMessage(
    msg: IncomingMessage,
    replay?: ReplayOptions,
    current: () => boolean = () => true,
  ): Promise<{ status: 'queued' | 'ignored' | 'full'; link?: Link }> {
    if (this.store.closed || this.isOwnOutput(msg) || this.isTextCommand(msg)) return { status: 'ignored' };
    const author = msg.webhookId ? 'webhook' : msg.authorIsBot ? 'bot' : 'user';
    const state = this.store.linkByChannel(msg.platform, msg.channelId)?.settings.enabled;
    if (state !== undefined && !replay) {
      this.opts.trace?.(
        `received ${msg.platform} channel=${msg.channelId} msg=${msg.id} author=${author} chars=${msg.content.length} attachments=${msg.attachments.length} link=${state ? 'active' : 'paused'}`,
      );
    }
    const link = this.store.linkByChannel(msg.platform, msg.channelId) ?? (await this.threads.resolve(msg));
    if (this.store.closed || !current()) return { status: 'ignored' };
    if (this.store.threadRetired(msg.platform, msg.channelId)) return { status: 'ignored' };
    if (!link?.settings.enabled) return { status: 'ignored' };
    if ((msg.authorIsBot || msg.webhookId) && !link.settings.bots && !this.opts.bridgeOtherBots)
      return { status: 'ignored' };
    // Live traffic and catch-up overlap, so the same source message can arrive twice.
    if (
      this.store.outboxSource(link.id, msg.platform, msg.id) ||
      this.store.sourceSeen(link.id, msg.platform, msg.id)
    ) {
      return { status: 'ignored' };
    }
    return { status: this.outbox.enqueue(link, msg, 'create', replay) ? 'queued' : 'full', link };
  }

  drainDirection(id: number, from: PlatformName): Promise<void> {
    return this.outbox.drainDirection(id, from);
  }

  private messageKey(msg: MessageLocation): string {
    return msg.platform + ':' + msg.channelId + ':' + msg.id;
  }

  async handleEvent(event: MessageEvent): Promise<void> {
    const location = event.kind === 'bulk-delete' ? event : event.message;
    const link =
      this.store.linkByChannel(location.platform, location.channelId) ??
      (await this.threads.pending(location.platform, location.channelId));
    if (!link || this.store.closed) return;
    if (event.kind === 'delete' || event.kind === 'bulk-delete') {
      const ids = event.kind === 'bulk-delete' ? event.ids : [event.message.id];
      this.store.cancelOutbox(link.id, location.platform, ids, link.settings.enabled && link.settings.deletes);
      // A marker means a POST may have landed. Resolve it first so the copy exists and gets deleted.
      if (ids.some((id) => this.store.outboxSource(link.id, location.platform, id)?.marker)) {
        await this.outbox.drainDirection(link.id, location.platform);
      }
      await this.deletions.drain(otherPlatform(location.platform));
      return;
    }
    if (!link.settings.enabled) return;
    if (event.kind === 'edit') {
      const msg = event.message;
      if (this.isOwnOutput(msg) || msg.editedTimestamp === null) return;
      const pending = this.store.outboxSource(link.id, msg.platform, msg.id);
      // A pending create always uses the latest source, even if mirroring edits is disabled.
      if (pending?.kind !== 'create' && !link.settings.edits) return;
      const parts = this.store.parts(link.id, msg.platform, msg.id);
      if (!pending && !parts.length && !this.store.parts(link.id, msg.platform, msg.id, true).length) return;
      if (!pending && parts.length && parts.every((part) => !part.dirty && part.hash === sourceHash(msg))) return;
      await this.outbox.submit(link, msg, 'edit');
      return;
    }
    await this.enqueueChange(link, event);
  }

  drainDeletions(): Promise<void> {
    return this.deletions.drainDeletions();
  }

  stopDeletions(): Promise<void> {
    return this.deletions.stopDeletions();
  }

  startOutbox(): Promise<void> {
    return this.outbox.start();
  }

  async drainOutbox(): Promise<void> {
    await this.outbox.drain();
    if (!this.store.closed) await this.drainDeletions();
  }

  stopOutbox(): Promise<void> {
    return this.outbox.stop();
  }

  private enqueueChange(link: Link, event: Change): Promise<void> | undefined {
    const msg = event.message;
    const key = this.messageKey(msg);
    const { userId, emoji, kind } = msg;
    if (!link.settings.reactions || (userId && userId === this.adapters[msg.platform].botUserId())) return;
    const pending = this.store.outboxSource(link.id, msg.platform, msg.id);
    const counterpart = this.store.reactionCounterpart(link.id, msg.platform, msg.id);
    if (!pending && !counterpart) return;
    // A reaction on a bridged copy queues under the original's key, so both sides of a pair stay ordered.
    const mutationPlatform =
      counterpart && this.store.isBridgedCopy(msg.platform, msg.id) ? otherPlatform(msg.platform) : msg.platform;
    const queueKey =
      mutationPlatform === msg.platform
        ? key
        : this.messageKey({
            platform: mutationPlatform,
            id: counterpart!,
            channelId: link.sides[mutationPlatform].channelId,
          });
    const prefix = key + ':reaction:';
    const changeKey = prefix + (emoji ? emojiKey(emoji) : '');
    // A clear supersedes every queued change of this message.
    if (kind === 'clear') {
      for (const pendingKey of this.pendingChanges.keys()) {
        if (pendingKey.startsWith(prefix)) this.pendingChanges.delete(pendingKey);
      }
    }
    const queued = this.pendingChanges.get(changeKey);
    if (queued) {
      queued.event = event;
      return queued.done;
    }
    if (this.changeCount >= MAX_PENDING_CHANGES) {
      this.limitedLog('change queue full');
      return;
    }
    this.changeCount++;
    const change: QueuedChange = { event, done: Promise.resolve() };
    this.pendingChanges.set(changeKey, change);
    change.done = this.enqueue(queueKey, msg, async () => {
      // The message itself is still queued: send it first, or there is no copy to react on.
      if (pending) await this.outbox.drainDirection(link.id, msg.platform);
      await this.mutate(link.id, mutationPlatform, async () => {
        if (this.pendingChanges.get(changeKey) === change) this.pendingChanges.delete(changeKey);
        const current = this.store.linkById(link.id);
        if (current?.settings.enabled && current.settings.reactions) {
          await this.reactions.mirrorReaction(current, change.event.message);
        }
      });
    }).finally(() => {
      this.changeCount--;
    });
    return change.done;
  }

  // Runs in arrival order per key. A failure is logged and does not block later runs.
  private async enqueue(key: string, msg: MessageLocation, run: () => Promise<void>): Promise<void> {
    const previous = this.eventTails.get(key);
    const next = previous ? previous.then(run, run) : run();
    this.eventTails.set(key, next);
    try {
      await next;
    } catch (error) {
      this.limitedLog('relay failed (' + msg.platform + ' ' + msg.id + '): ' + errMessage(error));
    } finally {
      if (this.eventTails.get(key) === next) this.eventTails.delete(key);
    }
  }

  private async mutate(linkId: number, platform: PlatformName, run: () => Promise<void>): Promise<void> {
    // At most one mutation per destination competes with the create pipeline.
    const key = linkId + ':' + platform;
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.mutationTails.set(key, next);
    try {
      await next;
    } finally {
      if (this.mutationTails.get(key) === next) this.mutationTails.delete(key);
    }
  }

  private async textCommand(msg: IncomingMessage): Promise<void> {
    const prefix = this.opts.commandPrefix;
    const c = msg.content.trim();
    const [sub, ...args] = c.slice(prefix.length).trim().split(/\s+/).filter(Boolean);
    const reply = await this.commands.run({ ...this.contextFor(msg), messageId: msg.id }, sub, args);
    await this.adapters[msg.platform]
      .sendMessage(msg.channelId, reply)
      .catch((e) => this.log(`command reply failed: ${errMessage(e)}`));
  }

  contextFor(msg: {
    platform: PlatformName;
    channelId: string;
    guildId?: string;
    authorId?: string;
    userId?: string;
  }): CommandContext {
    const userId = msg.userId ?? msg.authorId ?? '';
    return {
      platform: msg.platform,
      channelId: msg.channelId,
      guildId: msg.guildId,
      userId,
      isAdmin: () => this.opts.isAdmin(msg.platform, { guildId: msg.guildId, userId, channelId: msg.channelId }),
    };
  }
}
