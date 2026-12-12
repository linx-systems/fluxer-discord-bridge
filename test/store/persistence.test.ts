import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { WebhookError } from '../../src/errors.js';
import { Bridge } from '../../src/relay/bridge.js';
import { Store } from '../../src/store/store.js';
import { edit, file, reaction, remove } from '../helpers/events.js';
import { FakeAdapter, fluxerMsg, msg, setup } from '../helpers/fakes.js';

it('migrates a Phase 2 sqlite file in place, retaining settings, webhook IDs and legacy counterpart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-phase3-'));
  const path = join(directory, 'bridge.sqlite');
  try {
    const db = new DatabaseSync(path);
    db.exec(
      'CREATE TABLE links (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_channel TEXT NOT NULL UNIQUE, discord_guild TEXT, discord_wh_id TEXT NOT NULL, discord_wh_token TEXT NOT NULL,' +
        ' fluxer_channel TEXT NOT NULL UNIQUE, fluxer_guild TEXT, fluxer_wh_id TEXT NOT NULL, fluxer_wh_token TEXT NOT NULL, settings TEXT NOT NULL, created_at INTEGER NOT NULL);' +
        'CREATE TABLE msgmap (link_id INTEGER NOT NULL, discord_id TEXT NOT NULL, fluxer_id TEXT NOT NULL, created_at INTEGER NOT NULL, origin TEXT, PRIMARY KEY (discord_id, fluxer_id));' +
        'CREATE TABLE own_webhooks (platform TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (platform, id));' +
        "INSERT INTO links VALUES (1, 'D1', 'DG', 'dwh', 'test', 'F1', 'FG', 'fwh', 'test', '{\"enabled\":true,\"attachments\":false,\"replies\":false,\"tag\":true}', 1);" +
        "INSERT INTO msgmap VALUES (1, 'old-original', 'old-copy', 1, 'discord');" +
        "INSERT INTO own_webhooks VALUES ('fluxer', 'fwh');",
    );
    db.close();
    for (let opening = 0; opening < 2; opening++) {
      const store = new Store(path);
      try {
        expect(store.linkById(1)?.settings).toEqual({
          enabled: true,
          voice: false,
          attachments: false,
          replies: false,
          tag: true,
          edits: true,
          deletes: true,
          embeds: true,
          reactions: true,
          bots: false,
          pins: true,
          typing: true,
          topic: false,
          threads: true,
          catchup: true,
        });
        expect(store.linkById(1)?.sides.fluxer.webhook.id).toBe('fwh');
        expect(store.isOwnWebhook('fluxer', 'fwh')).toBe(true);
        expect(store.parts(1, 'discord', 'old-original')).toEqual([
          { id: 'old-copy', part: 0, hash: undefined, webhookId: undefined, uploads: [] },
        ]);
      } finally {
        store.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('restart', () => {
  it('retries a failed original deletion after reopening the database', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bridge-delete-'));
    const path = join(directory, 'bridge.sqlite');
    const now = 0;
    const { discord, fluxer } = setup();
    const start = () => {
      const store = new Store(path, () => now);
      const bridge = new Bridge(
        store,
        { discord, fluxer },
        {
          bridgeOtherBots: false,
          allowedAttachmentHosts: [],
          commandPrefix: '!bridge',
          textCommandPlatforms: ['fluxer'],
          isAdmin: async () => true,
        },
      );
      return { store, bridge };
    };
    let app = start();
    try {
      app.store.createLink({
        discord: { channelId: 'D1', webhook: { id: 'dwh', token: 't' } },
        fluxer: { channelId: 'F1', webhook: { id: 'fwh', token: 't' } },
      });
      const source = msg();
      await app.bridge.handleMessage(source);
      fluxer.onRemove = () => {
        throw new WebhookError(503);
      };
      await app.bridge.handleEvent(remove(source));
      expect(app.store.dueDeletions(1)).toEqual([]);
      app.store.prune(-1);
      expect(app.store.parts(1, 'discord', source.id, true)).toHaveLength(1);
      app.store.close();

      app = start();
      fluxer.onRemove = undefined;
      expect(app.store.dueDeletions(1)[0]?.attempts).toBe(1);
      await app.bridge.drainDeletions();
      expect(fluxer.removed).toEqual(['fluxer-out-1']);
      expect(app.store.dueDeletions(1)).toEqual([]);
      expect(app.store.parts(1, 'discord', source.id, true)).toEqual([]);
    } finally {
      app.store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('edits, unreacts and deletes with the mapping from before the restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bridge-qa-'));
    const path = join(directory, 'bridge.sqlite');
    const start = () => {
      const store = new Store(path);
      const discord = new FakeAdapter('discord', false);
      const fluxer = new FakeAdapter('fluxer', true);
      const bridge = new Bridge(
        store,
        { discord, fluxer },
        {
          bridgeOtherBots: false,
          allowedAttachmentHosts: ['cdn.discordapp.com'],
          commandPrefix: '!bridge',
          textCommandPlatforms: ['fluxer'],
          isAdmin: async () => true,
          fetchImpl: async () => new Response('png'),
        },
      );
      return { store, discord, fluxer, bridge };
    };
    try {
      const before = start();
      before.store.createLink({
        discord: { channelId: 'D1', webhook: { id: 'dwh', token: 't' } },
        fluxer: { channelId: 'F1', webhook: { id: 'fwh', token: 't' } },
      });
      before.fluxer.limits.maxContent = 10;
      const source = msg({ content: 'a'.repeat(15), attachments: [file('a')] });
      await before.bridge.handleMessage(source);
      await before.bridge.handleEvent(reaction(source, 'add', { name: '👍' }, 'u'));
      before.store.close();

      const after = start();
      after.fluxer.limits.maxContent = 10;
      await after.bridge.handleEvent(edit(source));
      expect(after.fluxer.edits).toEqual([]);
      await after.bridge.handleEvent(edit({ ...source, content: 'b'.repeat(15) }));
      expect(after.fluxer.edits.map((item) => item.id)).toEqual(['fluxer-out-1', 'fluxer-out-2']);
      await after.bridge.handleEvent(reaction(source, 'remove', { name: '👍' }, 'u'));
      expect(after.fluxer.reactions).toEqual([{ id: 'fluxer-out-1', emoji: '👍', add: false }]);
      await after.bridge.handleEvent(remove(source));
      expect(after.fluxer.removed).toEqual(['fluxer-out-1', 'fluxer-out-2']);
      after.store.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('legacy rows from main', () => {
  it('ignores updates without edited_timestamp, patches part 1 only and deletes it', async () => {
    const { bridge, fluxer, store } = setup();
    store.recordMessage(1, 'discord', 'old', 'old-copy');
    const source = msg({ id: 'old', content: 'a'.repeat(30) });
    fluxer.limits.maxContent = 10;
    await bridge.handleEvent({ kind: 'edit', message: source });
    expect(fluxer.edits).toEqual([]);
    await bridge.handleEvent(edit(source));
    expect(fluxer.edits.map((item) => item.id)).toEqual(['old-copy']);
    expect(fluxer.sent).toEqual([]);
    await bridge.handleEvent(remove(source));
    expect(fluxer.removed).toEqual(['old-copy']);
  });

  it('does not delete an image copy when the caption of the original is removed', async () => {
    const { bridge, fluxer, store } = setup();
    store.recordMessage(1, 'discord', 'old', 'old-copy');
    fluxer.currentContent.set('old-copy', 'caption');
    await bridge.handleEvent(edit(msg({ id: 'old', content: '', attachments: [file('a')] })));
    expect(fluxer.removed).toEqual([]);
  });

  it('does not delete an image-only copy when one of two images is removed', async () => {
    const { bridge, discord, store } = setup();
    store.recordMessage(1, 'fluxer', 'old', 'old-copy');
    await bridge.handleEvent(edit(fluxerMsg({ id: 'old', content: '', attachments: [file('b')] })));
    expect(discord.removed).toEqual([]);
  });

  it('does not append file links to a copy that already carries the files', async () => {
    const { bridge, fluxer, store } = setup();
    // main stored only link, ids and origin.
    store.recordMessage(1, 'discord', 'old', 'old-copy');
    await bridge.handleEvent(edit(msg({ id: 'old', content: 'typo fixed', attachments: [file('a')] })));
    expect(fluxer.edits[0]?.params.content).toBe('typo fixed');
  });
});

it('keeps the existing link lines from a main-era webhook copy', async () => {
  const { bridge, fluxer, store } = setup();
  store.recordMessage(1, 'discord', 'old', 'old-copy');
  const linkLine = '📎 legacy.png: https://cdn.discordapp.com/legacy.png';
  fluxer.currentContent.set('old-copy', 'old text\n' + linkLine);
  await bridge.handleEvent(
    edit(msg({ id: 'old', content: 'new text', stickers: [{ id: '1', name: 'wave', format: 1 }] })),
  );
  expect(fluxer.edits[0]?.params.content).toBe('new text\n' + linkLine);
  fluxer.limits.maxContent = 100;
  await bridge.handleEvent(edit(msg({ id: 'old', content: 'a'.repeat(150) })));
  expect(fluxer.edits[1]?.params.content).toHaveLength(100);
  expect(fluxer.edits[1]?.params.content?.endsWith('\n' + linkLine)).toBe(true);
});
