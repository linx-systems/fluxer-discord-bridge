import { describe, expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { DEFAULT_MEDIA, dispatchMessageEvent } from '../../src/platforms/normalize.js';
import type { MessageEvent } from '../../src/types.js';
import { edit, remove } from '../helpers/events.js';
import { fluxerMsg, msg, setup } from '../helpers/fakes.js';

it('edits, grows, shrinks and bulk-deletes mapped multipart messages', async () => {
  const { bridge, fluxer, store } = setup();
  fluxer.limits.maxContent = 20;
  const source = msg({ content: 'a'.repeat(43) });
  await bridge.handleMessage(source);
  expect(store.parts(1, 'discord', source.id).map((part) => part.id)).toEqual([
    'fluxer-out-1',
    'fluxer-out-2',
    'fluxer-out-3',
  ]);
  await bridge.handleEvent(edit({ ...source, content: 'b'.repeat(64) }));
  expect(fluxer.edits.map((part) => part.id)).toEqual(['fluxer-out-1', 'fluxer-out-2', 'fluxer-out-3']);
  expect(fluxer.sent).toHaveLength(4);
  await bridge.handleEvent(edit({ ...source, content: 'small' }));
  expect(fluxer.removed).toEqual(['fluxer-out-2', 'fluxer-out-3', 'fluxer-out-4']);
  const other = msg({ content: 'c'.repeat(25) });
  await bridge.handleMessage(other);
  const events: MessageEvent[] = [];
  dispatchMessageEvent(
    'discord',
    'MESSAGE_DELETE_BULK',
    { ids: [source.id, other.id], channel_id: 'D1' },
    DEFAULT_MEDIA,
    (event) => events.push(event),
  );
  await Promise.all(events.map((event) => bridge.handleEvent(event)));
  expect(fluxer.removed.slice(3).sort((a, b) => a.localeCompare(b))).toEqual([
    'fluxer-out-1',
    'fluxer-out-5',
    'fluxer-out-6',
  ]);
  expect(store.allLinks()).toHaveLength(1);
});

it('ignores previews, duplicate edits, edits and deletes of copies, and paused events', async () => {
  const { bridge, discord, fluxer, store } = setup();
  const source = msg();
  await bridge.handleMessage(source);
  await bridge.handleEvent({ kind: 'edit', message: { ...source, editedTimestamp: null, embeds: [{ type: 'link' }] } });
  await bridge.handleEvent(edit(source));
  const copy = fluxerMsg({ id: 'fluxer-out-1', content: 'copy' });
  await bridge.handleEvent(edit(copy));
  await bridge.handleEvent(remove(copy));
  expect(discord.edits).toHaveLength(0);
  expect(discord.removed).toHaveLength(0);
  store.updateSettings(1, { enabled: false });
  await bridge.handleEvent(edit({ ...source, content: 'changed' }));
  await bridge.handleEvent(remove(source));
  expect(fluxer.edits).toHaveLength(0);
  expect(fluxer.removed).toHaveLength(0);
});

it('skips missing copies on edit and deletes with the bot after webhook rotation', async () => {
  const { bridge, fluxer, store } = setup();
  const source = msg();
  await bridge.handleMessage(source);
  fluxer.onEdit = () => {
    throw new WebhookError(404, 'UNKNOWN_MESSAGE');
  };
  await bridge.handleEvent(edit({ ...source, content: 'changed' }));
  expect(fluxer.sent).toHaveLength(1);
  store.replaceWebhook(1, 'fluxer', { id: 'replacement', token: 'test' });
  await bridge.handleEvent(edit({ ...source, content: 'changed again' }));
  await bridge.handleEvent(remove(source));
  expect(fluxer.edits).toHaveLength(0);
  expect(fluxer.botRemoved).toEqual(['fluxer-out-1']);
});

describe('updates that must not change the copy', () => {
  it('ignores preview updates without edited_timestamp, even with an unfurl of type rich', async () => {
    const { bridge, fluxer } = setup();
    const source = msg({ content: 'https://x.com/example/status/1' });
    await bridge.handleMessage(source);
    for (const type of ['link', 'article', 'video', 'rich']) {
      await bridge.handleEvent({
        kind: 'edit',
        message: { ...source, editedTimestamp: null, embeds: [{ type, title: 't' }] },
      });
    }
    expect(fluxer.edits).toEqual([]);
    expect(fluxer.sent).toHaveLength(1);
  });

  it('does not patch again for a pin or preview update after a real edit', async () => {
    const { bridge, fluxer } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    const changed = { ...source, content: 'changed' };
    await bridge.handleEvent(edit(changed));
    await bridge.handleEvent(edit({ ...changed, embeds: [{ type: 'link', url: 'https://example.com' }] }));
    expect(fluxer.edits).toHaveLength(1);
  });
});

describe('partly removed multipart copy', () => {
  it('still updates the remaining parts when one copy was deleted on the target', async () => {
    const { bridge, fluxer } = setup();
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(25) });
    await bridge.handleMessage(source);
    let calls = 0;
    fluxer.onEdit = () => {
      if (++calls === 1) throw new WebhookError(404, 'UNKNOWN_MESSAGE');
    };
    await bridge.handleEvent(edit({ ...source, content: 'b'.repeat(25) }));
    expect(fluxer.edits.map((item) => item.id)).toEqual(['fluxer-out-2', 'fluxer-out-3']);
  });
});

it('reapplies the original text after a partially failed multipart edit', async () => {
  const { bridge, discord, fluxer, store } = setup();
  fluxer.limits.maxContent = 10;
  const source = msg({ content: 'a'.repeat(25) });
  await bridge.handleMessage(source);
  let patches = 0;
  fluxer.onEdit = () => {
    if (++patches === 2) throw new WebhookError(500);
  };
  await bridge.handleEvent(edit({ ...source, content: 'b'.repeat(25) }));
  expect(store.parts(1, 'discord', source.id).every((part) => part.dirty)).toBe(true);
  discord.sources.set(source.id, source);
  await bridge.handleEvent(edit(source));
  expect(fluxer.edits.slice(1).map(({ params }) => params.content)).toEqual(['a'.repeat(10), 'a'.repeat(10), 'aaaaa']);
  expect(store.parts(1, 'discord', source.id).some((part) => part.dirty)).toBe(false);
});
