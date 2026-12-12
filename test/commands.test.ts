import { beforeEach, describe, expect, it } from 'vitest';
import type { PlatformName } from '../src/types.js';
import { edit, reaction, remove } from './helpers/events.js';
import { codeIn, confirmationIn, fluxerMsg, msg, setup } from './helpers/fakes.js';

async function confirm(bridge: ReturnType<typeof setup>['bridge'], notice: { channelId: string; content: string }) {
  const ctx = bridge.contextFor({ platform: 'discord', channelId: notice.channelId, guildId: 'DG', userId: 'u' });
  return bridge.commands.run(ctx, 'confirm', [confirmationIn(notice.content)]);
}

describe('config, status and unlink from both sides', () => {
  let store: ReturnType<typeof setup>['store'];
  let discord: ReturnType<typeof setup>['discord'];
  let fluxer: ReturnType<typeof setup>['fluxer'];
  let bridge: ReturnType<typeof setup>['bridge'];
  let state: ReturnType<typeof setup>['state'];
  beforeEach(() => {
    ({ store, discord, fluxer, bridge, state } = setup());
  });
  const ctx = (platform: PlatformName) =>
    bridge.contextFor({ platform, channelId: platform === 'discord' ? 'D1' : 'F1', guildId: 'g', authorId: 'u' });

  it('changes settings from either side and shows them', async () => {
    expect(await bridge.commands.run(ctx('discord'), 'config', ['attachments', 'off'])).toBe('attachments is now off.');
    expect(await bridge.commands.run(ctx('fluxer'), 'config', ['tag', 'on'])).toBe('tag is now on.');
    expect(store.linkByChannel('discord', 'D1')!.settings).toMatchObject({ attachments: false, tag: true });
    expect(await bridge.commands.run(ctx('fluxer'), 'status', [])).toContain('attachments: off');
  });

  it('rejects bad keys and values, and non-admin changes', async () => {
    expect(await bridge.commands.run(ctx('discord'), 'config', ['nope', 'on'])).toContain('Unknown setting');
    expect(await bridge.commands.run(ctx('discord'), 'config', ['tag', 'maybe'])).toContain('on or off');
    state.admin = false;
    expect(await bridge.commands.run(ctx('discord'), 'config', ['tag', 'on'])).toContain('permission');
    expect(await bridge.commands.run(ctx('discord'), 'config', ['tag'])).toContain('tag');
  });

  it('unlink removes the link, deletes both webhooks and tells the other side', async () => {
    expect(await bridge.commands.run(ctx('fluxer'), 'unlink', [])).toBe('Link removed.');
    expect(store.allLinks()).toEqual([]);
    expect(discord.deleted).toHaveLength(1);
    expect(fluxer.deleted).toHaveLength(1);
    expect(discord.texts.at(-1)).toMatchObject({ channelId: 'D1' });
    await bridge.handleMessage(msg());
    expect(fluxer.sent).toHaveLength(0);
  });
});

describe('text commands without permission', () => {
  const channel = (content: string, over = {}) => fluxerMsg({ content, ...over });

  it('refuses unlink, config changes and link, and changes nothing', async () => {
    const { bridge, fluxer, store, state } = setup();
    state.admin = false;
    await bridge.handleMessage(channel('!bridge unlink'));
    await bridge.handleMessage(channel('!bridge config tag on'));
    await bridge.handleMessage(channel('!bridge link'));
    expect(fluxer.texts.map((t) => t.content.includes('permission'))).toEqual([true, true, true]);
    expect(store.allLinks()).toHaveLength(1);
    expect(store.linkByChannel('fluxer', 'F1')?.settings.tag).toBe(false);
    expect(fluxer.deleted).toEqual([]);
    expect(fluxer.created).toEqual([]);
  });
  it('does not consume a pairing code when a user without permission tries to redeem it', async () => {
    const { bridge, fluxer, discord, store, state } = setup({}, false);
    const code = codeIn(
      await bridge.commands.run(
        bridge.contextFor({ platform: 'discord', channelId: 'D2', guildId: 'DG', authorId: 'u' }),
        'link',
        [],
      ),
    );
    state.admin = false;
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    expect(fluxer.texts.at(-1)?.content).toContain('permission');
    state.admin = true;
    await bridge.handleMessage(fluxerMsg({ channelId: 'F2', content: `!bridge link ${code}` }));
    const notice = discord.texts.at(-1)!;
    state.admin = false;
    expect(await confirm(bridge, notice)).toContain('permission');
    state.admin = true;
    expect(await confirm(bridge, { ...notice, channelId: 'D3' })).toContain('No valid pairing request');
    await confirm(bridge, notice);
    expect(store.linkByChannel('fluxer', 'F2')).toBeDefined();
    expect(discord.texts.at(-1)?.channelId).toBe('D2');
  });
  it('lets anyone read status, help and the config list', async () => {
    const { bridge, fluxer, state } = setup();
    state.admin = false;
    await bridge.handleMessage(channel('!bridge status'));
    await bridge.handleMessage(channel('!bridge help'));
    await bridge.handleMessage(channel('!bridge config'));
    await bridge.handleMessage(channel('!bridge config tag'));
    expect(fluxer.texts[0]?.content).toContain('Linked to Discord');
    expect(fluxer.texts[1]?.content).toContain('Bridge commands');
    expect(fluxer.texts[2]?.content).toContain('tag (off)');
    expect(fluxer.texts[3]?.content).toContain('tag: off');
  });
  it('does not relay any command text, allowed or not', async () => {
    const { bridge, discord, state } = setup();
    state.admin = false;
    await bridge.handleMessage(channel('!bridge unlink'));
    state.admin = true;
    await bridge.handleMessage(channel('!bridge status'));
    expect(discord.sent).toEqual([]);
  });
});

describe('text commands from bots and other senders', () => {
  it('ignores a command from a bot account and does not answer it (default settings)', async () => {
    const { bridge, fluxer, discord, store } = setup();
    await bridge.handleMessage(fluxerMsg({ content: '!bridge unlink', authorIsBot: true }));
    expect(fluxer.texts).toEqual([]);
    expect(discord.sent).toEqual([]);
    expect(store.allLinks()).toHaveLength(1);
  });
  it('with bridgeOtherBots a bot command is relayed as plain text and never executed', async () => {
    const { bridge, fluxer, discord, store } = setup({ bridgeOtherBots: true });
    await bridge.handleMessage(fluxerMsg({ content: '!bridge unlink', authorIsBot: true }));
    expect(fluxer.texts).toEqual([]);
    expect(store.allLinks()).toHaveLength(1);
    expect(discord.sent[0]?.content).toBe('!bridge unlink');
  });
  it('a command typed on Discord (no text commands there) is relayed as text and not executed on Fluxer', async () => {
    const { bridge, fluxer, discord, store } = setup();
    await bridge.handleMessage(msg({ content: '!bridge unlink' }));
    expect(fluxer.sent[0]?.content).toBe('!bridge unlink');
    expect(store.allLinks()).toHaveLength(1);
    // The relayed copy comes back through the Fluxer gateway and must be dropped, not executed.
    await bridge.handleMessage(fluxerMsg({ content: '!bridge unlink', webhookId: 'fwh', authorIsBot: true }));
    expect(store.allLinks()).toHaveLength(1);
    expect(discord.sent).toEqual([]);
  });
  it('does not execute commands from our own bot user', async () => {
    const { bridge, fluxer, store } = setup();
    await bridge.handleMessage(fluxerMsg({ content: '!bridge unlink', authorId: 'fluxer-bot' }));
    expect(store.allLinks()).toHaveLength(1);
    expect(fluxer.texts).toEqual([]);
  });
});

describe('command parsing', () => {
  it('answers a bare prefix, extra spaces and a trailing space with the help', async () => {
    const { bridge, fluxer } = setup();
    for (const c of ['!bridge', '  !bridge  ', '!bridge   help']) await bridge.handleMessage(fluxerMsg({ content: c }));
    expect(fluxer.texts).toHaveLength(3);
    expect(fluxer.texts.every((t) => t.content.startsWith('Bridge commands:'))).toBe(true);
  });
  it('accepts sub commands in any case and rejects unknown ones with the help', async () => {
    const { bridge, fluxer } = setup();
    await bridge.handleMessage(fluxerMsg({ content: '!bridge STATUS' }));
    await bridge.handleMessage(fluxerMsg({ content: '!bridge wat' }));
    expect(fluxer.texts[0]?.content).toContain('Linked to Discord');
    expect(fluxer.texts[1]?.content).toMatch(/^Unknown command\.\nBridge commands:/);
  });
  it('treats look-alike prefixes as ordinary messages', async () => {
    const { bridge, fluxer, discord } = setup();
    for (const c of ['!bridged', '!bridge-link', 'please !bridge status', '!Bridge status'])
      await bridge.handleMessage(fluxerMsg({ content: c }));
    expect(fluxer.texts).toEqual([]);
    expect(discord.sent.map((s) => s.content)).toEqual([
      '!bridged',
      '!bridge-link',
      'please !bridge status',
      '!Bridge status',
    ]);
  });
  it('honours a custom command prefix', async () => {
    const { bridge, fluxer, discord } = setup({ commandPrefix: '?br' });
    await bridge.handleMessage(fluxerMsg({ content: '?br status' }));
    await bridge.handleMessage(fluxerMsg({ content: '!bridge status' }));
    expect(fluxer.texts).toHaveLength(1);
    expect(discord.sent.map((s) => s.content)).toEqual(['!bridge status']);
  });
  it('a failing reply does not break handling and is logged', async () => {
    const { bridge, fluxer, state } = setup();
    fluxer.sendMessage = async () => {
      throw new Error('no send permission');
    };
    await bridge.handleMessage(fluxerMsg({ content: '!bridge status' }));
    expect(state.logs.some((l) => l.includes('command reply failed'))).toBe(true);
  });
});

describe('settings', () => {
  it.each([
    ['edits', 0, 1, 1],
    ['deletes', 1, 0, 1],
    ['reactions', 1, 1, 0],
    ['enabled', 0, 0, 0],
  ] as const)('%s=off blocks only what it names', async (key, edits, removed, reactions) => {
    const { bridge, fluxer, store } = setup();
    const source = msg();
    await bridge.handleMessage(source);
    store.updateSettings(1, { [key]: false });
    await bridge.handleEvent(reaction(source, 'add', { name: '👍' }, 'human'));
    await bridge.handleEvent(edit({ ...source, content: 'changed' }));
    await bridge.handleEvent(remove(source));
    expect([fluxer.edits.length, fluxer.removed.length, fluxer.reactions.length]).toEqual([edits, removed, reactions]);
  });

  it('embeds=off sends and patches without rich embeds', async () => {
    const { bridge, fluxer, store } = setup();
    store.updateSettings(1, { embeds: false });
    const source = msg({ embeds: [{ type: 'rich', title: 'T' }] });
    await bridge.handleMessage(source);
    await bridge.handleEvent(edit({ ...source, content: 'changed' }));
    expect(fluxer.sent[0]?.embeds).toBeUndefined();
    expect(fluxer.edits[0]?.params.embeds).toBeUndefined();
  });

  it('bots=on relays foreign bots and webhooks but never our own output', async () => {
    const { bridge, fluxer, store } = setup();
    await bridge.handleMessage(msg({ authorIsBot: true }));
    expect(fluxer.sent).toHaveLength(0);
    store.updateSettings(1, { bots: true });
    await bridge.handleMessage(msg({ authorIsBot: true }));
    await bridge.handleMessage(msg({ webhookId: 'foreign' }));
    await bridge.handleMessage(msg({ webhookId: 'dwh' }));
    await bridge.handleMessage(msg({ authorId: 'discord-bot', authorIsBot: true }));
    expect(fluxer.sent).toHaveLength(2);
  });

  it('accepts every new key as a Fluxer text command', async () => {
    const { bridge, fluxer, store } = setup();
    for (const key of ['edits', 'deletes', 'embeds', 'reactions', 'bots']) {
      await bridge.handleMessage(fluxerMsg({ content: '!bridge config ' + key + (key === 'bots' ? ' on' : ' off') }));
    }
    expect(store.linkById(1)?.settings).toMatchObject({
      edits: false,
      deletes: false,
      embeds: false,
      reactions: false,
      bots: true,
    });
    expect(fluxer.texts).toHaveLength(5);
  });
});

describe('regressions', () => {
  it('BUG-9 handleMessage never rejects (app.ts calls it with void)', async () => {
    const { bridge } = setup({
      isAdmin: async () => {
        throw new Error('guild lookup exploded');
      },
    });
    await expect(bridge.handleMessage(fluxerMsg({ content: '!bridge link' }))).resolves.toBeUndefined();
  });

  it('BUG-12 messages from foreign webhooks never run bridge commands, even without a bot flag', async () => {
    const { bridge, store } = setup();
    await bridge.handleMessage(fluxerMsg({ content: '!bridge unlink', webhookId: 'foreign-hook', authorIsBot: false }));
    expect(store.allLinks()).toHaveLength(1);
  });
});

describe('command context', () => {
  it('takes the author as the user and falls back to an empty id without one', () => {
    const { bridge } = setup();
    const where = { platform: 'discord', channelId: 'D1' } as const;
    expect(bridge.contextFor({ ...where, authorId: 'a' }).userId).toBe('a');
    expect(bridge.contextFor(where).userId).toBe('');
  });
});
