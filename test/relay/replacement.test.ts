import { describe, expect, it, vi } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { edit, file, gate, reaction, remove, tick } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

const thumbs = { name: '👍' };

it('keeps remaining Discord attachments by ID and replaces a Fluxer copy after removing one', async () => {
  const { bridge, fluxer, discord, store } = setup();
  const toDiscord = fluxerMsg({ attachments: [file('a'), file('b')] });
  await bridge.handleMessage(toDiscord);
  await bridge.handleEvent(edit({ ...toDiscord, attachments: [file('b')] }));
  expect(discord.edits[0]?.retain).toEqual(['discord-out-1-file-1']);
  expect(discord.edits[0]?.params.files).toEqual([]);

  const toFluxer = msg({ attachments: [file('a'), file('b')] });
  await bridge.handleMessage(toFluxer);
  await bridge.handleEvent(edit({ ...toFluxer, attachments: [file('b')] }));
  expect(fluxer.removed).toEqual(['fluxer-out-1']);
  expect(fluxer.sent[1]?.files?.map((upload) => upload.name)).toEqual(['b.png']);
  expect(store.counterpart('discord', toFluxer.id)).toBe('fluxer-out-2');
});

describe('removing an attachment', () => {
  it('replaces the Fluxer copy once and ignores every event that this causes', async () => {
    const { bridge, discord, fluxer } = setup();
    const source = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    const changed = { ...source, attachments: [file('b')] };
    await bridge.handleEvent(edit(changed));
    const oldCopy = fluxerMsg({ id: 'fluxer-out-1', webhookId: 'fwh', authorIsBot: true });
    const newCopy = fluxerMsg({ id: 'fluxer-out-2', webhookId: 'fwh', authorIsBot: true });
    await bridge.handleEvent(remove(oldCopy));
    await bridge.handleMessage(newCopy);
    await bridge.handleEvent(edit(newCopy));
    await bridge.handleEvent(edit(changed));
    expect(fluxer.sent).toHaveLength(2);
    expect(fluxer.removed).toEqual(['fluxer-out-1']);
    expect(discord.sent).toEqual([]);
    expect(discord.removed).toEqual([]);
  });

  it('keeps the files of a Fluxer copy on a text edit without downloading them again', async () => {
    const fetchImpl = vi.fn(async () => new Response('png'));
    const { bridge, fluxer } = setup({ fetchImpl });
    const source = msg({ attachments: [file('a')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, content: 'changed' }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fluxer.edits[0]?.retain).toBeUndefined();
    expect(fluxer.edits[0]?.params.files).toEqual([]);
    expect(fluxer.removed).toEqual([]);
  });
});

describe('Fluxer replacement after an attachment was removed', () => {
  it('keeps the parts of a multipart copy in reading order', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'AAAAAAAAAABBBBBBBBBBCCCCC', attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    // Message IDs are chronological: part 1 has to be older than part 2 and 3.
    const order = store.parts(1, 'discord', source.id).map((part) => Number(part.id.split('-').at(-1)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('removes the bot reaction on the original when the reacted copy is replaced', async () => {
    const { bridge, discord } = setup();
    const source = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(reaction(fluxerMsg({ id: 'fluxer-out-1' }), 'add', { name: '👍' }, 'human'));
    expect(discord.reactions).toEqual([{ id: source.id, emoji: '👍', add: true }]);
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    // The person's reaction vanished with the old copy, so the mirrored one has no reason to stay.
    expect(discord.reactions.at(-1)).toEqual({ id: source.id, emoji: '👍', add: false });
  });

  it('puts mirrored reactions of the original onto the replacement copy', async () => {
    const { bridge, fluxer } = setup();
    const source = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(reaction(source, 'add', { name: '👍' }, 'human'));
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    expect(fluxer.reactions).toContainEqual({ id: 'fluxer-out-2', emoji: '👍', add: true });
  });
});

it('retries deleting the retired copy without sending another replacement', async () => {
  let now = 0;
  const { bridge, fluxer, store } = setup({}, true, () => now);
  const source = msg({ attachments: [file('a'), file('b')] });
  await bridge.handleMessage(source);
  await bridge.handleEvent(reaction(source, 'add', { name: '👍' }, 'human'));
  fluxer.onRemove = () => {
    throw new WebhookError(500);
  };
  const changed = edit({ ...source, attachments: [file('b')] });
  await bridge.handleEvent(changed);
  expect(store.counterpart('discord', source.id)).toBe('fluxer-out-2');
  expect(store.parts(1, 'discord', source.id, true).map((part) => part.id)).toEqual(['fluxer-out-1']);
  expect(fluxer.reactions).toContainEqual({ id: 'fluxer-out-2', emoji: '👍', add: true });
  fluxer.onRemove = undefined;
  now += 1000;
  await bridge.drainDeletions();
  await bridge.handleEvent(changed);
  expect(fluxer.sent).toHaveLength(2);
  expect(fluxer.removed).toEqual(['fluxer-out-1']);
  expect(store.parts(1, 'discord', source.id, true)).toEqual([]);
});

it.each(['discord', 'fluxer'] as const)(
  'leaves already uploaded files in place with attachments off on %s',
  async (platform) => {
    const { bridge, fluxer, discord, store } = setup();
    const source = (platform === 'discord' ? fluxerMsg : msg)({ attachments: [file('a'), file('b')] });
    const target = platform === 'discord' ? discord : fluxer;
    await bridge.handleMessage(source);
    store.updateSettings(1, { attachments: false });
    await bridge.handleEvent(edit({ ...source, content: 'new text' }));
    expect(target.sent).toHaveLength(1);
    expect(target.edits[0]?.params.content).toBe('new text');
    expect(target.edits[0]?.retain).toBeUndefined();
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    if (platform === 'discord') {
      expect(target.edits[1]?.retain).toEqual(['discord-out-1-file-1']);
    } else {
      expect(target.sent[1]?.files?.map((upload) => upload.name)).toEqual(['b.png']);
      expect(target.removed).toEqual(['fluxer-out-1']);
    }
  },
);

describe('replaced copies that were not cleaned up', () => {
  it('removes the old copy later without needing another edit of the same message', async () => {
    let now = 0;
    const { bridge, fluxer } = setup({}, true, () => now);
    const source = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    fluxer.onRemove = () => {
      throw new WebhookError(500);
    };
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    fluxer.onRemove = undefined;
    now += 1000;
    await bridge.drainDeletions();
    expect(fluxer.removed).toContain('fluxer-out-1');
  });

  it('removes the old copy even when a reaction cannot be moved to the new one', async () => {
    const { bridge, fluxer } = setup();
    const source = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(reaction(source, 'add', thumbs, 'human'));
    fluxer.messages.react = async () => {
      throw new WebhookError(403);
    };
    const changed = edit({ ...source, attachments: [file('b')] });
    await bridge.handleEvent(changed);
    await bridge.handleEvent(changed);
    expect(fluxer.removed).toContain('fluxer-out-1');
  });
});

describe('deferred replacement', () => {
  it('still applies the edit when a remaining file fails to download once', async () => {
    let fail = false;
    const { bridge, fluxer } = setup({
      fetchImpl: async () => new Response(fail ? null : 'png', { status: fail ? 503 : 200 }),
    });
    const source = msg({ content: 'before', attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    fail = true;
    await bridge.handleEvent(edit({ ...source, content: 'after', attachments: [file('b')] }));
    fail = false;
    await tick();
    const written = [...fluxer.sent.map((sent) => sent.content), ...fluxer.edits.map((item) => item.params.content)];
    expect(written.some((text) => text?.startsWith('after'))).toBe(true);
    expect(fluxer.sent.at(-1)?.content).toContain(file('b').url);
    expect(fluxer.removed).toContain('fluxer-out-1');
  });

  it('is not skipped just because another large transfer holds the memory budget', async () => {
    const mib = 1024 * 1024;
    const slow = gate();
    let hold = false;
    const { bridge, discord, fluxer } = setup({
      fetchImpl: async () => {
        if (hold) {
          hold = false;
          await slow.promise;
        }
        return new Response(new Uint8Array(8 * mib));
      },
    });
    fluxer.limits.maxUploadBytes = 25 * mib;
    const big = (id: string) => ({ ...file(id), size: 8 * mib });
    const source = msg({ attachments: [big('a'), big('b')] });
    await bridge.handleMessage(source);
    hold = true;
    const other = bridge.handleMessage(msg({ attachments: [big('c')] }));
    await tick();
    const latest = { ...source, attachments: [big('b')] };
    discord.sources.set(source.id, latest);
    const changing = bridge.handleEvent(edit(latest));
    slow.release();
    await Promise.all([other, changing]);
    expect(fluxer.removed).toContain('fluxer-out-1');
  });
});

describe('delete while a replacement is running', () => {
  it('leaves no copy, mapping or retired row behind', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(25), attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    const slow = gate();
    const execute = fluxer.webhooks.execute.bind(fluxer.webhooks);
    fluxer.webhooks.execute = async (...args) => {
      const sent = await execute(...args);
      await slow.promise;
      return sent;
    };
    const changing = bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    await tick();
    const deleting = bridge.handleEvent(remove(source));
    slow.release();
    await Promise.all([changing, deleting]);
    const sentIds = fluxer.sent.map((_, n) => 'fluxer-out-' + (n + 1));
    expect([...fluxer.removed].sort((a, b) => a.localeCompare(b))).toEqual(sentIds.sort((a, b) => a.localeCompare(b)));
    expect(store.parts(1, 'discord', source.id)).toEqual([]);
    expect(store.parts(1, 'discord', source.id, true)).toEqual([]);
  });

  it.each([1, 2])('keeps the old copy and no partial one when the replacement fails at part %i', async (failing) => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(25), attachments: [file('a'), file('b')] });
    await bridge.handleMessage(source);
    const execute = fluxer.webhooks.execute.bind(fluxer.webhooks);
    let count = 0;
    fluxer.webhooks.execute = async (...args) => {
      if (++count === failing) throw new WebhookError(500);
      return execute(...args);
    };
    await bridge.handleEvent(edit({ ...source, attachments: [file('b')] }));
    expect(fluxer.removed).toEqual(failing === 1 ? [] : ['fluxer-out-4']);
    expect(store.parts(1, 'discord', source.id).map((part) => part.id)).toEqual([
      'fluxer-out-1',
      'fluxer-out-2',
      'fluxer-out-3',
    ]);
    expect(store.parts(1, 'discord', source.id, true)).toEqual([]);
  });
});

it.each([400, 403, 404, 429, 503, undefined])(
  'moves the other reactions when one move fails with %s',
  async (status) => {
    let now = 0;
    const { bridge, fluxer, store } = setup({}, true, () => now);
    const original = msg({ attachments: [file('a'), file('b')] });
    await bridge.handleMessage(original);
    for (const name of ['1', '2', '3']) await bridge.handleEvent(reaction(original, 'add', { name }, 'human'));
    const react = fluxer.messages.react;
    let attempts = 0;
    const transient = status === 429 || status === 503 || status === undefined;
    fluxer.messages.react = async (channel, id, key, add) => {
      if (key === '1' && (++attempts === 1 || !transient)) {
        throw status ? new WebhookError(status) : new Error('network failure');
      }
      await react(channel, id, key, add);
    };
    fluxer.reactions.length = 0;
    await bridge.handleEvent(edit({ ...original, attachments: [file('b')] }));
    expect(fluxer.reactions.map(({ emoji }) => emoji)).toEqual(['2', '3']);
    expect(fluxer.removed).toEqual(['fluxer-out-1']);

    now += 1_000;
    await bridge.drainDeletions();
    expect(fluxer.reactions.map(({ emoji }) => emoji)).toEqual(transient ? ['2', '3', '1'] : ['2', '3']);
    expect(attempts).toBe(transient ? 2 : 1);
    expect(store.mirroredReactions('discord', original.id).every((item) => item.targetId === 'fluxer-out-2')).toBe(
      true,
    );
    expect(store.parts(1, 'discord', original.id, true)).toEqual([]);
  },
);
