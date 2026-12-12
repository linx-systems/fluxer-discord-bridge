import { expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { bulkDelete, edit, gate, reaction, remove, tick } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

const thumbs = { name: '👍' };

it('lets edits and reactions proceed while a bulk deletion is waiting on the API', async () => {
  const { bridge, fluxer, store } = setup();
  const sources = Array.from({ length: 70 }, () => msg());
  for (const source of sources) await bridge.handleMessage(source);
  const survivor = msg();
  await bridge.handleMessage(survivor);
  const slow = gate();
  const removeCopy = fluxer.webhooks.remove.bind(fluxer.webhooks);
  let attempts = 0;
  fluxer.webhooks.remove = async (...args) => {
    attempts++;
    await slow.promise;
    await removeCopy(...args);
  };
  const deleting = bulkDelete(
    bridge,
    'discord',
    'D1',
    sources.map((source) => source.id),
  );
  try {
    await bridge.handleEvent(edit({ ...survivor, content: 'edited during purge' }));
    await bridge.handleEvent(reaction(survivor, 'add', thumbs, 'human'));
    expect(fluxer.edits).toHaveLength(1);
    expect(fluxer.reactions).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(store.dueDeletions(70)).toHaveLength(70);
  } finally {
    slow.release();
    await deleting;
  }
  expect(attempts).toBeLessThan(70);
  await bridge.drainDeletions();
  expect(fluxer.removed).toHaveLength(70);
});

it('retains the mapping through repeated 503s and caps the retry interval at one hour', async () => {
  let now = 0;
  const { bridge, fluxer, store } = setup({}, true, () => now);
  const source = msg();
  await bridge.handleMessage(source);
  fluxer.onRemove = () => {
    throw new WebhookError(503);
  };
  await bridge.handleEvent(remove(source));

  for (let attempt = 0; attempt < 14; attempt++) {
    now += Math.min(3600_000, 1000 * 2 ** attempt) - 1;
    expect(store.dueDeletions(1)).toEqual([]);
    now++;
    expect(store.dueDeletions(1)[0]?.attempts).toBe(attempt + 1);
    expect(store.parts(1, 'discord', source.id, true)).toHaveLength(1);
    await bridge.drainDeletions();
  }
  fluxer.onRemove = undefined;
  now += 3600_000;
  await bridge.drainDeletions();
  expect(fluxer.removed).toEqual(['fluxer-out-1']);
  expect(store.parts(1, 'discord', source.id, true)).toEqual([]);
});

it('retries a forbidden deletion after six hours and removes it when permission returns', async () => {
  let now = 0;
  const { bridge, fluxer, store } = setup({}, true, () => now);
  const source = msg();
  await bridge.handleMessage(source);
  fluxer.onRemove = () => {
    throw new WebhookError(403);
  };
  await bridge.handleEvent(remove(source));
  expect(store.parts(1, 'discord', source.id, true)).toHaveLength(1);

  fluxer.onRemove = undefined;
  now += 6 * 3600_000 - 1;
  await bridge.drainDeletions();
  expect(fluxer.removed).toEqual([]);
  now++;
  expect(store.dueDeletions(1)[0]?.attempts).toBe(1);
  await bridge.drainDeletions();
  expect(fluxer.removed).toEqual(['fluxer-out-1']);
  expect(store.parts(1, 'discord', source.id, true)).toEqual([]);
});

it('drains Discord deletions while a Fluxer deletion is in flight', async () => {
  const { bridge, discord, fluxer } = setup();
  const discordSource = msg();
  const fluxerSource = fluxerMsg();
  await bridge.handleMessage(discordSource);
  await bridge.handleMessage(fluxerSource);
  const slow = gate();
  fluxer.webhooks.remove = () => slow.promise;
  const fluxerDeletion = bridge.handleEvent(remove(discordSource));
  const discordDeletion = bridge.handleEvent(remove(fluxerSource));
  try {
    await tick();
    expect(discord.removed).toEqual(['discord-out-1']);
  } finally {
    slow.release();
    await Promise.all([fluxerDeletion, discordDeletion]);
  }
});

it.each([503, 403])('deletes the copy even when reaction cleanup returns %i', async (status) => {
  let now = 0;
  const { bridge, store, discord, fluxer } = setup({}, true, () => now);
  const source = msg();
  await bridge.handleMessage(source);
  const copy = fluxerMsg({ id: 'fluxer-out-1' });
  await bridge.handleEvent(reaction(copy, 'add', thumbs, 'human'));
  const react = discord.messages.react;
  discord.messages.react = async () => {
    throw new WebhookError(status);
  };
  await bridge.handleEvent(remove(source));

  expect(fluxer.removed).toEqual([copy.id]);
  expect(store.parts(1, 'discord', source.id, true)).toHaveLength(status === 503 ? 1 : 0);
  discord.messages.react = react;
  now += 1000;
  await bridge.drainDeletions();
  expect(store.parts(1, 'discord', source.id, true)).toHaveLength(0);
  expect(discord.reactions.some((r) => !r.add)).toBe(status === 503);
});
