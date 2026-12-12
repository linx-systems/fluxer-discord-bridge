import { PLATFORMS } from '../types.js';
import { PairingStore } from './pairing.js';
import { createSchema, migrateSchema } from './schema.js';

export { normalizeCode } from './pairing.js';
export type { LinkSideInput, MessagePart, OutboxJob, PairingOrigin, PendingDeletion, SendMarker } from './types.js';

export class Store extends PairingStore {
  constructor(path: string, now: () => number = Date.now) {
    super(path, now);
    createSchema(this.db);
    this.transaction(() => {
      migrateSchema(this.db);
      // Recover staged replacement parts if the process stopped before the swap.
      for (const from of PLATFORMS) {
        this.insertDeletions(from, 'origin = ? AND retired = 1', from);
      }
      this.db.prepare('UPDATE pending_deletions SET next_attempt = ?').run(this.now());
    });
    this.prunePairings();
  }

  prune(maxAgeMs = 30 * 24 * 3600 * 1000): void {
    this.pruneMessages(maxAgeMs);
    this.prunePairings();
  }
}
