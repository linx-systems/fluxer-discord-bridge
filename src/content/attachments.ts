import type { OutFile } from '../platforms/webhook.js';
import type { IncomingAttachment } from '../types.js';
import { sanitizeContent } from './text.js';

export interface AttachmentLimits {
  maxFiles: number;
  /** Largest total upload per message in bytes. */
  maxTotalBytes: number;
  allowedHosts: string[];
  timeoutMs?: number;
  retryDownload?: boolean;
}

export interface AttachmentResult {
  files: OutFile[];
  /** Attachments that could not be re-uploaded, as ready-to-append text lines. */
  links: string[];
}

export function hostAllowed(url: string, allowed: string[]): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowed.some((a) => host === a.toLowerCase() || host.endsWith(`.${a.toLowerCase()}`));
}

export function attachmentLink(att: IncomingAttachment): string {
  if (att.stickerName !== undefined) return sanitizeContent('[Sticker: ' + att.stickerName + ']');
  return `\u{1F4CE} ${sanitizeContent(att.filename)}: ${att.url}`;
}

export async function prepareAttachments(
  list: (IncomingAttachment & { key?: string })[],
  limits: AttachmentLimits,
  fetchImpl: typeof fetch = fetch,
): Promise<AttachmentResult> {
  const files: OutFile[] = [];
  const links: string[] = [];
  let total = 0;
  for (const att of list) {
    const linkLine = attachmentLink(att);
    const tooBig = att.size > 0 && total + att.size > limits.maxTotalBytes;
    if (files.length >= limits.maxFiles || tooBig || !hostAllowed(att.url, limits.allowedHosts)) {
      links.push(linkLine);
      continue;
    }
    try {
      const download = () =>
        fetchImpl(att.url, { signal: AbortSignal.timeout(limits.timeoutMs ?? 30_000), redirect: 'error' });
      let res = await (limits.retryDownload ? download().catch(() => undefined) : download());
      if (!res || (limits.retryDownload && res.status >= 500)) {
        await res?.body?.cancel();
        res = await download();
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      const remaining = limits.maxTotalBytes - total;
      if (!res.ok || declared > remaining) {
        await res.body?.cancel();
        links.push(linkLine);
        continue;
      }
      let filename = att.filename;
      if (att.stickerName !== undefined) {
        const mime = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (mime !== 'image/webp' && mime !== 'image/gif') {
          await res.body?.cancel();
          links.push(linkLine);
          continue;
        }
        filename = filename.replace(/\.webp$/, mime === 'image/gif' ? '.gif' : '.webp');
      }
      const contentType = att.contentType ?? res.headers.get('content-type') ?? undefined;
      const data = await readBounded(res, remaining, contentType);
      total += data.size;
      files.push({ name: filename, data, ...(att.key && { key: att.key, fallback: linkLine }), contentType });
    } catch {
      links.push(linkLine);
    }
  }
  return { files, links };
}

async function readBounded(response: Response, limit: number, contentType?: string): Promise<Blob> {
  const options = { type: contentType ?? 'application/octet-stream' };
  const reader = response.body?.getReader();
  if (!reader) return new Blob([], options);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('attachment exceeds byte limit');
      }
      if (value.byteLength > 0) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  // Construct the upload Blob directly to avoid a second contiguous buffer.
  return new Blob(chunks as BlobPart[], options);
}
