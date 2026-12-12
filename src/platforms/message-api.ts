import { setTimeout as delay } from 'node:timers/promises';
import { RateLimitError, REST, type ResponseLike } from '@discordjs/rest';
import { WebhookError } from '../errors.js';
import type { Emoji, IncomingMessage, PlatformName } from '../types.js';
import { type ReplayGet, snowflake } from './channel-api.js';
import { DEFAULT_MEDIA, type MediaBases, normalizeMessage, type RawMessage } from './normalize.js';
import { fetchChannelPermissions, PERM } from './permissions.js';

export class InvalidSourceMessage extends Error {
  constructor() {
    super('invalid source message');
  }
}

export interface HistoryMessage {
  id: string;
  timestamp: string;
  content: string;
  webhook_id?: string | null;
  attachments: Array<{ id: string }>;
}

export interface ReplayEntry {
  id: string;
  time: number;
  message?: IncomingMessage;
}

type ReplayQuery = { limit: number; before?: string };

type Route = `/${string}`;

export function historyStatus(error: unknown): number | undefined {
  return error instanceof RateLimitError ? 429 : (error as { status?: number } | null)?.status;
}

export const emojiKey = (emoji: Emoji): string => (emoji.id ? emoji.name + ':' + emoji.id : emoji.name);

export function isUnknownEmoji(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 10014 || code === '10014' || code === 'UNKNOWN_EMOJI';
}

type GuildEmoji = { name: string; id: string; available?: boolean };

export class MessageApi {
  private readonly emojiCache = new Map<string, { expires: number; emojis: GuildEmoji[] }>();
  private readonly emojiRequests = new Map<string, Promise<GuildEmoji[]>>();

  private readonly historyRest: REST;
  private historyTail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly rest: REST,
    private readonly media: MediaBases = DEFAULT_MEDIA,
    token?: string,
  ) {
    this.historyRest = new REST({
      api: rest.options.api,
      version: rest.options.version,
      retries: 0,
      timeout: 5000,
      rejectOnRateLimit: () => true,
      makeRequest: async (url, init) => {
        const response = await rest.options.makeRequest(url, init);
        if (response.status !== 429 || !response.headers.get('content-type')?.includes('application/json'))
          return response;
        const text = await response.text();
        const headers = new Headers(Array.from(response.headers));
        try {
          const body = JSON.parse(text);
          if (typeof body.retry_after === 'number' && Number.isFinite(body.retry_after) && body.retry_after > 0) {
            headers.set('Retry-After', String(body.retry_after));
          }
          if (body.global === true) headers.set('X-RateLimit-Global', 'true');
        } catch {
          /* Keep the original headers on malformed responses. */
        }
        return new Response(text, { status: 429, headers }) as unknown as ResponseLike;
      },
    });
    if (token) this.historyRest.setToken(token);
  }

  async replayGet(route: Route, query: URLSearchParams | undefined, deadline: number): Promise<unknown> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new WebhookError(408);
    const signal = AbortSignal.timeout(remaining);
    const expired = () => new WebhookError(408);
    let onTimeout!: () => void;
    const timeout = new Promise<never>((_, reject) => {
      onTimeout = () => reject(expired());
      signal.addEventListener('abort', onTimeout, { once: true });
    });
    try {
      for (;;) {
        const request = this.historyTail.then(() => {
          if (signal.aborted || Date.now() >= deadline) throw expired();
          return this.historyRest.get(route, { query, signal });
        });
        // Serialize HTTP requests per bot, yielding the slot during rate-limit waits.
        this.historyTail = request.catch(() => undefined);
        try {
          return await Promise.race([request, timeout]);
        } catch (error) {
          if (historyStatus(error) !== 429) throw error;
          const wait =
            error instanceof RateLimitError
              ? Math.max(50, error.retryAfter, error.timeToReset, error.sublimitTimeout)
              : 250;
          if (Date.now() + wait >= deadline) throw error;
          await Promise.race([delay(wait), timeout]);
        }
      }
    } finally {
      signal.removeEventListener('abort', onTimeout);
    }
  }

  private async replayPage(
    get: ReplayGet,
    platform: PlatformName,
    channel: string,
    guild: string,
    params: ReplayQuery,
  ): Promise<ReplayEntry[]> {
    const query = new URLSearchParams({ limit: String(params.limit) });
    if (params.before) query.set('before', params.before);
    const raw = await get(`/channels/${channel}/messages`, query);
    if (!Array.isArray(raw) || raw.length > params.limit) throw new InvalidSourceMessage();
    let previous = params.before === undefined ? undefined : BigInt(params.before);
    return raw.map((entry: RawMessage & { timestamp?: string }) => {
      if (
        !snowflake(entry?.id) ||
        entry.channel_id !== channel ||
        (entry.guild_id !== undefined && entry.guild_id !== guild)
      )
        throw new InvalidSourceMessage();
      const id = BigInt(entry.id);
      if (previous !== undefined && id >= previous) {
        throw new InvalidSourceMessage();
      }
      previous = id;
      const time = Date.parse(entry.timestamp ?? '');
      if (
        !Number.isFinite(time) ||
        ((entry.type === undefined || [0, 19].includes(entry.type)) &&
          (!snowflake(entry.author?.id) || typeof entry.content !== 'string' || !Array.isArray(entry.attachments)))
      ) {
        throw new InvalidSourceMessage();
      }
      return { id: entry.id, time, message: normalizeMessage(platform, { ...entry, guild_id: guild }, this.media) };
    });
  }

  async replayHistory(
    platform: PlatformName,
    channel: string,
    guild: string,
    bot: string,
    request:
      | { kind: 'baseline'; before: string }
      | { kind: 'catchup'; after: string; before: string }
      | { kind: 'backfill'; count: number; before?: string },
    get: ReplayGet = (route, query) => this.replayGet(route, query, deadline),
    deadline = Date.now() + 5000,
  ): Promise<{ entries: ReplayEntry[]; last: string; more: boolean }> {
    if (![channel, guild, bot].every(snowflake)) throw new InvalidSourceMessage();
    const permissions = await fetchChannelPermissions(get, guild, bot, channel);
    const required = PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY;
    if ((permissions & required) !== required) throw new WebhookError(403);
    const page = (params: ReplayQuery) => this.replayPage(get, platform, channel, guild, params);
    if (request.kind === 'baseline') {
      return { entries: [], last: (await page({ limit: 1, before: request.before }))[0]?.id ?? '0', more: false };
    }
    const after = request.kind === 'catchup' ? BigInt(request.after) : undefined;
    const count = request.kind === 'catchup' ? 200 : request.count;
    const entries: ReplayEntry[] = [];
    let before = request.before;
    let more = false;
    while (entries.length < count) {
      const limit = Math.min(100, count - entries.length);
      const next = await page({ limit, before });
      entries.push(...next.filter(({ id }) => after === undefined || BigInt(id) > after));
      const oldest = next.at(-1);
      if (!oldest || (after !== undefined && BigInt(oldest.id) <= after)) break;
      before = oldest.id;
      if (next.length < limit) {
        const older = (await page({ limit: 1, before }))[0];
        if (older && (after === undefined || BigInt(older.id) > after)) throw new WebhookError(409);
        break;
      }
    }
    if (after !== undefined && entries.length === count) {
      const older = (await page({ limit: 1, before }).catch(() => []))[0];
      more = !!older && BigInt(older.id) > after;
    }
    const last = entries[0]?.id ?? (request.kind === 'catchup' ? request.after : '0');
    return { entries: entries.reverse(), last, more };
  }

  async get(
    platform: PlatformName,
    channel: string,
    message: string,
    guild?: string,
  ): Promise<IncomingMessage | undefined> {
    const raw = (await this.rest.get(`/channels/${channel}/messages/${message}`)) as RawMessage;
    if (raw?.id !== message || raw.channel_id !== channel) throw new InvalidSourceMessage();
    if (!raw.member && guild && raw.author && !raw.webhook_id) {
      raw.member = await this.rest.get(`/guilds/${guild}/members/${raw.author.id}`).then(
        (member) => member as RawMessage['member'],
        () => undefined,
      );
    }
    try {
      const normalized = normalizeMessage(platform, { ...raw, guild_id: raw.guild_id ?? guild }, this.media);
      if (normalized && typeof normalized.content === 'string' && typeof normalized.authorId === 'string')
        return normalized;
    } catch {
      // Treat malformed payloads as unavailable for replay.
    }
    throw new InvalidSourceMessage();
  }

  async list(channel: string, before?: string, guild?: string, bot?: string): Promise<HistoryMessage[]> {
    const query = new URLSearchParams({ limit: '100' });
    if (before) query.set('before', before);
    // A successful list response can still omit history when the bot lacks permission.
    if (!before) {
      const permissions = bot
        ? await fetchChannelPermissions((route) => this.rest.get(route), guild, bot, channel)
        : 0n;
      const required = PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY;
      if ((permissions & required) !== required) throw new WebhookError(403);
    }
    const messages = (await this.rest.get(`/channels/${channel}/messages`, { query })) as HistoryMessage[];
    if (
      !Array.isArray(messages) ||
      messages.some(
        (message) =>
          typeof message?.id !== 'string' ||
          typeof message.content !== 'string' ||
          !Number.isFinite(Date.parse(message.timestamp)) ||
          !Array.isArray(message.attachments) ||
          message.attachments.some((attachment) => typeof attachment?.id !== 'string'),
      )
    ) {
      throw new WebhookError(409);
    }
    return messages;
  }

  async remove(channel: string, message: string): Promise<void> {
    await this.rest.delete(('/channels/' + channel + '/messages/' + message) as Route);
  }

  async matchingEmoji(guild: string | undefined, emoji: Emoji): Promise<string | undefined> {
    if (!emoji.id) return emoji.name;
    if (!guild) return;
    const find = (emojis: GuildEmoji[]) => emojis.find((item) => item.name === emoji.name && item.available !== false);
    const cached = this.emojiCache.get(guild);
    const hit = cached && cached.expires > Date.now() ? find(cached.emojis) : undefined;
    if (hit) return emojiKey(hit);

    let request = this.emojiRequests.get(guild);
    if (!request) {
      request = this.rest
        .get(`/guilds/${guild}/emojis`)
        .then((result) => {
          const emojis = result as GuildEmoji[];
          const now = Date.now();
          for (const [id, entry] of this.emojiCache) {
            if (entry.expires <= now) this.emojiCache.delete(id);
          }
          this.emojiCache.set(guild, { expires: now + 60_000, emojis });
          return emojis;
        })
        .finally(() => {
          this.emojiRequests.delete(guild);
        });
      this.emojiRequests.set(guild, request);
    }
    const match = find(await request);
    return match && emojiKey(match);
  }

  invalidateEmoji(guild: string, failedKey: string): void {
    // A concurrent refresh may already have replaced the stale ID.
    if (this.emojiCache.get(guild)?.emojis.some((emoji) => emojiKey(emoji) === failedKey)) {
      this.emojiCache.delete(guild);
    }
  }

  async reactors(channel: string, message: string, emoji: string): Promise<string[]> {
    const users = (await this.rest.get(this.reactionRoute(channel, message, emoji), {
      query: new URLSearchParams({ limit: '2' }),
    })) as Array<{ id: string }>;
    return users.map((user) => user.id);
  }

  async react(channel: string, message: string, emoji: string, add: boolean): Promise<void> {
    const route = (this.reactionRoute(channel, message, emoji) + '/@me') as Route;
    if (add) await this.rest.put(route);
    else await this.rest.delete(route);
  }

  private reactionRoute(channel: string, message: string, emoji: string): `/${string}` {
    // Encode the whole emoji segment, including the colon in Fluxer custom emoji names.
    return ('/channels/' +
      channel +
      '/messages/' +
      message +
      '/reactions/' +
      encodeURIComponent(emoji)) as `/${string}`;
  }
}
