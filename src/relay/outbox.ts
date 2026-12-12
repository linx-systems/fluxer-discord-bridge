import { createHash } from 'node:crypto';
import { errMessage, isPermanentClientError, isUnknownMessage, WebhookError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { type HistoryMessage, InvalidSourceMessage } from '../platforms/message-api.js';
import type { OutboxJob, SendMarker, Store } from '../store/store.js';
import { THREAD_CREATION_DELAY, ThreadHeld, type ThreadSync } from '../sync/threads.js';
import { type IncomingMessage, type Link, otherPlatform, type PlatformName, type ReplayOptions } from '../types.js';

// Jobs older than this are dropped.
const MAX_AGE = 24 * 3600_000;
// The history scan for a copy keeps going this far before the send marker.
const HISTORY_MARGIN = 10 * 60_000;
// Tolerated clock difference between this host and the platform when matching a copy by time.
const SEND_CLOCK_SKEW = 5 * 60_000;
// A fresh job reuses the message from the gateway instead of fetching it again.
const FIRST_ATTEMPT_CACHE_AGE = 30_000;
// A job with this many poison failures that is also this old is dropped, so one bad message cannot block its direction.
const POISON_LIMIT = 10;
const MIN_POISON_AGE = 2 * 3600_000;
// After a POST starts, wait this long before looking for its copy, in case the request is still in flight.
const AMBIGUOUS_DELAY = 30_000;
const CACHE_SIZE = 256;
const RETRY_DELAYS = [5_000, 15_000, 60_000, 300_000];

const retryDelay = (attempts: number) => RETRY_DELAYS[Math.min(attempts, RETRY_DELAYS.length - 1)]!;

export const partHash = (content?: string): string =>
  createHash('sha256')
    .update(content ?? '')
    .digest('hex');

// Hash of the content as the platform shows it. Control and format characters and outer whitespace are removed,
// so a copy can be recognised in history even if the platform normalised it.
export const renderedHash = (content?: string): string =>
  partHash((content ?? '').replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === '\n' || char === '\t' ? char : '')).trim());

/**
 * Durable send queue, one run per link and direction. A send marker is stored before each POST.
 * For regular sends, target history is searched for the copy before a job with a marker is sent again.
 */
export class Outbox {
  private readonly cache = new Map<number, IncomingMessage>();
  private readonly runs = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly threads: ThreadSync,
    private readonly deliver: (link: Link, msg: IncomingMessage, job: OutboxJob) => Promise<void>,
    private readonly canDeliver: (link: Link, msg: IncomingMessage) => boolean,
    private readonly log: (line: string) => void,
    private ready: boolean,
  ) {}

  submit(link: Link, msg: IncomingMessage, kind: OutboxJob['kind']): Promise<void> {
    return this.enqueue(link, msg, kind) ? this.drainDirection(link.id, msg.platform) : Promise.resolve();
  }

  enqueue(link: Link, msg: IncomingMessage, kind: OutboxJob['kind'], replay?: ReplayOptions): boolean {
    const onlyPending = !this.store.hasOutbox(link.id, msg.platform);
    const job = this.store.queueOutbox(link.id, msg.platform, msg.id, kind, replay);
    if (!job) {
      this.log(
        `outbox dropped ${msg.platform} msg=${msg.id}${link.parentId === undefined ? '' : ' thread=' + msg.channelId} attempts=0 (direction limit)`,
      );
      return false;
    }
    if (kind === 'create' && !onlyPending && (link.pendingForum || link.pendingThread))
      this.hold(link, job, 'waiting for earlier thread work');
    if (!job.cancelled && (onlyPending || this.cache.has(job.id))) {
      this.cache.delete(job.id);
      if (this.cache.size === CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(job.id, msg);
    }
    return true;
  }

  async start(): Promise<void> {
    this.ready = true;
    await this.drain();
  }

  async drain(): Promise<void> {
    if (!this.ready || this.stopped || this.store.closed) return;
    await Promise.all(this.store.outboxDirections().map(({ linkId, from }) => this.drainDirection(linkId, from)));
  }

  drainDirection(linkId: number, from: PlatformName): Promise<void> {
    if (!this.ready || this.stopped || this.store.closed) return Promise.resolve();
    const key = linkId + ':' + from;
    const existing = this.runs.get(key);
    if (existing) return existing;
    const run = Promise.resolve()
      .then(() => this.process(linkId, from))
      .finally(() => {
        this.runs.delete(key);
      });
    this.runs.set(key, run);
    return run;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled(this.runs.values());
  }

  private async process(linkId: number, from: PlatformName): Promise<void> {
    while (!this.stopped && !this.store.closed) {
      const link = this.store.linkById(linkId);
      if (!link) return;
      const thread = link.parentId !== undefined;
      const job = this.store.nextOutbox(linkId, from, thread ? Number.MAX_SAFE_INTEGER : MAX_AGE, AMBIGUOUS_DELAY);
      if (!job) return;
      if (!thread && this.store.outboxTime() - job.createdAt >= MAX_AGE) {
        this.drop(job, 'expired');
        continue;
      }
      if (link.pendingForum && (link.forumStarted || job.marker)) {
        // A thread may already exist for an unfinished forum POST, so wait before creating another.
        if (job.marker?.forumParentMismatch) return;
        if (job.marker?.forumResult) {
          await this.verifyForum(link, job, job.marker, job.marker.forumResult);
        } else if (this.store.outboxTime() - (job.marker?.time ?? job.createdAt) < THREAD_CREATION_DELAY) {
          this.hold(link, job, 'creation safety delay');
          this.store.retryOutbox(job, retryDelay(job.attempts), undefined, false);
        } else {
          this.store.clearForumAttempt(link, job);
          if (job.cancelled) {
            this.store.finishOutbox(job, false);
            this.cache.delete(job.id);
          }
        }
      } else if (job.marker) {
        await this.resolvePost(link, job, job.marker);
      } else if (this.reachedFailureLimit(job)) {
        this.drop(job, 'failure limit');
      } else {
        await this.send(link, job);
      }
    }
  }

  private async send(link: Link, job: OutboxJob): Promise<void> {
    // True until the source message is loaded. Only Unknown Message before that means the source was deleted.
    let sourceFailure = true;
    try {
      if (!job.cancelled && link.settings.enabled && (job.kind !== 'edit' || link.settings.edits)) {
        const side = link.sides[job.from];
        const cached =
          job.attempts === 0 && this.store.outboxTime() - job.createdAt < FIRST_ATTEMPT_CACHE_AGE
            ? this.cache.get(job.id)
            : undefined;
        const msg =
          cached ?? (await this.adapters[job.from].messages.get(job.from, side.channelId, job.sourceId, side.guildId));
        if (!msg) throw new InvalidSourceMessage();
        sourceFailure = false;
        if (this.stopped || this.store.closed) return;
        const current = this.store.outboxJob(job.id);
        const liveLink = this.store.linkById(link.id);
        if (!current || current.linkId !== link.id || !liveLink || current.revision !== job.revision) return;
        if (
          !current.cancelled &&
          liveLink.settings.enabled &&
          (job.kind !== 'edit' || liveLink.settings.edits) &&
          this.canDeliver(liveLink, msg)
        ) {
          await this.deliver(liveLink, msg, current);
        }
      }
      if (this.stopped || this.store.closed) return;
      const after = this.store.outboxJob(job.id);
      if (after?.linkId !== link.id || after.marker) return;
      if (this.store.finishOutbox(job, true)) this.cache.delete(job.id);
    } catch (error) {
      if (this.store.closed) return;
      const current = this.store.outboxJob(job.id);
      if (current?.linkId !== link.id) return;
      const permanent = isPermanentClientError(error) || error instanceof InvalidSourceMessage;
      // The job was edited while this attempt ran: drop the marker and run the newer revision.
      if (permanent && current.revision !== job.revision && !current.cancelled) {
        this.store.setSendMarker(job.id);
      } else if (sourceFailure && isUnknownMessage(error)) {
        const settings = this.store.linkById(link.id)?.settings;
        this.store.cancelOutbox(link.id, job.from, [job.sourceId], settings?.enabled === true && settings.deletes);
        this.drop(current, 'source deleted', error);
      } else if (permanent) {
        this.drop(current, 'permanent error', error);
      } else {
        const status = (error as { status?: number } | null)?.status;
        if (link.pendingForum || link.pendingThread)
          this.hold(link, current, error instanceof ThreadHeld ? error.message : errMessage(error));
        this.store.retryOutbox(current, retryDelay(current.attempts), status, sourceFailure);
        if (sourceFailure && status === 500) {
          const retried = this.store.outboxJob(job.id)!;
          if (this.reachedFailureLimit(retried)) this.drop(retried, 'failure limit');
        }
      }
    }
  }

  private async verifyForum(
    link: Link,
    job: OutboxJob,
    marker: SendMarker,
    result: NonNullable<SendMarker['forumResult']>,
  ): Promise<void> {
    const to = otherPlatform(job.from);
    try {
      const valid = await this.threads.validateForumThread(link, to, result.channelId);
      if (this.store.closed || valid === undefined || this.threads.retireForumIfDeleted(link, to, result.channelId))
        return;
      const current = this.store.outboxJob(job.id);
      if (!current) return;
      if (!valid) {
        this.store.setSendMarker(job.id, { ...marker, forumParentMismatch: true });
        this.log(`forum creation returned an unexpected parent ${to} thread=${result.channelId}`);
        return;
      }
      this.store.reconcileOutbox(
        current,
        marker,
        result.id,
        result.attachments ?? [],
        current.deleteCopy,
        result.channelId,
      );
      if (current.cancelled) {
        this.store.finishOutbox(current, false);
        this.cache.delete(job.id);
      }
    } catch (error) {
      if (this.store.closed || !this.store.outboxJob(job.id)) return;
      this.hold(link, job, 'forum counterpart parent unavailable: ' + errMessage(error));
      const failures = marker.lookupFailures ?? 0;
      this.store.setSendMarker(job.id, {
        ...marker,
        lookupFailures: failures + 1,
        lookupAt: this.store.outboxTime() + retryDelay(failures),
      });
    }
  }

  private hold(link: Link, job: OutboxJob, reason: string): void {
    this.log(`outbox held ${job.from} thread=${link.sides[job.from].channelId} msg=${job.sourceId} (${reason})`);
  }

  private async resolvePost(link: Link, job: OutboxJob, marker: SendMarker): Promise<void> {
    let match: HistoryMessage | undefined;
    try {
      match = await this.findCopy(link, job, marker);
    } catch (error) {
      if (this.store.closed || !this.store.outboxJob(job.id)) return;
      if (isPermanentClientError(error)) {
        this.drop(job, 'permanent history error', error);
      } else {
        const failures = marker.lookupFailures ?? 0;
        this.store.setSendMarker(job.id, {
          ...marker,
          lookupFailures: failures + 1,
          lookupAt: this.store.outboxTime() + retryDelay(failures),
        });
      }
      return;
    }
    if (this.store.closed) return;
    const current = this.store.outboxJob(job.id);
    if (!current) return;
    if (match) {
      this.store.reconcileOutbox(
        current,
        { ...marker, renderedHash: marker.renderedHash ?? partHash(match.content) },
        match.id,
        match.attachments.map(({ id }) => id),
        marker.replacement || current.deleteCopy,
      );
    } else {
      // Regular sends only: no copy in the scanned history, so the marker is cleared and the job can be retried.
      this.store.resolveMissingPost(current);
    }
    if (current.cancelled) {
      this.store.finishOutbox(current, false);
      this.cache.delete(job.id);
    } else if (!match && !this.stopped) {
      const resolved = this.store.outboxJob(job.id)!;
      if (this.reachedFailureLimit(resolved)) {
        this.drop(resolved, 'failure limit');
      } else {
        const liveLink = this.store.linkById(link.id);
        if (liveLink) await this.send(liveLink, resolved);
      }
    }
  }

  private reachedFailureLimit(job: OutboxJob): boolean {
    return job.poisonFailures >= POISON_LIMIT && this.store.outboxTime() - job.createdAt >= MIN_POISON_AGE;
  }

  private drop(job: OutboxJob, reason: string, error?: unknown): void {
    const link = this.store.linkById(job.linkId);
    this.store.abandonOutbox(job);
    this.cache.delete(job.id);
    const detail =
      error instanceof InvalidSourceMessage
        ? ': invalid source message'
        : error
          ? ': ' + errMessage(error)
          : job.lastStatus
            ? ': last HTTP ' + job.lastStatus
            : '';
    this.log(
      `outbox dropped ${job.from} msg=${job.sourceId}${link?.parentId === undefined ? '' : ' thread=' + link.sides[job.from].channelId} attempts=${job.attempts + Number(error !== undefined)} (${reason}${detail})`,
    );
  }

  // Looks for the copy of a POST with unknown outcome: same webhook, same rendered content and attachment count, sent after the marker (minus clock skew).
  private async findCopy(link: Link, job: OutboxJob, marker: SendMarker): Promise<HistoryMessage | undefined> {
    const to = otherPlatform(job.from);
    const target = this.adapters[to];
    const side = link.sides[to];
    const cutoff = marker.time - HISTORY_MARGIN;
    let before: string | undefined;
    let match: HistoryMessage | undefined;
    for (let page = 0; page < 5; page++) {
      const messages = await target.messages.list(side.channelId, before, side.guildId, target.botUserId());
      if (this.store.closed || !this.store.outboxJob(job.id)) return;
      for (const msg of messages) {
        const timestamp = Date.parse(msg.timestamp);
        if (
          msg.webhook_id !== marker.webhookId ||
          !(timestamp >= marker.time - SEND_CLOCK_SKEW) ||
          renderedHash(msg.content) !== marker.contentHash ||
          msg.attachments.length !== marker.uploadKeys.length ||
          this.store.isBridgedCopy(to, msg.id)
        )
          continue;
        // A second candidate, or one that matches an abandoned send, cannot be told apart from the real one.
        if (match || this.store.matchesOutboxTombstone(job, marker, timestamp, SEND_CLOCK_SKEW))
          throw new WebhookError(409);
        match = msg;
      }
      const last = messages.at(-1);
      if (messages.length < 100 || (last && Date.parse(last.timestamp) <= cutoff)) return match;
      before = last?.id;
    }
    // A truncated history cannot prove that a POST failed.
    throw new WebhookError(409);
  }
}
