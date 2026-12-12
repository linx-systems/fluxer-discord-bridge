import { REST } from '@discordjs/rest';
import { Routes } from 'discord-api-types/v10';
import { CONFIG_KEYS } from '../commands.js';
import { errMessage } from '../errors.js';
import type { PlatformLimits } from './adapter.js';
import { BaseAdapter, type PlatformHandlers } from './base.js';
import { isThread } from './channel-api.js';
import { DEFAULT_MEDIA } from './normalize.js';
import { canManageBridgeInChannel, parsePermissions } from './permissions.js';
import type { WebhookClient } from './webhook.js';

// Guilds | GuildMessages | GuildMessageReactions | GuildMessageTyping | MessageContent (privileged, enable it in the developer portal)
const INTENTS = (1 << 0) | (1 << 7) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 15);

interface BridgeInteraction {
  id: string;
  token: string;
  application_id: string;
  channel_id: string;
  guild_id?: string;
  member?: { user: { id: string }; permissions?: string };
  user?: { id: string };
  data: { options?: Array<{ name: string; options?: Array<{ name: string; value: string | number }> }> };
}

interface DiscordHandlers extends PlatformHandlers {
  onCommand: (c: {
    channelId: string;
    guildId?: string;
    userId: string;
    isAdmin: boolean;
    sub?: string;
    args: string[];
  }) => Promise<string>;
}

const BRIDGE_COMMAND = {
  name: 'bridge',
  description: 'Manage the Fluxer bridge',
  dm_permission: false,
  options: [
    {
      type: 1,
      name: 'link',
      description: 'Generate a pairing code or redeem a code from Fluxer',
      options: [
        {
          type: 3,
          name: 'code',
          description: 'Enter a code from Fluxer or leave blank to generate one',
          required: false,
        },
      ],
    },
    {
      type: 1,
      name: 'confirm',
      description: 'Confirm the pairing in the source channel',
      options: [{ type: 3, name: 'code', description: 'Confirmation ID from the pairing request', required: true }],
    },
    { type: 1, name: 'unlink', description: 'Unlink this channel' },
    { type: 1, name: 'status', description: 'Show the link and its settings' },
    {
      type: 1,
      name: 'backfill',
      description: 'Silently copy recent messages from this channel',
      options: [
        {
          type: 4,
          name: 'count',
          description: 'Number of messages to inspect',
          min_value: 1,
          max_value: 200,
          required: true,
        },
      ],
    },
    {
      type: 1,
      name: 'config',
      description: 'Show or change a setting',
      options: [
        {
          type: 3,
          name: 'key',
          description: 'Setting',
          required: false,
          choices: CONFIG_KEYS.map((v) => ({ name: v, value: v })),
        },
        {
          type: 3,
          name: 'value',
          description: 'on or off',
          required: false,
          choices: [
            { name: 'on', value: 'on' },
            { name: 'off', value: 'off' },
          ],
        },
      ],
    },
    { type: 1, name: 'help', description: 'Show bridge commands' },
  ],
};

export class DiscordAdapter extends BaseAdapter<'discord'> {
  constructor(
    token: string,
    webhooks: WebhookClient,
    limits: PlatformLimits,
    adminIds: string[],
    // Discord webhook executes ignore message_reference, replies fall back to a quote line.
    webhookReply = false,
  ) {
    super(
      'discord',
      token,
      new REST({ version: '10' }).setToken(token),
      webhooks,
      limits,
      adminIds,
      webhookReply,
      DEFAULT_MEDIA,
      '/bridge',
    );
  }

  async refreshMedia(urls: string[]): Promise<string[]> {
    const response = (await this.rest.post('/attachments/refresh-urls', { body: { attachment_urls: urls } })) as {
      refreshed_urls: Array<{ original: string; refreshed: string }>;
    };
    const byOriginal = new Map((response.refreshed_urls ?? []).map(({ original, refreshed }) => [original, refreshed]));
    return urls.map((url) => byOriginal.get(url) ?? url);
  }

  start(h: DiscordHandlers): Promise<void> {
    return this.startGateway(
      h,
      { intents: INTENTS, version: '10' },
      {
        afterReady: (d) => {
          this.rest
            .put(Routes.applicationCommands(d.application.id), { body: [BRIDGE_COMMAND] })
            .catch((e) => h.log(`command registration failed: ${errMessage(e)}`));
        },
        handleInteraction: ({ t, d }) => {
          if (t !== 'INTERACTION_CREATE' || d.type !== 2 || d.data?.name !== 'bridge') return false;
          void this.handleInteraction(d as BridgeInteraction, h).catch(() => h.log('interaction failed'));
          return true;
        },
      },
    );
  }

  private async handleInteraction(d: BridgeInteraction, h: DiscordHandlers): Promise<void> {
    const user = d.member?.user ?? d.user;
    if (!user || !d.channel_id) return;
    const sub = d.data.options?.[0];
    const byName = new Map((sub?.options ?? []).map((o) => [o.name, o.value]));
    const args =
      sub?.name === 'link' || sub?.name === 'confirm'
        ? [byName.get('code')]
        : sub?.name === 'config'
          ? [byName.get('key'), byName.get('value')]
          : sub?.name === 'backfill'
            ? [byName.get('count')]
            : [];
    await this.rest.post(Routes.interactionCallback(d.id, d.token), {
      body: { type: 5, data: { flags: 64 } },
      auth: false,
    });
    let text: string;
    try {
      const channel = await this.channels.info(d.channel_id);
      const isAdmin =
        channel && isThread(channel.type)
          ? await this.isAdmin(d.guild_id, user.id, d.channel_id)
          : this.adminIds.has(user.id) || canManageBridgeInChannel(parsePermissions(d.member?.permissions));
      text = await h.onCommand({
        channelId: d.channel_id,
        guildId: d.guild_id,
        userId: user.id,
        isAdmin,
        sub: sub?.name,
        args: args.filter((a) => a !== undefined).map(String),
      });
    } catch (e) {
      h.log(`command failed: ${errMessage(e)}`);
      text = 'The bridge could not complete that command.';
    }
    await this.rest
      .patch(Routes.webhookMessage(d.application_id, d.token, '@original'), {
        body: { content: text, allowed_mentions: { parse: [] } },
        auth: false,
      })
      .catch((e) => h.log(`interaction reply failed: ${errMessage(e)}`));
  }
}
