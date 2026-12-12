import { setTimeout as delay } from 'node:timers/promises';
import { REST } from '@discordjs/rest';
import { isPermanentClientError } from '../errors.js';
import type { PlatformName } from '../types.js';
import { fetchChannelPermissions, PERM } from './permissions.js';

export const snowflake = (value: unknown): value is string => typeof value === 'string' && /^\d{1,20}$/.test(value);

export type ReplayGet = (route: `/${string}`, query?: URLSearchParams) => Promise<unknown>;

export interface ChannelInfo {
  id: string;
  type: number;
  guildId?: string;
  parentId?: string;
  ownerId?: string;
  lastMessageId?: string | null;
  name: string;
  locked: boolean;
  flags: number;
  tags: Array<{ id: string; name: string; moderated: boolean }>;
  appliedTags: string[];
}

export interface ThreadChange {
  before?: ChannelInfo;
  after?: ChannelInfo;
  deletedId?: string;
}

export const isThread = (type: number) => [10, 11, 12].includes(type);
export const isForum = (type: number) => type === 15 || type === 16;

export class ChannelApi {
  private readonly known = new Map<string, ChannelInfo>();
  private readonly lookups = new Map<string, Promise<ChannelInfo | undefined>>();
  private readonly immediateRest: REST;

  constructor(
    private readonly rest: REST,
    private readonly platform: PlatformName,
    token: string,
  ) {
    // Typing drops on 429. Topic jobs refresh the source before retrying.
    this.immediateRest = new REST({
      api: rest.options.api,
      version: rest.options.version,
      retries: 0,
      timeout: 5000,
      rejectOnRateLimit: () => true,
    }).setToken(token);
  }

  private remember(raw: unknown, guildId?: string): ChannelInfo | undefined {
    if (!raw || typeof raw !== 'object') return;
    const d = raw as Record<string, unknown>;
    if (!snowflake(d.id)) return;
    const previous = this.known.get(d.id);
    const type = typeof d.type === 'number' ? d.type : previous?.type;
    const name = typeof d.name === 'string' ? d.name : previous?.name;
    if (type === undefined || name === undefined) return;
    const metadata = d.thread_metadata as { locked?: unknown } | undefined;
    const tags = Array.isArray(d.available_tags)
      ? d.available_tags.flatMap((tag: Record<string, unknown> | null) =>
          snowflake(tag?.id) && typeof tag?.name === 'string'
            ? [{ id: tag.id, name: tag.name, moderated: tag.moderated === true }]
            : [],
        )
      : (previous?.tags ?? []);
    const info: ChannelInfo = {
      id: d.id,
      type,
      name,
      guildId: snowflake(d.guild_id) ? d.guild_id : (guildId ?? previous?.guildId),
      parentId: snowflake(d.parent_id) ? d.parent_id : d.parent_id === null ? undefined : previous?.parentId,
      ownerId: snowflake(d.owner_id) ? d.owner_id : previous?.ownerId,
      lastMessageId:
        snowflake(d.last_message_id) || d.last_message_id === null ? d.last_message_id : previous?.lastMessageId,
      locked: typeof metadata?.locked === 'boolean' ? metadata.locked : (previous?.locked ?? false),
      flags: typeof d.flags === 'number' ? d.flags : (previous?.flags ?? 0),
      tags,
      appliedTags: Array.isArray(d.applied_tags) ? d.applied_tags.filter(snowflake) : (previous?.appliedTags ?? []),
    };
    this.known.set(info.id, info);
    this.lookups.delete(info.id);
    return info;
  }

  dispatch(type: string, d: Record<string, unknown>): ThreadChange | undefined {
    if (type === 'READY') {
      this.known.clear();
      this.lookups.clear();
      return;
    }
    if (type === 'GUILD_CREATE' || type === 'THREAD_LIST_SYNC') {
      const guild = snowflake(d.guild_id) ? d.guild_id : snowflake(d.id) ? d.id : undefined;
      for (const list of [d.channels, d.threads]) {
        if (Array.isArray(list)) for (const channel of list) this.remember(channel, guild);
      }
      return;
    }
    if (!snowflake(d.id)) return;
    if (type === 'THREAD_DELETE' || type === 'CHANNEL_DELETE') {
      this.known.delete(d.id);
      this.lookups.set(d.id, Promise.resolve(undefined));
      return { deletedId: d.id };
    }
    if (!['THREAD_CREATE', 'THREAD_UPDATE', 'CHANNEL_CREATE', 'CHANNEL_UPDATE'].includes(type)) return;
    const before = this.known.get(d.id);
    const after = this.remember(d);
    if (after && isThread(after.type)) return { before, after };
  }

  info(id: string, get?: ReplayGet): Promise<ChannelInfo | undefined> {
    const known = this.known.get(id);
    if (known) return Promise.resolve(known);
    if (get && snowflake(id)) {
      return get(`/channels/${id}`).then((raw) => {
        if ((raw as { id?: unknown } | null)?.id === id) return this.known.get(id) ?? this.remember(raw);
      });
    }
    const pending = this.lookups.get(id);
    if (pending) return pending;
    if (!snowflake(id)) return Promise.resolve(undefined);
    const read: Promise<ChannelInfo | undefined> = Promise.resolve()
      .then(() => this.readChannel(id, () => this.lookups.get(id) === read))
      .finally(() => {
        if (this.lookups.get(id) === read) this.lookups.delete(id);
      });
    this.lookups.set(id, read);
    return read;
  }

  private async readChannel(id: string, current: () => boolean): Promise<ChannelInfo | undefined> {
    for (const wait of [0, 250, 1000]) {
      if (wait) await delay(wait);
      if (!current()) return this.known.get(id);
      try {
        const raw = await this.rest.get(`/channels/${id}`);
        if (!current()) return this.known.get(id);
        if ((raw as { id?: unknown } | null)?.id === id) return this.remember(raw);
        return;
      } catch (error) {
        if (isPermanentClientError(error)) return;
      }
    }
  }

  // Read the live name without overwriting the gateway cache with a racing REST response.
  async threadName(id: string): Promise<string | undefined> {
    if (!snowflake(id)) return;
    const raw = (await this.immediateRest.get(`/channels/${id}`)) as { id?: unknown; name?: unknown; type?: unknown };
    if (raw?.id === id && typeof raw.name === 'string' && typeof raw.type === 'number' && isThread(raw.type))
      return raw.name;
  }

  async threadParent(id: string): Promise<{ parentId: string; guildId: string } | undefined> {
    if (!snowflake(id)) return;
    const raw = (await this.immediateRest.get(`/channels/${id}`)) as Record<string, unknown> | null;
    if (
      raw?.id === id &&
      typeof raw.type === 'number' &&
      [10, 11].includes(raw.type) &&
      snowflake(raw.parent_id) &&
      snowflake(raw.guild_id)
    )
      return { parentId: raw.parent_id, guildId: raw.guild_id };
  }

  async activeThreads(
    guild: string,
    get: ReplayGet = (route) => this.immediateRest.get(route),
  ): Promise<ChannelInfo[]> {
    if (!snowflake(guild)) throw new Error('invalid thread guild');
    const data = (await get(`/guilds/${guild}/threads/active`)) as { threads?: unknown } | null;
    return this.inventoryThreads(data?.threads, guild);
  }

  private inventoryThreads(threads: unknown, guild: string): ChannelInfo[] {
    if (!Array.isArray(threads)) throw new Error('invalid active thread listing');
    return threads.map((raw) => {
      if (
        !snowflake(raw?.id) ||
        !snowflake(raw.parent_id) ||
        !snowflake(raw.owner_id) ||
        ![10, 11, 12].includes(raw.type) ||
        typeof raw.name !== 'string' ||
        (raw.guild_id !== undefined && raw.guild_id !== guild) ||
        (raw.last_message_id != null && !snowflake(raw.last_message_id))
      )
        throw new Error('invalid active thread');
      const info = this.known.get(raw.id) ?? this.remember(raw, guild);
      return { ...info!, lastMessageId: raw.last_message_id };
    });
  }

  async archivedThreads(parent: string, guild: string, cutoff: number, get: ReplayGet): Promise<ChannelInfo[]> {
    if (![parent, guild].every(snowflake)) throw new Error('invalid archive location');
    const query = new URLSearchParams({ limit: '100' });
    const found = new Map<string, ChannelInfo>();
    for (let page = 0; page < 5; page++) {
      const raw = (await get(`/channels/${parent}/threads/archived/public`, query)) as {
        threads?: Array<{ thread_metadata?: { archive_timestamp?: string } }>;
        has_more?: boolean;
      } | null;
      const threads = this.inventoryThreads(raw?.threads, guild);
      let oldest = Infinity;
      for (const [index, thread] of threads.entries()) {
        const archived = Date.parse(raw?.threads?.[index]?.thread_metadata?.archive_timestamp ?? '');
        if (!Number.isFinite(archived) || archived > oldest || thread.parentId !== parent || thread.type === 12) {
          throw new Error('invalid archived thread listing');
        }
        oldest = archived;
        if (archived >= cutoff) found.set(thread.id, thread);
      }
      if (raw?.has_more === false || oldest < cutoff) return [...found.values()];
      const before = query.get('before');
      if (raw?.has_more !== true || !Number.isFinite(oldest) || (before !== null && oldest + 1 >= Date.parse(before)))
        break;
      query.set('before', new Date(oldest + 1).toISOString());
    }
    throw new Error('incomplete archived thread listing');
  }

  async createThread(parent: ChannelInfo, name: string, message?: string): Promise<ChannelInfo> {
    const path = message
      ? (`/channels/${parent.id}/messages/${message}/threads` as const)
      : (`/channels/${parent.id}/threads` as const);
    let thread: ChannelInfo | undefined;
    try {
      const data = await this.immediateRest.post(path, { body: message ? { name } : { name, type: 11 } });
      thread = this.remember(data, parent.guildId);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (
        !message ||
        ![160004, '160004', 'THREAD_ALREADY_CREATED_FOR_MESSAGE', 'THREAD_ALREADY_CREATED'].includes(
          code as string | number,
        )
      )
        throw error;
      const data = await this.rest.get(`/channels/${message}`);
      if ((data as { id?: unknown } | null)?.id === message) thread = this.remember(data, parent.guildId);
    }
    if (
      !thread ||
      ![10, 11].includes(thread.type) ||
      thread.parentId !== parent.id ||
      (message !== undefined && thread.id !== message)
    )
      throw new Error('invalid created thread');
    return thread;
  }

  async renameThread(id: string, name: string): Promise<void> {
    await this.immediateRest.patch(`/channels/${id}`, { body: { name } });
  }

  async typing(channel: string): Promise<void> {
    await this.immediateRest.post(`/channels/${channel}/typing`);
  }

  async topic(channel: string): Promise<{ topic: string | null; type: number }> {
    const data = (await this.rest.get(`/channels/${channel}`)) as { id?: unknown; topic?: unknown; type?: unknown };
    if (
      data?.id !== channel ||
      typeof data.type !== 'number' ||
      ![0, 5, 15, 16].includes(data.type) ||
      (data.topic != null && typeof data.topic !== 'string')
    )
      throw new Error('invalid topic channel');
    return { type: data.type, topic: data.topic || null };
  }

  async setTopic(channel: string, topic: string | null): Promise<string | null> {
    const data = (await this.immediateRest.patch(`/channels/${channel}`, { body: { topic } })) as {
      id?: unknown;
      topic?: unknown;
    };
    if (data?.id !== channel || (data.topic != null && typeof data.topic !== 'string'))
      throw new Error('invalid updated topic');
    return data.topic || null;
  }

  async pins(channel: string, guild: string | undefined, bot: string): Promise<Map<string, number>> {
    // Fluxer forum channels can return 400 INVALID_CHANNEL_TYPE when listing pins.
    const checkHistory = async () => {
      const required = PERM.VIEW_CHANNEL | PERM.READ_MESSAGE_HISTORY;
      const permissions = await fetchChannelPermissions((route) => this.rest.get(route), guild, bot, channel);
      if ((permissions & required) !== required) throw new Error('pin history is unavailable');
    };
    await checkHistory();
    const pins = new Map<string, number>();
    let cursor: string | undefined;
    let overlap: string | undefined;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ limit: '50' });
      if (cursor) query.set('before', cursor);
      const data = (await this.rest.get(`/channels/${channel}/messages/pins`, { query })) as {
        has_more?: unknown;
        items?: Array<{ pinned_at: string; message?: { id?: unknown } }>;
      };
      if (
        typeof data?.has_more !== 'boolean' ||
        !Array.isArray(data.items) ||
        data.items.length > 50 ||
        (overlap && !data.items.some((pin) => pin?.message?.id === overlap))
      ) {
        throw new Error('incomplete pin history');
      }
      let previous = cursor ? Date.parse(cursor) : Infinity;
      for (const pin of data.items) {
        const timestamp = Date.parse(pin?.pinned_at);
        const id = pin?.message?.id;
        if (!snowflake(id) || !Number.isFinite(timestamp) || timestamp > previous)
          throw new Error('invalid pin history');
        pins.set(id, timestamp);
        previous = timestamp;
      }
      if (!data.has_more) {
        await checkHistory();
        return pins;
      }
      // Overlap one timestamp group to avoid skipping pins tied at the page boundary.
      const last = data.items.at(-1);
      const next = data.items.findLast((pin) => Date.parse(pin.pinned_at) > previous)?.pinned_at;
      if (!next || next === cursor || !last) throw new Error('truncated pin history');
      cursor = next;
      overlap = last.message!.id as string;
    }
    throw new Error('pin history page limit exceeded');
  }

  async messagePinned(channel: string, message: string): Promise<boolean> {
    const data = (await this.rest.get(`/channels/${channel}/messages/${message}`)) as {
      id?: unknown;
      channel_id?: unknown;
      pinned?: unknown;
    };
    if (data?.id !== message || data.channel_id !== channel || typeof data.pinned !== 'boolean') {
      throw new Error('invalid message pin state');
    }
    return data.pinned;
  }

  async setPin(channel: string, message: string, pinned: boolean): Promise<void> {
    const path = this.platform === 'discord' ? 'messages/pins' : 'pins';
    const route = `/channels/${channel}/${path}/${message}` as const;
    if (pinned) await this.rest.put(route);
    else await this.rest.delete(route);
  }
}
