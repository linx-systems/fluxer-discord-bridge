import { setTimeout as delay } from 'node:timers/promises';
import { errMessage, WebhookError } from '../errors.js';
import type { PlatformAdapter } from '../platforms/adapter.js';
import { type ChannelInfo, isForum, type ReplayGet, snowflake } from '../platforms/channel-api.js';
import { historyStatus } from '../platforms/message-api.js';
import type { Store } from '../store/store.js';
import type {
  BackfillResult,
  CommandContext,
  IncomingMessage,
  Link,
  MessageEvent,
  PlatformName,
  ReplayOptions,
} from '../types.js';

// Messages older than this are never replayed.
const MAX_AGE = 24 * 60 * 60 * 1000;
// Total time for one history read, retries included.
const HISTORY_BUDGET = 120_000;
const HISTORY_CONCURRENCY = 4;
const BACKFILL_BUDGET = 5000;
// Cursor key of the per-guild thread scan. Real channel ids are never empty.
const THREAD_INVENTORY = '';
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// Discord and Fluxer use the same epoch and put the time above the low 22 bits.
const firstIdAt = (time: number) => String(BigInt(Math.max(0, time - 1420070400000)) << 22n);

function historyFailure(error: unknown): string {
  const status = historyStatus(error);
  if (status === 429) return 'HTTP 429 (rate limited)';
  if (status === 401 || status === 403) return `HTTP ${status} (missing permission)`;
  return error instanceof WebhookError || status !== undefined ? errMessage(error) : 'history unavailable';
}

// One recovery run per gateway READY. Live traffic waits on `channels` so it cannot overtake older history.
interface Pass {
  started: number;
  before: string;
  invalidated: ReturnType<typeof latch>;
  channels: Map<string, Promise<void>>;
  guilds: Map<string, Promise<void>>;
  metadataReads: Map<string, Promise<unknown>>;
}

interface CatchupRelay {
  handleMessage(message: IncomingMessage, accepted?: (full: boolean) => void): Promise<void>;
  handleEvent(event: MessageEvent): Promise<void>;
  queueMessage(
    message: IncomingMessage,
    replay?: ReplayOptions,
    current?: () => boolean,
  ): Promise<{ status: 'queued' | 'ignored' | 'full'; link?: Link }>;
  drainDirection(id: number, from: PlatformName): Promise<void>;
}

/** Replays messages missed while the bridge was offline and keeps live intake ordered behind that replay. */
export class Catchup {
  private readonly first = { discord: latch(), fluxer: latch() };
  private readonly passes = new Map<PlatformName, Pass>();
  private readonly intake = new Map<string, Promise<void>>();
  private readonly historyWaiters: Array<() => void> = [];
  private activeHistoryReads = 0;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly adapters: Record<PlatformName, PlatformAdapter>,
    private readonly bridge: CatchupRelay,
    private readonly log: (message: string) => void,
  ) {}

  ready(from: PlatformName): Promise<void> {
    if (this.stopped || this.store.closed) return Promise.resolve();
    this.invalidatePass(from);
    const started = this.store.outboxTime();
    const pass: Pass = {
      started,
      before: firstIdAt(started),
      invalidated: latch(),
      channels: new Map(),
      guilds: new Map(),
      metadataReads: new Map(),
    };
    this.passes.set(from, pass);
    const guilds = new Map<string, Link[]>();
    for (const link of this.store.allLinks()) {
      if (!link.settings.enabled || !link.settings.catchup) continue;
      const side = link.sides[from];
      if (!side.guildId) continue;
      const version = this.store.catchupVersion(link.id);
      pass.channels.set(
        side.channelId,
        Promise.race([this.recover(pass, link, from, side.channelId, version), pass.invalidated.promise]),
      );
      if (link.settings.threads) {
        for (const child of this.store.childLinks(link.id)) {
          const channel = child.sides[from].channelId;
          if (snowflake(channel))
            pass.channels.set(
              channel,
              Promise.race([this.recover(pass, link, from, channel, version, true), pass.invalidated.promise]),
            );
        }
        const links = guilds.get(side.guildId) ?? [];
        links.push(link);
        guilds.set(side.guildId, links);
      }
    }
    const scans = [...guilds].map(([guild, links]) => this.inventory(pass, from, guild, links));
    this.first[from].resolve();
    return Promise.all([...pass.channels.values(), ...scans]).then(() => undefined);
  }

  private invalidatePass(from: PlatformName): void {
    const pass = this.passes.get(from);
    this.passes.delete(from);
    pass?.invalidated.resolve();
  }

  stop(): void {
    this.stopped = true;
    this.invalidatePass('discord');
    this.invalidatePass('fluxer');
    this.first.discord.resolve();
    this.first.fluxer.resolve();
  }

  private async gate(from: PlatformName, channel: string, guild?: string): Promise<Pass | undefined> {
    await this.first[from].promise;
    while (!this.stopped) {
      const pass = this.passes.get(from);
      if (!pass) return;
      if (!pass.channels.has(channel) && guild) await pass.guilds.get(guild);
      // An inventory can add a gate for a thread that had no mapping when READY arrived.
      await pass.channels.get(channel);
      if (this.passes.get(from) === pass) return pass;
    }
  }

  // Per channel, a message is handled in arrival order. The cursor advances once the outbox has handled the message, also when its queue is full.
  async live(message: IncomingMessage): Promise<void> {
    const { platform: from, channelId: channel, guildId: guild } = message;
    if (this.stopped || this.store.closed) return;
    const key = from + ':' + channel;
    const previous = this.intake.get(key);
    const accepted = latch();
    this.intake.set(key, accepted.promise);
    try {
      await previous;
      const pass = await this.gate(from, channel, guild);
      if (this.stopped || this.store.closed) return;
      await this.bridge.handleMessage(message, (full) => {
        if (pass && this.passes.get(from) === pass && !this.stopped && !this.store.closed) {
          const link = this.store.linkByChannel(from, channel);
          if (link?.settings.enabled && link.settings.catchup && snowflake(message.id)) {
            const id = link.parentId ?? link.id;
            if (full) this.log(`catchup live gap ${from} channel=${channel}: outbox full`);
            this.store.advanceCatchup(id, from, channel, message.id);
          }
        }
        accepted.resolve();
      });
    } finally {
      accepted.resolve();
      if (this.intake.get(key) === accepted.promise) this.intake.delete(key);
    }
  }

  async event(event: MessageEvent): Promise<void> {
    const target = event.kind === 'bulk-delete' ? event : event.message;
    const { platform: from, channelId: channel, guildId: guild } = target;
    // Wait for the live message accepted just before, so an edit or delete never overtakes its create.
    const pending = this.intake.get(from + ':' + channel);
    await this.gate(from, channel, guild);
    await pending;
    if (!this.stopped && !this.store.closed) await this.bridge.handleEvent(event);
  }

  private async inventory(pass: Pass, from: PlatformName, guild: string, links: Link[]): Promise<void> {
    const parents = new Map(
      links.map((link) => [
        link.sides[from].channelId,
        {
          link,
          version: this.store.catchupVersion(link.id),
        },
      ]),
    );
    const registration = latch();
    pass.guilds.set(guild, Promise.race([registration.promise, pass.invalidated.promise]));
    const work: Promise<void>[] = [];
    try {
      const channels = this.adapters[from].channels;
      if (!channels) throw new Error('thread inventory unavailable');
      const active = () => !this.stopped && !this.store.closed && this.passes.get(from) === pass;
      const threads = await this.readHistory(pass, from, active, (get) => channels.activeThreads(guild, get));
      if (!active() || !threads) return;
      for (const thread of threads) {
        const parent = parents.get(thread.parentId ?? '');
        if (!parent || thread.guildId !== guild || thread.type === 12 || pass.channels.has(thread.id)) continue;
        const task = this.recoverThread(pass, parent.link, from, thread, parent.version);
        pass.channels.set(thread.id, Promise.race([task, pass.invalidated.promise]));
        work.push(task);
      }
      for (const { link, version } of parents.values()) {
        if (this.current(pass, link.id, from, version, true)) {
          this.store.advanceCatchup(link.id, from, THREAD_INVENTORY, String(BigInt(pass.before) - 1n));
        }
      }
    } catch (error) {
      this.log(`catchup thread inventory skipped ${from} guild=${guild}: ${historyFailure(error)}`);
    } finally {
      registration.resolve();
    }
    await Promise.all(work);
  }

  private async recoverThread(
    pass: Pass,
    link: Link,
    from: PlatformName,
    thread: ChannelInfo,
    version: number,
  ): Promise<void> {
    if (!this.current(pass, link.id, from, version, true) || this.store.threadRetired(from, thread.id)) return;
    const old = this.store.catchupCursor(link.id, from, thread.id);
    // A thread without messages reports a null last message.
    const snapshot = thread.lastMessageId === null ? '0' : thread.lastMessageId;
    if (snapshot !== undefined && old !== undefined && BigInt(snapshot) <= BigInt(old)) return;
    const existing = this.store.linkByChannel(from, thread.id);
    // A thread opened by the bridge's own bot or webhook is a copy, not a source.
    if (
      !existing &&
      (thread.ownerId === this.adapters[from].botUserId() ||
        (thread.ownerId && this.store.isOwnWebhook(from, thread.ownerId)))
    )
      return;
    // No cursor yet: a thread active since the last scan is replayed from that scan, an older one is only marked as seen.
    if (old === undefined) {
      const previousScan = this.store.catchupCursor(link.id, from, THREAD_INVENTORY);
      if (previousScan && !existing && (snapshot === undefined || BigInt(snapshot) > BigInt(previousScan))) {
        this.store.advanceCatchup(link.id, from, thread.id, previousScan);
      } else if (snapshot !== undefined && BigInt(snapshot) < BigInt(pass.before)) {
        this.store.advanceCatchup(link.id, from, thread.id, snapshot);
        return;
      }
    }
    // A newly discovered thread may be anchored to a message still being recovered.
    if (!existing) await pass.channels.get(link.sides[from].channelId);
    await this.recover(pass, link, from, thread.id, version, true);
  }

  private current(pass: Pass, root: number, from: PlatformName, version: number, thread = false): boolean {
    if (
      this.stopped ||
      this.store.closed ||
      this.passes.get(from) !== pass ||
      this.store.catchupVersion(root) !== version
    )
      return false;
    const settings = this.store.linkById(root)?.settings;
    return !!(settings?.enabled && settings.catchup && (!thread || settings.threads));
  }

  private reader(from: PlatformName, deadline: number, pass?: Pass): ReplayGet {
    return (route, query) => {
      const get = () => this.adapters[from].messages.replayGet(route, query, deadline);
      // Guild and channel metadata is shared across a pass, so many channels do not repeat the same GET.
      const metadata =
        (route.startsWith('/guilds/') && !route.endsWith('/threads/active')) || /^\/channels\/\d+$/.test(route);
      if (!pass || query || !metadata) return get();
      let cached = pass.metadataReads.get(route);
      if (!cached) {
        cached = get().catch((error) => {
          pass.metadataReads.delete(route);
          throw error;
        });
        pass.metadataReads.set(route, cached);
      }
      return cached;
    };
  }

  private async recover(
    pass: Pass,
    root: Link,
    from: PlatformName,
    channel: string,
    version: number,
    thread = false,
  ): Promise<void> {
    const current = () =>
      this.current(pass, root.id, from, version, thread) && (!thread || !this.store.threadRetired(from, channel));
    const adapter = this.adapters[from];
    const directions = new Set<number>();
    try {
      if (!current()) return;
      const side = root.sides[from];
      const bot = adapter.botUserId();
      const guild = side.guildId;
      if (!bot || !guild) throw new Error('catchup identity unavailable');
      const cursor = this.store.catchupCursor(root.id, from, channel);
      const cutoff = pass.started - MAX_AGE;
      // Never reach back past MAX_AGE, even if the cursor is older.
      const earliest = String(BigInt(firstIdAt(cutoff)) - 1n);
      const after = cursor === undefined || BigInt(cursor) < BigInt(earliest) ? earliest : cursor;
      const history = await this.readHistory(pass, from, current, async (get) => {
        if (!thread) {
          const parent = await adapter.channels?.info(channel, get);
          if (!parent) throw new Error('channel lookup unavailable');
          // A forum has no messages of its own. Its posts are recovered as threads.
          if (isForum(parent.type)) return;
        }
        return adapter.messages.replayHistory(
          from,
          channel,
          guild,
          bot,
          cursor === undefined
            ? { kind: 'baseline', before: pass.before }
            : { kind: 'catchup', after, before: pass.before },
          get,
        );
      });
      if (!history) return;
      if (!current()) return;
      for (const entry of history.entries) {
        if (entry.message && entry.time >= cutoff) {
          const result = await this.bridge.queueMessage(entry.message, {}, current);
          if (!current()) return;
          if (result.status === 'full') throw new Error('catchup queue full');
          if (result.link) directions.add(result.link.id);
        }
        this.store.advanceCatchup(root.id, from, channel, entry.id);
      }
      this.store.advanceCatchup(root.id, from, channel, history.last);
      if (history.more)
        this.log(`catchup skipped older history ${from} channel=${channel}: 200 message limit (HTTP 200)`);
    } catch (error) {
      if (!current()) return;
      // Skip the failed snapshot before releasing live intake. Live messages still advance it by ID.
      this.store.advanceCatchup(root.id, from, channel, String(BigInt(pass.before) - 1n));
      this.log(`catchup skipped history gap ${from} channel=${channel}: ${historyFailure(error)}`);
    } finally {
      for (const id of directions)
        void this.bridge.drainDirection(id, from).catch(() => this.log('catchup delivery failed'));
    }
  }

  private async readHistory<T>(
    pass: Pass,
    from: PlatformName,
    current: () => boolean,
    read: (get: ReplayGet) => Promise<T>,
  ): Promise<T | undefined> {
    let deadline: number | undefined;
    for (let wait = 1000; current(); wait = Math.min(wait * 2, 15_000)) {
      const queuedAt = Date.now();
      if (this.activeHistoryReads < HISTORY_CONCURRENCY) this.activeHistoryReads++;
      else await new Promise<void>((resolve) => this.historyWaiters.push(resolve));
      const started = Date.now();
      // Backoff counts against the budget. Time queued for a slot does not.
      deadline = deadline === undefined ? started + HISTORY_BUDGET : deadline + (started - queuedAt);
      try {
        if (!current()) return;
        return await read(this.reader(from, deadline, pass));
      } catch (error) {
        const status = historyStatus(error);
        // Client errors will not change on retry, except 408 and 409.
        if (
          (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409) ||
          Date.now() + wait >= deadline
        )
          throw error;
      } finally {
        const next = this.historyWaiters.shift();
        if (next) next();
        else this.activeHistoryReads--;
      }
      await delay(wait);
    }
  }

  async backfill(ctx: CommandContext, count: number): Promise<BackfillResult> {
    const { platform: from, channelId: channel, guildId: guild } = ctx;
    const adapter = this.adapters[from];
    const bot = adapter.botUserId();
    if (!guild || !bot || this.store.closed || this.stopped) return { queued: 0, reason: 'Channel unavailable.' };
    // A command already entered on the gateway waits only for history, never for delivery.
    if (this.passes.has(from)) await this.gate(from, channel, guild);
    if (this.store.closed || this.stopped) return { queued: 0, reason: 'Channel unavailable.' };
    const link = this.store.linkByChannel(from, channel);
    const info = await adapter.channels?.info(channel);
    if (this.store.closed || this.stopped || this.store.threadRetired(from, channel))
      return { queued: 0, reason: 'Channel unavailable.' };
    const root =
      link?.parentId === undefined
        ? (link ?? (info?.parentId ? this.store.linkByChannel(from, info.parentId) : undefined))
        : this.store.linkById(link.parentId);
    if (
      !root?.settings.enabled ||
      root.sides[from].guildId !== guild ||
      (info && isForum(info.type)) ||
      (!link && (!info || info.guildId !== guild || ![10, 11].includes(info.type) || !root.settings.threads))
    )
      return { queued: 0, reason: 'Channel unavailable.' };
    const version = this.store.catchupVersion(root.id);
    const current = () =>
      !this.stopped &&
      !this.store.closed &&
      this.store.catchupVersion(root.id) === version &&
      this.store.linkById(root.id)?.settings.enabled === true;
    let history: Awaited<ReturnType<PlatformAdapter['messages']['replayHistory']>>;
    try {
      history = await adapter.messages.replayHistory(
        from,
        channel,
        guild,
        bot,
        {
          kind: 'backfill',
          count,
          ...(snowflake(ctx.messageId) && { before: ctx.messageId }),
        },
        this.reader(from, Date.now() + BACKFILL_BUDGET),
      );
    } catch (error) {
      this.log(`backfill skipped ${from} channel=${channel}: ${historyFailure(error)}`);
      const status = historyStatus(error);
      return {
        queued: 0,
        reason:
          status === 401 || status === 403
            ? 'Missing permission to read history.'
            : status === 429
              ? 'History read rate limited.'
              : 'History could not be read.',
      };
    }
    let queued = 0;
    let reason = 'Nothing new in the requested history.';
    const directions = new Set<number>();
    for (const entry of history.entries) {
      if (!current()) {
        reason = 'Channel unavailable.';
        break;
      }
      if (!entry.message) continue;
      const result = await this.bridge.queueMessage(entry.message, { originalTime: entry.time }, current);
      if (result.status === 'full') {
        reason = 'Delivery queue is full.';
        this.log(`backfill skipped ${from} channel=${channel}: outbox full`);
        break;
      }
      if (result.status === 'queued' && result.link) {
        directions.add(result.link.id);
        queued++;
      }
    }
    for (const id of directions)
      void this.bridge.drainDirection(id, from).catch(() => this.log('backfill delivery failed'));
    return { queued, ...(queued === 0 && { reason }) };
  }
}
