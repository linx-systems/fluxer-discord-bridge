import { describe, expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { Bridge } from '../../src/relay/bridge.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

describe('text and profiles', () => {
  it('relays text with name and avatar to the other side', async () => {
    const { bridge, discord, fluxer } = setup();
    const avatar = 'https://cdn.discordapp.com/avatars/1/h.png?size=128';
    await bridge.handleMessage(msg({ authorAvatarUrl: avatar }));
    expect(fluxer.sent).toHaveLength(1);
    expect(fluxer.sent[0]).toMatchObject({
      content: 'hello',
      username: 'Alice',
      avatarUrl: avatar,
      webhook: { id: 'fwh' },
    });
    expect(discord.sent).toHaveLength(0);
  });

  it('relays in the other direction', async () => {
    const { bridge, discord } = setup();
    await bridge.handleMessage(fluxerMsg({ authorName: 'Bob' }));
    expect(discord.sent[0]).toMatchObject({ content: 'hello', username: 'Bob', webhook: { id: 'dwh' } });
  });

  it('removes @everyone and readable-izes mentions', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: '@everyone @here <@5> <@&9>', mentions: [{ id: '5', name: 'Carl' }] }));
    const c = fluxer.sent[0]!.content!;
    expect(c).not.toMatch(/@everyone|@here/);
    expect(c).toContain('@Carl');
    expect(c).toContain('@role');
  });

  it('adds the platform tag when enabled', async () => {
    const { bridge, fluxer, store } = setup();
    store.updateSettings(1, { tag: true });
    await bridge.handleMessage(msg());
    expect(fluxer.sent[0]!.username).toBe('Alice (Discord)');
  });

  it('splits messages longer than the target limit', async () => {
    const { bridge, fluxer } = setup();
    fluxer.limits.maxContent = 100;
    await bridge.handleMessage(msg({ content: 'word '.repeat(60) }));
    expect(fluxer.sent.length).toBeGreaterThan(1);
    expect(fluxer.sent.every((s) => s.content!.length <= 100)).toBe(true);
  });

  it('ignores unlinked channels, paused links and empty messages', async () => {
    const { bridge, fluxer, store } = setup();
    await bridge.handleMessage(msg({ channelId: 'other' }));
    await bridge.handleMessage(msg({ content: '' }));
    store.updateSettings(1, { enabled: false });
    await bridge.handleMessage(msg());
    expect(fluxer.sent).toHaveLength(0);
  });
});

describe('loop protection', () => {
  it('drops messages from our own webhooks', async () => {
    const { bridge, discord, fluxer } = setup();
    await bridge.handleMessage(fluxerMsg({ webhookId: 'fwh', authorIsBot: true }));
    await bridge.handleMessage(msg({ webhookId: 'dwh', authorIsBot: true }));
    expect(discord.sent).toHaveLength(0);
    expect(fluxer.sent).toHaveLength(0);
  });

  it('drops messages from our own bot user', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ authorId: 'discord-bot', authorIsBot: true }));
    expect(fluxer.sent).toHaveLength(0);
  });

  it('drops a bridged copy even if it came from a replaced webhook', async () => {
    const { bridge, discord, store } = setup();
    await bridge.handleMessage(msg({ id: 'orig' }));
    const copyId = store.counterpart('discord', 'orig')!;
    await bridge.handleMessage(fluxerMsg({ id: copyId, webhookId: 'unknown-old-hook', authorIsBot: true }));
    expect(discord.sent).toHaveLength(0);
  });

  it('ignores other bots and webhooks unless enabled', async () => {
    const { bridge, discord, fluxer, store } = setup();
    await bridge.handleMessage(msg({ authorIsBot: true, webhookId: 'foreign' }));
    expect(fluxer.sent).toHaveLength(0);
    const b2 = new Bridge(
      store,
      { discord, fluxer },
      {
        bridgeOtherBots: true,
        allowedAttachmentHosts: [],
        commandPrefix: '!bridge',
        textCommandPlatforms: ['fluxer'],
        isAdmin: async () => true,
      },
    );
    await b2.handleMessage(msg({ authorIsBot: true, webhookId: 'foreign' }));
    expect(fluxer.sent).toHaveLength(1);
  });
});

describe('webhook recovery', () => {
  it('recreates a deleted webhook once and stores it', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.failNext.push(new WebhookError(404, 10015));
    await bridge.handleMessage(msg());
    expect(fluxer.created).toEqual(['F1']);
    expect(fluxer.sent[0]!.webhook.id).toBe('fluxer-wh-1');
    expect(store.linkByChannel('fluxer', 'F1')!.sides.fluxer.webhook.id).toBe('fluxer-wh-1');
    expect(store.isOwnWebhook('fluxer', 'fluxer-wh-1')).toBe(true);
  });

  it('does not loop forever on persistent failures', async () => {
    const { bridge, fluxer } = setup();
    fluxer.failNext.push(new WebhookError(404, 10015), new WebhookError(404, 10015));
    await bridge.handleMessage(msg());
    expect(fluxer.sent).toHaveLength(0);
  });
});

describe('messages without relayable content', () => {
  it('drops an empty message (no text, no attachment) quietly and records nothing', async () => {
    const { bridge, fluxer, store, state } = setup();
    await bridge.handleMessage(msg({ id: 'empty', content: '' }));
    expect(fluxer.sent).toEqual([]);
    expect(store.counterpart('discord', 'empty')).toBeUndefined();
    expect(state.logs).toEqual([]);
  });
  it('still relays the text of a message that has a sticker and text', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: 'look', stickers: [{ id: '1', name: 'wave', format: 3 }] }));
    expect(fluxer.sent[0]?.content).toBe('look\n[Sticker: wave]');
  });
  it('drops whitespace-only text but relays a message that is only a mention', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: ' \n\t ' }));
    expect(fluxer.sent).toHaveLength(0);
    await bridge.handleMessage(msg({ content: '<@5>', mentions: [{ id: '5', name: 'Carl' }] }));
    expect(fluxer.sent[0]?.content).toBe('@Carl');
  });
  it('relays an attachment-only message with an empty content string', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(
      msg({ content: '', attachments: [{ url: 'https://cdn.discordapp.com/a.png', filename: 'a.png', size: 10 }] }),
    );
    expect(fluxer.sent[0]?.content).toBe('');
    expect(fluxer.sent[0]?.files).toHaveLength(1);
  });
  it('turns a failed download without text into a link message', async () => {
    const { bridge, fluxer } = setup({ fetchImpl: async () => new Response('', { status: 500 }) });
    await bridge.handleMessage(
      msg({ content: '', attachments: [{ url: 'https://cdn.discordapp.com/a.png', filename: 'a.png', size: 10 }] }),
    );
    // The failed download becomes a link line, so the message is still relayed as text.
    expect(fluxer.sent[0]?.content).toContain('https://cdn.discordapp.com/a.png');
    expect(fluxer.sent[0]?.files).toEqual([]);
  });
});

describe('long messages, replies and chunks', () => {
  it('keeps every chunk within the limit when a quote line is prepended', async () => {
    const { bridge, fluxer } = setup();
    fluxer.limits.maxContent = 120;
    await bridge.handleMessage(
      msg({
        content: 'word '.repeat(80),
        replyToId: 'unknown',
        replyPreview: { authorName: 'Zed', content: 'old text '.repeat(20) },
      }),
    );
    expect(fluxer.sent.length).toBeGreaterThan(2);
    expect(fluxer.sent.every((s) => s.content!.length <= 120)).toBe(true);
    expect(fluxer.sent[0]?.content?.startsWith('> ↪ **Zed:**')).toBe(true);
    expect(fluxer.sent[1]?.content?.startsWith('>')).toBe(false);
  });
  it('keeps every chunk within the limit when a rejected reference falls back to a quote', async () => {
    const { bridge, fluxer } = setup();
    fluxer.limits.maxContent = 120;
    await bridge.handleMessage(msg({ id: 'orig' }));
    let first = true;
    fluxer.onExecute = (_w, p) => {
      if (first && p.replyToMessageId) {
        first = false;
        throw new WebhookError(404, 'UNKNOWN_MESSAGE');
      }
    };
    await bridge.handleMessage(
      msg({
        content: 'word '.repeat(80),
        replyToId: 'orig',
        replyPreview: { authorName: 'Alice', content: 'x'.repeat(200) },
      }),
    );
    expect(fluxer.sent.slice(1).every((s) => s.content!.length <= 120)).toBe(true);
  });
  it('sends files and the native reference with the first chunk only, and maps the first chunk', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 100;
    await bridge.handleMessage(msg({ id: 'orig' }));
    const origCopy = store.counterpart('discord', 'orig')!;
    fluxer.sent.length = 0;
    await bridge.handleMessage(
      msg({
        id: 'long',
        content: 'word '.repeat(60),
        replyToId: 'orig',
        attachments: [{ url: 'https://cdn.discordapp.com/a.png', filename: 'a.png', size: 10 }],
      }),
    );
    expect(fluxer.sent.length).toBeGreaterThan(1);
    expect(fluxer.sent[0]?.replyToMessageId).toBe(origCopy);
    expect(fluxer.sent[0]?.files).toHaveLength(1);
    for (const s of fluxer.sent.slice(1)) {
      expect(s.replyToMessageId).toBeUndefined();
      expect(s.files).toBeUndefined();
    }
    expect(store.counterpart('discord', 'long')).toBe('fluxer-out-2');
  });
  it('uses a generic quote when the replied-to message is unknown and has no preview', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: 'hi', replyToId: 'deleted' }));
    expect(fluxer.sent[0]?.content).toBe('> ↪ Reply to a message\nhi');
  });
  it('shows the platform tag and cleans odd names on the way', async () => {
    const { bridge, fluxer, discord, store } = setup();
    await bridge.handleMessage(msg({ authorName: '   ' }));
    expect(fluxer.sent[0]?.username).toBe('Unknown');
    store.updateSettings(1, { tag: true });
    await bridge.handleMessage(fluxerMsg({ authorName: 'Discord Fan' }));
    expect(discord.sent[0]?.username.toLowerCase()).not.toContain('discord');
    expect(discord.sent[0]?.username).toContain('(Fluxer)');
  });
  it('retries a transient failure before later messages in the same direction', async () => {
    let now = 0;
    const { bridge, discord, fluxer } = setup({}, true, () => now);
    fluxer.failNext.push(new WebhookError(503));
    for (const content of ['one', 'two']) {
      const source = msg({ content });
      discord.sources.set(source.id, source);
      await bridge.handleMessage(source);
    }
    expect(fluxer.sent).toEqual([]);
    now += 30_000;
    await bridge.drainOutbox();
    now += 5_000;
    await bridge.drainOutbox();
    expect(fluxer.sent.map((s) => s.content)).toEqual(['one', 'two']);
  });
});

describe('regressions', () => {
  it('BUG-4 a deleted webhook is recreated once per message, not once per chunk', async () => {
    const { bridge, fluxer } = setup();
    fluxer.limits.maxContent = 100;
    fluxer.onExecute = (webhook) => {
      if (webhook.id === 'fwh') throw new WebhookError(404, 10015);
    };
    await bridge.handleMessage(msg({ content: 'word '.repeat(60) }));
    expect(fluxer.sent.length).toBeGreaterThan(2);
    expect(fluxer.created).toHaveLength(1);
  });
});
