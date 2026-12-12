import { createHash } from 'node:crypto';
import { attachmentLink, prepareAttachments } from '../content/attachments.js';
import { collectMedia, embedLinks, richEmbeds, sourceHash } from '../content/message-content.js';
import { cleanUsername, quoteLine, resolveUserMentions, sanitizeContent, splitMessage } from '../content/text.js';
import { isPermanentClientError, WebhookError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { QueueFullError, RateLimitedError } from '../platforms/rate-limit.js';
import { type ExecuteParams, requireWebhookToken, type SentMessage } from '../platforms/webhook.js';
import type { MessagePart, OutboxJob, SendMarker, Store } from '../store/store.js';
import { THREAD_CREATION_LIMIT, ThreadHeld, type ThreadSync } from '../sync/threads.js';
import { type IncomingMessage, type Link, otherPlatform, PLATFORM_LABEL, type PlatformName } from '../types.js';
import { partHash, renderedHash } from './outbox.js';

interface DeliveryOptions {
  bridgeOtherBots: boolean;
  allowedAttachmentHosts: string[];
  fetchImpl?: typeof fetch;
  trace?: (line: string) => void;
}

const mediaKeyHash = (key: string) => createHash('sha256').update(key).digest('hex');

// Shared by all in-flight uploads. Each one reserves twice its size.
const ATTACHMENT_MEMORY_BUDGET = 64 * 1024 * 1024;

export class Delivery {
  private attachmentBytesReserved = 0;

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly threads: ThreadSync,
    private readonly opts: DeliveryOptions,
    private readonly isStopped: () => boolean,
    private readonly log: (line: string) => void,
  ) {}

  async relay(
    link: Link,
    msg: IncomingMessage,
    cancelled: () => boolean,
    job: OutboxJob,
    { edit, onCleanup }: { edit: boolean; onCleanup: () => void },
  ): Promise<void> {
    if (cancelled()) return;
    const hash = sourceHash(msg);
    const parts = this.store.parts(link.id, msg.platform, msg.id);
    // Copies from before parts stored a hash; only a real source edit patches them.
    const legacy = edit && parts.length > 0 && parts[0]?.hash === undefined;
    // False once the job has a newer revision or the link is disabled or the bridge is stopping.
    const active = () => {
      if (this.store.closed || this.isStopped()) return false;
      const row = this.store.outboxJob(job.id);
      if (!row || row.revision !== job.revision) return false;
      const current = this.store.linkById(link.id);
      return (
        current?.settings.enabled === true &&
        (job.kind !== 'edit' || current.settings.edits) &&
        (!(msg.authorIsBot || msg.webhookId) || current.settings.bots || this.opts.bridgeOtherBots)
      );
    };
    if (edit) {
      if (
        !parts.length ||
        (job.kind === 'edit' && parts.every((part) => !part.dirty && part.hash === hash)) ||
        (legacy && !msg.editedTimestamp)
      )
        return;
    }

    const to = otherPlatform(msg.platform);
    const target = this.adapters[to];
    const webhook = link.sides[to].webhook;
    const forum = await this.threads.delivery(link, to);
    if (edit && parts.some((part) => part.webhookId && part.webhookId !== webhook.id))
      throw new WebhookError(404, 'UNKNOWN_WEBHOOK');

    const firstPart = parts.find((part) => part.part === 0);
    const existing = firstPart?.uploads ?? [];
    const layout = !edit && firstPart ? job.layout : undefined;
    const attachmentsEnabled = layout?.attachmentsEnabled ?? link.settings.attachments;
    const origin = this.adapters[msg.platform];
    const collected = collectMedia(
      legacy ? { ...msg, stickers: undefined } : msg,
      !legacy && attachmentsEnabled,
      origin.refreshMedia?.bind(origin),
      new Set(existing.map((upload) => upload.key)),
    );
    const { content: source, media } = collected instanceof Promise ? await collected : collected;
    if (cancelled()) return;
    const byKey = new Set(media.map((file) => file.key));
    const desired = existing.filter((upload) => byKey.has(upload.key));
    // Fluxer keeps attachments on PATCH, so removing one means recreating the parts and swapping them in at the end.
    let replace = to === 'fluxer' && existing.length !== desired.length;
    let oldContent: string | undefined;
    if (firstPart && (replace || legacy)) {
      try {
        oldContent = (await target.webhooks.get(webhook, firstPart.id, active)).content;
      } catch (error) {
        if (!(error instanceof WebhookError) || error.status !== 404) throw error;
        if (legacy || error.isUnknownWebhook) return;
        // A missing first part does not prevent patching the remaining parts.
        replace = false;
      }
    }
    const retained = replace ? [] : desired;
    const needsUpload = media.filter((file) => !retained.some((upload) => upload.key === file.key));
    const uploadCandidates =
      !edit && firstPart
        ? []
        : needsUpload.filter(
            (file) => !legacy && (link.settings.attachments || desired.some((upload) => upload.key === file.key)),
          );
    const maxBytes = target.limits.maxUploadBytes;
    const available = Math.floor((ATTACHMENT_MEMORY_BUDGET - this.attachmentBytesReserved) / 2);
    const expected = uploadCandidates.every((file) => file.size > 0)
      ? uploadCandidates.reduce((bytes, file) => bytes + file.size, 0)
      : maxBytes;
    const uploadBytes = Math.min(maxBytes, available, expected);
    this.attachmentBytesReserved += uploadBytes * 2;
    const replacement: MessagePart[] = [];
    let queuedCleanup = false;
    let stagedReplacement = false;
    try {
      const { files, links } =
        uploadBytes > 0
          ? await prepareAttachments(
              uploadCandidates,
              {
                maxFiles: Math.max(0, target.limits.maxFiles - retained.length),
                maxTotalBytes: uploadBytes,
                allowedHosts: this.opts.allowedAttachmentHosts,
                retryDownload: replace,
              },
              this.opts.fetchImpl,
            )
          : { files: [], links: uploadCandidates.map(attachmentLink) };
      if (layout) {
        const byHash = new Map(media.map((file) => [mediaKeyHash(file.key), file]));
        for (const key of layout.attachmentLinks) {
          const file = byHash.get(key);
          if (file) links.push(attachmentLink(file));
        }
      }
      const legacyLinks = legacy
        ? (oldContent ?? '')
            .split('\n')
            .filter((line) => line.startsWith('📎 '))
            .join('\n')
        : '';
      if (!legacy && !layout) {
        const candidateKeys = new Set(uploadCandidates.map((file) => file.key));
        links.push(...needsUpload.filter((file) => !candidateKeys.has(file.key)).map(attachmentLink));
      }

      const sourceContent = sanitizeContent(resolveUserMentions(source, msg.mentions));
      let embeds = link.settings.embeds || layout?.embedFallback ? richEmbeds(msg.embeds ?? []) : [];
      let embedFallback: string[] = [];
      const fallbackEmbeds = () => {
        embedFallback = embedLinks(embeds);
        if (!embedFallback.length) embedFallback.push('[Embed]');
        embeds = [];
      };
      if (layout?.embedFallback) fallbackEmbeds();
      let replyTo: string | undefined;
      let quote: string | undefined;
      if (link.settings.replies && msg.replyToId) {
        const mapped = this.store.counterpart(msg.platform, msg.replyToId);
        const previouslyQuoted = firstPart?.quoted || oldContent?.startsWith('> ↪ ');
        if (mapped && target.webhookReply && !previouslyQuoted) replyTo = mapped;
        quote = msg.replyPreview
          ? quoteLine(msg.replyPreview.authorName, msg.replyPreview.content)
          : '> ↪ Reply to a message';
      }
      const username = cleanUsername(msg.authorName, to, link.settings.tag ? PLATFORM_LABEL[msg.platform] : undefined);
      const reserve = quote ? quote.length + 1 : 0;
      const chunkBudget = layout?.chunkBudget ?? Math.max(1, target.limits.maxContent - reserve);
      const keysByLink = new Map(media.map((file) => [attachmentLink(file), mediaKeyHash(file.key)]));
      const renderChunks = () => {
        const body = [sourceContent, ...links, ...embedFallback].filter(Boolean).join('\n');
        if (!body.trim() && !files.length && !embeds.length && !retained.length && !legacyLinks) return [];
        const originalTime = job.replay?.originalTime;
        const stamp =
          originalTime === undefined
            ? undefined
            : 'Original: ' + new Date(originalTime).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
        const content = [stamp, body].filter(Boolean).join('\n');
        if (legacyLinks) {
          // A legacy copy has no mapped continuations. Reserve space for its existing links before truncating edited text.
          const prefix = quote && !replyTo ? quote : '';
          const budget = target.limits.maxContent - legacyLinks.length - 1;
          if (budget <= 1) return [legacyLinks];
          const textBudget = budget - prefix.length - (prefix ? 1 : 0);
          const preview = textBudget > 1 ? splitMessage(content, textBudget)[0] : '';
          return [[textBudget > 1 ? prefix : '', preview, legacyLinks].filter(Boolean).join('\n')];
        }
        const chunks = splitMessage(content, chunkBudget);
        if (quote && !replyTo && stamp) {
          const quoted = [stamp, quote, body].filter(Boolean).join('\n');
          return splitMessage(quoted, chunkBudget);
        }
        if (quote && !replyTo) chunks[0] = quote + '\n' + chunks[0];
        return chunks;
      };
      let chunks = renderChunks();
      if (legacy && !chunks.length) return;
      const endPart = replace ? 0 : (parts.at(-1)?.part ?? -1) + 1;
      if (edit && !legacy) this.store.beginEdit(link.id, msg.platform, msg.id);
      for (let i = 0; i < Math.max(chunks.length, endPart); ) {
        if (!active() || cancelled()) return;
        const part = replace ? undefined : parts.find((row) => row.part === i);
        // Already delivered by an earlier attempt of this job.
        if (!edit && part?.renderedHash === partHash(chunks[i]) && i < chunks.length) {
          i++;
          continue;
        }
        if (i >= chunks.length) {
          if (part) {
            this.store.retireCopies(link.id, msg.platform, [msg.id], part.id);
            queuedCleanup = true;
          }
        } else {
          const first = i === 0;
          const params: ExecuteParams = {
            content: chunks[i],
            username,
            avatarUrl: msg.authorAvatarUrl,
            ...(job.replay && { silent: true }),
            replyToMessageId: first ? replyTo : undefined,
            files: first ? files : undefined,
            ...(first && embeds.length ? { embeds } : {}),
          };
          try {
            let sent: (SentMessage & { webhookId: string; forumThreadId?: string }) | undefined;
            if (part) {
              if (part.webhookId && part.webhookId !== webhook.id) throw new WebhookError(404, 'UNKNOWN_WEBHOOK');
              const ids = retained.flatMap((item) => (item.id ? [item.id] : []));
              // Fluxer keeps attachments on PATCH. Omit the field for text-only changes.
              const keep =
                first && (files.length || (to === 'discord' && existing.length !== retained.length)) ? ids : undefined;
              sent = {
                quoted: part.quoted,
                ...(await target.webhooks.edit(
                  webhook,
                  part.id,
                  params,
                  keep,
                  () => active() && !cancelled() && this.store.linkById(link.id)?.sides[to].webhook.id === webhook.id,
                )),
                webhookId: webhook.id,
              };
            } else {
              if (legacy) return;
              sent = await this.sendCurrent(
                link.id,
                to,
                { ...params, ...(first && forum && { forum }) },
                first ? quote : undefined,
                () => active() && !cancelled(),
                edit,
                job.id,
                {
                  part: i,
                  sourceHash: hash,
                  replacement: replace,
                  ...(first &&
                    !edit && {
                      layout: {
                        chunkBudget,
                        embedFallback: embedFallback.length !== 0,
                        attachmentsEnabled,
                        attachmentLinks: links.flatMap((line) => keysByLink.get(line) ?? []),
                      },
                    }),
                },
              );
            }
            if (!sent) return;
            this.opts.trace?.(
              'relayed ' +
                msg.platform +
                ' msg=' +
                msg.id +
                ' -> ' +
                to +
                ' msg=' +
                sent.id +
                ' part=' +
                (i + 1) +
                '/' +
                chunks.length +
                ' files=' +
                (first ? files.length : 0),
            );
            if (!this.store.closed && this.store.linkById(link.id) && !legacy) {
              const newIds = (sent.attachments ?? []).filter((id) => !retained.some((item) => item.id === id));
              const uploads = first
                ? [...retained, ...files.map((file, index) => ({ key: file.key!, id: newIds[index] }))]
                : [];
              const row = this.store.outboxJob(job.id);
              const record = {
                part: i,
                hash,
                webhookId: sent.webhookId,
                uploads,
                quoted: sent.quoted,
                dirty: edit,
                renderedHash: part ? partHash(params.content) : row?.marker?.renderedHash,
              };
              const retire = !part && row?.deleteCopy === true;
              this.store.recordOutboxPart(
                job.id,
                link.id,
                msg.platform,
                msg.id,
                sent.id,
                record,
                replace,
                !part,
                retire,
                sent.forumThreadId,
              );
              if (replace) {
                replacement.push({ id: sent.id, ...record });
                stagedReplacement = true;
              }
              if (retire) queuedCleanup = true;
              if (cancelled()) return;
            }
          } catch (error) {
            if (!(error instanceof WebhookError)) throw error;
            if (part && error.status === 404 && !error.isUnknownWebhook) {
              // Keep its mapping so an edit never recreates a manually deleted part.
              if (legacy) return;
              i++;
              continue;
            }
            if (edit && error.status === 404) throw error;
            // The target refused the embeds or the upload: degrade to plain links instead of failing the message.
            if (first && error.status === 400 && embeds.length) {
              fallbackEmbeds();
              chunks = renderChunks();
              continue;
            }
            if (first && error.status === 413 && files.length) {
              const fallback = files.splice(0).flatMap((file) => (file.fallback ? [file.fallback] : []));
              links.push(...fallback);
              chunks = renderChunks();
              continue;
            }
            throw error;
          }
        }
        if (legacy) return;
        i++;
      }
      if (replace) {
        if (!active() || cancelled()) return;
        this.store.swapCopies(link.id, msg.platform, msg.id, replacement);
        stagedReplacement = false;
        queuedCleanup = true;
      }
      if (edit && !this.store.closed) this.store.finishEdit(link.id, msg.platform, msg.id, hash);
    } finally {
      this.attachmentBytesReserved -= uploadBytes * 2;
      if (stagedReplacement && !this.store.closed && this.store.linkById(link.id)) {
        for (const part of replacement) this.store.retireCopies(link.id, msg.platform, [msg.id], part.id);
        queuedCleanup = true;
      }
      if (queuedCleanup) onCleanup();
    }
  }

  /** Posts one part. Recovers once from a deleted webhook and from a reply target that no longer exists. */
  private async sendCurrent(
    linkId: number,
    to: PlatformName,
    params: Parameters<PlatformAdapter['webhooks']['execute']>[1],
    fallbackQuote: string | undefined,
    active: () => boolean,
    isEdit: boolean,
    jobId: number,
    meta: Pick<SendMarker, 'part' | 'sourceHash' | 'replacement' | 'layout'>,
  ): Promise<(SentMessage & { webhookId: string; forumThreadId?: string }) | undefined> {
    const target = this.adapters[to];
    let recreated = false;
    let quoted = !!fallbackQuote && !params.replyToMessageId;
    for (;;) {
      if (!active()) return;
      const link = this.store.linkById(linkId);
      if (!link?.settings.enabled) return;
      const side = link.sides[to];
      const forum = link.pendingForum === to;
      // Only the first part creates the forum thread, and only once per link.
      if (forum && (!params.forum || link.forumStarted)) throw new WebhookError(409);
      const from = otherPlatform(to);
      const job = this.store.outboxJob(jobId);
      const previous = forum ? this.store.threadCreation(link.parentId!, from, link.sides[from].channelId) : undefined;
      if ((previous?.count ?? 0) >= THREAD_CREATION_LIMIT)
        throw new ThreadHeld('ambiguous forum creation limit reached');
      let started = false;
      try {
        if (forum) {
          const parent = this.store.linkById(link.parentId!);
          const channel = await target.webhooks.channelId(side.webhook, active);
          if (!active()) return;
          if (!parent || channel !== parent.sides[to].channelId) throw new WebhookError(403);
          if (this.store.linkById(linkId)?.sides[to].webhook.id !== side.webhook.id) continue;
        }
        const sent = await target.webhooks.execute(side.webhook, params, active, () => {
          // Runs right before the POST. If the process dies mid-request, the marker lets Outbox find the copy in target history.
          const marker = {
            ...meta,
            webhookId: side.webhook.id,
            time: this.store.outboxTime(),
            contentHash: renderedHash(params.content),
            renderedHash: partHash(params.content),
            uploadKeys: (params.files ?? []).map((file) => file.key!),
            quoted,
          };
          if (forum && !started) {
            if (!this.store.markForumAttempt(link, from, jobId, marker)) throw new WebhookError(409);
            started = true;
          } else {
            this.store.setSendMarker(jobId, marker);
          }
        });
        if (
          forum &&
          (!/^\d{1,20}$/.test(sent.channelId) ||
            !/^\d{1,20}$/.test(sent.id) ||
            sent.channelId === this.store.linkById(link.parentId!)?.sides[to].channelId)
        ) {
          throw new Error('invalid forum webhook response');
        }
        if (forum && !this.store.closed) {
          const marker = this.store.outboxJob(jobId)?.marker;
          if (!marker) return;
          const forumResult = { channelId: sent.channelId, id: sent.id, attachments: sent.attachments };
          this.store.setSendMarker(jobId, { ...marker, forumResult });
          const valid = await this.threads.validateForumThread(link, to, sent.channelId).catch(() => {
            throw new ThreadHeld('forum counterpart parent unavailable');
          });
          if (valid === undefined || this.store.closed || this.threads.retireForumIfDeleted(link, to, sent.channelId))
            return;
          if (!valid) {
            this.store.setSendMarker(jobId, { ...marker, forumResult, forumParentMismatch: true });
            this.log(`forum creation returned an unexpected parent ${to} thread=${sent.channelId}`);
            throw new ThreadHeld('forum counterpart parent mismatch');
          }
        }
        if (side.webhook.threadId && sent.channelId !== side.webhook.threadId)
          throw new Error('invalid thread webhook response');
        return { ...sent, webhookId: side.webhook.id, quoted, ...(forum && { forumThreadId: sent.channelId }) };
      } catch (error) {
        if (this.store.closed) throw error;
        const rejected =
          isPermanentClientError(error) ||
          error instanceof QueueFullError ||
          error instanceof RateLimitedError ||
          (error as { status?: number } | null)?.status === 429 ||
          (error instanceof Error && error.message === 'link inactive');
        if (rejected) {
          if (forum && started && job) this.store.clearForumAttempt(link, job, true, previous);
          else this.store.setSendMarker(jobId);
        }
        if (!(error instanceof WebhookError) || this.store.closed) throw error;
        // A deleted webhook is replaced once. Edits do not, because their existing parts belong to the old webhook.
        if (error.isUnknownWebhook && !recreated && !isEdit) {
          recreated = true;
          if (!active()) return;
          const parent = link.parentId === undefined ? link : this.store.linkById(link.parentId);
          if (!parent) return;
          if (parent.sides[to].webhook.id !== side.webhook.id) continue;
          const webhook = await target.createWebhook(parent.sides[to].channelId);
          try {
            requireWebhookToken(webhook);
            if (active() && this.store.linkById(parent.id)?.sides[to].webhook.id === side.webhook.id) {
              this.store.replaceWebhook(parent.id, to, webhook);
              continue;
            }
          } catch (replacementError) {
            await target.deleteWebhook(webhook).catch(() => undefined);
            throw replacementError;
          }
          await target.deleteWebhook(webhook).catch(() => undefined);
          if (active()) continue;
          return;
        }
        // The replied-to message is gone on the target: send without a native reply and quote it instead.
        if (error.isUnknownMessage && params.replyToMessageId) {
          quoted = !!fallbackQuote;
          const content = params.content ?? '';
          const backfill = this.store.outboxJob(jobId)?.replay?.originalTime !== undefined;
          const [first, ...rest] = backfill ? content.split('\n') : [];
          const lines = first ? [first, fallbackQuote, ...rest] : [fallbackQuote, content].filter(Boolean);
          params = {
            ...params,
            replyToMessageId: undefined,
            content: lines.filter((line) => line !== undefined).join('\n'),
          };
          continue;
        }
        throw error;
      }
    }
  }
}
