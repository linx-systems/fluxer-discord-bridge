import type { Link, LinkSettings, PlatformName, WebhookRef } from '../types.js';
import { DEFAULT_SETTINGS, otherPlatform } from '../types.js';
import { MessageStore } from './messages.js';
import type { LinkSideInput, ThreadAttempt } from './types.js';

export abstract class LinkStore extends MessageStore {
  private readonly catchupVersions = new Map<number, number>();

  private rowToLink(r: Record<string, unknown>): Link {
    if (r.parent_id != null) {
      const parentId = Number(r.parent_id);
      const parent = this.linkById(parentId);
      if (!parent || parent.parentId !== undefined) throw new Error('invalid thread parent');
      const discord = String(r.discord_channel);
      const fluxer = String(r.fluxer_channel);
      const pendingForum = discord.startsWith('pending:')
        ? 'discord'
        : fluxer.startsWith('pending:')
          ? 'fluxer'
          : undefined;
      const pendingThread = discord.startsWith('thread:')
        ? 'discord'
        : fluxer.startsWith('thread:')
          ? 'fluxer'
          : undefined;
      const side = (platform: PlatformName, channelId: string) => ({
        ...parent.sides[platform],
        channelId,
        webhook: {
          ...parent.sides[platform].webhook,
          threadId: pendingForum === platform || pendingThread === platform ? undefined : channelId,
        },
      });
      return {
        id: Number(r.id),
        parentId,
        pendingForum,
        pendingThread,
        forumStarted: r.forum_started === 1,
        settings: {
          ...parent.settings,
          enabled: parent.settings.enabled && parent.settings.threads,
          voice: false,
          topic: false,
        },
        sides: { discord: side('discord', discord), fluxer: side('fluxer', fluxer) },
      };
    }
    const s = (k: string) => (r[k] == null ? undefined : String(r[k]));
    const side = (p: PlatformName) => ({
      channelId: String(r[`${p}_channel`]),
      guildId: s(`${p}_guild`),
      webhook: { id: String(r[`${p}_wh_id`]), token: String(r[`${p}_wh_token`]) },
    });
    const settings = { ...DEFAULT_SETTINGS, ...(JSON.parse(String(r.settings)) as Partial<LinkSettings>) };
    settings.voice =
      settings.voice && settings.voiceConsent?.discord === true && settings.voiceConsent?.fluxer === true;
    return {
      id: Number(r.id),
      settings,
      sides: { discord: side('discord'), fluxer: side('fluxer') },
    };
  }

  linkByChannel(platform: PlatformName, channelId: string): Link | undefined {
    const row = this.db.prepare(`SELECT * FROM links WHERE ${platform}_channel = ?`).get(channelId);
    return row ? this.rowToLink(row) : undefined;
  }

  allLinks(includeThreads = false): Link[] {
    return this.db
      .prepare('SELECT * FROM links WHERE parent_id IS NULL OR ?')
      .all(Number(includeThreads))
      .map((row) => this.rowToLink(row))
      .filter((link) => !link.pendingForum && !link.pendingThread);
  }

  childLinks(id: number): Link[] {
    return this.db
      .prepare('SELECT * FROM links WHERE parent_id = ?')
      .all(id)
      .map((row) => this.rowToLink(row));
  }

  createThreadLink(parentId: number, from: PlatformName, source: string, copy?: string): Link | undefined {
    return this.transaction(() => {
      const parent = this.linkById(parentId);
      if (!parent?.settings.enabled || !parent.settings.threads || parent.parentId !== undefined) return;
      const other = otherPlatform(from);
      if (this.threadRetired(from, source) || (copy && this.threadRetired(other, copy))) return;
      const target = copy ?? 'thread:' + source;
      const sides = { [from]: source, [other]: target } as Record<PlatformName, string>;
      // Older versions can open this database. Without thread routing they must leave child rows paused.
      const res = this.db
        .prepare(`INSERT OR IGNORE INTO links
        (parent_id, discord_channel, discord_guild, discord_wh_id, discord_wh_token,
          fluxer_channel, fluxer_guild, fluxer_wh_id, fluxer_wh_token, settings, created_at)
        VALUES (?,?,?,'','',?,?,'','',?,?)`)
        .run(
          parentId,
          sides.discord,
          parent.sides.discord.guildId ?? null,
          sides.fluxer,
          parent.sides.fluxer.guildId ?? null,
          JSON.stringify({ enabled: false }),
          this.now(),
        );
      if (!res.changes) {
        const existing = this.linkByChannel(from, source);
        if (existing?.parentId === parentId && existing.sides[other].channelId === target) return existing;
        return;
      }
      const link = this.linkById(Number(res.lastInsertRowid))!;
      this.pinSince(link.id);
      this.seedThreadCatchup(parent, from, source);
      if (copy) {
        this.seedThreadCatchup(parent, other, copy);
        this.releaseThreadCreation(parentId, from, source);
      }
      return link;
    });
  }

  threadCreation(parentId: number, from: PlatformName, source: string): ThreadAttempt | undefined {
    const row = this.db
      .prepare('SELECT attempt FROM thread_creations WHERE link_id = ? AND platform = ? AND source_id = ?')
      .get(parentId, from, source);
    return row && { time: 0, count: 1, ...(row.attempt == null ? {} : JSON.parse(String(row.attempt))) };
  }

  saveThreadCreation(parentId: number, from: PlatformName, source: string, attempt: ThreadAttempt): void {
    this.db
      .prepare('INSERT OR REPLACE INTO thread_creations (link_id, platform, source_id, attempt) VALUES (?,?,?,?)')
      .run(parentId, from, source, JSON.stringify(attempt));
  }

  mergeAnchoredThreads(id: number, to: PlatformName, channel: string): boolean {
    return this.transaction(() => {
      const current = this.linkById(id);
      const competing = this.linkByChannel(to, channel);
      const from = otherPlatform(to);
      const parent = current?.parentId;
      if (
        parent === undefined ||
        !current ||
        current.pendingThread !== to ||
        competing?.parentId !== parent ||
        competing.pendingThread !== from ||
        this.threadRetired(to, channel)
      )
        return false;
      const source = current.sides[from].channelId;
      if (this.pinCounterpart(parent, from, source) !== channel || this.pinCounterpart(parent, to, channel) !== source)
        return false;
      this.db.prepare('UPDATE outbox SET link_id = ? WHERE link_id = ?').run(id, competing.id);
      this.deleteLinkRows(competing.id);
      if (!this.attachThreadLink(id, to, channel)) throw new Error('thread merge could not attach the anchor');
      this.releaseThreadCreation(parent, to, channel);
      return true;
    });
  }

  threadRetired(platform: PlatformName, channel: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM retired_threads WHERE platform = ? AND channel_id = ?')
      .get(platform, channel);
  }

  retireThread(platform: PlatformName, channel: string): boolean {
    return this.transaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO retired_threads VALUES (?,?)');
      insert.run(platform, channel);
      const link = this.linkByChannel(platform, channel);
      if (link?.parentId === undefined) return false;
      const other = otherPlatform(platform);
      if (link.pendingForum !== other && link.pendingThread !== other) insert.run(other, link.sides[other].channelId);
      this.deleteLinkRows(link.id);
      return true;
    });
  }

  prepareForum(id: number, to: PlatformName, source: string): Link | undefined {
    const row = this.db
      .prepare(`UPDATE links SET ${to}_channel = ?
      WHERE id = ? AND ${to}_channel = ?`)
      .run('pending:' + source, id, 'thread:' + source);
    return row.changes ? this.linkById(id) : undefined;
  }

  completeThreadLink(id: number, to: PlatformName, channel: string): boolean {
    return this.transaction(() => this.attachThreadLink(id, to, channel));
  }

  protected attachThreadLink(id: number, to: PlatformName, channel: string, starter = channel): boolean {
    const attached =
      this.db
        .prepare(`UPDATE OR IGNORE links SET ${to}_channel = ?, forum_started = 0
      WHERE id = ? AND (${to}_channel LIKE 'thread:%' OR ${to}_channel LIKE 'pending:%')
      AND NOT EXISTS (SELECT 1 FROM retired_threads WHERE platform = ? AND channel_id = ?)`)
        .run(channel, id, to, channel).changes === 1;
    if (!attached) return false;
    const link = this.linkById(id)!;
    const from = otherPlatform(to);
    const parent = this.linkById(link.parentId!)!;
    this.seedThreadCatchup(parent, from, link.sides[from].channelId);
    this.seedThreadCatchup(parent, to, channel, starter);
    return true;
  }

  private seedThreadCatchup(parent: Link, from: PlatformName, channel: string, starter = channel): void {
    if (
      parent.settings.enabled &&
      parent.settings.catchup &&
      /^\d{1,20}$/.test(starter) &&
      this.catchupCursor(parent.id, from, channel) === undefined
    ) {
      this.advanceCatchup(parent.id, from, channel, starter);
    }
  }

  releaseThreadCreation(parentId: number, from: PlatformName, source: string): void {
    this.db
      .prepare('DELETE FROM thread_creations WHERE link_id = ? AND platform = ? AND source_id = ?')
      .run(parentId, from, source);
  }

  createLink(sides: Record<PlatformName, LinkSideInput>): Link {
    return this.transaction(() => this.insertLink(sides));
  }

  protected insertLink(sides: Record<PlatformName, LinkSideInput>): Link {
    const res = this.db
      .prepare(
        `INSERT INTO links (discord_channel, discord_guild, discord_wh_id, discord_wh_token,
          fluxer_channel, fluxer_guild, fluxer_wh_id, fluxer_wh_token, settings, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sides.discord.channelId,
        sides.discord.guildId ?? null,
        sides.discord.webhook.id,
        sides.discord.webhook.token,
        sides.fluxer.channelId,
        sides.fluxer.guildId ?? null,
        sides.fluxer.webhook.id,
        sides.fluxer.webhook.token,
        JSON.stringify(DEFAULT_SETTINGS),
        this.now(),
      );
    this.addOwnWebhook('discord', sides.discord.webhook.id);
    this.addOwnWebhook('fluxer', sides.fluxer.webhook.id);
    const link = this.linkById(Number(res.lastInsertRowid));
    if (!link) throw new Error('link vanished after insert');
    this.pinSince(link.id);
    return link;
  }

  linkById(id: number): Link | undefined {
    const row = this.db.prepare('SELECT * FROM links WHERE id = ?').get(id);
    return row ? this.rowToLink(row) : undefined;
  }

  deleteLink(id: number): void {
    this.transaction(() => {
      const children = this.db.prepare('SELECT id FROM links WHERE parent_id = ?').all(id);
      for (const child of children) this.deleteLinkRows(Number(child.id));
      this.deleteLinkRows(id);
    });
  }

  private deleteLinkRows(id: number): void {
    this.db.prepare('DELETE FROM pending_deletions WHERE link_id = ?').run(id);
    this.db.prepare('DELETE FROM msgmap WHERE link_id = ?').run(id);
    this.db.prepare('DELETE FROM mirrored_reactions WHERE link_id = ?').run(id);
    this.db.prepare('DELETE FROM outbox WHERE link_id = ?').run(id);
    this.db.prepare('DELETE FROM outbox_tombstones WHERE link_id = ?').run(id);
    for (const table of ['pin_cursors', 'mirrored_pins', 'channel_topics']) {
      this.db.prepare(`DELETE FROM ${table} WHERE link_id = ?`).run(id);
    }
    this.db.prepare('DELETE FROM links WHERE id = ?').run(id);
  }

  updateSettings(id: number, patch: Partial<LinkSettings>): LinkSettings {
    const link = this.linkById(id);
    if (!link) throw new Error('unknown link');
    if (link.parentId !== undefined) throw new Error('thread settings are inherited');
    const next = { ...link.settings, ...patch };
    this.transaction(() => {
      this.db.prepare('UPDATE links SET settings = ? WHERE id = ?').run(JSON.stringify(next), id);
      if (patch.enabled === false || patch.catchup === false || patch.threads === false) {
        this.db
          .prepare('DELETE FROM catchup_cursors WHERE link_id = ? AND (? OR channel_id NOT IN (?,?))')
          .run(
            id,
            Number(patch.enabled === false || patch.catchup === false),
            link.sides.discord.channelId,
            link.sides.fluxer.channelId,
          );
      }
      if (next.topic !== link.settings.topic || next.enabled !== link.settings.enabled) {
        this.clearTopicHashes(id);
      }
      if (patch.threads === false && patch.enabled !== false) {
        this.db
          .prepare('DELETE FROM outbox WHERE link_id IN (SELECT id FROM links WHERE parent_id = ?) AND marker IS NULL')
          .run(id);
        this.db
          .prepare('UPDATE outbox SET cancelled = 1 WHERE link_id IN (SELECT id FROM links WHERE parent_id = ?)')
          .run(id);
      }
      if (patch.enabled === false) {
        this.db
          .prepare(
            'DELETE FROM outbox WHERE (link_id = ? OR link_id IN (SELECT id FROM links WHERE parent_id = ?)) AND marker IS NULL',
          )
          .run(id, id);
        this.db
          .prepare(
            'UPDATE outbox SET cancelled = 1 WHERE link_id = ? OR link_id IN (SELECT id FROM links WHERE parent_id = ?)',
          )
          .run(id, id);
      }
    });
    if (patch.enabled === false || patch.catchup === false || patch.threads === false) {
      this.catchupVersions.set(id, this.catchupVersion(id) + 1);
    }
    return next;
  }

  catchupVersion(id: number): number {
    return this.catchupVersions.get(id) ?? 0;
  }

  catchupCursor(id: number, from: PlatformName, channel: string): string | undefined {
    const row = this.db
      .prepare('SELECT last_id FROM catchup_cursors WHERE link_id = ? AND platform = ? AND channel_id = ?')
      .get(id, from, channel);
    return row && String(row.last_id);
  }

  advanceCatchup(id: number, from: PlatformName, channel: string, last: string): void {
    this.db
      .prepare(`INSERT INTO catchup_cursors VALUES (?,?,?,?)
      ON CONFLICT(link_id, platform, channel_id) DO UPDATE SET last_id = excluded.last_id
      WHERE length(excluded.last_id) > length(last_id)
        OR (length(excluded.last_id) = length(last_id) AND excluded.last_id > last_id)`)
      .run(id, from, channel, last);
  }

  sourceSeen(id: number, from: PlatformName, message: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM seen_sources WHERE link_id = ? AND platform = ? AND message_id = ?
      UNION ALL SELECT 1 FROM msgmap WHERE link_id = ? AND (origin = ? OR origin IS NULL) AND ${from}_id = ? LIMIT 1`)
      .get(id, from, message, id, from, message);
  }

  pinSince(id: number, since = this.now()): number {
    this.db.prepare('INSERT OR IGNORE INTO pin_cursors (link_id, since) VALUES (?,?)').run(id, since);
    return Number(this.db.prepare('SELECT since FROM pin_cursors WHERE link_id = ?').get(id)?.since);
  }

  pinCounterpart(id: number, platform: PlatformName, message: string): string | undefined {
    const rows = this.db
      .prepare(`SELECT ${otherPlatform(platform)}_id AS other FROM msgmap
      WHERE link_id = ? AND ${platform}_id = ? AND part = 0 AND retired = 0 LIMIT 2`)
      .all(id, message);
    return rows.length === 1 ? String(rows[0]!.other) : undefined;
  }

  mirroredPins(id: number): Array<Record<PlatformName, string>> {
    return this.db
      .prepare('SELECT discord_id, fluxer_id FROM mirrored_pins WHERE link_id = ?')
      .all(id)
      .map((row) => ({ discord: String(row.discord_id), fluxer: String(row.fluxer_id) }));
  }

  setMirroredPin(id: number, pair: Record<PlatformName, string>, pinned: boolean): void {
    const sql = pinned
      ? 'INSERT OR IGNORE INTO mirrored_pins (link_id, discord_id, fluxer_id) VALUES (?,?,?)'
      : 'DELETE FROM mirrored_pins WHERE link_id = ? AND discord_id = ? AND fluxer_id = ?';
    this.db.prepare(sql).run(id, pair.discord, pair.fluxer);
  }

  clearTopicHashes(id: number): void {
    this.db.prepare('DELETE FROM channel_topics WHERE link_id = ?').run(id);
  }

  topicHash(id: number, platform: PlatformName): string | undefined {
    const row = this.db.prepare('SELECT hash FROM channel_topics WHERE link_id = ? AND platform = ?').get(id, platform);
    return row && String(row.hash);
  }

  setTopicHash(id: number, platform: PlatformName, hash: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO channel_topics (link_id, platform, hash) VALUES (?,?,?)')
      .run(id, platform, hash);
  }

  replaceWebhook(id: number, platform: PlatformName, webhook: WebhookRef): void {
    this.db
      .prepare(`UPDATE links SET ${platform}_wh_id = ?, ${platform}_wh_token = ? WHERE id = ?`)
      .run(webhook.id, webhook.token, id);
    this.addOwnWebhook(platform, webhook.id);
  }

  private addOwnWebhook(platform: PlatformName, id: string): void {
    this.db.prepare('INSERT OR IGNORE INTO own_webhooks (platform, id) VALUES (?, ?)').run(platform, id);
  }

  isOwnWebhook(platform: PlatformName, id: string): boolean {
    return (
      this.db.prepare('SELECT 1 AS x FROM own_webhooks WHERE platform = ? AND id = ?').get(platform, id) !== undefined
    );
  }
}
