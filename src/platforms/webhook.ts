import { safeCode, WebhookError } from '../errors.js';
import type { WebhookRef } from '../types.js';
import type { RequestQueue } from './rate-limit.js';

export interface OutFile {
  name: string;
  key?: string;
  fallback?: string;
  data: Uint8Array | Blob;
  contentType?: string;
}

export interface ExecuteParams {
  content?: string;
  username: string;
  avatarUrl?: string;
  silent?: boolean;
  forum?: { name: string; tags: string[] };
  /** Native reply target; the caller falls back to a quote line when this fails. */
  replyToMessageId?: string;
  files?: OutFile[];
  embeds?: Array<Record<string, unknown>>;
}

export interface SentMessage {
  id: string;
  channelId: string;
  attachments?: string[];
  quoted?: boolean;
}

export function requireWebhookToken(ref: WebhookRef): void {
  if (!ref.token?.trim()) throw new Error('missing webhook token');
}

export class WebhookClient {
  constructor(
    private readonly apiBase: string,
    private readonly queue: RequestQueue,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  execute(
    ref: WebhookRef,
    p: ExecuteParams,
    stillLinked: () => boolean = () => true,
    beforePost?: () => void,
  ): Promise<SentMessage> {
    return this.write(ref, p, stillLinked, undefined, undefined, beforePost);
  }

  edit(
    ref: WebhookRef,
    messageId: string,
    p: ExecuteParams,
    retain?: string[],
    stillLinked: () => boolean = () => true,
  ): Promise<SentMessage> {
    return this.write(ref, p, stillLinked, messageId, retain);
  }

  async channelId(ref: WebhookRef, stillLinked: () => boolean): Promise<string | undefined> {
    requireWebhookToken(ref);
    const url = this.apiBase + '/webhooks/' + ref.id + '/' + ref.token;
    const res = await this.queue.schedule('webhook:' + ref.id, () => {
      if (!stillLinked()) throw new Error('link inactive');
      return this.fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(30_000) });
    });
    await this.checkResponse(res);
    const data = (await res.json()) as { id?: unknown; channel_id?: unknown } | null;
    return data?.id === ref.id && typeof data.channel_id === 'string' ? data.channel_id : undefined;
  }

  async get(ref: WebhookRef, messageId: string, stillLinked: () => boolean): Promise<{ content: string }> {
    requireWebhookToken(ref);
    const res = await this.queue.schedule('webhook:' + ref.id, () => {
      if (!stillLinked()) throw new Error('link inactive');
      return this.fetchImpl(this.messageUrl(ref, messageId), { method: 'GET', signal: AbortSignal.timeout(30_000) });
    });
    await this.checkResponse(res);
    return (await res.json()) as { content: string };
  }

  async remove(ref: WebhookRef, messageId: string, stillLinked: () => boolean): Promise<void> {
    requireWebhookToken(ref);
    const url = this.messageUrl(ref, messageId);
    const res = await this.queue.schedule('webhook:' + ref.id, () => {
      if (!stillLinked()) throw new Error('link inactive');
      return this.fetchImpl(url, { method: 'DELETE', signal: AbortSignal.timeout(30_000) });
    });
    await this.checkResponse(res);
  }

  private messageUrl(ref: WebhookRef, id: string): string {
    const url = this.apiBase + '/webhooks/' + ref.id + '/' + ref.token + '/messages/' + encodeURIComponent(id);
    return ref.threadId ? url + '?thread_id=' + encodeURIComponent(ref.threadId) : url;
  }

  private async write(
    ref: WebhookRef,
    p: ExecuteParams,
    stillLinked: () => boolean,
    messageId?: string,
    retain?: string[],
    beforePost?: () => void,
  ): Promise<SentMessage> {
    requireWebhookToken(ref);
    const payload: Record<string, unknown> = {
      allowed_mentions: { parse: [], ...(p.silent && { replied_user: false }) },
    };
    if (messageId) {
      payload.content = p.content ?? '';
      payload.embeds = p.embeds ?? [];
    } else {
      payload.username = p.username;
      if (p.silent) payload.flags = 4096;
      if (p.forum) {
        payload.thread_name = p.forum.name;
        if (p.forum.tags.length) payload.applied_tags = p.forum.tags;
      }
      if (p.content) payload.content = p.content;
      if (p.embeds?.length) payload.embeds = p.embeds;
      if (p.avatarUrl) payload.avatar_url = p.avatarUrl;
      if (p.replyToMessageId) payload.message_reference = { message_id: p.replyToMessageId, fail_if_not_exists: false };
    }
    const retained = retain?.map((id) => ({ id }));
    if (retained) payload.attachments = retained;

    const files = p.files ?? [];
    // wait=true returns the message and channel IDs needed to map the copy.
    const url = messageId
      ? this.messageUrl(ref, messageId)
      : this.apiBase +
        '/webhooks/' +
        ref.id +
        '/' +
        ref.token +
        '?wait=true' +
        (ref.threadId ? '&thread_id=' + encodeURIComponent(ref.threadId) : '');
    const method = messageId ? 'PATCH' : 'POST';

    const res = await this.queue.schedule(`webhook:${ref.id}`, () => {
      if (!stillLinked()) throw new Error('link inactive');
      // Record the attempt after the queue wait so recovery searches around the actual send time.
      beforePost?.();
      const signal = AbortSignal.timeout(30_000);
      if (files.length === 0) {
        return this.fetchImpl(url, {
          signal,
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      }
      const form = new FormData();
      payload.attachments = [...(retained ?? []), ...files.map((f, i) => ({ id: i, filename: f.name }))];
      form.append('payload_json', JSON.stringify(payload));
      files.forEach((f, i) => {
        const data =
          f.data instanceof Blob
            ? f.data
            : new Blob([f.data as BlobPart], { type: f.contentType ?? 'application/octet-stream' });
        form.append(`files[${i}]`, data, f.name);
      });
      return this.fetchImpl(url, { method, body: form, signal });
    });

    await this.checkResponse(res);
    const json = (await res.json()) as { id: string; channel_id: string; attachments?: Array<{ id: string }> };
    if (typeof json.id !== 'string' || typeof json.channel_id !== 'string')
      throw new Error('incomplete webhook response');
    return {
      id: json.id,
      channelId: json.channel_id,
      ...(json.attachments && { attachments: json.attachments.map((file) => file.id) }),
    };
  }

  private async checkResponse(res: Response): Promise<void> {
    if (!res.ok) {
      const error = (await res.json().catch(() => undefined)) as { code?: unknown } | undefined;
      throw new WebhookError(res.status, safeCode(error?.code));
    }
  }
}
