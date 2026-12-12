import type { PlatformName, ReplayOptions } from '../types.js';
import { otherPlatform } from '../types.js';
import { StoreDatabase } from './database.js';
import type { MessagePart, PendingDeletion } from './types.js';

export abstract class MessageStore extends StoreDatabase {
  onMessageMapped?: (linkId: number, from: PlatformName, source: string, copy: string, forumCreated?: boolean) => void;

  recordMessage(
    linkId: number,
    from: PlatformName,
    fromId: string,
    toId: string,
    meta?: Omit<MessagePart, 'id'>,
    retired = false,
  ): void {
    const [d, f] = from === 'discord' ? [fromId, toId] : [toId, fromId];
    this.db
      .prepare(`INSERT INTO msgmap (link_id, discord_id, fluxer_id, created_at, origin, part, source_hash, webhook_id, uploads, quoted, dirty, retired, rendered_hash)
      VALUES (?,?,?,COALESCE((SELECT MIN(created_at) FROM msgmap WHERE link_id = ? AND origin = ? AND ${from}_id = ?), ?),?,?,?,?,?,?,?,?,?)
      ON CONFLICT(discord_id, fluxer_id) DO UPDATE SET uploads = excluded.uploads, rendered_hash = excluded.rendered_hash
      WHERE msgmap.origin = excluded.origin AND excluded.webhook_id IS NOT NULL`)
      .run(
        linkId,
        d,
        f,
        linkId,
        from,
        fromId,
        this.now(),
        from,
        meta?.part ?? 0,
        meta?.hash ?? null,
        meta?.webhookId ?? null,
        JSON.stringify(meta?.uploads ?? []),
        meta?.quoted === undefined ? null : Number(meta.quoted),
        Number(meta?.dirty ?? false),
        Number(retired),
        meta?.renderedHash ?? null,
      );
  }

  parts(linkId: number, from: PlatformName, id: string, retired = false): MessagePart[] {
    return this.db
      .prepare(`SELECT *, ${otherPlatform(from)}_id AS copy_id FROM msgmap
      WHERE link_id = ? AND origin = ? AND ${from}_id = ? AND retired = ? ORDER BY part`)
      .all(linkId, from, id, Number(retired))
      .map((row) => ({
        id: String(row.copy_id),
        part: Number(row.part),
        hash: row.source_hash == null ? undefined : String(row.source_hash),
        ...(row.rendered_hash != null && { renderedHash: String(row.rendered_hash) }),
        webhookId: row.webhook_id == null ? undefined : String(row.webhook_id),
        uploads: JSON.parse(String(row.uploads)),
        ...(row.dirty === 1 && { dirty: true }),
        ...(row.quoted !== null && { quoted: row.quoted === 1 }),
      }));
  }

  beginEdit(linkId: number, from: PlatformName, id: string): void {
    this.db
      .prepare(`UPDATE msgmap SET dirty = 1 WHERE link_id = ? AND origin = ? AND ${from}_id = ? AND retired = 0`)
      .run(linkId, from, id);
  }

  finishEdit(linkId: number, from: PlatformName, id: string, hash: string): void {
    this.db
      .prepare(`UPDATE msgmap SET source_hash = ?, dirty = 0
      WHERE link_id = ? AND origin = ? AND ${from}_id = ? AND retired = 0 AND source_hash IS NOT NULL`)
      .run(hash, linkId, from, id);
  }

  swapCopies(linkId: number, from: PlatformName, id: string, newParts: MessagePart[]): void {
    this.transaction(() => {
      this.db
        .prepare(`UPDATE msgmap SET retired = 1 WHERE link_id = ? AND origin = ? AND ${from}_id = ? AND retired = 0`)
        .run(linkId, from, id);
      for (const part of newParts) {
        this.db
          .prepare(`UPDATE msgmap SET retired = 0 WHERE link_id = ? AND origin = ? AND ${from}_id = ?
          AND ${otherPlatform(from)}_id = ?`)
          .run(linkId, from, id, part.id);
      }
      this.insertDeletions(from, `link_id = ? AND origin = ? AND ${from}_id = ? AND retired = 1`, linkId, from, id);
    });
    const first = newParts.find(({ part }) => part === 0);
    if (first) this.onMessageMapped?.(linkId, from, id, first.id);
  }

  protected insertDeletions(from: PlatformName, filter: string, ...args: Array<number | string | null>): void {
    const to = otherPlatform(from);
    this.db
      .prepare(`INSERT OR IGNORE INTO pending_deletions (link_id, platform, copy_id, source_id, webhook_id, next_attempt)
      SELECT link_id, ?, ${to}_id, ${from}_id, webhook_id, ? FROM msgmap WHERE ${filter}`)
      .run(to, this.now(), ...args);
  }

  retireCopies(linkId: number, from: PlatformName, ids: readonly string[], copy?: string): void {
    this.transaction(() => this.markCopiesForDeletion(linkId, from, ids, copy));
  }

  protected markCopiesForDeletion(linkId: number, from: PlatformName, ids: readonly string[], copy?: string): void {
    const filter = `link_id = ? AND origin = ? AND ${from}_id IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR ${otherPlatform(from)}_id = ?)`;
    const args = [linkId, from, JSON.stringify(ids), copy ?? null, copy ?? null] as const;
    this.db.prepare(`UPDATE msgmap SET retired = 1 WHERE ${filter}`).run(...args);
    this.insertDeletions(from, filter, ...args);
  }

  dueDeletions(limit: number, to?: PlatformName): PendingDeletion[] {
    const filter = to ? ' AND platform = ?' : '';
    return this.db
      .prepare(`SELECT * FROM pending_deletions WHERE next_attempt <= ?${filter}
      ORDER BY next_attempt, rowid LIMIT ?`)
      .all(this.now(), ...(to ? [to] : []), limit)
      .map((row) => ({
        linkId: Number(row.link_id),
        from: otherPlatform(row.platform as PlatformName),
        sourceId: String(row.source_id),
        id: String(row.copy_id),
        webhookId: row.webhook_id == null ? undefined : String(row.webhook_id),
        attempts: Number(row.attempts),
      }));
  }

  retryDeletion(job: PendingDeletion, delayMs: number): void {
    this.db
      .prepare(`UPDATE pending_deletions SET attempts = attempts + 1, next_attempt = ?
      WHERE link_id = ? AND platform = ? AND copy_id = ?`)
      .run(this.now() + delayMs, job.linkId, otherPlatform(job.from), job.id);
  }

  finishDeletion(job: PendingDeletion): void {
    this.transaction(() => {
      this.forgetMessage(job.linkId, job.from, job.sourceId, job.id);
      this.db
        .prepare('DELETE FROM pending_deletions WHERE link_id = ? AND platform = ? AND copy_id = ?')
        .run(job.linkId, otherPlatform(job.from), job.id);
    });
  }

  forgetMessage(linkId: number, from: PlatformName, id: string, copy: string): void {
    const removed = this.db
      .prepare(
        `DELETE FROM msgmap WHERE link_id = ? AND origin = ? AND ${from}_id = ? AND ${otherPlatform(from)}_id = ?`,
      )
      .run(linkId, from, id, copy);
    if (removed.changes) this.rememberSource(linkId, from, id);
    this.db
      .prepare(
        'DELETE FROM mirrored_reactions WHERE link_id = ? AND (source_id = ? AND platform = ? OR target_id = ? AND platform = ?)',
      )
      .run(linkId, copy, otherPlatform(from), copy, from);
  }

  reactionCounterpart(linkId: number, platform: PlatformName, id: string): string | undefined {
    const row = this.db
      .prepare(`SELECT ${otherPlatform(platform)}_id AS other FROM msgmap
      WHERE link_id = ? AND ${platform}_id = ? AND origin IS NOT NULL AND retired = 0 ORDER BY part LIMIT 1`)
      .get(linkId, id);
    return row ? String(row.other) : undefined;
  }

  mirroredReactions(platform: PlatformName, id: string): Array<{ source: string; target: string; targetId: string }> {
    return this.db
      .prepare('SELECT * FROM mirrored_reactions WHERE platform = ? AND source_id = ?')
      .all(platform, id)
      .map((row) => ({
        source: String(row.source_emoji),
        target: String(row.target_emoji),
        targetId: String(row.target_id),
      }));
  }

  saveReaction(
    linkId: number,
    platform: PlatformName,
    id: string,
    targetId: string,
    source: string,
    target: string,
  ): void {
    this.db
      .prepare('INSERT OR REPLACE INTO mirrored_reactions VALUES (?,?,?,?,?,?)')
      .run(linkId, platform, id, targetId, source, target);
  }

  hasOtherReaction(platform: PlatformName, id: string, targetId: string, target: string, source: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM mirrored_reactions WHERE platform = ? AND target_id = ? AND target_emoji = ?
      AND NOT (source_id = ? AND source_emoji = ?)`)
        .get(platform, targetId, target, id, source) !== undefined
    );
  }

  forgetReaction(platform: PlatformName, id: string, source: string): void {
    this.db
      .prepare('DELETE FROM mirrored_reactions WHERE platform = ? AND source_id = ? AND source_emoji = ?')
      .run(platform, id, source);
  }

  counterpart(platform: PlatformName, id: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT ${otherPlatform(platform)}_id AS other FROM msgmap WHERE ${platform}_id = ? AND retired = 0 ORDER BY part LIMIT 1`,
      )
      .get(id);
    return row ? String(row.other) : undefined;
  }

  isBridgedCopy(platform: PlatformName, id: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM msgmap WHERE ${platform}_id = ? AND origin = ?`)
        .get(id, otherPlatform(platform)) !== undefined
    );
  }

  protected rememberSource(link: number, from: PlatformName, id: string, replay?: ReplayOptions): void {
    this.db
      .prepare('INSERT OR IGNORE INTO seen_sources VALUES (?,?,?,?)')
      .run(link, from, id, replay ? JSON.stringify(replay) : null);
  }
}
