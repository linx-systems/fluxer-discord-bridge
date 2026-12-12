import { describe, expect, it } from 'vitest';
import { avatarUrl, DEFAULT_MEDIA, dispatchMessageEvent, normalizeMessage } from '../../src/platforms/normalize.js';
import type { MessageEvent } from '../../src/types.js';

const raw = {
  id: '10',
  channel_id: 'c',
  guild_id: 'g',
  type: 0,
  author: { id: '1', username: 'alice', global_name: 'Alice A', avatar: 'abc' },
  member: { nick: 'Ali' },
  content: 'hello',
  attachments: [{ url: 'https://cdn.discordapp.com/a.png', filename: 'a.png', size: 5, content_type: 'image/png' }],
  mentions: [{ id: '2', username: 'bob', global_name: null }],
};
const base = { id: '10', channel_id: 'c', author: { id: '1', username: 'alice' } };

describe('normalizeMessage', () => {
  it('prefers nick, then global name, then username', () => {
    expect(normalizeMessage('discord', raw)?.authorName).toBe('Ali');
    expect(normalizeMessage('discord', { ...raw, member: undefined })?.authorName).toBe('Alice A');
    expect(
      normalizeMessage('discord', { ...raw, member: undefined, author: { id: '1', username: 'alice' } })?.authorName,
    ).toBe('alice');
  });
  it('maps attachments, mentions and reply data', () => {
    const m = normalizeMessage('fluxer', {
      ...raw,
      type: 19,
      message_reference: { message_id: '9' },
      referenced_message: { author: { id: '3', username: 'carl' }, content: 'earlier' },
    })!;
    expect(m.attachments).toEqual([
      { url: 'https://cdn.discordapp.com/a.png', filename: 'a.png', size: 5, contentType: 'image/png' },
    ]);
    expect(m.mentions).toEqual([{ id: '2', name: 'bob' }]);
    expect(m.replyToId).toBe('9');
    expect(m.replyPreview).toEqual({ authorName: 'carl', content: 'earlier' });
  });
  it('flags bots and webhooks', () => {
    const m = normalizeMessage('discord', { ...raw, webhook_id: 'w', author: { id: '1', username: 'x', bot: true } })!;
    expect(m.authorIsBot).toBe(true);
    expect(m.webhookId).toBe('w');
  });
  it('skips system messages and messages without author', () => {
    expect(normalizeMessage('discord', { ...raw, type: 7 })).toBeUndefined();
    expect(normalizeMessage('discord', { ...raw, author: undefined })).toBeUndefined();
  });
});

describe('avatarUrl', () => {
  it('builds per-platform CDN urls', () => {
    expect(avatarUrl('discord', { id: '1', avatar: 'h' })).toBe('https://cdn.discordapp.com/avatars/1/h.png?size=128');
    expect(avatarUrl('discord', { id: '1', avatar: 'a_h' })).toContain('.gif');
    expect(avatarUrl('fluxer', { id: '1', avatar: 'h' })).toBe(
      'https://fluxerusercontent.com/avatars/1/h.png?size=128',
    );
  });
  it('uses the Discord default avatar and none on Fluxer', () => {
    expect(avatarUrl('discord', { id: '4194304' })).toBe('https://cdn.discordapp.com/embed/avatars/1.png');
    expect(avatarUrl('fluxer', { id: '1' })).toBeUndefined();
  });
});

describe('normalizeMessage edge cases', () => {
  it('relays only default and reply types and keeps a missing type', () => {
    for (const type of [0, 19]) expect(normalizeMessage('discord', { ...base, type })).toBeDefined();
    for (const type of [1, 6, 7, 8, 18, 20, 21, 46])
      expect(normalizeMessage('discord', { ...base, type }), String(type)).toBeUndefined();
    expect(normalizeMessage('fluxer', base)).toBeDefined();
  });
  it('turns missing content, attachments and mentions into empty values (sticker-only message)', () => {
    const m = normalizeMessage('discord', { ...base, sticker_items: [{ id: '1', name: 's' }] } as never)!;
    expect(m.content).toBe('');
    expect(m.attachments).toEqual([]);
    expect(m.mentions).toEqual([]);
  });
  it('gives attachments without a size a size of 0', () => {
    const m = normalizeMessage('discord', {
      ...base,
      attachments: [{ url: 'https://cdn.discordapp.com/a', filename: 'a' }],
    })!;
    expect(m.attachments[0]).toMatchObject({ size: 0, contentType: undefined });
  });
  it('has no reply preview when the referenced message is deleted or unknown', () => {
    const m = normalizeMessage('discord', {
      ...base,
      type: 19,
      message_reference: { message_id: '5' },
      referenced_message: null,
    })!;
    expect(m.replyToId).toBe('5');
    expect(m.replyPreview).toBeUndefined();
  });
  it('treats an empty nickname or global name as absent', () => {
    const m = normalizeMessage('discord', {
      ...base,
      member: { nick: '' },
      author: { id: '1', username: 'alice', global_name: '' },
    })!;
    expect(m.authorName).toBe('alice');
  });
  it('falls back to Unknown when no name is known', () => {
    expect(normalizeMessage('discord', { ...base, author: { id: '1' } })?.authorName).toBe('Unknown');
  });
  it('only a literal true marks a bot', () => {
    expect(
      normalizeMessage('discord', { ...base, author: { id: '1', username: 'x', bot: undefined } })?.authorIsBot,
    ).toBe(false);
    expect(normalizeMessage('discord', { ...base, author: { id: '1', username: 'x', bot: true } })?.authorIsBot).toBe(
      true,
    );
  });
});

describe('avatarUrl edge cases', () => {
  it('returns no avatar for a non numeric Discord id without throwing', () => {
    expect(avatarUrl('discord', { id: 'not-a-number' })).toBeUndefined();
    expect(avatarUrl('discord', { id: '' })).toBe('https://cdn.discordapp.com/embed/avatars/0.png');
  });
  it('uses custom media bases', () => {
    expect(avatarUrl('fluxer', { id: '1', avatar: 'h' }, { discord: 'https://d.test', fluxer: 'https://f.test' })).toBe(
      'https://f.test/avatars/1/h.png?size=128',
    );
  });
  it('never animates Fluxer avatars by prefix', () => {
    expect(avatarUrl('fluxer', { id: '1', avatar: 'a_h' })).toContain('.png');
  });
});

describe('dispatcher sanity for the bulk case', () => {
  it('keeps valid bulk deletion IDs together in one event', () => {
    const events: MessageEvent[] = [];
    dispatchMessageEvent(
      'fluxer',
      'MESSAGE_DELETE_BULK',
      { channel_id: 'F1', ids: ['1', '2', 3] },
      DEFAULT_MEDIA,
      (event) => events.push(event),
    );
    expect(events).toEqual([{ kind: 'bulk-delete', platform: 'fluxer', channelId: 'F1', ids: ['1', '2'] }]);
  });
});
