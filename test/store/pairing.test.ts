import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordAdapter } from '../../src/platforms/discord.js';
import { FluxerAdapter } from '../../src/platforms/fluxer.js';
import { PERM } from '../../src/platforms/permissions.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';
import { Store } from '../../src/store/store.js';
import type { IncomingMessage } from '../../src/types.js';
import { codeIn, confirmationIn, fluxerMsg, msg, setup } from '../helpers/fakes.js';

async function confirm(bridge: ReturnType<typeof setup>['bridge'], notice: { channelId: string; content: string }) {
  const ctx = bridge.contextFor({ platform: 'discord', channelId: notice.channelId, guildId: 'DG', userId: 'u' });
  return bridge.commands.run(ctx, 'confirm', [confirmationIn(notice.content)]);
}
const limits = { maxContent: 2000, maxUploadBytes: 1000, maxFiles: 10 };
const api = 'https://fluxer.com/api/v1';
const webhooks = new WebhookClient(api, new RequestQueue());

describe('link command with pairing code', () => {
  let store: ReturnType<typeof setup>['store'];
  let discord: ReturnType<typeof setup>['discord'];
  let fluxer: ReturnType<typeof setup>['fluxer'];
  let bridge: ReturnType<typeof setup>['bridge'];
  let state: ReturnType<typeof setup>['state'];
  beforeEach(() => {
    ({ store, discord, fluxer, bridge, state } = setup({}, false));
  });

  const fluxerCmd = (content: string, over: Partial<IncomingMessage> = {}) =>
    bridge.handleMessage(msg({ platform: 'fluxer', channelId: 'F2', guildId: 'FG', content, ...over }));
  const discordCmd = (sub: string, args: string[] = []) =>
    bridge.commands.run(
      bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u1' }),
      sub,
      args,
    );

  it('Discord generates, Fluxer redeems', async () => {
    const out = await discordCmd('link');
    const code = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(out)![1]!;
    expect(out).toContain(`!bridge link ${code}`);
    await fluxerCmd(`!bridge link ${code}`);
    expect(fluxer.texts.at(-1)!.content).toContain('Waiting for confirmation');
    expect(store.allLinks()).toEqual([]);
    expect(fluxer.created).toEqual([]);
    expect(discord.created).toEqual([]);
    expect(discord.texts.at(-1)).toMatchObject({ channelId: 'D2' });
    const confirmation = confirmationIn(discord.texts.at(-1)!.content);
    expect(await discordCmd('confirm', [confirmation])).toContain('Linked to a channel on Fluxer');
    expect(await discordCmd('confirm', [confirmation])).toContain('No valid pairing request');
    expect(store.linkByChannel('discord', 'D2')?.sides.fluxer.channelId).toBe('F2');
    await bridge.handleMessage(msg({ channelId: 'D2' }));
    expect(fluxer.sent.at(-1)!.content).toBe('hello');
  });

  it('Fluxer generates, Discord redeems', async () => {
    await fluxerCmd('!bridge link');
    const code = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(fluxer.texts.at(-1)!.content)![1]!;
    expect(fluxer.texts.at(-1)!.content).toContain(`/bridge link ${code}`);
    const out = await discordCmd('link', [code]);
    expect(out).toContain('Waiting for confirmation');
    await fluxerCmd('!bridge confirm ' + confirmationIn(fluxer.texts.at(-1)!.content));
    expect(store.linkByChannel('fluxer', 'F2')).toBeDefined();
  });

  it('codes are single use and wrong codes are refused', async () => {
    const out = await discordCmd('link');
    const code = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(out)![1]!;
    await fluxerCmd(`!bridge link ${code}`);
    await fluxerCmd(`!bridge link ${code}`, { channelId: 'F3' });
    expect(fluxer.texts.at(-1)!.content).toBe('Invalid or expired code.');
    expect(store.linkByChannel('fluxer', 'F3')).toBeUndefined();
  });

  it('rejects users without permission and does not relay the command text', async () => {
    state.admin = false;
    await fluxerCmd('!bridge link');
    expect(fluxer.texts.at(-1)!.content).toContain('permission');
    expect(discord.sent).toHaveLength(0);
  });

  it('cleans up webhooks when creating them fails', async () => {
    const code = /([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(await discordCmd('link'))![1]!;
    discord.createWebhook = async () => {
      throw new Error('Missing Permissions');
    };
    await fluxerCmd(`!bridge link ${code}`);
    expect(await discordCmd('confirm', [confirmationIn(discord.texts.at(-1)!.content)])).toContain('Pairing failed');
    expect(fluxer.deleted).toHaveLength(1);
    expect(store.allLinks()).toHaveLength(0);
  });
});

describe('pairing under concurrency', () => {
  it('two channels redeeming the same code at once: exactly one wins', async () => {
    const { bridge, store, fluxer, discord } = setup({}, false);
    const code = codeIn(
      await bridge.commands.run(
        bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u' }),
        'link',
        [],
      ),
    );
    await Promise.all([
      bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` })),
      bridge.handleMessage(fluxerMsg({ channelId: 'F3', content: `!bridge link ${code}` })),
    ]);
    const notice = discord.texts.at(-1)!;
    const confirmations = await Promise.all([confirm(bridge, notice), confirm(bridge, notice)]);
    expect(confirmations.filter((text) => text.startsWith('Linked'))).toHaveLength(1);
    expect(store.allLinks()).toHaveLength(1);
    expect(fluxer.texts.filter((t) => t.content === 'Invalid or expired code.')).toHaveLength(1);
  });
  it('one channel redeeming two codes at once ends with one link and no leaked webhooks', async () => {
    const { bridge, store, fluxer, discord } = setup({}, false);
    const gen = async (ch: string) =>
      codeIn(
        await bridge.commands.run(
          bridge.contextFor({ platform: 'discord', channelId: ch, guildId: 'DG', authorId: 'u' }),
          'link',
          [],
        ),
      );
    const [a, b] = [await gen('D2'), await gen('D3')];
    await Promise.all([
      bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${a}` })),
      bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${b}` })),
    ]);
    expect(discord.texts).toHaveLength(1);
    await confirm(bridge, discord.texts[0]!);
    expect(store.allLinks()).toHaveLength(1);
    const kept = store.linkByChannel('fluxer', 'F2')!.sides;
    const all = [...fluxer.created, ...discord.created];
    const deleted = [...fluxer.deleted, ...discord.deleted].map((w) => w.id);
    // every webhook that was created and is not part of the surviving link has been deleted again
    const live = [kept.fluxer.webhook.id, kept.discord.webhook.id];
    expect(all.length - deleted.length).toBe(live.length);
    for (const id of live) expect(deleted).not.toContain(id);
  });
  it('tells the user when the other side got linked in the meantime and keeps the code', async () => {
    const { bridge, store, fluxer } = setup({}, false);
    const code = codeIn(
      await bridge.commands.run(
        bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u' }),
        'link',
        [],
      ),
    );
    store.createLink({
      discord: { channelId: 'D2', webhook: { id: 'x', token: 't' } },
      fluxer: { channelId: 'F8', webhook: { id: 'y', token: 't' } },
    });
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    expect(fluxer.texts.at(-1)?.content).toContain('already linked');
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    expect(fluxer.texts.at(-1)?.content).toContain('already linked');
  });
  it('reports throttling after repeated wrong codes', async () => {
    const { bridge, fluxer } = setup({}, false);
    for (let i = 0; i < 6; i++)
      await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: '!bridge link AAAA-AAAA' }));
    expect(fluxer.texts.at(-1)?.content).toContain('Too many invalid codes');
  });
  it('an already linked channel can neither generate nor redeem', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(fluxerMsg({ content: '!bridge link' }));
    await bridge.handleMessage(fluxerMsg({ content: '!bridge link AAAA-AAAA' }));
    expect(fluxer.texts.map((t) => t.content)).toEqual([
      'This channel is already linked. Unlink it first.',
      'This channel is already linked. Unlink it first.',
    ]);
  });
  it('a code from the same platform is explained and stays valid', async () => {
    const { bridge, fluxer } = setup({}, false);
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: '!bridge link' }));
    const code = codeIn(fluxer.texts.at(-1)!.content);
    await bridge.handleMessage(fluxerMsg({ channelId: 'F3', content: `!bridge link ${code}` }));
    expect(fluxer.texts.at(-1)?.content).toContain('on the other platform');
  });
});

describe('webhooks without a usable token', () => {
  it.each([
    ['no', undefined],
    ['an empty', ''],
  ])('fails the pairing cleanly when a platform returns %s token', async (_label, token) => {
    const { bridge, store, fluxer, discord } = setup({}, false);
    const code = codeIn(
      await bridge.commands.run(
        bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u' }),
        'link',
        [],
      ),
    );
    discord.webhookFactory = () => ({ id: 'dw', token: token as string });
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    expect(await confirm(bridge, discord.texts.at(-1)!)).toContain('Pairing failed');
    expect(store.allLinks()).toEqual([]);
    expect(fluxer.deleted).toHaveLength(1);
    expect(discord.deleted).toHaveLength(1);
  });
});

describe('pairing reservations', () => {
  const origin = { platform: 'discord', channelId: 'D', userId: 'origin' } as const;
  const target = { platform: 'fluxer', channelId: 'F', userId: 'target' } as const;

  it('keeps a code usable when the target has a pending pairing', () => {
    const store = new Store(':memory:');
    try {
      const first = store.stagePairing(store.createPairingCode(origin), target);
      if (!first.ok) throw new Error('expected reservation');
      const code = store.createPairingCode({ ...origin, channelId: 'D2' });

      expect(store.stagePairing(code, target)).toEqual({ ok: false, reason: 'busy' });
      store.releasePairing(first.id);
      expect(store.stagePairing(code, target).ok).toBe(true);
      expect(store.stagePairing(code, target)).toEqual({ ok: false, reason: 'invalid' });
    } finally {
      store.close();
    }
  });

  it('expires a confirmation after two minutes and allows a new reservation', () => {
    let now = 0;
    const store = new Store(':memory:', () => now);
    const staged = store.stagePairing(store.createPairingCode(origin), target);
    if (!staged.ok) throw new Error('expected reservation');
    now += 120_000;
    expect(store.claimPairing(origin, staged.id)).toBeUndefined();
    const fresh = store.stagePairing(store.createPairingCode(origin), target);
    if (!fresh.ok) throw new Error('expected new reservation');
    expect(store.claimPairing(origin, staged.id)).toBeUndefined();
    expect(store.claimPairing(origin, fresh.id)).toEqual(target);
    store.close();
  });

  it.each(['discord', 'fluxer'] as const)(
    'discards the pairing if the %s redeemer loses permission',
    async (platform) => {
      const isAdmin = vi.fn(async () => true);
      const { bridge, discord, fluxer, store } = setup({ isAdmin }, false);
      const start = platform === 'discord' ? target : origin;
      const redeem = { ...(platform === 'discord' ? origin : target), guildId: 'target-guild' };
      const ctx = bridge.contextFor(start);
      const staged = store.stagePairing(store.createPairingCode(start), redeem);
      if (!staged.ok) throw new Error('expected reservation');

      isAdmin.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await bridge.commands.run(ctx, 'confirm', [staged.id])).toContain('no longer has permission');
      expect(isAdmin).toHaveBeenLastCalledWith(platform, redeem);
      expect(discord.created).toEqual([]);
      expect(fluxer.created).toEqual([]);
      expect(await bridge.commands.run(ctx, 'confirm', [staged.id])).toContain('No valid pairing request');
      expect(store.stagePairing(store.createPairingCode(start), redeem).ok).toBe(true);
      store.close();
    },
  );

  it.each(['discord', 'fluxer'] as const)(
    'rejects confirmation when the %s redeemer loses VIEW_CHANNEL',
    async (platform) => {
      const adapter =
        platform === 'discord'
          ? new DiscordAdapter('fake', webhooks, limits, [])
          : new FluxerAdapter('fake', api, webhooks, limits, [], true);
      const start = platform === 'discord' ? target : origin;
      const redeem = { ...(platform === 'discord' ? origin : target), guildId: 'target-guild' };
      let canView = true;
      vi.spyOn(adapter.rest, 'get').mockImplementation(async (route) => {
        switch (route) {
          case '/guilds/target-guild':
            return { owner_id: 'owner' };
          case '/guilds/target-guild/members/' + redeem.userId:
            return { roles: [] };
          case '/guilds/target-guild/roles':
            return [{ id: 'target-guild', permissions: String(PERM.VIEW_CHANNEL | PERM.MANAGE_WEBHOOKS) }];
          case '/channels/' + redeem.channelId:
            return {
              guild_id: redeem.guildId,
              permission_overwrites: canView
                ? []
                : [{ id: redeem.userId, type: 1, allow: '0', deny: String(PERM.VIEW_CHANNEL) }],
            };
          default:
            throw new Error('unexpected route');
        }
      });
      const { bridge, discord, fluxer, store } = setup(
        {
          isAdmin: (p, m) =>
            p === platform ? adapter.isAdmin(m.guildId, m.userId, m.channelId) : Promise.resolve(true),
        },
        false,
      );
      const code = store.createPairingCode(start);
      const redeemCtx = bridge.contextFor(redeem);
      expect(await bridge.commands.run(redeemCtx, 'link', [code])).toContain('Waiting for confirmation');
      const confirmation = confirmationIn((start.platform === 'discord' ? discord : fluxer).texts[0]!.content);

      canView = false;
      expect(await bridge.commands.run(bridge.contextFor(start), 'confirm', [confirmation])).toContain(
        'no longer has permission',
      );
      expect(discord.created).toEqual([]);
      expect(fluxer.created).toEqual([]);
      store.close();
    },
  );

  it('limits one user across redeeming channels', () => {
    const store = new Store(':memory:');
    for (let i = 0; i < 5; i++) {
      expect(store.stagePairing('AAAA-AAAA', { ...target, channelId: String(i) })).toMatchObject({ reason: 'invalid' });
    }
    const code = store.createPairingCode(origin);
    expect(store.stagePairing(code, target)).toEqual({ ok: false, reason: 'throttled' });
    expect(store.stagePairing(code, { ...target, userId: 'other' }).ok).toBe(true);
    store.close();
  });
});
