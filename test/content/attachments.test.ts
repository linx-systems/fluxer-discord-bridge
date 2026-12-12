import { describe, expect, it } from 'vitest';
import { hostAllowed, prepareAttachments } from '../../src/content/attachments.js';

const hosts = ['cdn.discordapp.com', 'fluxerusercontent.com'];
const limits = { maxFiles: 2, maxTotalBytes: 100, allowedHosts: hosts };
const att = (name: string, size: number, host = 'cdn.discordapp.com') => ({
  url: `https://${host}/f/${name}`,
  filename: name,
  size,
});
const bytes = (n: number) => new Response(new Uint8Array(n), { headers: { 'content-type': 'image/png' } });
const discordHosts = ['cdn.discordapp.com'];
const edgeLimits = { maxFiles: 5, maxTotalBytes: 100, allowedHosts: discordHosts };
const edgeAtt = (name: string, size = 0) => ({ url: `https://cdn.discordapp.com/f/${name}`, filename: name, size });
const body = (n: number, headers: Record<string, string> = {}) => new Response(new Uint8Array(n), { headers });

describe('hostAllowed', () => {
  it('allows listed hosts and subdomains over https only', () => {
    expect(hostAllowed('https://cdn.discordapp.com/x', hosts)).toBe(true);
    expect(hostAllowed('https://a.fluxerusercontent.com/x', hosts)).toBe(true);
    expect(hostAllowed('http://cdn.discordapp.com/x', hosts)).toBe(false);
    expect(hostAllowed('https://evil.com/cdn.discordapp.com', hosts)).toBe(false);
    expect(hostAllowed('https://notfluxerusercontent.com/x', hosts)).toBe(false);
    expect(hostAllowed('nonsense', hosts)).toBe(false);
  });
});

describe('prepareAttachments', () => {
  it('downloads small files for re-upload', async () => {
    const r = await prepareAttachments([att('a.png', 10)], limits, async () => bytes(10));
    expect(r.links).toEqual([]);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ name: 'a.png', contentType: 'image/png' });
  });
  it('falls back to a link for files over the limit without downloading them', async () => {
    let fetched = 0;
    const r = await prepareAttachments([att('big.bin', 500)], limits, async () => {
      fetched++;
      return bytes(1);
    });
    expect(fetched).toBe(0);
    expect(r.files).toEqual([]);
    expect(r.links[0]).toContain('big.bin');
    expect(r.links[0]).toContain('https://cdn.discordapp.com/f/big.bin');
  });
  it('falls back when the real size exceeds the declared one', async () => {
    const r = await prepareAttachments([att('liar.bin', 5)], limits, async () => bytes(500));
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
  it('falls back for foreign hosts, failed downloads and file count', async () => {
    const r = await prepareAttachments(
      [att('x.png', 1, 'evil.example'), att('b.png', 1), att('c.png', 1), att('d.png', 1)],
      limits,
      async (u) => (String(u).endsWith('c.png') ? new Response('', { status: 500 }) : bytes(1)),
    );
    expect(r.files.map((f) => f.name)).toEqual(['b.png', 'd.png']);
    expect(r.links.map((l) => l.split(':')[0]?.replace('\u{1F4CE} ', ''))).toEqual(['x.png', 'c.png']);
  });
  it('keeps the total budget across files', async () => {
    const r = await prepareAttachments([att('a', 60), att('b', 60)], limits, async () => bytes(60));
    expect(r.files).toHaveLength(1);
    expect(r.links).toHaveLength(1);
  });
});

describe('prepareAttachments: redirects', () => {
  it('asks fetch to refuse redirects and falls back to a link when fetch throws on one', async () => {
    const seen: Array<RequestInit | undefined> = [];
    const r = await prepareAttachments([edgeAtt('a.png', 5)], edgeLimits, async (_u, init) => {
      seen.push(init);
      throw new TypeError('fetch failed: unexpected redirect');
    });
    expect(seen[0]?.redirect).toBe('error');
    expect(r.files).toEqual([]);
    expect(r.links).toEqual(['\u{1F4CE} a.png: https://cdn.discordapp.com/f/a.png']);
  });
  it('does not accept a 3xx answer that fetch handed back as a response', async () => {
    const r = await prepareAttachments(
      [edgeAtt('a.png', 5)],
      edgeLimits,
      async () => new Response('', { status: 302, headers: { location: 'https://evil.example/x' } }),
    );
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
});

describe('prepareAttachments: lying sizes', () => {
  it('rejects a Content-Length above the budget without reading the body', async () => {
    let read = false;
    const res = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '5000' }),
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(1);
      },
    } as unknown as Response;
    const r = await prepareAttachments([edgeAtt('a.bin', 0)], edgeLimits, async () => res);
    expect(read).toBe(false);
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
  it('rejects a body larger than a small Content-Length header', async () => {
    const r = await prepareAttachments([edgeAtt('a.bin', 0)], edgeLimits, async () =>
      body(500, { 'content-length': '5' }),
    );
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
  it('takes a body that fits when Content-Length is garbage, empty or negative', async () => {
    for (const cl of ['abc', '', '-1', 'NaN']) {
      const r = await prepareAttachments([edgeAtt('a.bin', 0)], edgeLimits, async () =>
        body(10, { 'content-length': cl }),
      );
      expect(r.files, cl).toHaveLength(1);
    }
  });
  it('rejects an oversized body when neither the platform size nor a header is known', async () => {
    const r = await prepareAttachments([edgeAtt('a.bin', 0)], edgeLimits, async () => body(101));
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
  it('accepts exactly the budget and rejects one byte more', async () => {
    expect((await prepareAttachments([edgeAtt('a', 100)], edgeLimits, async () => body(100))).files).toHaveLength(1);
    expect((await prepareAttachments([edgeAtt('a', 0)], edgeLimits, async () => body(101))).files).toHaveLength(0);
  });
  it('counts only files that were really taken against the budget', async () => {
    const r = await prepareAttachments(
      [edgeAtt('big', 90), edgeAtt('small', 20), edgeAtt('ok', 5)],
      edgeLimits,
      async (u) =>
        String(u).endsWith('big') ? new Response('', { status: 500 }) : body(String(u).endsWith('small') ? 20 : 5),
    );
    expect(r.files.map((f) => f.name)).toEqual(['small', 'ok']);
    expect(r.links).toHaveLength(1);
  });
});

describe('prepareAttachments: other cases', () => {
  it('returns nothing for an empty list and does not fetch', async () => {
    let n = 0;
    expect(
      await prepareAttachments([], edgeLimits, async () => {
        n++;
        return body(1);
      }),
    ).toEqual({ files: [], links: [] });
    expect(n).toBe(0);
  });
  it('turns everything into links when maxFiles is 0', async () => {
    const r = await prepareAttachments([edgeAtt('a', 1), edgeAtt('b', 1)], { ...limits, maxFiles: 0 }, async () =>
      body(1),
    );
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(2);
  });
  it('falls back to a link when the download times out', async () => {
    const r = await prepareAttachments(
      [edgeAtt('slow', 1)],
      { ...limits, timeoutMs: 10 },
      (_u, init) =>
        new Promise<Response>((_res, rej) => init!.signal!.addEventListener('abort', () => rej(init!.signal!.reason))),
    );
    expect(r.files).toEqual([]);
    expect(r.links).toHaveLength(1);
  });
  it('takes the content type from the platform first, then the response, then none', async () => {
    const withType = { ...att('a', 1), contentType: 'image/webp' };
    const r1 = await prepareAttachments([withType], edgeLimits, async () => body(1, { 'content-type': 'text/plain' }));
    expect(r1.files[0]?.contentType).toBe('image/webp');
    const r2 = await prepareAttachments(
      [edgeAtt('b', 1)],
      edgeLimits,
      async () => new Response(new Uint8Array(1), { headers: { 'content-type': 'text/plain' } }),
    );
    expect(r2.files[0]?.contentType).toBe('text/plain');
    const r3 = await prepareAttachments([edgeAtt('c', 1)], edgeLimits, async () => {
      const res = new Response(new Uint8Array(1));
      res.headers.delete('content-type');
      return res;
    });
    expect(r3.files[0]?.contentType).toBeUndefined();
  });
  it('keeps the order of files and links as given', async () => {
    const list = [edgeAtt('1', 1), { url: 'http://cdn.discordapp.com/2', filename: '2', size: 1 }, edgeAtt('3', 1)];
    const r = await prepareAttachments(list, edgeLimits, async () => body(1));
    expect(r.files.map((f) => f.name)).toEqual(['1', '3']);
    expect(r.links).toEqual(['\u{1F4CE} 2: http://cdn.discordapp.com/2']);
  });
});

describe('hostAllowed edge cases', () => {
  it('ignores userinfo tricks and matches on the real host', () => {
    expect(hostAllowed('https://cdn.discordapp.com@evil.example/x', discordHosts)).toBe(false);
    expect(hostAllowed('https://evil.example\\@cdn.discordapp.com/x', discordHosts)).toBe(false);
    expect(hostAllowed('https://cdn.discordapp.com.evil.example/x', discordHosts)).toBe(false);
    expect(hostAllowed('https://evilcdn.discordapp.com/x', discordHosts)).toBe(false);
  });
  it('is case insensitive for the URL and accepts a port', () => {
    expect(hostAllowed('https://CDN.DiscordApp.com/x', discordHosts)).toBe(true);
    expect(hostAllowed('https://cdn.discordapp.com:8443/x', discordHosts)).toBe(true);
  });
  it('refuses other schemes, empty strings and an empty allow list', () => {
    for (const u of [
      'ftp://cdn.discordapp.com/x',
      'file:///etc/passwd',
      'data:text/plain,hi',
      '',
      '//cdn.discordapp.com/x',
    ])
      expect(hostAllowed(u, discordHosts)).toBe(false);
    expect(hostAllowed('https://cdn.discordapp.com/x', [])).toBe(false);
  });
  it('treats a trailing dot host as not allowed (falls back to a link)', () => {
    expect(hostAllowed('https://cdn.discordapp.com./x', discordHosts)).toBe(false);
  });
});

describe('regressions', () => {
  it('BUG-11 a download is stopped at the budget instead of being read completely', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 200) return controller.close();
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const res = new Response(stream, { headers: { 'content-type': 'application/octet-stream' } });
    const r = await prepareAttachments(
      [{ url: 'https://cdn.discordapp.com/f/x', filename: 'x', size: 0 }],
      { maxFiles: 1, maxTotalBytes: 2048, allowedHosts: ['cdn.discordapp.com'] },
      async () => res,
    );
    expect(r.files).toEqual([]);
    expect(pulled).toBeLessThan(20);
  });
});

it('keeps bounded stream chunks and their content type in the upload Blob', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3]));
      controller.close();
    },
  });
  const result = await prepareAttachments(
    [att('stream.png', 3)],
    limits,
    async () => new Response(stream, { headers: { 'content-type': 'image/png' } }),
  );
  const upload = result.files[0]?.data;
  expect(upload).toBeInstanceOf(Blob);
  expect(upload).toMatchObject({ type: 'image/png', size: 3 });
  expect(Array.from(new Uint8Array(await (upload as Blob).arrayBuffer()))).toEqual([1, 2, 3]);
});
