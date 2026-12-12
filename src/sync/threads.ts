import { RateLimitError } from '@discordjs/rest';
import { errMessage, isPermanentClientError, WebhookError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { isForum, isThread, type ThreadChange } from '../platforms/channel-api.js';
import type { ExecuteParams } from '../platforms/webhook.js';
import type { Store } from '../store/store.js';
import { type IncomingMessage, type Link, otherPlatform, type PlatformName } from '../types.js';

// After a creation attempt with unknown outcome, wait this long before the next one so a thread that did get created can show up.
export const THREAD_CREATION_DELAY = 30_000;
// Attempts with unknown outcome allowed per thread before it is held for good.
export const THREAD_CREATION_LIMIT = 3;
// A rename made by the bridge comes back as an event. Within this window it is ignored instead of mirrored back.
const RENAME_ECHO_TTL = 60_000;

/** Retryable stop while a thread or forum pair is not ready. The job stays queued and the message is logged as its hold reason. */
export class ThreadHeld extends Error {}

/** Creates counterpart threads and forum posts, and mirrors renames and deletions. */
export class ThreadSync {
  private readonly resolving = new Map<string, Promise<Link | undefined>>();
  private readonly renaming = new Map<number, Promise<void>>();
  private readonly expectedNames = new Map<string, { name: string; expires: number }>();

  constructor(
    private readonly store: Store,
    private readonly sides: Record<PlatformName, PlatformAdapter>,
    private readonly log: (message: string) => void,
  ) {}

  pending(platform: PlatformName, channel: string): Promise<Link | undefined> | undefined {
    return this.resolving.get(platform + ':' + channel);
  }

  resolve(msg: IncomingMessage): Promise<Link | undefined> {
    const key = msg.platform + ':' + msg.channelId;
    const pending = this.resolving.get(key);
    if (pending) return pending;
    const run = this.findParent(msg).finally(() => {
      this.resolving.delete(key);
    });
    this.resolving.set(key, run);
    return run;
  }

  private async findParent(msg: IncomingMessage): Promise<Link | undefined> {
    const from = msg.platform;
    const origin = this.sides[from];
    const bot = origin.botUserId();
    if (!bot || this.store.threadRetired(from, msg.channelId)) return;
    const thread = await origin.channels?.info(msg.channelId);
    // Public and announcement threads only. Threads opened by the bridge's own bot or webhooks are copies.
    if (
      !thread?.parentId ||
      !thread.guildId ||
      !thread.ownerId ||
      ![10, 11].includes(thread.type) ||
      thread.ownerId === bot ||
      this.store.closed ||
      this.store.isOwnWebhook(from, thread.ownerId)
    )
      return;
    const parent = this.store.linkByChannel(from, thread.parentId);
    if (
      !parent?.settings.enabled ||
      !parent.settings.threads ||
      parent.parentId !== undefined ||
      thread.guildId !== parent.sides[from].guildId
    )
      return;
    return this.store.linkByChannel(from, thread.id) ?? this.store.createThreadLink(parent.id, from, thread.id);
  }

  async prepare(link: Link, from: PlatformName, active: () => boolean, queuedAt: number): Promise<Link | undefined> {
    const to = otherPlatform(from);
    if (link.pendingThread !== to || link.parentId === undefined) return link;
    const parent = this.store.linkById(link.parentId);
    const origin = this.sides[from].channels;
    const target = this.sides[to].channels;
    if (!parent || !target || !origin) throw new WebhookError(403);
    const source = link.sides[from].channelId;
    const [thread, sourceParent, targetParent] = await Promise.all([
      origin.info(source),
      origin.info(parent.sides[from].channelId),
      target.info(parent.sides[to].channelId),
    ]);
    if (!active()) return;
    if (!thread || !sourceParent || !targetParent) throw new Error('thread channels unavailable');
    if (
      thread.parentId !== sourceParent.id ||
      thread.guildId !== sourceParent.guildId ||
      sourceParent.guildId !== parent.sides[from].guildId ||
      targetParent.guildId !== parent.sides[to].guildId ||
      isForum(sourceParent.type) !== isForum(targetParent.type)
    )
      throw new WebhookError(403);
    if (isForum(sourceParent.type)) return this.store.prepareForum(link.id, to, source);
    if (![0, 5].includes(sourceParent.type) || ![0, 5].includes(targetParent.type)) throw new WebhookError(403);

    const anchor = this.store.pinCounterpart(parent.id, from, source);
    if (!anchor && this.store.outboxSource(parent.id, from, source)) throw new ThreadHeld('parent anchor is queued');
    // Creation attempts are counted: a POST with unknown outcome may have left a thread behind.
    const attempt = this.store.threadCreation(parent.id, from, source);
    let copy: string | undefined;
    if (anchor) {
      // If the other ingress already opened a pending pair, its verified channel is the anchor thread itself.
      const competing = this.store.linkByChannel(to, anchor);
      const anchored = competing?.pendingThread === from ? await target.info(anchor) : undefined;
      if (!active()) return;
      if (
        anchored?.id === anchor &&
        anchored.parentId === targetParent.id &&
        anchored.guildId === targetParent.guildId &&
        [10, 11].includes(anchored.type)
      )
        copy = anchor;
    } else if (attempt) {
      if (attempt.count >= THREAD_CREATION_LIMIT) throw new ThreadHeld('ambiguous thread creation limit reached');
      if (this.store.outboxTime() - (attempt.time || queuedAt) < THREAD_CREATION_DELAY) {
        throw new ThreadHeld('creation safety delay');
      }
    }
    if (!copy) {
      if (!this.sides[to].botUserId()) throw new Error('thread bot unavailable');
      // Anchored creation is not counted: a message can have only one thread, so a repeat cannot duplicate it.
      this.store.saveThreadCreation(parent.id, from, source, {
        time: this.store.outboxTime(),
        count: (attempt?.count ?? 0) + Number(!anchor),
      });
      try {
        copy = (await target.createThread(targetParent, thread.name, anchor)).id;
      } catch (error) {
        if (
          !this.store.closed &&
          (isPermanentClientError(error) ||
            error instanceof RateLimitError ||
            (error as { status?: number } | null)?.status === 429)
        ) {
          if (attempt) this.store.saveThreadCreation(parent.id, from, source, attempt);
          else this.store.releaseThreadCreation(parent.id, from, source);
        }
        throw error;
      }
    }
    // A job edit or deletion may race the POST. Keep the successful association for the next job.
    if (this.store.closed || !this.store.linkById(link.id)) return;
    if (this.store.threadRetired(to, copy)) {
      this.retireThread(from, source);
      return;
    }
    if (
      !this.store.completeThreadLink(link.id, to, copy) &&
      !(anchor === copy && this.store.mergeAnchoredThreads(link.id, to, copy))
    ) {
      throw new ThreadHeld('counterpart already linked');
    }
    this.store.releaseThreadCreation(parent.id, from, source);
    return this.store.linkById(link.id);
  }

  private retireThread(platform: PlatformName, channel: string): void {
    if (this.store.retireThread(platform, channel)) this.log(`retired thread pair thread=${channel}`);
  }

  retireForumIfDeleted(link: Link, to: PlatformName, threadId: string): boolean {
    if (!this.store.threadRetired(to, threadId)) return false;
    const from = otherPlatform(to);
    if (this.store.linkById(link.id)) this.retireThread(from, link.sides[from].channelId);
    return true;
  }

  // Undefined means the verification no longer applies.
  async validateForumThread(link: Link, to: PlatformName, threadId: string): Promise<boolean | undefined> {
    if (this.store.closed || this.retireForumIfDeleted(link, to, threadId)) return;
    const parent = link.parentId === undefined ? undefined : this.store.linkById(link.parentId);
    const expected = parent?.sides[to];
    let actual: { parentId: string; guildId: string } | undefined;
    try {
      actual = await this.sides[to].channels?.threadParent(threadId);
    } catch (error) {
      if (this.store.closed) return;
      const response = error as { status?: number; code?: number | string } | null;
      // 10003 is the Unknown Channel code.
      if (response?.status === 404 && [10003, '10003', 'UNKNOWN_CHANNEL'].some((code) => code === response.code)) {
        this.retireThread(to, threadId);
      }
      if (this.retireForumIfDeleted(link, to, threadId)) return;
      throw error;
    }
    if (this.store.closed || this.retireForumIfDeleted(link, to, threadId)) return;
    if (!actual) throw new Error('forum thread location unavailable');
    return !!expected && actual.parentId === expected.channelId && actual.guildId === expected.guildId;
  }

  async delivery(link: Link, to: PlatformName): Promise<ExecuteParams['forum']> {
    const target = this.sides[to].channels;
    if (link.parentId === undefined || this.store.closed) return;
    if (link.pendingForum !== to) {
      if ((await target?.info(link.sides[to].channelId))?.locked) throw new WebhookError(403, 'THREAD_LOCKED');
      return;
    }
    const from = otherPlatform(to);
    const parent = this.store.linkById(link.parentId);
    if (!parent) return;
    const origin = this.sides[from].channels;
    const [thread, source, destination] = await Promise.all([
      origin?.info(link.sides[from].channelId),
      origin?.info(parent.sides[from].channelId),
      target?.info(parent.sides[to].channelId),
    ]);
    if (!thread || !source || !destination) throw new Error('forum channels unavailable');
    if (
      thread.parentId !== source.id ||
      thread.guildId !== source.guildId ||
      destination.guildId !== parent.sides[to].guildId ||
      !isForum(source.type) ||
      !isForum(destination.type)
    )
      throw new WebhookError(400);
    // Tag ids differ per side, so tags are matched by name. Moderated tags cannot be set, and a post allows 5 tags.
    const appliedNames = new Set(
      source.tags.filter(({ id }) => thread.appliedTags.includes(id)).map(({ name }) => name.toLowerCase()),
    );
    const writable = destination.tags.filter(({ moderated }) => !moderated);
    const tags = writable
      .filter(({ name }) => appliedNames.has(name.toLowerCase()))
      .slice(0, 5)
      .map(({ id }) => id);
    // Flag 16 means the forum requires a tag.
    if (!tags.length && destination.flags & 16) {
      const first = writable[0];
      if (!first) throw new WebhookError(400);
      tags.push(first.id);
    }
    return { name: thread.name, tags };
  }

  async handle(platform: PlatformName, event: ThreadChange): Promise<void> {
    if (this.store.closed) return;
    if (event.deletedId) {
      this.expectedNames.delete(platform + ':' + event.deletedId);
      this.retireThread(platform, event.deletedId);
      return;
    }
    const { before, after } = event;
    if (!after || !isThread(after.type)) return;
    const key = platform + ':' + after.id;
    // Skip the echo of a rename we made ourselves.
    const echo = this.expectedNames.get(key);
    if (echo && (echo.expires <= this.store.outboxTime() || echo.name === after.name)) {
      this.expectedNames.delete(key);
      if (echo.expires > this.store.outboxTime()) return;
    }
    if (!before || before.name === after.name) return;
    const link = this.store.linkByChannel(platform, after.id);
    if (!link?.settings.enabled || link.parentId === undefined || link.pendingForum || link.pendingThread) return;
    const to = otherPlatform(platform);
    const target = this.sides[to].channels;
    const targetId = link.sides[to].channelId;
    const outKey = to + ':' + targetId;
    // Renames of one thread run in order. Both names are re-read, since the event may already be stale.
    const run = (this.renaming.get(link.id) ?? Promise.resolve()).then(async () => {
      try {
        if (
          !target ||
          this.store.closed ||
          (await target.threadName(targetId)) === after.name ||
          (await this.sides[platform].channels?.threadName(after.id)) !== after.name ||
          this.store.closed ||
          !this.store.linkById(link.id)?.settings.enabled
        )
          return;
        this.expectedNames.set(outKey, { name: after.name, expires: this.store.outboxTime() + RENAME_ECHO_TTL });
        await target.renameThread(targetId, after.name);
      } catch (error) {
        this.expectedNames.delete(outKey);
        this.log('thread rename failed: ' + errMessage(error));
      }
    });
    this.renaming.set(link.id, run);
    try {
      await run;
    } finally {
      if (this.renaming.get(link.id) === run) this.renaming.delete(link.id);
    }
  }
}
