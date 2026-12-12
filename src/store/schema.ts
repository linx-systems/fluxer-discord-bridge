import type { DatabaseSync } from 'node:sqlite';

export function createSchema(db: DatabaseSync): void {
  db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_channel TEXT NOT NULL UNIQUE, discord_guild TEXT, discord_wh_id TEXT NOT NULL, discord_wh_token TEXT NOT NULL,
        fluxer_channel TEXT NOT NULL UNIQUE, fluxer_guild TEXT, fluxer_wh_id TEXT NOT NULL, fluxer_wh_token TEXT NOT NULL,
        settings TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing (
        hash TEXT PRIMARY KEY, platform TEXT NOT NULL, channel_id TEXT NOT NULL, guild_id TEXT, user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_pairings (
        id TEXT PRIMARY KEY, origin_platform TEXT NOT NULL,
        discord_channel TEXT NOT NULL UNIQUE, fluxer_channel TEXT NOT NULL UNIQUE,
        target TEXT NOT NULL, expires_at INTEGER NOT NULL, confirming INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS own_webhooks (platform TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (platform, id));
      CREATE TABLE IF NOT EXISTS msgmap (
        link_id INTEGER NOT NULL, discord_id TEXT NOT NULL, fluxer_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (discord_id, fluxer_id)
      );
      CREATE INDEX IF NOT EXISTS msgmap_fluxer ON msgmap (fluxer_id);
    `);
}

export function migrateSchema(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(msgmap)').all();
  for (const [name, definition] of Object.entries({
    origin: 'TEXT',
    part: 'INTEGER NOT NULL DEFAULT 0',
    source_hash: 'TEXT',
    rendered_hash: 'TEXT',
    webhook_id: 'TEXT',
    dirty: 'INTEGER NOT NULL DEFAULT 0',
    quoted: 'INTEGER',
    retired: 'INTEGER NOT NULL DEFAULT 0',
    uploads: "TEXT NOT NULL DEFAULT '[]'",
  })) {
    if (!columns.some((column) => column.name === name))
      db.exec('ALTER TABLE msgmap ADD COLUMN ' + name + ' ' + definition);
  }
  db.exec(`
        CREATE INDEX IF NOT EXISTS msgmap_link_discord ON msgmap (link_id, discord_id);
        CREATE INDEX IF NOT EXISTS msgmap_link_fluxer ON msgmap (link_id, fluxer_id);
        DROP INDEX IF EXISTS msgmap_link;
      `);
  db.exec(`CREATE TABLE IF NOT EXISTS mirrored_reactions (
        link_id INTEGER NOT NULL, platform TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
        source_emoji TEXT NOT NULL, target_emoji TEXT NOT NULL,
        PRIMARY KEY (platform, source_id, source_emoji)
      )`);
  db.exec(`CREATE TABLE IF NOT EXISTS pending_deletions (
        link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
        platform TEXT NOT NULL, copy_id TEXT NOT NULL, source_id TEXT NOT NULL,
        webhook_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (link_id, platform, copy_id)
      );
      CREATE INDEX IF NOT EXISTS pending_deletions_due ON pending_deletions (next_attempt);
      CREATE INDEX IF NOT EXISTS pending_deletions_source ON pending_deletions (link_id, platform, source_id);
      CREATE INDEX IF NOT EXISTS mirrored_reactions_target ON mirrored_reactions (platform, target_id, target_emoji)`);
  db.exec(`CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
        source_platform TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('create', 'edit')),
        created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL, last_status INTEGER,
        revision INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0, delete_copy INTEGER,
        poison_failures INTEGER NOT NULL DEFAULT 0,
        marker TEXT, layout TEXT,
        UNIQUE (link_id, source_platform, source_id)
      )`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS outbox_direction_marker
        ON outbox (link_id, source_platform) WHERE marker IS NOT NULL;
        CREATE TABLE IF NOT EXISTS outbox_tombstones (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          target_platform TEXT NOT NULL, content_hash TEXT NOT NULL, attachments INTEGER NOT NULL,
          sent_at INTEGER NOT NULL, abandoned_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS outbox_tombstones_match
          ON outbox_tombstones (link_id, target_platform, content_hash, attachments)`);
  db.exec(`
        CREATE TABLE IF NOT EXISTS pin_cursors (
          link_id INTEGER PRIMARY KEY REFERENCES links(id) ON DELETE CASCADE, since INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mirrored_pins (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          discord_id TEXT NOT NULL, fluxer_id TEXT NOT NULL, PRIMARY KEY (link_id, discord_id, fluxer_id)
        );
        CREATE TABLE IF NOT EXISTS channel_topics (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          platform TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (link_id, platform)
        );
      `);
  const outboxColumns = db.prepare('PRAGMA table_info(outbox)').all();
  if (!outboxColumns.some(({ name }) => name === 'replay')) db.exec('ALTER TABLE outbox ADD COLUMN replay TEXT');
  db.exec(`
        CREATE TABLE IF NOT EXISTS catchup_cursors (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          platform TEXT NOT NULL, channel_id TEXT NOT NULL, last_id TEXT NOT NULL,
          PRIMARY KEY (link_id, platform, channel_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS seen_sources (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          platform TEXT NOT NULL, message_id TEXT NOT NULL, replay TEXT,
          PRIMARY KEY (link_id, platform, message_id)
        ) WITHOUT ROWID;
      `);
  const linkColumns = db.prepare('PRAGMA table_info(links)').all();
  if (!linkColumns.some(({ name }) => name === 'parent_id')) {
    db.exec('ALTER TABLE links ADD COLUMN parent_id INTEGER REFERENCES links(id) ON DELETE CASCADE');
  }
  if (!linkColumns.some(({ name }) => name === 'forum_started')) {
    db.exec('ALTER TABLE links ADD COLUMN forum_started INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`
        CREATE INDEX IF NOT EXISTS links_parent ON links(parent_id);
        CREATE TABLE IF NOT EXISTS thread_creations (
          link_id INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
          platform TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (link_id, platform, source_id)
        );
      `);
  const creationColumns = db.prepare('PRAGMA table_info(thread_creations)').all();
  if (!creationColumns.some(({ name }) => name === 'attempt')) {
    db.exec('ALTER TABLE thread_creations ADD COLUMN attempt TEXT');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS retired_threads (
        platform TEXT NOT NULL, channel_id TEXT NOT NULL, PRIMARY KEY (platform, channel_id)
      )`);
  const pairingColumns = db.prepare('PRAGMA table_info(pairing)').all();
  if (!pairingColumns.some(({ name }) => name === 'notice_channel')) {
    db.exec('ALTER TABLE pairing ADD COLUMN notice_channel TEXT');
  }
}
