import { describe, expect, it, vi } from 'vitest';
import { richEmbeds, sourceHash } from '../../src/content/message-content.js';
import { WebhookError } from '../../src/errors.js';
import { normalizeMessage } from '../../src/platforms/normalize.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

const gif = 'https://cdn.discordapp.com/attachments/1/2/example.gif';
const signed = gif + '?ex=1&is=2&hm=3';

describe('attachments', () => {
  const file = (name: string, size: number, host = 'cdn.discordapp.com') => ({
    url: `https://${host}/${name}`,
    filename: name,
    size,
  });

  it('re-uploads attachments', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: '', attachments: [file('a.png', 10)] }));
    expect(fluxer.sent[0]!.files).toHaveLength(1);
    expect(fluxer.sent[0]!.files![0]).toMatchObject({ name: 'a.png' });
  });

  it('falls back to a link over the limit', async () => {
    const fetches: string[] = [];
    const { bridge, fluxer } = setup({
      fetchImpl: async (url) => {
        fetches.push(String(url));
        return new Response(new Uint8Array(10));
      },
    });
    await bridge.handleMessage(msg({ content: 'big', attachments: [file('huge.zip', 5000)] }));
    expect(fluxer.sent[0]!.files).toEqual([]);
    expect(fluxer.sent[0]!.content).toContain('https://cdn.discordapp.com/huge.zip');
    expect(fetches).toEqual([]);
  });

  it('sends only links when attachments are switched off', async () => {
    const fetches: string[] = [];
    const { bridge, fluxer, store } = setup({
      fetchImpl: async (url) => {
        fetches.push(String(url));
        return new Response(new Uint8Array(10));
      },
    });
    store.updateSettings(1, { attachments: false });
    await bridge.handleMessage(msg({ content: '', attachments: [file('a.png', 10)] }));
    expect(fetches).toEqual([]);
    expect(fluxer.sent[0]!.content).toContain('https://cdn.discordapp.com/a.png');
  });
});

it('bounds Rich-Embeds, omits link previews, and falls back on refusal', async () => {
  const { bridge, fluxer } = setup();
  const embed = {
    type: 'rich',
    title: 't'.repeat(300),
    description: 'd'.repeat(5000),
    url: 'https://example.com/info',
    provider: { name: 'discard' },
    thumbnail: { url: 'file:///local' },
    fields: Array.from({ length: 30 }, () => ({ name: 'field', value: 'v'.repeat(1500) })),
  };
  await bridge.handleMessage(msg({ content: '', embeds: [{ type: 'link', url: 'https://example.com' }, embed] }));
  const outbound = fluxer.sent[0]!.embeds!;
  expect(outbound).toHaveLength(1);
  expect(outbound[0]?.title).toBe('t'.repeat(255) + '…');
  expect(String(outbound[0]?.description)).toHaveLength(4096);
  expect(outbound[0]).not.toHaveProperty('provider');
  expect(outbound[0]).not.toHaveProperty('thumbnail');
  const fields = outbound[0]?.fields as Array<{ name: string; value: string }>;
  expect(256 + 4096 + fields.reduce((sum, item) => sum + item.name.length + item.value.length, 0)).toBe(6000);
  fluxer.onExecute = (_hook, params) => {
    if (params.embeds) throw new WebhookError(400);
  };
  await bridge.handleMessage(msg({ embeds: [embed] }));
  expect(fluxer.sent[1]?.content).toContain('https://example.com/info');
  expect(fluxer.sent[1]?.embeds).toBeUndefined();
});

it('renews naked GIF URLs, preserves suppressed links and code, and handles stickers and upload limits', async () => {
  const gif = 'https://cdn.discordapp.com/attachments/1/2/example.gif';
  const signed = gif + '?ex=1&is=2&hm=3';
  const preview = 'https://tenor.com/view/example';
  const { bridge, discord, fluxer } = setup();
  discord.refreshMedia = vi.fn(async () => [signed]);
  const protectedLinks = ['<' + gif + '>', String.fromCharCode(96) + gif + String.fromCharCode(96), preview].join('\n');
  await bridge.handleMessage(
    msg({
      content: gif + '\n' + protectedLinks,
      stickers: [
        { id: '3', name: 'Lottie', format: 3 },
        { id: '4', name: 'PNG', format: 1 },
      ],
    }),
  );
  expect(discord.refreshMedia).toHaveBeenCalledWith([gif]);
  expect(fluxer.sent[0]?.files?.map((upload) => upload.name)).toEqual(['4.png', 'example.gif']);
  expect(fluxer.sent[0]?.content?.trimStart()).toBe(protectedLinks + '\n[Sticker: Lottie]');
  fluxer.onExecute = (_hook, params) => {
    if (params.files?.length) throw new WebhookError(413);
  };
  await bridge.handleMessage(msg({ content: gif }));
  expect(fluxer.sent[1]?.content).toContain(signed);
  await bridge.handleMessage(fluxerMsg({ content: '', stickers: [{ id: '5', name: 'Wave', format: 1 }] }));
  expect(discord.sent[0]?.content).toBe('[Sticker: Wave]');
});

describe('GIF links and stickers', () => {
  const relayGif = async (fetchImpl: typeof fetch, content = gif) => {
    const env = setup({ fetchImpl });
    env.discord.refreshMedia = async () => [signed];
    await env.bridge.handleMessage(msg({ content }));
    return env.fluxer.sent[0]!;
  };

  it.each([
    ['too large', async () => new Response('x', { headers: { 'content-length': '5000' } })],
    ['too large without content-length', async () => new Response(new Uint8Array(5000))],
    ['HTTP error', async () => new Response(null, { status: 404 })],
    [
      'network error',
      async () => {
        throw new Error('offline');
      },
    ],
  ])('sends the renewed link when the download is %s', async (_name, fetchImpl) => {
    const sent = await relayGif(fetchImpl as typeof fetch);
    expect(sent.files).toEqual([]);
    expect(sent.content).toBe('\u{1F4CE} example.gif: ' + signed);
  });

  it('leaves <link>, code spans, code blocks and masked links alone', async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const content = ['<' + gif + '>', fence + '\n' + gif + '\n' + fence, '[text](' + gif + ')'].join('\n');
    const fetchImpl = vi.fn(async () => new Response('x'));
    const sent = await relayGif(fetchImpl, content);
    expect(sent.content).toBe(content);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uploads APNG and GIF stickers and names them when attachments are off', async () => {
    const urls: string[] = [];
    const { bridge, fluxer, store } = setup({
      allowedAttachmentHosts: ['cdn.discordapp.com', 'media.discordapp.net'],
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response('x');
      },
    });
    const stickers = [
      { id: '1', name: 'Apng', format: 2 },
      { id: '2', name: 'Moving', format: 4 },
    ];
    await bridge.handleMessage(msg({ content: '', stickers }));
    expect(urls).toEqual(['https://cdn.discordapp.com/stickers/1.png', 'https://media.discordapp.net/stickers/2.gif']);
    store.updateSettings(1, { attachments: false });
    await bridge.handleMessage(msg({ content: '', stickers }));
    expect(fluxer.sent[1]?.content).toBe('[Sticker: Apng]\n[Sticker: Moving]');
  });
});

describe('embed limits', () => {
  it('stops at 10 embeds and 6000 characters across all of them', () => {
    const many = richEmbeds(Array.from({ length: 14 }, () => ({ type: 'rich', title: 'x' })));
    expect(many).toHaveLength(10);
    const big = richEmbeds(
      Array.from({ length: 4 }, () => ({
        type: 'rich',
        description: 'd'.repeat(4000),
        footer: { text: 'f'.repeat(3000) },
        author: { name: 'a'.repeat(300) },
      })),
    );
    const total = big.reduce(
      (sum, item) =>
        sum +
        String(item.description ?? '').length +
        String((item.footer as { text?: string })?.text ?? '').length +
        String((item.author as { name?: string })?.name ?? '').length,
      0,
    );
    expect(total).toBeLessThanOrEqual(6000);
  });

  it('drops non-http addresses and never cuts a surrogate pair in half', () => {
    const [embed] = richEmbeds([
      {
        type: 'rich',
        title: 'a'.repeat(254) + '😀😀',
        url: 'javascript:alert(1)',
        image: { url: 'attachment://x.png' },
        author: { name: 'n', url: 'https://user:pw@example.com', icon_url: 'data:x' },
      },
    ]);
    expect(embed?.title).toBe('a'.repeat(254) + '…');
    expect(embed).not.toHaveProperty('url');
    expect(embed).not.toHaveProperty('image');
    expect(embed?.author).toEqual({ name: 'n' });
  });
});

describe('spoilers around Discord CDN links', () => {
  const gif = 'https://cdn.discordapp.com/attachments/1/2/secret.gif';

  it('does not reveal a signed link inside ||spoiler|| as an open file', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: '||' + gif + '?ex=1&is=2&hm=3||' }));
    expect(fluxer.sent[0]?.files ?? []).toHaveLength(0);
    expect(fluxer.sent[0]?.content).toBe('||' + gif + '?ex=1&is=2&hm=3||');
  });

  it('does not reveal a spaced || link || as an open file', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ content: '|| ' + gif + ' ||' }));
    expect(fluxer.sent[0]?.files ?? []).toHaveLength(0);
  });
});

describe('relay resource and error handling', () => {
  it.each([true, false])('sanitizes only the fallback filename with uploads enabled=%s', async (enabled) => {
    const { bridge, fluxer, store } = setup();
    store.updateSettings(1, { attachments: enabled });
    const url = 'https://cdn.discordapp.com/@here?name=@everyone';
    await bridge.handleMessage(msg({ attachments: [{ filename: '@everyone.txt', size: 1001, url }] }));
    expect(fluxer.sent[0]?.content).toContain(`@\u200beveryone.txt: ${url}`);
    store.close();
  });

  it('shares the attachment budget and frees it after sending', async () => {
    let finish!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fetchImpl.mockImplementation(async () => new Response(new Uint8Array(1)));
    const { bridge, discord, fluxer } = setup({ fetchImpl });
    fluxer.limits.maxUploadBytes = 32 * 1024 * 1024;
    const attachments = [{ filename: 'file.bin', size: 0, url: 'https://cdn.discordapp.com/file.bin' }];
    const first = bridge.handleMessage(msg({ attachments }));
    await bridge.handleMessage(fluxerMsg({ attachments }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(discord.sent[0]?.content).toContain(attachments[0]!.url);
    finish(new Response(new Uint8Array(1)));
    await first;
    await bridge.handleMessage(msg({ attachments }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

it('reserves the known upload size and rejects a body larger than the reservation', async () => {
  let finish!: (response: Response) => void;
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(new Response('too large'));
  const { bridge, discord, fluxer } = setup({ fetchImpl });
  fluxer.limits.maxUploadBytes = 32 * 1024 * 1024;
  const attachment = { filename: 'tiny.bin', size: 1, url: 'https://cdn.discordapp.com/tiny.bin' };
  const first = bridge.handleMessage(msg({ attachments: [attachment] }));
  try {
    await bridge.handleMessage(fluxerMsg({ attachments: [attachment] }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(discord.sent[0]?.content).toContain(attachment.url);
    expect(discord.sent[0]?.files).toEqual([]);
  } finally {
    finish(new Response('x'));
    await first;
  }
  expect(fluxer.sent[0]?.files).toHaveLength(1);
});

it('normalizes and uploads Fluxer stickers without changing existing source hashes', async () => {
  const incoming = normalizeMessage('fluxer', {
    id: 'sticker-message',
    channel_id: 'F1',
    author: { id: 'u' },
    sticker_items: [
      { id: '81', name: 'Wave', animated: true },
      { id: '82', name: 'Missing' },
    ],
  })!;
  expect(sourceHash(incoming)).toBe(
    sourceHash({
      ...incoming,
      stickers: [
        { id: '81', name: 'Wave' },
        { id: '82', name: 'Missing' },
      ],
    }),
  );
  const fetchImpl = vi.fn<typeof fetch>(async (url) =>
    String(url).includes('81')
      ? new Response(new Uint8Array(10), { headers: { 'content-type': 'image/gif' } })
      : new Response(null, { status: 404 }),
  );
  const { bridge, discord, store } = setup({ allowedAttachmentHosts: ['fluxerusercontent.com'], fetchImpl });
  await bridge.handleMessage(incoming);
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    'https://fluxerusercontent.com/stickers/81.webp?animated=true',
    'https://fluxerusercontent.com/stickers/82.webp',
  ]);
  expect(discord.sent[0]?.files?.[0]?.name).toBe('81.gif');
  expect(discord.sent[0]?.content).toBe('[Sticker: Missing]');
  store.close();
});
