import { errMessage, isPermanentClientError, WebhookError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import type { MessagePart, Store } from '../store/store.js';
import { type Link, type MessageLocation, otherPlatform, type PlatformName } from '../types.js';
import type { Reactions } from './reactions.js';

const DELETE_BATCH_SIZE = 64;
// Retries back off from 1 s, doubling. A permanent 4xx is unlikely to clear soon, so it waits much longer.
const MAX_DELETE_BACKOFF_MS = 3600_000;
const CLIENT_ERROR_DELETE_BACKOFF_MS = 6 * 3600_000;

function retryDelay(attempts: number): number {
  return Math.min(MAX_DELETE_BACKOFF_MS, 1000 * 2 ** attempts);
}

/** Removes bridged copies whose source is gone, from a persistent queue. At most one drain per platform runs at a time. */
export class Deletions {
  private readonly runs = new Map<PlatformName, Promise<void>>();
  private stoppingDeletions = false;

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly reactions: Reactions,
    private readonly limitedLog: (line: string) => void,
    private readonly mutate: (linkId: number, platform: PlatformName, run: () => Promise<void>) => Promise<void>,
  ) {}

  async drainDeletions(): Promise<void> {
    await Promise.all([this.drain('discord'), this.drain('fluxer')]);
  }

  isRunning(to: PlatformName): boolean {
    return this.runs.has(to);
  }

  drain(to: PlatformName): Promise<void> {
    if (this.stoppingDeletions) return Promise.resolve();
    const current = this.runs.get(to);
    if (current) return current;
    const run = this.processDeletions(to).finally(() => {
      this.runs.delete(to);
    });
    this.runs.set(to, run);
    return run;
  }

  async stopDeletions(): Promise<void> {
    this.stoppingDeletions = true;
    await Promise.allSettled(this.runs.values());
  }

  private async processDeletions(to: PlatformName): Promise<void> {
    for (const job of this.store.dueDeletions(DELETE_BATCH_SIZE, to)) {
      if (this.stoppingDeletions) return;
      const link = this.store.linkById(job.linkId);
      if (!link) continue;
      const msg = { platform: job.from, id: job.sourceId, channelId: link.sides[job.from].channelId };
      const active = () => this.store.linkById(link.id) !== undefined;
      // Reactions mirrored onto this copy move to its replacement part before the copy's own reactions are cleaned up.
      const [removed, retargeted] = await Promise.allSettled([
        this.removeCopy(link, msg, job, active),
        this.store.mirroredReactions(job.from, job.sourceId).some((reaction) => reaction.targetId === job.id)
          ? this.mutate(link.id, job.from, () => this.reactions.retargetReactions(link, msg, job, active))
          : undefined,
      ]);
      if (removed.status === 'rejected') {
        const error: unknown = removed.reason;
        const delay = isPermanentClientError(error) ? CLIENT_ERROR_DELETE_BACKOFF_MS : retryDelay(job.attempts);
        this.store.retryDeletion(job, delay);
        this.limitedLog('deletion will retry (' + job.from + ' ' + job.sourceId + '): ' + errMessage(error));
        continue;
      }

      let retry = retargeted.status === 'rejected' && !isPermanentClientError(retargeted.reason);
      if (retargeted.status === 'rejected') {
        this.limitedLog('replacement reaction failed: ' + errMessage(retargeted.reason));
      }
      try {
        await this.reactions.cleanupCopyReactions(link, msg, job, active);
      } catch (error) {
        this.limitedLog('deleted copy reaction cleanup failed: ' + errMessage(error));
        retry ||= !isPermanentClientError(error);
      }
      if (retry) {
        this.store.retryDeletion(job, retryDelay(job.attempts));
        continue;
      }
      this.store.finishDeletion(job);
    }
  }

  private async removeCopy(
    link: Link,
    msg: MessageLocation,
    part: Pick<MessagePart, 'id' | 'webhookId'>,
    active: () => boolean,
  ): Promise<void> {
    const to = otherPlatform(msg.platform);
    const target = this.adapters[to];
    const current = this.store.linkById(link.id);
    if (!current || !active()) return;
    const { webhook, channelId } = current.sides[to];
    try {
      // A webhook can only delete its own messages. Parts of an older webhook go through the bot account.
      if (part.webhookId && part.webhookId !== webhook.id) {
        await target.messages.remove(channelId, part.id);
      } else {
        try {
          await target.webhooks.remove(webhook, part.id, active);
        } catch (error) {
          const oldWebhook =
            error instanceof WebhookError && (error.isUnknownWebhook || (!part.webhookId && error.status === 404));
          if (!oldWebhook || !active()) throw error;
          await target.messages.remove(channelId, part.id);
        }
      }
    } catch (error) {
      // Already gone counts as removed.
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
}
