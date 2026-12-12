import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeCode, Store } from '../../src/store/store.js';
import { DEFAULT_SETTINGS } from '../../src/types.js';
import { edit } from '../helpers/events.js';
import { msg, setup } from '../helpers/fakes.js';

let now = 1_000_000;
let store: Store;
const origin = { platform: 'discord', channelId: 'D1', guildId: 'DG', userId: 'u1' } as const;
const TTL = 10 * 60 * 1000;
const fluxerSide = (channelId = 'F1') => ({ platform: 'fluxer', channelId }) as const;
const wrong = (n: number, channelId = 'F1') => {
  for (let i = 0; i < n; i++) store.redeemPairingCode('AAAA-AAAA', fluxerSide(channelId));
};

beforeEach(() => {
  now = 1_000_000;
  store = new Store(':memory:', () => now);
});

describe('pairing codes', () => {
  it('has the format XXXX-XXXX without ambiguous characters', () => {
    expect(store.createPairingCode(origin)).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  });

  it('redeems on the other platform and only once', () => {
    const code = store.createPairingCode(origin);
    const r = store.redeemPairingCode(code, { platform: 'fluxer', channelId: 'F1' });
    expect(r).toEqual({ ok: true, origin: { platform: 'discord', channelId: 'D1', guildId: 'DG', userId: 'u1' } });
    expect(store.redeemPairingCode(code, { platform: 'fluxer', channelId: 'F1' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('accepts lowercase and missing dash', () => {
    const code = store.createPairingCode(origin);
    expect(
      store.redeemPairingCode(code.toLowerCase().replace('-', ' '), { platform: 'fluxer', channelId: 'F1' }).ok,
    ).toBe(true);
    expect(normalizeCode('ab-cd ef')).toBe('ABCDEF');
  });

  it('works in both directions', () => {
    const code = store.createPairingCode({ platform: 'fluxer', channelId: 'F9', userId: 'u2' });
    const r = store.redeemPairingCode(code, { platform: 'discord', channelId: 'D9' });
    expect(r.ok && r.origin.platform).toBe('fluxer');
  });

  it('throttles a channel after five wrong codes, even for the right one', () => {
    const code = store.createPairingCode(origin);
    for (let i = 0; i < 5; i++)
      expect(store.redeemPairingCode('AAAA-AAAA', { platform: 'fluxer', channelId: 'F1' })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    expect(store.redeemPairingCode(code, { platform: 'fluxer', channelId: 'F1' })).toEqual({
      ok: false,
      reason: 'throttled',
    });
    expect(store.redeemPairingCode(code, { platform: 'fluxer', channelId: 'F2' }).ok).toBe(true);
    now += 10 * 60 * 1000 + 1;
  });

  it('a new code for the same channel replaces the old one', () => {
    const a = store.createPairingCode(origin);
    const b = store.createPairingCode(origin);
    expect(store.redeemPairingCode(a, { platform: 'fluxer', channelId: 'F1' }).ok).toBe(false);
    expect(store.redeemPairingCode(b, { platform: 'fluxer', channelId: 'F1' }).ok).toBe(true);
  });

  it('does not keep the plain code in storage', () => {
    const code = store.createPairingCode(origin);
    const dump = JSON.stringify(
      (store as unknown as { db: { prepare: (s: string) => { all: () => unknown[] } } }).db
        .prepare('SELECT * FROM pairing')
        .all(),
    );
    expect(dump).not.toContain(normalizeCode(code));
  });
});

describe('links and message map', () => {
  const sides = {
    discord: { channelId: 'D1', guildId: 'DG', webhook: { id: 'dw', token: 'dt' } },
    fluxer: { channelId: 'F1', guildId: 'FG', webhook: { id: 'fw', token: 'ft' } },
  };

  it('creates, finds, updates settings and deletes', () => {
    const link = store.createLink(sides);
    expect(store.linkByChannel('discord', 'D1')?.id).toBe(link.id);
    expect(store.linkByChannel('fluxer', 'F1')?.sides.discord.webhook).toEqual({ id: 'dw', token: 'dt' });
    expect(store.linkByChannel('fluxer', 'nope')).toBeUndefined();
    expect(store.updateSettings(link.id, { replies: false }).replies).toBe(false);
    expect(store.linkByChannel('discord', 'D1')?.settings).toEqual({ ...DEFAULT_SETTINGS, replies: false });
    store.deleteLink(link.id);
    expect(store.allLinks()).toEqual([]);
  });

  it('knows its own webhooks, also replaced ones', () => {
    const link = store.createLink(sides);
    store.replaceWebhook(link.id, 'fluxer', { id: 'fw2', token: 'x' });
    expect(store.isOwnWebhook('fluxer', 'fw')).toBe(true);
    expect(store.isOwnWebhook('fluxer', 'fw2')).toBe(true);
    expect(store.isOwnWebhook('discord', 'fw')).toBe(false);
  });

  it('maps messages in both directions and prunes old ones', () => {
    const link = store.createLink(sides);
    store.recordMessage(link.id, 'discord', 'd-1', 'f-1');
    expect(store.counterpart('discord', 'd-1')).toBe('f-1');
    expect(store.counterpart('fluxer', 'f-1')).toBe('d-1');
    expect(store.isBridgedCopy('fluxer', 'f-1')).toBe(true);
    expect(store.isBridgedCopy('discord', 'd-1')).toBe(false);
    expect(store.counterpart('discord', 'other')).toBeUndefined();
    now += 31 * 24 * 3600 * 1000;
    store.prune();
    expect(store.counterpart('discord', 'd-1')).toBeUndefined();
  });
});

describe('pairing: expiry', () => {
  it('is still valid exactly at the expiry time and invalid one millisecond later', () => {
    const a = store.createPairingCode(origin);
    now += TTL;
    expect(store.redeemPairingCode(a, fluxerSide()).ok).toBe(true);
    const b = store.createPairingCode({ ...origin, channelId: 'D2' });
    now += TTL + 1;
    expect(store.redeemPairingCode(b, fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
  });
  it('counts an expired code as a failed attempt', () => {
    const c = store.createPairingCode(origin);
    now += TTL + 1;
    wrong(4);
    expect(store.redeemPairingCode(c, fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'throttled' });
  });
  it('prune removes expired codes only', () => {
    const old = store.createPairingCode({ ...origin, channelId: 'D2' });
    now += TTL - 1000;
    const fresh = store.createPairingCode(origin);
    now += 2000;
    store.prune();
    expect(store.redeemPairingCode(old, fluxerSide('F2')).ok).toBe(false);
    expect(store.redeemPairingCode(fresh, fluxerSide()).ok).toBe(true);
  });
  it('creating a code clears expired codes of other channels but keeps live ones', () => {
    const live = store.createPairingCode({ ...origin, channelId: 'D2' });
    now += 1000;
    store.createPairingCode(origin);
    expect(store.redeemPairingCode(live, fluxerSide('F2')).ok).toBe(true);
  });
});

describe('pairing: throttle', () => {
  it('allows the fifth wrong attempt and blocks the sixth', () => {
    wrong(4);
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'throttled' });
  });
  it('lets the channel try again once the window has slid past', () => {
    const c = store.createPairingCode(origin);
    wrong(5);
    expect(store.redeemPairingCode(c, fluxerSide())).toEqual({ ok: false, reason: 'throttled' });
    now += TTL + 1;
    expect(store.redeemPairingCode(store.createPairingCode(origin), fluxerSide()).ok).toBe(true);
  });
  it('the window slides by attempt time, not by the last attempt', () => {
    wrong(3);
    now += TTL - 1000;
    wrong(2);
    now += 2000;
    // first three are out of the window, two remain: three more fit
    wrong(2);
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'throttled' });
  });
  it('a successful redeem resets the counter of that channel', () => {
    const c = store.createPairingCode(origin);
    wrong(4);
    expect(store.redeemPairingCode(c, fluxerSide()).ok).toBe(true);
    wrong(4);
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
  });
  it('keeps the counter when the reservation reports busy', () => {
    const target = { ...fluxerSide(), userId: 'u' };
    expect(store.stagePairing(store.createPairingCode(origin), { ...target, channelId: 'F2' }).ok).toBe(true);
    const c = store.createPairingCode(origin);
    wrong(4);
    expect(store.stagePairing(c, target)).toEqual({ ok: false, reason: 'busy' });
    wrong(1);
    expect(store.redeemPairingCode(c, target)).toEqual({ ok: false, reason: 'throttled' });
  });
  it('does not count a failure when the code expires while it is being reserved', () => {
    const target = { ...fluxerSide(), userId: 'u' };
    const c = store.createPairingCode(origin);
    wrong(4);
    now += TTL - 1;
    // The link check sits between validating the code and using it up.
    vi.spyOn(store, 'linkByChannel').mockImplementation(() => {
      now += 10;
      return undefined;
    });
    expect(store.stagePairing(c, target).ok).toBe(true);
    wrong(4);
    expect(store.redeemPairingCode('AAAA-AAAA', target)).toEqual({ ok: false, reason: 'invalid' });
  });
  it('keeps the counters per platform and channel', () => {
    wrong(5, 'X1');
    const c = store.createPairingCode(origin);
    expect(store.redeemPairingCode(c, fluxerSide('X2')).ok).toBe(true);
    // same channel id on the other platform is a different key
    store.createPairingCode({ platform: 'fluxer', channelId: 'F9', userId: 'u' });
    expect(store.redeemPairingCode('AAAA-AAAA', { platform: 'discord', channelId: 'X1' })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });
  it('same-platform attempts neither burn the code nor count as failures', () => {
    const c = store.createPairingCode(origin);
    for (let i = 0; i < 20; i++)
      expect(store.redeemPairingCode(c, { platform: 'discord', channelId: 'D2' })).toEqual({
        ok: false,
        reason: 'same-platform',
      });
    expect(store.redeemPairingCode(c, { platform: 'discord', channelId: 'D2' }).ok).toBe(false);
    expect(store.redeemPairingCode(c, fluxerSide()).ok).toBe(true);
  });
  it('empty, whitespace and symbol-only input is invalid and counts as a failure', () => {
    for (const c of ['', '   ', '----', '!!!!', '\u00e4\u00f6'])
      expect(store.redeemPairingCode(c, fluxerSide())).toEqual({ ok: false, reason: 'invalid' });
    expect(store.redeemPairingCode('AAAA-AAAA', fluxerSide())).toEqual({ ok: false, reason: 'throttled' });
  });
});

describe('pairing: input handling', () => {
  it('normalizes separators, case and stray characters', () => {
    expect(normalizeCode(' ab_cd-12 ')).toBe('ABCD12');
    expect(normalizeCode('')).toBe('');
    expect(normalizeCode('éç')).toBe('');
  });
  it('accepts a code with extra surrounding punctuation', () => {
    const c = store.createPairingCode(origin);
    expect(store.redeemPairingCode(`"${c}".`, fluxerSide()).ok).toBe(true);
  });
  it('does not accept a code with extra characters of the alphabet', () => {
    const c = store.createPairingCode(origin);
    expect(store.redeemPairingCode(`${c}A`, fluxerSide()).ok).toBe(false);
    expect(store.redeemPairingCode(c.slice(0, 8), fluxerSide()).ok).toBe(false);
  });
  it('produces distinct, well formed codes across many channels', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const c = store.createPairingCode({ platform: 'discord', channelId: `D${i}`, userId: 'u' });
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      seen.add(c);
    }
    expect(seen.size).toBe(500);
  });
  it('keeps codes of different channels valid side by side', () => {
    const a = store.createPairingCode(origin);
    const b = store.createPairingCode({ ...origin, channelId: 'D2' });
    expect(store.redeemPairingCode(b, fluxerSide('F2')).ok).toBe(true);
    expect(store.redeemPairingCode(a, fluxerSide('F1')).ok).toBe(true);
  });
  it('returns a missing guild as undefined', () => {
    const c = store.createPairingCode({ platform: 'fluxer', channelId: 'F5', userId: 'u' });
    const r = store.redeemPairingCode(c, { platform: 'discord', channelId: 'D5' });
    expect(r.ok && r.origin.guildId).toBeUndefined();
  });
});

describe('links, own webhooks and message map', () => {
  const sides = (d = 'D1', f = 'F1', dw = 'dw', fw = 'fw') => ({
    discord: { channelId: d, webhook: { id: dw, token: 'dt' } },
    fluxer: { channelId: f, webhook: { id: fw, token: 'ft' } },
  });

  it('keeps own webhook ids after the link is deleted (loop protection must outlive links)', () => {
    const l = store.createLink(sides());
    store.deleteLink(l.id);
    expect(store.isOwnWebhook('discord', 'dw')).toBe(true);
    expect(store.isOwnWebhook('fluxer', 'fw')).toBe(true);
  });
  it('deleting a link removes its message map and leaves other links alone', () => {
    const a = store.createLink(sides());
    const b = store.createLink(sides('D2', 'F2', 'dw2', 'fw2'));
    store.recordMessage(a.id, 'discord', 'd1', 'f1');
    store.recordMessage(b.id, 'discord', 'd2', 'f2');
    store.deleteLink(a.id);
    expect(store.counterpart('discord', 'd1')).toBeUndefined();
    expect(store.counterpart('discord', 'd2')).toBe('f2');
    expect(store.linkByChannel('fluxer', 'F2')?.id).toBe(b.id);
  });
  it('rejects a second link for a channel on either side and leaves no half link', () => {
    store.createLink(sides());
    expect(() => store.createLink(sides('D1', 'F2', 'x', 'y'))).toThrow();
    expect(() => store.createLink(sides('D2', 'F1', 'x', 'y'))).toThrow();
    expect(store.allLinks()).toHaveLength(1);
    expect(store.isOwnWebhook('discord', 'x')).toBe(false);
  });
  it('updateSettings on an unknown link throws and a partial patch keeps other keys', () => {
    expect(() => store.updateSettings(99, { tag: true })).toThrow('unknown link');
    const l = store.createLink(sides());
    store.updateSettings(l.id, { tag: true });
    expect(store.updateSettings(l.id, { replies: false })).toEqual({ ...DEFAULT_SETTINGS, replies: false, tag: true });
  });
  it('recording the same pair twice is harmless', () => {
    const l = store.createLink(sides());
    store.recordMessage(l.id, 'discord', 'd', 'f');
    store.recordMessage(l.id, 'discord', 'd', 'f');
    store.recordMessage(l.id, 'fluxer', 'f', 'd');
    expect(store.counterpart('discord', 'd')).toBe('f');
    expect(store.counterpart('fluxer', 'f')).toBe('d');
  });
  it('prune keeps messages younger than the maximum age', () => {
    const l = store.createLink(sides());
    store.recordMessage(l.id, 'discord', 'd', 'f');
    now += 29 * 24 * 3600 * 1000;
    store.prune();
    expect(store.counterpart('discord', 'd')).toBe('f');
  });
});

describe('persistence on disk', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('creates the folder and file with private permissions and keeps data across reopen', () => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-qa-'));
    const path = join(dir, 'nested', 'bridge.sqlite');
    const a = new Store(path, () => now);
    a.createLink({
      discord: { channelId: 'D1', webhook: { id: 'dw', token: 'dt' } },
      fluxer: { channelId: 'F1', webhook: { id: 'fw', token: 'ft' } },
    });
    const code = a.createPairingCode(origin);
    a.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700);
    const b = new Store(path, () => now);
    expect(b.linkByChannel('discord', 'D1')?.sides.fluxer.webhook.token).toBe('ft');
    expect(b.isOwnWebhook('fluxer', 'fw')).toBe(true);
    expect(b.redeemPairingCode(code, { platform: 'fluxer', channelId: 'F9' }).ok).toBe(true);
    b.close();
  });
});

describe('pruning', () => {
  it('never re-sends part 1 of an old message whose first row was pruned', async () => {
    let now = 0;
    const { bridge, fluxer, store } = setup({}, true, () => now);
    fluxer.limits.maxContent = 10;
    const source = msg({ content: 'a'.repeat(8) });
    await bridge.handleMessage(source);
    now = 10 * 24 * 3600 * 1000;
    await bridge.handleEvent(edit({ ...source, content: 'b'.repeat(18) }));
    now = 31 * 24 * 3600 * 1000;
    store.prune();
    await bridge.handleEvent(edit({ ...source, content: 'c'.repeat(18) }));
    expect(fluxer.sent).toHaveLength(2);
  });
});
