import { describe, expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { edit, file, gate, remove, tick } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

describe('replies', () => {
  it('uses a native reference when the target supports it and the message is known', async () => {
    const { bridge, fluxer, store } = setup();
    await bridge.handleMessage(msg({ id: 'd-orig', content: 'question' }));
    const fluxerCopy = store.counterpart('discord', 'd-orig')!;
    await bridge.handleMessage(msg({ platform: 'discord', id: 'd-reply', content: 'answer', replyToId: 'd-orig' }));
    // Discord reply to a Discord original: the Fluxer side gets the reply to the copy.
    expect(fluxer.sent[1]).toMatchObject({ content: 'answer', replyToMessageId: fluxerCopy });
  });

  it('maps a reply to a bridged copy back to the original', async () => {
    const { bridge, fluxer, store } = setup();
    await bridge.handleMessage(fluxerMsg({ id: 'f-orig' }));
    const discordCopy = store.counterpart('fluxer', 'f-orig')!;
    // A Discord user replies to the copy; Discord -> Fluxer, target is Fluxer which supports references.
    await bridge.handleMessage(msg({ id: 'd-reply', replyToId: discordCopy, content: 'ok' }));
    expect(fluxer.sent[0]).toMatchObject({ replyToMessageId: 'f-orig' });
  });

  it('falls back to a quote line where webhooks cannot reply (Discord)', async () => {
    const { bridge, discord, store } = setup();
    await bridge.handleMessage(fluxerMsg({ id: 'f-orig', content: 'question' }));
    const copy = store.counterpart('fluxer', 'f-orig')!;
    await bridge.handleMessage(
      fluxerMsg({
        id: 'f-reply',
        content: 'answer',
        replyToId: 'f-orig',
        replyPreview: { authorName: 'Alice', content: 'question' },
      }),
    );
    expect(discord.sent[1]!.replyToMessageId).toBeUndefined();
    expect(discord.sent[1]!.content).toBe('> ↪ **Alice:** question\nanswer');
    expect(copy).toBeDefined();
  });

  it('uses a quote line for unknown targets', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(
      msg({ replyToId: 'never-bridged', replyPreview: { authorName: 'Zed', content: 'old' } }),
    );
    expect(fluxer.sent[0]).toMatchObject({ content: '> ↪ **Zed:** old\nhello' });
    expect(fluxer.sent[0]!.replyToMessageId).toBeUndefined();
  });

  it('retries without the reference and with a quote when the reference is rejected', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(msg({ id: 'd-orig' }));
    fluxer.failNext.push(new WebhookError(404, 'UNKNOWN_MESSAGE'));
    await bridge.handleMessage(
      msg({
        id: 'd-reply',
        content: 'answer',
        replyToId: 'd-orig',
        replyPreview: { authorName: 'Alice', content: 'hello' },
      }),
    );
    expect(fluxer.sent).toHaveLength(2);
    expect(fluxer.sent[1]!.replyToMessageId).toBeUndefined();
    expect(fluxer.sent[1]!.content).toBe('> ↪ **Alice:** hello\nanswer');
  });

  it('can be switched off', async () => {
    const { bridge, fluxer, store } = setup();
    store.updateSettings(1, { replies: false });
    await bridge.handleMessage(msg({ replyToId: 'x', replyPreview: { authorName: 'Zed', content: 'old' } }));
    expect(fluxer.sent[0]!.content).toBe('hello');
  });
});

describe('reply quote on edit', () => {
  const preview = { authorName: 'Bob', content: 'question' };

  it('keeps the quote line on a Discord target', async () => {
    const { bridge, discord } = setup();
    const source = fluxerMsg({ content: 'answer', replyToId: 'unmapped', replyPreview: preview });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, content: 'better' }));
    expect(discord.edits[0]?.params.content).toBe('> ↪ **Bob:** question\nbetter');
  });

  it('adds no quote line to a working native reply on Fluxer', async () => {
    const { bridge, fluxer } = setup();
    const target = msg();
    await bridge.handleMessage(target);
    const source = msg({ content: 'answer', replyToId: target.id, replyPreview: preview });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, content: 'better' }));
    expect(fluxer.edits[0]?.params.content).toBe('better');
  });

  it('keeps the quote when the first send had to fall back from a native reply', async () => {
    const { bridge, fluxer } = setup();
    const target = msg({ content: 'question' });
    await bridge.handleMessage(target);
    // The copy of the question was removed on Fluxer, so the native reference is refused.
    fluxer.onExecute = (_hook, params) => {
      if (params.replyToMessageId) throw new WebhookError(404, 'UNKNOWN_MESSAGE');
    };
    const answer = msg({
      content: 'answer',
      replyToId: target.id,
      replyPreview: { authorName: 'Bob', content: 'question' },
    });
    await bridge.handleMessage(answer);
    expect(fluxer.sent[1]?.content).toContain('**Bob:** question');
    await bridge.handleEvent(edit({ ...answer, content: 'better answer' }));
    expect(fluxer.edits[0]?.params.content).toContain('**Bob:** question');
  });
});

it('waits for pending originals in a reply chain before fetching attachments', async () => {
  const gateOriginal = gate();
  const fetched: string[] = [];
  const { bridge, discord, fluxer } = setup({
    fetchImpl: async (url) => {
      fetched.push(String(url));
      if (String(url).endsWith('/original.png')) await gateOriginal.promise;
      return new Response('png');
    },
  });
  const original = msg({ attachments: [file('original')] });
  const reply = msg({ replyToId: original.id, attachments: [file('reply')] });
  const followup = msg({ replyToId: reply.id });
  const messages = [original, reply, followup];
  for (const message of messages) discord.sources.set(message.id, message);
  const pending = messages.map((message) => bridge.handleMessage(message));
  try {
    await tick();
    expect(fetched).toEqual([file('original').url]);
  } finally {
    gateOriginal.release();
    await Promise.all(pending);
  }
  expect(fluxer.sent.map((message) => message.replyToMessageId)).toEqual([undefined, 'fluxer-out-1', 'fluxer-out-2']);
});

it('keeps native replies during a burst and delivers unrelated messages in order', async () => {
  const slow = gate();
  const { bridge, discord, fluxer } = setup({
    fetchImpl: async () => {
      await slow.promise;
      return new Response('png');
    },
  });
  const original = msg({ attachments: [file('original')] });
  const create = bridge.handleMessage(original);
  const messages = Array.from({ length: 31 }, () => msg({ replyToId: original.id }));
  const other = msg({ content: 'unrelated' });
  for (const message of [...messages, other]) discord.sources.set(message.id, message);
  const replies = messages.map((message) => bridge.handleMessage(message));
  const unrelated = bridge.handleMessage(other);
  try {
    await tick();
    expect(fluxer.sent).toEqual([]);
  } finally {
    slow.release();
    await Promise.all([create, unrelated, ...replies]);
  }
  expect(fluxer.sent.filter((message) => message.replyToMessageId)).toHaveLength(31);
  expect(fluxer.sent.at(-1)?.content).toBe('unrelated');
});

it('cancels a deleted reply while its original is still sending', async () => {
  const slow = gate();
  const { bridge, discord, fluxer, store } = setup({
    fetchImpl: async () => {
      await slow.promise;
      return new Response('png');
    },
  });
  const original = msg({ attachments: [file('original')] });
  const deleted = msg({ replyToId: original.id, content: 'deleted reply' });
  const create = bridge.handleMessage(original);
  const queued = bridge.handleMessage(deleted);
  const kept = msg({ replyToId: original.id, content: 'kept reply' });
  discord.sources.set(kept.id, kept);
  const waiting = bridge.handleMessage(kept);
  try {
    await bridge.handleEvent(remove(deleted));
    expect(store.outboxSource(1, 'discord', deleted.id)).toBeUndefined();
    expect(fluxer.sent).toEqual([]);
  } finally {
    slow.release();
    await Promise.all([create, queued, waiting]);
  }
  expect(fluxer.sent.map((message) => message.replyToMessageId)).toEqual([undefined, 'fluxer-out-1']);
});
