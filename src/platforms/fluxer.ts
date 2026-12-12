import { REST } from '@discordjs/rest';
import type { PlatformLimits } from './adapter.js';
import { BaseAdapter, type PlatformHandlers } from './base.js';
import { DEFAULT_MEDIA, type MediaBases } from './normalize.js';
import type { WebhookClient } from './webhook.js';

export class FluxerAdapter extends BaseAdapter<'fluxer'> {
  /** Use the API origin for webhooks. The web app origin returns 403 INVALID_API_ORIGIN. */
  constructor(
    token: string,
    apiBase: string,
    webhooks: WebhookClient,
    limits: PlatformLimits,
    adminIds: string[],
    webhookReply: boolean,
    media: MediaBases = DEFAULT_MEDIA,
    commandPrefix = '!bridge',
  ) {
    const m = /^(.*)\/v(\d+)$/.exec(apiBase.replace(/\/$/, ''));
    if (!m) throw new Error('FLUXER_API_BASE must end with /v<number>');
    const rest = new REST({ api: m[1], version: m[2], authPrefix: 'Bot' }).setToken(token);
    super('fluxer', token, rest, webhooks, limits, adminIds, webhookReply, media, commandPrefix);
  }

  start(h: PlatformHandlers): Promise<void> {
    return this.startGateway(h, {
      intents: 0, // Fluxer has no intents
      version: this.rest.options.version,
      voiceEncryptionCapable: true,
    });
  }
}
