import { describe, expect, it, vi } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';
import { edit, file } from '../helpers/events.js';
import { msg, setup } from '../helpers/fakes.js';

const ok = () => new Response(JSON.stringify({ id: '99', channel_id: '7' }), { status: 200 });
function client(fetchImpl: typeof fetch) {
  return new WebhookClient('https://fluxer.example/api/v1', new RequestQueue({ sleep: async () => {} }), fetchImpl);
}
const api = 'https://fluxer.com/api/v1';

describe('WebhookClient', () => {
  it('posts JSON with wait=true, no pings and profile fields', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const c = client(async (url, init) => {
      seen = { url: String(url), init: init! };
      return ok();
    });
    const sent = await c.execute(
      { id: '1', token: 'tok' },
      { content: 'hi', username: 'Alice', avatarUrl: 'https://a/x.png', replyToMessageId: '55' },
    );
    expect(sent).toEqual({ id: '99', channelId: '7' });
    expect(seen!.url).toBe('https://fluxer.example/api/v1/webhooks/1/tok?wait=true');
    expect(JSON.parse(seen!.init.body as string)).toEqual({
      username: 'Alice',
      avatar_url: 'https://a/x.png',
      content: 'hi',
      allowed_mentions: { parse: [] },
      message_reference: { message_id: '55', fail_if_not_exists: false },
    });
  });

  it('uploads files as multipart with payload_json and declared attachments', async () => {
    let body: FormData | undefined;
    const c = client(async (_u, init) => {
      body = init!.body as FormData;
      return ok();
    });
    await c.execute(
      { id: '1', token: 't' },
      {
        content: 'pic',
        username: 'Bob',
        files: [{ name: 'a.png', data: new Uint8Array([1, 2, 3]), contentType: 'image/png' }],
      },
    );
    const payload = JSON.parse(body!.get('payload_json') as string);
    expect(payload.attachments).toEqual([{ id: 0, filename: 'a.png' }]);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    const file = body!.get('files[0]') as File;
    expect(file.name).toBe('a.png');
    expect(file.size).toBe(3);
  });

  it('throws WebhookError with status for failures', async () => {
    const c = client(async () => new Response('{"code":10015}', { status: 404 }));
    const err = await c.execute({ id: '1', token: 't' }, { content: 'x', username: 'Al' }).catch((e) => e);
    expect(err).toBeInstanceOf(WebhookError);
    expect(err.isUnknownWebhook).toBe(true);
  });

  it('does not mistake a missing reply target for a missing webhook', async () => {
    const c = client(
      async () => new Response('{"code":"UNKNOWN_MESSAGE","message":"Message wasn\'t found."}', { status: 404 }),
    );
    const err = await c
      .execute({ id: '1', token: 't' }, { content: 'x', username: 'Al', replyToMessageId: '1' })
      .catch((e) => e);
    expect(err.status).toBe(404);
    expect(err.isUnknownWebhook).toBe(false);
  });
});

it('patches webhook messages with empty allowed mentions and retained attachment IDs', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const c = client(async (url, init) => {
    calls.push({ url: String(url), init: init! });
    return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : ok();
  });
  const hook = { id: '1', token: 't' };
  await c.edit(
    hook,
    '99',
    { username: 'Alice', content: '@everyone', embeds: [], files: [{ name: 'new.png', data: new Uint8Array(1) }] },
    ['44'],
  );
  await c.remove(hook, '99', () => true);

  expect(calls.map(({ init }) => init.method)).toEqual(['PATCH', 'DELETE']);
  expect(calls.map(({ url }) => url)).toEqual(Array(2).fill('https://fluxer.example/api/v1/webhooks/1/t/messages/99'));
  const form = calls[0]!.init.body as FormData;
  expect(JSON.parse(form.get('payload_json') as string)).toEqual({
    content: '@everyone',
    embeds: [],
    allowed_mentions: { parse: [] },
    attachments: [{ id: '44' }, { id: 0, filename: 'new.png' }],
  });
});

describe('what leaves the process', () => {
  it('sends allowed_mentions empty on every POST and PATCH, with and without files', async () => {
    const bodies: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const raw = init!.body instanceof FormData ? (init!.body.get('payload_json') as string) : (init!.body as string);
      bodies.push({ method: init!.method!, payload: JSON.parse(raw) });
      return Response.json({
        id: 'c' + bodies.length,
        channel_id: 'F1',
        attachments: init!.body instanceof FormData ? [{ id: '1' }, { id: '2' }] : [],
      });
    };
    const { bridge, fluxer } = setup();
    Object.assign(fluxer, {
      webhooks: new WebhookClient('https://fluxer.example/api/v1', new RequestQueue(), fetchImpl),
    });
    fluxer.limits.maxContent = 40;
    const source = msg({ content: '@everyone <@&1> hi', attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, content: '@here '.repeat(12) }));
    await bridge.handleEvent(edit({ ...source, content: '@here', attachments: [file('b')] }));
    expect(new Set(bodies.map((body) => body.method))).toEqual(new Set(['POST', 'PATCH']));
    for (const body of bodies) {
      expect(body.payload.allowed_mentions).toEqual({ parse: [] });
      expect(String(body.payload.content ?? '')).not.toMatch(/@(everyone|here)|<@/);
    }
  });
});

describe('relay resource and error handling', () => {
  it('discards a 429 body with retry headers and sets a fresh timeout on the retry', async () => {
    const cancel = vi.fn();
    const requests: RequestInit[] = [];
    const queue = new RequestQueue({ sleep: async () => {} });
    const client = new WebhookClient(api, queue, async (_url, init) => {
      requests.push(init!);
      return requests.length === 1
        ? new Response(new ReadableStream({ cancel }), { status: 429, headers: { 'retry-after': '0' } })
        : Response.json({ id: 'copy', channel_id: 'c' });
    });
    await client.execute({ id: '1', token: 'fake' }, { username: 'test', content: 'hello' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.signal).not.toBe(requests[1]?.signal);
  });
});

describe('regressions', () => {
  it('BUG-6 WebhookClient refuses to call the API with an empty token', async () => {
    let calls = 0;
    const c = new WebhookClient('https://x.example/api', new RequestQueue({ sleep: async () => {} }), async () => {
      calls++;
      return new Response('{}', { status: 404 });
    });
    await c.execute({ id: '1', token: '' }, { content: 'x', username: 'Al' }).catch(() => undefined);
    expect(calls).toBe(0);
  });
});
