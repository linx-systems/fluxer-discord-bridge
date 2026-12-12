import { describe, expect, it } from 'vitest';
import {
  cleanUsername,
  formatBytes,
  quoteLine,
  resolveUserMentions,
  sanitizeContent,
  splitMessage,
} from '../../src/content/text.js';

const ZWSP = '​';
const EMOJI = '\u{1F600}';
const wellFormed = (s: string) => s === s.toWellFormed();

describe('sanitizeContent', () => {
  it('breaks @everyone and @here', () => {
    const out = sanitizeContent('hi @everyone and @HERE');
    expect(out).not.toContain('@everyone');
    expect(out).not.toMatch(/@here/i);
    expect(out.replace(/​/g, '')).toBe('hi @everyone and @HERE');
  });
  it('turns role, user, channel and emoji tokens into readable text', () => {
    expect(sanitizeContent('<@&123> <@456> <@!789> <#1011> <:wave:42> <a:dance:43>')).toBe(
      '@role @user @user #channel :wave: :dance:',
    );
  });
});

describe('resolveUserMentions', () => {
  it('replaces known user mentions with names', () => {
    expect(
      resolveUserMentions('hey <@1> and <@!2>', [
        { id: '1', name: 'Alice' },
        { id: '2', name: 'Bob' },
      ]),
    ).toBe('hey @Alice and @Bob');
  });
});

describe('cleanUsername', () => {
  it('trims, collapses whitespace and strips control characters', () => {
    expect(cleanUsername('  Al\nice\t ', 'fluxer')).toBe('Al ice');
  });
  it('clamps to 80 characters', () => {
    const n = cleanUsername('x'.repeat(200), 'fluxer');
    expect(Array.from(n).length).toBe(80);
  });
  it('falls back for empty names and pads too short ones', () => {
    expect(cleanUsername('   ', 'fluxer')).toBe('Unknown');
    expect(Array.from(cleanUsername('A', 'discord')).length).toBeGreaterThanOrEqual(2);
  });
  it('avoids the words discord and clyde on Discord only', () => {
    const d = cleanUsername('MyDiscordFan Clyde', 'discord');
    expect(d.toLowerCase()).not.toContain('discord');
    expect(d.toLowerCase()).not.toContain('clyde');
    expect(cleanUsername('MyDiscordFan', 'fluxer')).toBe('MyDiscordFan');
  });
  it('adds the platform tag within the length limit', () => {
    const n = cleanUsername('y'.repeat(100), 'fluxer', 'Discord');
    expect(Array.from(n).length).toBeLessThanOrEqual(80);
    expect(cleanUsername('Alice', 'fluxer', 'Discord')).toBe('Alice (Discord)');
  });
});

describe('splitMessage', () => {
  it('keeps short text as is', () => {
    expect(splitMessage('hello', 2000)).toEqual(['hello']);
  });
  it('splits long text within the limit without losing content', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
    const parts = splitMessage(text, 200);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 200)).toBe(true);
    expect(parts.join('\n').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });
  it('hard-splits text without breakpoints', () => {
    const parts = splitMessage('a'.repeat(450), 200);
    expect(parts.map((p) => p.length)).toEqual([200, 200, 50]);
  });
});

describe('quoteLine', () => {
  it('shortens, flattens and neutralizes', () => {
    const q = quoteLine('Alice', `@everyone ${'word '.repeat(50)}\nsecond line`, 40);
    expect(q.startsWith('> ↪ **Alice:** ')).toBe(true);
    expect(q).not.toContain('\n');
    expect(q).not.toContain('@everyone');
    expect(q.endsWith('…')).toBe(true);
  });
  it('handles replies to attachment-only messages', () => {
    expect(quoteLine('Bob', '')).toBe('> ↪ **Bob**');
  });
});

describe('splitMessage edge cases', () => {
  it('returns one empty chunk for empty input', () => {
    expect(splitMessage('', 10)).toEqual(['']);
  });
  it('keeps text of exactly the limit in one chunk and splits one character more', () => {
    expect(splitMessage('a'.repeat(10), 10)).toEqual(['a'.repeat(10)]);
    expect(splitMessage('a'.repeat(11), 10).map((p) => p.length)).toEqual([10, 1]);
  });
  it('rejects limits below 1', () => {
    expect(() => splitMessage('x', 0)).toThrow(RangeError);
    expect(() => splitMessage('x', -5)).toThrow(RangeError);
  });
  it('works with a limit of 1', () => {
    expect(splitMessage('abc', 1)).toEqual(['a', 'b', 'c']);
  });
  it('does not lose or reorder text without separators, for many limits', () => {
    const text = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(7);
    for (let limit = 1; limit <= 60; limit++) {
      const parts = splitMessage(text, limit);
      expect(parts.every((p) => p.length <= limit)).toBe(true);
      expect(parts.join('')).toBe(text);
    }
  });
  it('prefers a newline over a later space and drops one separator at the cut', () => {
    expect(splitMessage('aaaa\nbb cc dd', 8)).toEqual(['aaaa', 'bb cc dd']);
  });
  it('falls back to a space when the newline is in the first half only', () => {
    expect(splitMessage('a\nbbbb cccc dddd', 12)).toEqual(['a\nbbbb cccc', 'dddd']);
  });
  it('hard-cuts when the only break is in the first half of the window', () => {
    expect(splitMessage('ab cdefghijklmnop', 10)).toEqual(['ab cdefghi', 'jklmnop']);
  });
  it('only removes a single separator, so blank lines survive', () => {
    expect(splitMessage('aaaaa\n\nbbbbb', 6)).toEqual(['aaaaa', '\nbbbbb']);
  });
  it('terminates and never emits chunks above the limit for newline-only input', () => {
    const parts = splitMessage('\n'.repeat(50), 7);
    expect(parts.every((p) => p.length <= 7)).toBe(true);
  });
  it('is deterministic over pseudo random input: size limit holds and no non-separator is lost', () => {
    let seed = 42;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) % 2 ** 32;
      return seed / 2 ** 32;
    };
    const alphabet = ['a', 'b', 'c', ' ', '\n', 'xyz'];
    for (let round = 0; round < 200; round++) {
      const text = Array.from(
        { length: 1 + Math.floor(rnd() * 80) },
        () => alphabet[Math.floor(rnd() * alphabet.length)],
      ).join('');
      const limit = 1 + Math.floor(rnd() * 30);
      const parts = splitMessage(text, limit);
      expect(parts.every((p) => p.length <= limit)).toBe(true);
      expect(parts.join('').replace(/[ \n]/g, '')).toBe(text.replace(/[ \n]/g, ''));
    }
  });
});

describe('cleanUsername edge cases', () => {
  it('keeps a name that is only an emoji and pads it to two characters', () => {
    const n = cleanUsername(EMOJI, 'fluxer');
    expect(n.startsWith(EMOJI)).toBe(true);
    expect(Array.from(n).length).toBeGreaterThanOrEqual(2);
  });
  it('counts surrogate pairs as one character for the 80 limit', () => {
    expect(cleanUsername(EMOJI.repeat(80), 'fluxer')).toBe(EMOJI.repeat(80));
    const cut = cleanUsername(EMOJI.repeat(81), 'fluxer');
    expect(Array.from(cut)).toHaveLength(80);
    expect(cut.endsWith('…')).toBe(true);
  });
  it('never leaves a lone surrogate after truncation', () => {
    const n = cleanUsername(`${'x'.repeat(78)}${EMOJI}${EMOJI}`, 'discord');
    expect(n).toBe(n.toWellFormed());
  });
  it('treats whitespace-only names (tabs, newlines, no-break and em spaces) as unknown', () => {
    for (const w of ['\t\t', '\n\r\n', '  ', '   ', '\u0000\u001f']) {
      expect(cleanUsername(w, 'fluxer')).toBe('Unknown');
    }
  });
  it('replaces control characters with spaces and collapses them', () => {
    expect(cleanUsername('a\u0000\u0007b\u007fc', 'fluxer')).toBe('a b c');
  });
  it('uses the fallback name together with the tag', () => {
    expect(cleanUsername('   ', 'fluxer', 'Discord')).toBe('Unknown (Discord)');
  });
  it('dodges every casing of discord and clyde on Discord, including inside the tag', () => {
    for (const bad of ['DISCORD', 'dIsCoRd', 'xdiscordx', 'CLYDE', 'cLyDe', 'discorddiscord', 'clydeclyde']) {
      const n = cleanUsername(bad, 'discord');
      expect(n.toLowerCase()).not.toContain('discord');
      expect(n.toLowerCase()).not.toContain('clyde');
    }
    expect(cleanUsername('Bob', 'discord', 'Discord').toLowerCase()).not.toContain('discord');
  });
  it('leaves ordinary d and c letters alone', () => {
    expect(cleanUsername('Candy Dodo', 'discord')).toBe('Candy Dodo');
  });
  it('does not touch the word discord for Fluxer', () => {
    expect(cleanUsername('discord clyde', 'fluxer')).toBe('discord clyde');
  });
  it('keeps the length limit with a tag and with the dodged letters', () => {
    expect(Array.from(cleanUsername('discord'.repeat(30), 'discord', 'Fluxer')).length).toBeLessThanOrEqual(80);
  });
});

describe('sanitizeContent edge cases', () => {
  const pings = (s: string) => /@everyone|@here|<@[!&]?\d+>|<#\d+>/i.test(s);

  it('neutralizes nested and adjacent patterns in one pass', () => {
    const inputs = [
      '@@everyone',
      '@everyone@everyone',
      '@@here@here',
      '<@<@1>>',
      '<@&<@&1>>',
      '<@!<@2>3>',
      '<<@1>@2>',
      '<@1<@2>3>',
      '@<@1>everyone',
      '@<#5>here',
      '<#<#1>2>',
      '<@&1><@2><#3>@everyone',
    ];
    for (const i of inputs) expect(pings(sanitizeContent(i)), i).toBe(false);
  });
  it('is stable when applied twice', () => {
    const once = sanitizeContent('@everyone <@1> <@&2> <#3> <a:x:4> @here');
    expect(sanitizeContent(once)).toBe(once);
  });
  it('handles every casing of everyone and here', () => {
    expect(pings(sanitizeContent('@EVERYONE @Here @eVeRyOnE'))).toBe(false);
  });
  it('does not alter text without patterns, including lookalikes and half tokens', () => {
    const plain = 'mail me at bob@ex.org, <@> <@abc> <# 1> <:x:> ＠everyone';
    expect(sanitizeContent(plain)).toBe(plain);
  });
  it('rewrites animated and static custom emoji next to each other', () => {
    expect(sanitizeContent('<a:a:1><:b_2:2>')).toBe(':a::b_2:');
  });
  it('handles empty input', () => {
    expect(sanitizeContent('')).toBe('');
  });
  it('inserts the zero width space only after the at sign', () => {
    expect(sanitizeContent('@everyone')).toBe(`@${ZWSP}everyone`);
  });
});

describe('resolveUserMentions edge cases', () => {
  it('leaves unknown ids untouched and handles an empty mention list', () => {
    expect(resolveUserMentions('hi <@9>', [])).toBe('hi <@9>');
    expect(resolveUserMentions('hi <@9>', [{ id: '1', name: 'A' }])).toBe('hi <@9>');
  });
  it('replaces every occurrence of the same mention', () => {
    expect(resolveUserMentions('<@1> <@!1> <@1>', [{ id: '1', name: 'A' }])).toBe('@A @A @A');
  });
  it('a resolved name that looks like @everyone is neutralized by sanitizeContent afterwards', () => {
    const resolved = resolveUserMentions('<@1> hi', [{ id: '1', name: 'everyone' }]);
    expect(sanitizeContent(resolved)).not.toMatch(/@everyone/);
  });
});

describe('quoteLine edge cases', () => {
  it('does not shorten text of exactly max characters, and shortens one more within max', () => {
    expect(quoteLine('A', 'x'.repeat(20), 20)).toBe(`> ↪ **A:** ${'x'.repeat(20)}`);
    const q = quoteLine('A', 'x'.repeat(21), 20);
    expect(q).toBe(`> ↪ **A:** ${'x'.repeat(19)}…`);
  });
  it('flattens CRLF, tabs and repeated blanks', () => {
    expect(quoteLine('A', 'one\r\n\ttwo   three')).toBe('> ↪ **A:** one two three');
  });
  it('treats whitespace-only content like an empty message', () => {
    expect(quoteLine('A', ' \n\t ')).toBe('> ↪ **A**');
  });
  it('neutralizes pings in the author and in the text', () => {
    const q = quoteLine('@everyone', '<@1> <@&2> @here');
    expect(q).not.toMatch(/@everyone|@here|<@/);
  });
});

describe('formatBytes', () => {
  it('formats the unit boundaries', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1 KiB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MiB');
  });
});

describe('regressions', () => {
  it('BUG-1 splitMessage never cuts a surrogate pair in half', () => {
    for (const part of splitMessage(EMOJI.repeat(10), 5)) expect(wellFormed(part)).toBe(true);
    for (const part of splitMessage(`aaaa${EMOJI}bbb`, 5)) expect(wellFormed(part)).toBe(true);
  });

  it('BUG-2 quoteLine never cuts a surrogate pair in half', () => {
    expect(wellFormed(quoteLine('A', `${'x'.repeat(78)}${EMOJI}${EMOJI}`))).toBe(true);
  });

  it('BUG-3 resolveUserMentions inserts display names literally (no $ replacement patterns)', () => {
    expect(resolveUserMentions('hi <@1>', [{ id: '1', name: 'Cash$$' }])).toBe('hi @Cash$$');
    expect(resolveUserMentions('hi <@1>', [{ id: '1', name: '$&' }])).toBe('hi @$&');
  });
});
