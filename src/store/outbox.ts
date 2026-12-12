import type { Link, PlatformName, ReplayOptions } from '../types.js';
import { otherPlatform, PLATFORMS } from '../types.js';
import { LinkStore } from './links.js';
import type { MessagePart, OutboxJob, SendMarker, ThreadAttempt } from './types.js';

const TOMBSTONE_AGE = 24 * 3600_000;

export abstract class OutboxStore extends LinkStore {
  outboxTime(): number {
    return this.now();
  }

  private readOutbox(row: Record<string, unknown>): OutboxJob {
    return {
      id: Number(row.id),
      linkId: Number(row.link_id),
      from: row.source_platform as PlatformName,
      sourceId: String(row.source_id),
      kind: row.kind as OutboxJob['kind'],
      createdAt: Number(row.created_at),
      attempts: Number(row.attempts),
      poisonFailures: Number(row.poison_failures),
      nextAttempt: Number(row.next_attempt),
      revision: Number(row.revision),
      lastStatus: row.last_status == null ? undefined : Number(row.last_status),
      layout: row.layout == null ? undefined : JSON.parse(String(row.layout)),
      replay: row.replay == null ? undefined : JSON.parse(String(row.replay)),
      cancelled: row.cancelled === 1,
      deleteCopy: row.delete_copy === 1,
      marker: row.marker == null ? undefined : JSON.parse(String(row.marker)),
    };
  }

  outboxJob(id: number): OutboxJob | undefined {
    const row = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
    return row && this.readOutbox(row);
  }

  outboxSource(linkId: number, from: PlatformName, sourceId: string): OutboxJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM outbox WHERE link_id = ? AND source_platform = ? AND source_id = ?')
      .get(linkId, from, sourceId);
    return row && this.readOutbox(row);
  }

  outboxDirections(): Array<{ linkId: number; from: PlatformName }> {
    return this.db
      .prepare('SELECT DISTINCT link_id, source_platform FROM outbox')
      .all()
      .map((row) => ({ linkId: Number(row.link_id), from: row.source_platform as PlatformName }));
  }

  hasOutbox(linkId: number, from: PlatformName): boolean {
    return (
      this.db.prepare('SELECT 1 FROM outbox WHERE link_id = ? AND source_platform = ? LIMIT 1').get(linkId, from) !==
      undefined
    );
  }

  nextOutbox(linkId: number, from: PlatformName, expireMs: number, markerDelay: number): OutboxJob | undefined {
    const now = this.now();
    // Resolve uncertain sends first so later jobs cannot mistake their copies for their own.
    const marker = this.db
      .prepare(`SELECT * FROM outbox WHERE link_id = ? AND source_platform = ?
      AND marker IS NOT NULL ORDER BY id LIMIT 1`)
      .get(linkId, from);
    if (marker) {
      const job = this.readOutbox(marker);
      const sendDue = job.cancelled ? 0 : job.nextAttempt;
      const receipt = job.marker!;
      const lookupAt = Math.max(receipt.forumResult ? 0 : receipt.time + markerDelay, sendDue, receipt.lookupAt ?? 0);
      return lookupAt <= now || job.createdAt <= now - expireMs ? job : undefined;
    }
    const row = this.db
      .prepare(`WITH pending AS (
      SELECT * FROM outbox WHERE link_id = ? AND source_platform = ?
    )
    SELECT * FROM pending WHERE (next_attempt <= ? OR created_at <= ?)
      AND (kind = 'edit' OR id = (SELECT MIN(id) FROM pending WHERE kind = 'create'))
      ORDER BY id LIMIT 1`)
      .get(linkId, from, now, now - expireMs);
    return row && this.readOutbox(row);
  }

  queueOutbox(
    linkId: number,
    from: PlatformName,
    sourceId: string,
    kind: OutboxJob['kind'],
    replay?: ReplayOptions,
  ): OutboxJob | undefined {
    const current = this.outboxSource(linkId, from, sourceId);
    if (current) {
      if (kind === 'edit' && !current.cancelled) {
        this.db
          .prepare(`UPDATE outbox SET revision = revision + 1, poison_failures = 0,
          next_attempt = CASE WHEN kind = 'edit' AND marker IS NULL THEN ? ELSE next_attempt END WHERE id = ?`)
          .run(this.now(), current.id);
      }
      return current;
    }
    const result = this.db
      .prepare(`INSERT INTO outbox (link_id, source_platform, source_id, kind, created_at, next_attempt, replay)
      SELECT ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT replay FROM seen_sources WHERE link_id = ? AND platform = ? AND message_id = ?))
      WHERE (SELECT COUNT(*) FROM outbox WHERE link_id = ? AND source_platform = ?) < 1000`)
      .run(
        linkId,
        from,
        sourceId,
        kind,
        this.now(),
        this.now(),
        replay ? JSON.stringify(replay) : null,
        linkId,
        from,
        sourceId,
        linkId,
        from,
      );
    return result.changes ? this.outboxJob(Number(result.lastInsertRowid)) : undefined;
  }

  cancelOutbox(linkId: number, from: PlatformName, sourceIds: string[], retire: boolean): void {
    this.transaction(() => {
      const match = 'link_id = ? AND source_platform = ? AND source_id IN (SELECT value FROM json_each(?))';
      const params = [linkId, from, JSON.stringify(sourceIds)] as const;
      const suppressed = new Set(
        retire
          ? this.db
              .prepare('SELECT source_id FROM outbox WHERE ' + match + ' AND delete_copy = 0')
              .all(...params)
              .map((row) => row.source_id)
          : [],
      );
      const retireIds = retire ? sourceIds.filter((id) => !suppressed.has(id)) : [];
      this.db.prepare('DELETE FROM outbox WHERE ' + match + ' AND marker IS NULL').run(...params);
      this.db
        .prepare('UPDATE outbox SET cancelled = 1, delete_copy = COALESCE(delete_copy, ?) WHERE ' + match)
        .run(Number(retire), ...params);
      if (retireIds.length) this.markCopiesForDeletion(linkId, from, retireIds);
    });
  }

  setSendMarker(id: number, marker?: SendMarker): void {
    this.db.prepare('UPDATE outbox SET marker = ? WHERE id = ?').run(marker ? JSON.stringify(marker) : null, id);
  }

  retryOutbox(job: OutboxJob, delay: number, status: number | undefined, sourceFailure: boolean): void {
    const marker = job.marker && { ...job.marker, countFailure: status === undefined || status === 500 };
    this.db
      .prepare(`UPDATE outbox SET attempts = attempts + 1, next_attempt = ?, last_status = ?, marker = ?,
      poison_failures = poison_failures + ? WHERE id = ?`)
      .run(
        this.now() + delay,
        Number.isInteger(status) ? status! : null,
        marker ? JSON.stringify(marker) : null,
        Number(sourceFailure && status === 500),
        job.id,
      );
  }

  resolveMissingPost(job: OutboxJob): void {
    this.db
      .prepare('UPDATE outbox SET marker = NULL, poison_failures = poison_failures + ? WHERE id = ?')
      .run(Number(job.marker?.countFailure !== false), job.id);
  }

  abandonOutbox(job: OutboxJob): void {
    this.transaction(() => {
      // Remember uncertain sends so later reconciliation cannot claim an abandoned copy.
      if (job.marker) {
        this.db
          .prepare(`INSERT INTO outbox_tombstones
          (link_id, target_platform, content_hash, attachments, sent_at, abandoned_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(
            job.linkId,
            otherPlatform(job.from),
            job.marker.contentHash,
            job.marker.uploadKeys.length,
            job.marker.time,
            this.now(),
          );
      }
      this.finishOutbox(job, false);
    });
  }

  matchesOutboxTombstone(job: OutboxJob, marker: SendMarker, timestamp: number, skew: number): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM outbox_tombstones
      WHERE link_id = ? AND target_platform = ? AND content_hash = ? AND attachments = ?
        AND abandoned_at >= ? AND sent_at <= ? AND abandoned_at >= ? LIMIT 1`)
        .get(
          job.linkId,
          otherPlatform(job.from),
          marker.contentHash,
          marker.uploadKeys.length,
          this.now() - TOMBSTONE_AGE,
          timestamp + skew,
          timestamp - skew,
        ) !== undefined
    );
  }

  finishOutbox(job: OutboxJob, delivered: boolean): boolean {
    // Keep a delivered job if an edit advanced its revision while the send was in flight.
    return (
      this.db
        .prepare('DELETE FROM outbox WHERE id = ? AND (revision = ? OR ? = 0)')
        .run(job.id, job.revision, Number(delivered)).changes !== 0
    );
  }

  recordOutboxPart(
    jobId: number,
    linkId: number,
    from: PlatformName,
    sourceId: string,
    id: string,
    part: Omit<MessagePart, 'id'>,
    staged: boolean,
    executed: boolean,
    retire: boolean,
    forumThreadId?: string,
  ): void {
    this.transaction(() => {
      if (forumThreadId) {
        if (!this.attachThreadLink(linkId, otherPlatform(from), forumThreadId, id))
          throw new Error('forum thread cannot be attached');
        const link = this.linkById(linkId)!;
        this.releaseThreadCreation(link.parentId!, from, link.sides[from].channelId);
      }
      this.recordMessage(linkId, from, sourceId, id, part, staged || retire);
      if (retire) {
        this.db
          .prepare(`UPDATE msgmap SET retired = 1 WHERE link_id = ? AND origin = ? AND ${otherPlatform(from)}_id = ?`)
          .run(linkId, from, id);
        this.insertDeletions(from, `link_id = ? AND origin = ? AND ${otherPlatform(from)}_id = ?`, linkId, from, id);
      }
      if (executed) {
        const job = this.outboxJob(jobId);
        if (part.part === 0 && job?.replay) this.rememberSource(linkId, from, sourceId, job.replay);
        this.completeOutboxPost(jobId, job?.marker);
      }
    });
    if (part.part === 0 && !staged && !retire) this.onMessageMapped?.(linkId, from, sourceId, id, !!forumThreadId);
  }

  reconcileOutbox(
    job: OutboxJob,
    marker: SendMarker,
    id: string,
    attachments: string[],
    retire: boolean,
    forumThreadId?: string,
  ): void {
    this.transaction(() => {
      if (forumThreadId) {
        if (!this.attachThreadLink(job.linkId, otherPlatform(job.from), forumThreadId, id))
          throw new Error('forum thread cannot be attached');
        const link = this.linkById(job.linkId)!;
        this.releaseThreadCreation(link.parentId!, job.from, link.sides[job.from].channelId);
      }
      this.recordMessage(
        job.linkId,
        job.from,
        job.sourceId,
        id,
        {
          part: marker.part,
          webhookId: marker.webhookId,
          hash: marker.sourceHash,
          renderedHash: marker.renderedHash,
          quoted: marker.quoted,
          uploads: marker.uploadKeys.map((key, index) => ({ key, id: attachments[index] })),
          dirty: job.kind === 'edit',
        },
        retire,
      );
      if (retire)
        this.insertDeletions(
          job.from,
          `link_id = ? AND origin = ? AND ${otherPlatform(job.from)}_id = ?`,
          job.linkId,
          job.from,
          id,
        );
      if (marker.part === 0 && job.replay) this.rememberSource(job.linkId, job.from, job.sourceId, job.replay);
      this.completeOutboxPost(job.id, retire ? undefined : marker);
      this.db.prepare('UPDATE outbox SET next_attempt = ? WHERE id = ?').run(this.now(), job.id);
    });
    if (marker.part === 0 && !retire) this.onMessageMapped?.(job.linkId, job.from, job.sourceId, id, !!forumThreadId);
  }

  private completeOutboxPost(id: number, marker?: SendMarker): void {
    this.db
      .prepare('UPDATE outbox SET marker = NULL, layout = COALESCE(?, layout) WHERE id = ?')
      .run(marker?.layout ? JSON.stringify(marker.layout) : null, id);
  }

  markForumAttempt(link: Link, from: PlatformName, jobId: number, marker: SendMarker): boolean {
    return this.transaction(() => {
      const row = this.db.prepare('UPDATE links SET forum_started = 1 WHERE id = ? AND forum_started = 0').run(link.id);
      if (!row.changes) return false;
      const source = link.sides[from].channelId;
      const previous = this.threadCreation(link.parentId!, from, source);
      this.saveThreadCreation(link.parentId!, from, source, {
        time: marker.time,
        count: (previous?.count ?? 0) + 1,
      });
      this.setSendMarker(jobId, marker);
      return true;
    });
  }

  clearForumAttempt(link: Link, job: OutboxJob, rejected = false, previous?: ThreadAttempt): void {
    this.transaction(() => {
      this.db.prepare('UPDATE links SET forum_started = 0 WHERE id = ?').run(link.id);
      this.setSendMarker(job.id);
      const source = link.sides[job.from].channelId;
      const parent = link.parentId!;
      if (rejected) {
        if (previous) this.saveThreadCreation(parent, job.from, source, previous);
        else this.releaseThreadCreation(parent, job.from, source);
      } else if (!this.threadCreation(parent, job.from, source)) {
        this.saveThreadCreation(parent, job.from, source, { time: job.marker?.time ?? job.createdAt, count: 1 });
      }
    });
  }

  protected pruneMessages(maxAgeMs: number): void {
    const before = this.now() - maxAgeMs;
    this.transaction(() => {
      this.db.prepare('DELETE FROM outbox_tombstones WHERE abandoned_at < ?').run(this.now() - TOMBSTONE_AGE);
      // Keep source IDs after pruning mappings so catch-up cannot relay them again.
      for (const platform of PLATFORMS) {
        this.db
          .prepare(`INSERT OR IGNORE INTO seen_sources
          SELECT link_id, ?, ${platform}_id, NULL FROM msgmap
          WHERE created_at < ? AND (origin = ? OR origin IS NULL)`)
          .run(platform, before, platform);
        this.db
          .prepare(`DELETE FROM msgmap WHERE origin = ? AND (link_id, ${platform}_id) IN
          (SELECT link_id, ${platform}_id FROM msgmap WHERE origin = ? GROUP BY link_id, ${platform}_id HAVING MIN(created_at) < ?
            AND NOT EXISTS (SELECT 1 FROM pending_deletions WHERE pending_deletions.link_id = msgmap.link_id
              AND platform = ? AND source_id = msgmap.${platform}_id))`)
          .run(platform, platform, before, otherPlatform(platform));
      }
      this.db.prepare('DELETE FROM msgmap WHERE origin IS NULL AND created_at < ?').run(before);
    });
    for (const platform of PLATFORMS) {
      this.db
        .prepare(`DELETE FROM mirrored_reactions WHERE platform = ? AND NOT EXISTS
        (SELECT 1 FROM msgmap WHERE ${platform}_id = source_id AND link_id = mirrored_reactions.link_id)`)
        .run(platform);
    }
    this.db.exec(`DELETE FROM mirrored_pins WHERE NOT EXISTS (SELECT 1 FROM msgmap
      WHERE msgmap.link_id = mirrored_pins.link_id AND msgmap.discord_id = mirrored_pins.discord_id
        AND msgmap.fluxer_id = mirrored_pins.fluxer_id AND part = 0 AND retired = 0)`);
  }
}
