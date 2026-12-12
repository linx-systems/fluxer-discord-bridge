import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Link, PlatformName } from '../types.js';
import { OutboxStore } from './outbox.js';
import type { LinkSideInput, PairingOrigin, RedeemResult } from './types.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const hashCode = (code: string) => createHash('sha256').update(normalizeCode(code)).digest('hex');

type Redeemer = { platform: PlatformName; channelId: string; userId?: string };

// Bound guessing across both channels and users.
function failKeys({ platform, channelId, userId }: Redeemer): string[] {
  return [`${platform}:channel:${channelId}`, ...(userId ? [`${platform}:user:${userId}`] : [])];
}

export abstract class PairingStore extends OutboxStore {
  private fails = new Map<string, number[]>();

  createPairingCode(origin: PairingOrigin): string {
    this.prunePairings();
    this.db.prepare('DELETE FROM pairing WHERE platform = ? AND channel_id = ?').run(origin.platform, origin.channelId);
    let raw = '';
    for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    this.db
      .prepare(
        'INSERT INTO pairing (hash, platform, channel_id, guild_id, user_id, expires_at, notice_channel) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        hashCode(raw),
        origin.platform,
        origin.channelId,
        origin.guildId ?? null,
        origin.userId,
        this.now() + CODE_TTL_MS,
        origin.noticeChannelId ?? null,
      );
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }

  protected prunePairings(): void {
    this.db.prepare('DELETE FROM pairing WHERE expires_at < ?').run(this.now());
    this.db.prepare('DELETE FROM pending_pairings WHERE expires_at <= ?').run(this.now());
  }

  stagePairing(
    code: string,
    target: PairingOrigin,
  ): (Extract<RedeemResult, { ok: true }> & { id: string }) | Extract<RedeemResult, { ok: false }> {
    return this.transaction(() => {
      this.prunePairings();
      const result = this.redeemPairingCode(code, target, false);
      if (!result.ok) return result;
      const origin = result.origin;
      if (
        this.linkByChannel(origin.platform, origin.channelId) ||
        this.linkByChannel(target.platform, target.channelId)
      ) {
        return { ok: false, reason: 'busy' };
      }
      const id = randomUUID();
      const [discord, fluxer] = origin.platform === 'discord' ? [origin, target] : [target, origin];
      const row = this.db
        .prepare('INSERT OR IGNORE INTO pending_pairings VALUES (?,?,?,?,?,?,0)')
        .run(id, origin.platform, discord.channelId, fluxer.channelId, JSON.stringify(target), this.now() + 120_000);
      if (!row.changes) return { ok: false, reason: 'busy' };
      // Reserved: use up the code without checking its expiry a second time.
      this.db.prepare('DELETE FROM pairing WHERE hash = ?').run(hashCode(code));
      this.clearFails(target);
      return { ...result, id };
    });
  }

  claimPairing(origin: PairingOrigin, id: string): PairingOrigin | undefined {
    const row = this.db
      .prepare(`
      UPDATE pending_pairings SET confirming = 1, expires_at = ?
      WHERE id = ? AND origin_platform = ? AND ${origin.platform}_channel = ? AND confirming = 0 AND expires_at > ?
      RETURNING target
    `)
      .get(this.now() + 600_000, id, origin.platform, origin.channelId, this.now());
    return row ? (JSON.parse(String(row.target)) as PairingOrigin) : undefined;
  }

  completePairing(id: string, sides: Record<PlatformName, LinkSideInput>): Link {
    return this.transaction(() => {
      const row = this.db
        .prepare(`
        DELETE FROM pending_pairings WHERE id = ? AND confirming = 1 AND expires_at > ?
          AND discord_channel = ? AND fluxer_channel = ? RETURNING id
      `)
        .get(id, this.now(), sides.discord.channelId, sides.fluxer.channelId);
      if (!row) throw new Error('pairing reservation expired');
      // Roll back the reservation deletion if link creation fails.
      return this.insertLink(sides);
    });
  }

  releasePairing(id: string): void {
    this.db.prepare('DELETE FROM pending_pairings WHERE id = ?').run(id);
  }

  private clearFails(redeemer: Redeemer): void {
    for (const key of failKeys(redeemer)) this.fails.delete(key);
  }

  /** With consume=false, a valid code stays usable and failed attempts still count. */
  redeemPairingCode(code: string, redeemer: Redeemer, consume = true): RedeemResult {
    const now = this.now();
    const keys = failKeys(redeemer);
    for (const [key, timestamps] of this.fails) {
      const recent = timestamps.filter((t) => t > now - FAIL_WINDOW_MS);
      if (recent.length) this.fails.set(key, recent);
      else this.fails.delete(key);
    }
    if (keys.some((key) => (this.fails.get(key)?.length ?? 0) >= MAX_FAILS)) return { ok: false, reason: 'throttled' };

    const hash = hashCode(code);
    const row = this.db
      .prepare(
        consume
          ? 'DELETE FROM pairing WHERE hash = ? AND platform != ? AND expires_at >= ? RETURNING *'
          : 'SELECT * FROM pairing WHERE hash = ? AND platform != ? AND expires_at >= ?',
      )
      .get(hash, redeemer.platform, now);
    if (!row) {
      const same = this.db
        .prepare('SELECT 1 FROM pairing WHERE hash = ? AND platform = ? AND expires_at >= ?')
        .get(hash, redeemer.platform, now);
      if (same) return { ok: false, reason: 'same-platform' };
      for (const key of keys) this.fails.set(key, [...(this.fails.get(key) ?? []), now]);
      return { ok: false, reason: 'invalid' };
    }
    // A preview is not a redemption; only using the code clears the failed attempts.
    if (consume) this.clearFails(redeemer);
    return {
      ok: true,
      origin: {
        platform: row.platform as PlatformName,
        channelId: String(row.channel_id),
        guildId: row.guild_id == null ? undefined : String(row.guild_id),
        userId: String(row.user_id),
        ...(row.notice_channel != null && { noticeChannelId: String(row.notice_channel) }),
      },
    };
  }
}
