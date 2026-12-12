import type { MentionedUser, PlatformName } from '../types.js';

const ZWSP = '​';

export function resolveUserMentions(content: string, mentions: MentionedUser[]): string {
  let out = content;
  for (const m of mentions) {
    const name = () => '@' + m.name;
    out = out.replaceAll(`<@${m.id}>`, name).replaceAll(`<@!${m.id}>`, name);
  }
  return out;
}

// Neutralize mention syntax in the rendered text as well as in allowed_mentions.
export function sanitizeContent(content: string): string {
  return content
    .replace(/@(everyone|here)/gi, `@${ZWSP}$1`)
    .replace(/<@&\d+>/g, '@role')
    .replace(/<@!?\d+>/g, '@user')
    .replace(/<#\d+>/g, '#channel')
    .replace(/<a?:(\w+):\d+>/g, ':$1:');
}

// Discord rejects webhook usernames containing "discord" or "clyde", so one letter is swapped for a lookalike.
function dodgeDiscordRules(name: string): string {
  return name
    .replace(/d(?=iscord)/gi, (m) => (m === 'D' ? 'Д' : 'ԁ'))
    .replace(/c(?=lyde)/gi, (m) => (m === 'C' ? 'С' : 'с'));
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is stripped
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

export function cleanUsername(name: string, target: PlatformName, tag?: string): string {
  let n = name.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim();
  if (!n) n = 'Unknown';
  if (tag) n = `${n} (${tag})`;
  if (target === 'discord') n = dodgeDiscordRules(n);
  const chars = Array.from(n);
  if (chars.length > 80) n = chars.slice(0, 79).join('') + '…';
  if (Array.from(n).length < 2) n = `${n}${ZWSP}.`;
  return n;
}

function safeCut(text: string, index: number): number {
  const codePoint = text.codePointAt(index - 1);
  return codePoint !== undefined && codePoint > 0xffff ? index - 1 : index;
}

/** Splits at a newline or space where possible. Limit is in UTF-16 code units. Throws if a character cannot fit. */
export function splitMessage(content: string, limit: number): string[] {
  if (limit < 1) throw new RangeError('limit must be positive');
  const out: string[] = [];
  let rest = content;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    let cut = slice.lastIndexOf('\n');
    if (cut < limit / 2) cut = slice.lastIndexOf(' ');
    if (cut < limit / 2) cut = limit;
    cut = safeCut(rest, cut);
    if (cut === 0) throw new RangeError('limit too small for a Unicode character');
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, '');
  }
  if (rest.length > 0 || out.length === 0) out.push(rest);
  return out;
}

/** One-line quote used when a native reply is not possible. */
export function quoteLine(authorName: string, content: string, max = 80): string {
  const flat = sanitizeContent(content).replace(/\s+/g, ' ').trim();
  const snippet = flat.length > max ? `${flat.slice(0, safeCut(flat, Math.max(0, max - 1)))}…` : flat;
  const who = sanitizeContent(authorName);
  return snippet ? `> ↪ **${who}:** ${snippet}` : `> ↪ **${who}**`;
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} B`;
}
