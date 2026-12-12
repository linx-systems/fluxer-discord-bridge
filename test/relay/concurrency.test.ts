import { describe, expect, it, vi } from 'vitest';
import { bulkDelete, edit, file, gate, reaction, remove, tick } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

const gif = 'https://cdn.discordapp.com/attachments/1/2/example.gif';
const signed = gif + '?ex=1&is=2&hm=3';

it('sends the latest revision and cancels unsent work on deletion', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { bridge, fluxer } = setup({
    fetchImpl: async () => {
      await gate;
      return new Response('png');
    },
  });
  const queued = msg({ attachments: [file('a')] });
  const cancelled = msg({ attachments: [file('b')] });
  const sending = bridge.handleMessage(queued);
  const editing = bridge.handleEvent(edit({ ...queued, content: 'updated' }));
  const second = bridge.handleMessage(cancelled);
  const deleting = bridge.handleEvent(remove(cancelled));
  release();
  await Promise.all([sending, editing, second, deleting]);
  expect(fluxer.sent).toHaveLength(1);
  expect(fluxer.sent[0]?.content).toBe('updated');
  expect(fluxer.edits).toEqual([]);
});

describe('ordering races', () => {
  it('stops after the part in flight when the original is deleted mid-send, then removes that part', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const slow = gate();
    const execute = fluxer.webhooks.execute.bind(fluxer.webhooks);
    fluxer.webhooks.execute = async (...args) => {
      const sent = await execute(...args);
      await slow.promise;
      return sent;
    };
    const source = msg({ content: 'a'.repeat(30) });
    const sending = bridge.handleMessage(source);
    await tick();
    const deleting = bridge.handleEvent(remove(source));
    slow.release();
    await Promise.all([sending, deleting]);
    expect(fluxer.sent).toHaveLength(1);
    expect(fluxer.removed).toEqual(['fluxer-out-1']);
    expect(store.parts(1, 'discord', source.id)).toEqual([]);
  });

  it('sends nothing when the original is deleted while a GIF URL is still being renewed', async () => {
    const { bridge, discord, fluxer } = setup();
    const slow = gate();
    discord.refreshMedia = async () => {
      await slow.promise;
      return [signed];
    };
    const source = msg({ content: gif });
    const sending = bridge.handleMessage(source);
    const deleting = bridge.handleEvent(remove(source));
    slow.release();
    await Promise.all([sending, deleting]);
    expect(fluxer.sent).toEqual([]);
    expect(fluxer.removed).toEqual([]);
  });

  it('finishes an in-flight edit and applies only the latest pending edit', async () => {
    const { bridge, fluxer } = setup();
    const source = msg({ content: 'v1' });
    await bridge.handleMessage(source);
    const slow = gate();
    const log: string[] = [];
    fluxer.webhooks.edit = async (_hook, id, params) => {
      log.push('start ' + params.content);
      if (params.content === 'v2') await slow.promise;
      log.push('end ' + params.content);
      return { id, channelId: 'x' };
    };
    const first = bridge.handleEvent(edit({ ...source, content: 'v2' }));
    await tick();
    const second = bridge.handleEvent(edit({ ...source, content: 'discarded' }));
    const third = bridge.handleEvent(edit({ ...source, content: 'v3' }));
    expect(log).toEqual(['start v2']);
    slow.release();
    await Promise.all([first, second, third]);
    expect(log).toEqual(['start v2', 'end v2', 'start v3', 'end v3']);
  });

  it('ends without a copy when a growing edit is overtaken by the deletion', async () => {
    const { bridge, fluxer, store } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'short' });
    await bridge.handleMessage(source);
    const grow = bridge.handleEvent(edit({ ...source, content: 'a'.repeat(25) }));
    const gone = bridge.handleEvent(remove(source));
    await Promise.all([grow, gone]);
    expect(fluxer.sent).toHaveLength(1);
    expect(fluxer.removed).toEqual(['fluxer-out-1']);
    expect(store.parts(1, 'discord', source.id)).toEqual([]);
  });

  it('copes with a bulk delete that fits into the queue and includes unknown IDs', async () => {
    const { bridge, fluxer, state } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    await bulkDelete(bridge, 'discord', 'D1', ['unknown-1', source.id, 'unknown-2']);
    expect(fluxer.removed).toEqual(['fluxer-out-1']);
    expect(state.logs).toEqual([]);
  });
});

describe('independent create and mutation admission', () => {
  it('mirrors every deletion of a bulk delete (moderation purge)', async () => {
    const { bridge, fluxer } = setup();
    const sources = Array.from({ length: 40 }, () => msg());
    for (const source of sources) await bridge.handleMessage(source);
    await bulkDelete(
      bridge,
      'discord',
      'D1',
      sources.map((source) => source.id),
    );
    expect(fluxer.removed).toHaveLength(40);
  });

  it('does not drop a new message while reactions on one message are still queued', async () => {
    const { bridge, fluxer } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    const slow = gate();
    fluxer.messages.react = async () => slow.promise;
    const pending = Array.from({ length: 32 }, (_, i) =>
      bridge.handleEvent(reaction(source, 'add', { name: '👍' }, 'human-' + i)),
    );
    const next = bridge.handleMessage(msg({ content: 'new message' }));
    slow.release();
    await Promise.all([...pending, next]);
    expect(fluxer.sent.map((sent) => sent.content)).toContain('new message');
  });

  it('does not let link preview updates halve the room for new messages', async () => {
    const slow = gate();
    const { bridge, discord, fluxer } = setup({
      fetchImpl: async () => {
        await slow.promise;
        return new Response('x');
      },
    });
    const pending: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      const source = msg({ content: 'https://example.com/' + i, attachments: [file('f' + i)] });
      discord.sources.set(source.id, source);
      pending.push(bridge.handleMessage(source));
      pending.push(
        bridge.handleEvent({ kind: 'edit', message: { ...source, editedTimestamp: null, embeds: [{ type: 'link' }] } }),
      );
    }
    await tick();
    slow.release();
    await Promise.all(pending);
    expect(fluxer.sent).toHaveLength(20);
  });
});

describe('change budget', () => {
  it('does not drop an edit in the other direction because of queued reactions', async () => {
    const { bridge, discord, fluxer } = setup();
    const noisy = msg();
    const other = fluxerMsg();
    await bridge.handleMessage(noisy);
    await bridge.handleMessage(other);
    const slow = gate();
    fluxer.messages.react = async () => {
      await slow.promise;
    };
    const reactions = Array.from({ length: 256 }, (_, n) =>
      bridge.handleEvent(reaction(noisy, 'add', { name: 'e' + n }, 'u')),
    );
    const changed = bridge.handleEvent(edit({ ...other, content: 'corrected' }));
    slow.release();
    await Promise.all([...reactions, changed]);
    expect(discord.edits).toHaveLength(1);
  });
});

describe('relay resource and error handling', () => {
  it('persists a burst before downloading and reports the direction limit', async () => {
    const blocked = gate();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      await blocked.promise;
      return new Response(new Uint8Array(1));
    });
    const { bridge, discord, fluxer, state, store } = setup({ fetchImpl });
    const attachments = [file('a')];
    const sources = Array.from({ length: 1001 }, (_, index) => msg({ content: 'message ' + index, attachments }));
    for (const source of sources) discord.sources.set(source.id, source);
    const pending = sources.map((source) => bridge.handleMessage(source));
    try {
      await tick();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(state.logs).toEqual([`outbox dropped discord msg=${sources[1000]!.id} attempts=0 (direction limit)`]);
    } finally {
      blocked.release();
      await Promise.all(pending);
    }
    expect(fluxer.sent.map((send) => send.content)).toEqual(sources.slice(0, 1000).map((source) => source.content));
    expect(store.outboxDirections()).toEqual([]);
    store.close();
  });

  it('does not send after unlink during attachment download', async () => {
    const { bridge, fluxer, store } = setup({
      fetchImpl: async () => {
        store.deleteLink(1);
        return new Response(new Uint8Array(1));
      },
    });
    await bridge.handleMessage(
      msg({ attachments: [{ filename: 'file.bin', size: 1, url: 'https://cdn.discordapp.com/file.bin' }] }),
    );
    expect(fluxer.sent).toEqual([]);
  });
});
