import { createHash } from 'node:crypto';
import type { IncomingAttachment, IncomingMessage } from '../types.js';
import { sanitizeContent } from './text.js';

type Embed = Record<string, unknown>;
const object = (value: unknown): Embed => (value && typeof value === 'object' ? (value as Embed) : {});

function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return value;
  } catch {
    // Leave malformed URLs out of forwarded embeds.
  }
}

export function sourceHash(msg: IncomingMessage): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [
          msg.content,
          msg.attachments.map((file) => file.id ?? file.url),
          richEmbeds(msg.embeds ?? []),
          // Keep hashes from before Fluxer sticker uploads valid.
          msg.stickers?.map(({ id, name, format }) => ({ id, name, format })) ?? [],
        ],
        (_key, value: unknown) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
            : value,
      ),
    )
    .digest('hex');
}

export function richEmbeds(input: unknown[]): Embed[] {
  // Discord applies the 6,000-character budget across all embeds in a message.
  let remaining = 6000;
  const text = (value: unknown, limit: number): string | undefined => {
    if (typeof value !== 'string' || !value.trim() || remaining === 0) return;
    const safe = sanitizeContent(value);
    const max = Math.min(remaining, limit);
    let result = safe;
    if (safe.length > max) {
      const prefix = safe.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
      result = prefix + '…';
    }
    remaining -= result.length;
    return result;
  };
  const output: Embed[] = [];
  for (const raw of input) {
    if (output.length === 10) break;
    const e = object(raw);
    if (e.type !== 'rich') continue;
    const embed: Embed = {};
    const title = text(e.title, 256);
    const description = text(e.description, 4096);
    if (title) embed.title = title;
    if (description) embed.description = description;
    const url = webUrl(e.url);
    for (const kind of ['image', 'thumbnail']) {
      const image = webUrl(object(e[kind]).url);
      if (image) embed[kind] = { url: image };
    }
    for (const [kind, field, limit] of [
      ['author', 'name', 256],
      ['footer', 'text', 2048],
    ] as const) {
      const part = object(e[kind]);
      const value = text(part[field], limit);
      const icon = webUrl(part.icon_url);
      const authorUrl = kind === 'author' ? webUrl(part.url) : undefined;
      if (value)
        embed[kind] = { [field]: value, ...(icon && { icon_url: icon }), ...(authorUrl && { url: authorUrl }) };
    }
    const fields = [];
    for (const rawField of Array.isArray(e.fields) ? e.fields.slice(0, 25) : []) {
      const field = object(rawField);
      if (
        remaining < 2 ||
        typeof field.name !== 'string' ||
        !field.name.trim() ||
        typeof field.value !== 'string' ||
        !field.value.trim()
      )
        continue;
      const name = text(field.name, Math.min(256, remaining - 1));
      const value = text(field.value, 1024);
      fields.push({ name, value, inline: field.inline === true });
    }
    if (fields.length) embed.fields = fields;
    if (!Object.keys(embed).length && !url) continue;
    if (url) embed.url = url;
    if (typeof e.color === 'number' && Number.isInteger(e.color) && e.color >= 0 && e.color <= 0xffffff)
      embed.color = e.color;
    if (typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)))
      embed.timestamp = new Date(e.timestamp).toISOString();
    output.push(embed);
  }
  return output;
}

export const embedLinks = (embeds: Embed[]): string[] =>
  embeds.map(({ title, url }) => [title, url].filter(Boolean).join(' ')).filter(Boolean);

export interface MediaAttachment extends IncomingAttachment {
  key: string;
}

export function discordMediaUrl(value: string): URL | undefined {
  if (!webUrl(value)) return;
  const url = new URL(value);
  if (
    url.protocol === 'https:' &&
    !url.port &&
    ['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) &&
    /^\/attachments\/\d+\/\d+\/[^/]+\.(gif|png|jpe?g|webp|mp4|webm)$/i.test(url.pathname)
  )
    return url;
}

interface CollectedMedia {
  content: string;
  media: MediaAttachment[];
}

export function collectMedia(
  msg: IncomingMessage,
  enabled: boolean,
  refresh?: (urls: string[]) => Promise<string[]>,
  retainedKeys = new Set<string>(),
): CollectedMedia | Promise<CollectedMedia> {
  const media: MediaAttachment[] = msg.attachments.map((file) => ({
    ...file,
    key: 'attachment:' + (file.id ?? createHash('sha256').update(file.url).digest('hex')),
  }));
  const stickerLabels: string[] = [];
  for (const sticker of msg.stickers ?? []) {
    const extension = sticker.format === 4 ? 'gif' : sticker.format === 1 || sticker.format === 2 ? 'png' : undefined;
    const key = 'sticker:' + sticker.id;
    const canUpload = (enabled || retainedKeys.has(key)) && /^\d+$/.test(sticker.id);
    if (canUpload && msg.platform === 'fluxer' && sticker.mediaBase) {
      const url = sticker.mediaBase + '/stickers/' + sticker.id + '.webp' + (sticker.animated ? '?animated=true' : '');
      media.push({ key, url, filename: sticker.id + '.webp', size: 0, stickerName: sticker.name });
    } else if (canUpload && msg.platform === 'discord' && extension) {
      const host = extension === 'gif' ? 'media.discordapp.net' : 'cdn.discordapp.com';
      media.push({
        key,
        url: 'https://' + host + '/stickers/' + sticker.id + '.' + extension,
        filename: sticker.id + '.' + extension,
        size: 0,
      });
    } else {
      stickerLabels.push('[Sticker: ' + sticker.name + ']');
    }
  }
  const withStickers = (text: string) => [text, ...stickerLabels].filter(Boolean).join('\n');
  if ((!enabled && !retainedKeys.size) || msg.platform !== 'discord')
    return { content: withStickers(msg.content), media };

  // Preserve code, spoilers and suppressed links when lifting standalone media URLs into uploads.
  const pattern =
    /(?<ticks>\x60+)(?!\x60)[\s\S]*?\k<ticks>(?!\x60)|\|\|[\s\S]*?\|\||<[^>\n]*>|(?<![<(\w])https:\/\/[^\s<>\x60)]+/g;
  const urls = [...new Set([...msg.content.matchAll(pattern)].map(([value]) => value).filter(discordMediaUrl))];
  const wasUploaded = (link: string) => retainedKeys.has('media:' + discordMediaUrl(link)!.pathname);
  const links = urls.filter(wasUploaded);
  if (enabled) links.push(...urls.filter((url) => !wasUploaded(url)).slice(0, 10));
  const unsigned = links.filter((link) => !new URL(link).searchParams.has('hm'));
  const collectLinks = (refreshed: string[] = []): CollectedMedia => {
    const keys = new Set<string>();
    for (const link of links) {
      const original = discordMediaUrl(link)!;
      // Refreshed signatures must keep the same key so edits can retain existing uploads.
      const key = 'media:' + original.pathname;
      if (keys.has(key)) continue;
      keys.add(key);
      const renewed = refreshed[unsigned.indexOf(link)];
      const url = renewed && discordMediaUrl(renewed)?.pathname === original.pathname ? renewed : link;
      media.push({ key, url, filename: original.pathname.split('/').at(-1)!, size: 0 });
    }
    const selected = new Set(links);
    return { content: withStickers(msg.content.replace(pattern, (link) => (selected.has(link) ? '' : link))), media };
  };
  return unsigned.length && refresh ? refresh(unsigned).then(collectLinks, () => collectLinks()) : collectLinks();
}
