import { describe, expect, it, vi } from 'vitest';
import { DiscordAdapter } from '../../src/platforms/discord.js';
import { FluxerAdapter } from '../../src/platforms/fluxer.js';
import { PERM } from '../../src/platforms/permissions.js';
import { RequestQueue } from '../../src/platforms/rate-limit.js';
import { WebhookClient } from '../../src/platforms/webhook.js';

const limits = { maxContent: 2000, maxUploadBytes: 1000, maxFiles: 10 };
const api = 'https://fluxer.com/api/v1';
const webhooks = new WebhookClient(api, new RequestQueue());

describe('channel authorization', () => {
  it.each(['discord', 'fluxer'])('checks %s role overwrites before the member overwrite', async (platform) => {
    const adapter =
      platform === 'discord'
        ? new DiscordAdapter('fake', webhooks, limits, [])
        : new FluxerAdapter('fake', api, webhooks, limits, [], true);
    const manage = String(PERM.MANAGE_WEBHOOKS);
    const overwrites = [
      { id: 'g', type: 0, allow: '0', deny: manage },
      { id: 'a', type: 0, allow: manage, deny: '0' },
      { id: 'b', type: 0, allow: '0', deny: manage },
    ];
    vi.spyOn(adapter.rest, 'get').mockImplementation(async (route) => {
      switch (route) {
        case '/guilds/g':
          return { owner_id: 'owner' };
        case '/guilds/g/members/u':
          return { roles: ['a', 'b'] };
        case '/guilds/g/roles':
          return [{ id: 'g', permissions: String(PERM.VIEW_CHANNEL | PERM.MANAGE_WEBHOOKS) }];
        case '/channels/c':
          return { guild_id: 'g', permission_overwrites: overwrites };
        default:
          throw new Error('unexpected route');
      }
    });
    expect(await adapter.isAdmin('g', 'u', 'c')).toBe(true);
    overwrites.push({ id: 'u', type: 1, allow: '0', deny: manage });
    expect(await adapter.isAdmin('g', 'u', 'c')).toBe(false);
  });

  it.each([
    [PERM.VIEW_CHANNEL | PERM.MANAGE_WEBHOOKS, true],
    [PERM.MANAGE_WEBHOOKS, false],
    [PERM.ADMINISTRATOR, true],
  ])('acknowledges Discord privately and checks channel permissions %s', async (permissions, isAdmin) => {
    const discord = new DiscordAdapter('fake', webhooks, limits, []);
    const post = vi.spyOn(discord.rest, 'post').mockResolvedValue({});
    const patch = vi.spyOn(discord.rest, 'patch').mockResolvedValue({});
    const onCommand = vi.fn(async () => {
      expect(post).toHaveBeenCalledWith('/interactions/i/t/callback', {
        auth: false,
        body: { type: 5, data: { flags: 64 } },
      });
      expect(patch).not.toHaveBeenCalled();
      return 'fertig';
    });
    // biome-ignore lint/complexity/useLiteralKeys: bracket access reaches the private method
    await discord['handleInteraction'](
      {
        id: 'i',
        token: 't',
        application_id: 'app',
        guild_id: 'g',
        channel_id: 'c',
        member: { user: { id: 'u' }, permissions: String(permissions) },
        data: { options: [{ name: 'confirm', options: [{ name: 'code', value: 'request-id' }] }] },
      },
      { onCommand, onMessage: vi.fn(), onEvent: vi.fn(), log: vi.fn() },
    );
    expect(onCommand).toHaveBeenCalledWith(expect.objectContaining({ isAdmin, sub: 'confirm', args: ['request-id'] }));
    expect(patch).toHaveBeenCalledWith('/webhooks/app/t/messages/%40original', {
      auth: false,
      body: { content: 'fertig', allowed_mentions: { parse: [] } },
    });
  });
});

it('uses the configured prefix in Fluxer command hints', () => {
  const fluxer = new FluxerAdapter('fake', api, webhooks, limits, [], true, undefined, '?link');
  expect(fluxer.commandHint('help')).toBe('?link help');
});

it('caches emoji hits per guild, refreshes misses and coalesces concurrent fetches', async () => {
  const discord = new DiscordAdapter('fake', webhooks, limits, []);
  const get = vi
    .spyOn(discord.rest, 'get')
    .mockResolvedValueOnce([{ id: '1', name: 'wave' }])
    .mockResolvedValueOnce([{ id: '2', name: 'new' }])
    .mockResolvedValueOnce([{ id: '3', name: 'wave' }]);
  const wave = { id: 'source', name: 'wave' };
  expect(
    await Promise.all([discord.messages.matchingEmoji('g', wave), discord.messages.matchingEmoji('g', wave)]),
  ).toEqual(['wave:1', 'wave:1']);
  expect(await discord.messages.matchingEmoji('g', wave)).toBe('wave:1');
  expect(get).toHaveBeenCalledTimes(1);
  expect(await discord.messages.matchingEmoji('g', { ...wave, name: 'new' })).toBe('new:2');
  expect(await discord.messages.matchingEmoji('other', wave)).toBe('wave:3');
  expect(get).toHaveBeenCalledTimes(3);
});

it.each(['discord', 'fluxer'] as const)(
  'loads source messages and checks history permissions on %s',
  async (platform) => {
    const adapter =
      platform === 'discord'
        ? new DiscordAdapter('fake', webhooks, limits, [])
        : new FluxerAdapter('fake', api, webhooks, limits, [], true);
    let permissions = PERM.VIEW_CHANNEL;
    const message = {
      id: 'm',
      channel_id: 'c',
      content: 'text',
      timestamp: new Date().toISOString(),
      author: { id: 'u', username: 'name' },
      attachments: [],
      referenced_message: { content: 'prior', author: { id: 'p', username: 'peer' } },
    };
    vi.spyOn(adapter.rest, 'get').mockImplementation(async (route, options) => {
      switch (route) {
        case '/channels/c/messages/m':
          return message;
        case '/channels/c/messages':
          expect(options?.query?.get('limit')).toBe('100');
          return [message];
        case '/guilds/g':
          return { owner_id: 'owner' };
        case '/guilds/g/roles':
          return [{ id: 'g', permissions: String(permissions) }];
        case '/guilds/g/members/u':
          return { nick: 'nickname' };
        case '/guilds/g/members/b':
          return { roles: [] };
        case '/channels/c':
          return { guild_id: 'g', permission_overwrites: [] };
        default:
          throw new Error('unexpected route');
      }
    });
    expect(await adapter.messages.get(platform, 'c', 'm', 'g')).toMatchObject({
      platform,
      id: 'm',
      guildId: 'g',
      authorName: 'nickname',
      replyPreview: { authorName: 'peer', content: 'prior' },
    });
    await expect(adapter.messages.list('c', undefined, 'g', 'b')).rejects.toMatchObject({ status: 403 });
    permissions |= PERM.READ_MESSAGE_HISTORY;
    expect(await adapter.messages.list('c', undefined, 'g', 'b')).toEqual([message]);
  },
);
