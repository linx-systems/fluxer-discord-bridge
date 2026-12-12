import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RateLimitError } from '@discordjs/rest';
import { errMessage, isUnknownMessage } from '../errors.js';
import { limitLines } from '../log-limit.js';
import type { ChannelApi } from '../platforms/channel-api.js';
import type { ChannelEvent } from '../platforms/channel-events.js';
import type { Store } from '../store/store.js';
import { type Link, otherPlatform, PLATFORMS, type PlatformName } from '../types.js';

type Feature = 'pins' | 'topic' | 'typing';
type Side = {
  channels: Pick<ChannelApi, 'typing' | 'topic' | 'setTopic' | 'pins' | 'setPin' | 'messagePinned'>;
  botUserId(): string | undefined;
};
type TopicRun = { from: PlatformName; retry: AbortController; sourceHash?: string; expected?: string };
type Work = { run: () => Promise<void>; next?: () => Promise<void>; done: Promise<void> };
const topicHash = (topic: string | null) =>
  createHash('sha256')
    .update(topic ?? '')
    .digest('hex');

export class ChannelSync {
  private readonly jobs = new Map<string, Work>();
  private readonly typingUntil = new Map<string, number>();
  private readonly topicVersions = new Map<number, object>();
  // Pins whose message has no counterpart yet. messageMapped() retries them once it does.
  private readonly waitingPins = new Map<number, Record<PlatformName, Set<string>>>();
  // Deleted messages, remembered so pin writes and checks do not retry them.
  private readonly missingMessages = new Map<number, Record<PlatformName, Set<string>>>();
  private readonly topicRuns = new Map<number, TopicRun>();
  private readonly logPinFailure: (message: string) => void;
  private readonly shutdown = new AbortController();
  private stopped = false;
  private ready = false;

  constructor(
    private readonly store: Store,
    private readonly sides: Record<PlatformName, Side>,
    private readonly log: (message: string) => void,
    private readonly now = Date.now,
  ) {
    // A failing pin sync repeats on every pin event, so log it once a minute at most.
    this.logPinFailure = limitLines(log, 1, 60_000, now);
  }

  async start(since: number): Promise<void> {
    this.ready = true;
    await Promise.all(this.store.allLinks().map((link) => this.settingsChanged(link.id, 'enabled', since, false)));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.shutdown.abort();
    await Promise.all([...this.jobs.values()].map(({ done }) => done));
  }

  async settingsChanged(
    id: number,
    key: 'pins' | 'topic' | 'enabled',
    since = this.now(),
    includeChildren = true,
  ): Promise<void> {
    if (this.stopped || !this.ready) return;
    const link = this.store.linkById(id);
    if (!link) return;
    // A settings change invalidates an in-flight topic read.
    const version = {};
    if (key !== 'pins') {
      this.topicVersions.set(id, version);
      this.topicRuns.get(id)?.retry.abort();
    }
    if (!this.current(id, 'pins')) this.waitingPins.delete(id);
    const topic =
      key !== 'pins' && this.current(id, 'topic')
        ? this.schedule(id, 'topic', () => this.baseline(link, version))
        : Promise.resolve();
    await Promise.all([
      includeChildren &&
        key !== 'topic' &&
        link.parentId === undefined &&
        Promise.all(this.store.childLinks(id).map((child) => this.settingsChanged(child.id, 'pins', since))),
      key !== 'topic' && this.current(id, 'pins') && this.enqueuePins(link, since),
      topic.finally(() => {
        if (this.topicVersions.get(id) === version) this.topicVersions.delete(id);
      }),
    ]);
  }

  async handle(event: ChannelEvent): Promise<void> {
    if (this.stopped) return;
    const link = this.store.linkByChannel(event.platform, event.channelId);
    if (!link?.settings.enabled || link.pendingForum || link.pendingThread || !link.settings[event.kind]) return;
    if (event.kind === 'typing') {
      await this.typing(link, event);
    } else if (event.kind === 'pins') {
      await this.enqueuePins(link, this.now());
    } else {
      // While enabling, a fresh baseline already reads the current channel topics.
      if (!this.ready || this.topicVersions.has(link.id)) return;
      const run = this.topicRuns.get(link.id);
      const hash = event.topic === undefined ? undefined : topicHash(event.topic);
      // A partial dispatch provides no evidence that the pending topic changed.
      if (run && hash === undefined) return;
      if (hash !== undefined) {
        if (run?.from === event.platform) {
          if (hash === run.sourceHash) return;
          run.sourceHash = hash;
        } else if (hash === run?.expected || hash === this.store.topicHash(link.id, event.platform)) {
          return;
        }
      }
      run?.retry.abort();
      await this.schedule(link.id, 'topic', () => this.syncTopic(link, event.platform, hash));
    }
  }

  private current(id: number, feature: Feature): Link | undefined {
    if (this.stopped || this.store.closed) return;
    const link = this.store.linkById(id);
    return link?.settings.enabled && !link.pendingForum && !link.pendingThread && link.settings[feature]
      ? link
      : undefined;
  }

  // One job per feature and link. A request during a run replaces the queued one, so a burst collapses into a single rerun.
  private schedule(id: number, feature: 'pins' | 'topic', run: () => Promise<void>): Promise<void> {
    const key = feature + ':' + id;
    const pending = this.jobs.get(key);
    if (pending) {
      pending.next = run;
      return pending.done;
    }
    const job: Work = { run, done: Promise.resolve() };
    job.done = Promise.resolve().then(async () => {
      try {
        while (!this.stopped) {
          try {
            await job.run();
          } catch {
            if (feature === 'pins') this.logPinFailure('pins sync failed');
            else this.log('topic sync failed');
          }
          if (!job.next) break;
          job.run = job.next;
          job.next = undefined;
        }
      } finally {
        this.jobs.delete(key);
      }
    });
    this.jobs.set(key, job);
    return job.done;
  }

  private async typing(link: Link, event: Extract<ChannelEvent, { kind: 'typing' }>): Promise<void> {
    const own = this.sides[event.platform].botUserId();
    if (!own || event.userId === own || (event.bot !== false && !link.settings.bots)) return;
    const to = otherPlatform(event.platform);
    const channel = link.sides[to].channelId;
    const key = to + ':' + channel;
    const now = this.now();
    if ((this.typingUntil.get(key) ?? -Infinity) > now) return;
    for (const [target, until] of this.typingUntil) {
      if (until <= now) this.typingUntil.delete(target);
    }
    // At most one relay per target channel every 8 s.
    this.typingUntil.set(key, now + 8000);
    try {
      await this.sides[to].channels.typing(channel);
    } catch {
      this.log('typing relay failed');
    }
  }

  messageMapped(id: number, from: PlatformName, source: string, copy: string): Promise<void> {
    const link = this.current(id, 'pins');
    const waiting = this.waitingPins.get(id);
    return link && waiting && (waiting[from].has(source) || waiting[otherPlatform(from)].has(copy))
      ? this.enqueuePins(link, this.now())
      : Promise.resolve();
  }

  private enqueuePins(link: Link, start: number): Promise<void> {
    // The stored cutoff is reused, so restarts keep which pins are eligible.
    const since = this.store.pinSince(link.id, start);
    return this.schedule(link.id, 'pins', () => this.syncPins(link, since));
  }

  private async syncPins(link: Link, since: number): Promise<void> {
    const { id } = link;
    if (!this.current(id, 'pins')) return;
    const read = async (side: PlatformName) => {
      const bot = this.sides[side].botUserId();
      if (!bot) throw new Error('pin bot not ready');
      const { channelId, guildId } = link.sides[side];
      return this.sides[side].channels.pins(channelId, guildId, bot);
    };
    const [discord, fluxer] = await Promise.all([read('discord'), read('fluxer')]);
    const pins = { discord, fluxer };
    const key = (pair: Record<PlatformName, string>) => pair.discord + ':' + pair.fluxer;
    const tracked = new Set<string>();

    // A newer sync is queued: stop, it starts from fresh pin lists.
    const canApply = () => this.current(id, 'pins') && !this.jobs.get('pins:' + id)?.next;
    if (!canApply()) return;

    const waiting = { discord: new Set<string>(), fluxer: new Set<string>() };
    for (const side of PLATFORMS) {
      for (const [message, timestamp] of pins[side]) {
        if (timestamp >= since && !this.store.pinCounterpart(id, side, message)) waiting[side].add(message);
      }
    }
    this.waitingPins.set(id, waiting);

    const missing = this.missingMessages.get(id) ?? { discord: new Set<string>(), fluxer: new Set<string>() };
    const rememberMissing = (side: PlatformName, message: string) => {
      missing[side].add(message);
      this.missingMessages.set(id, missing);
    };
    // Absence from the pin list is confirmed on the message itself before anything is unpinned or a pair is dropped.
    const confirmUnpinned = async (side: PlatformName, message: string): Promise<boolean> => {
      if (missing[side].has(message)) return false;
      try {
        return (await this.sides[side].channels.messagePinned(link.sides[side].channelId, message)) === false;
      } catch (error) {
        if (isUnknownMessage(error)) rememberMissing(side, message);
        else this.logPinFailure('pin state read failed: ' + errMessage(error));
        return false;
      }
    };
    const write = async (side: PlatformName, message: string, pinned: boolean): Promise<boolean> => {
      if (missing[side].has(message)) return !pinned;
      try {
        await this.sides[side].channels.setPin(link.sides[side].channelId, message, pinned);
        return true;
      } catch (error) {
        if (isUnknownMessage(error)) {
          rememberMissing(side, message);
          return !pinned;
        }
        this.logPinFailure('pin write failed: ' + errMessage(error));
        return false;
      }
    };

    for (const pair of this.store.mirroredPins(id)) {
      if (!canApply()) return;
      tracked.add(key(pair));
      const d = discord.has(pair.discord);
      const f = fluxer.has(pair.fluxer);
      const mapped =
        this.store.pinCounterpart(id, 'discord', pair.discord) === pair.fluxer &&
        this.store.pinCounterpart(id, 'fluxer', pair.fluxer) === pair.discord;
      if (mapped && d && f) continue;
      if (mapped) {
        if (!d && !(await confirmUnpinned('discord', pair.discord))) continue;
        if (!f && !(await confirmUnpinned('fluxer', pair.fluxer))) continue;
        if (!canApply()) return;
        if (d !== f) {
          const side = d ? 'discord' : 'fluxer';
          if (!(await write(side, pair[side], false))) continue;
        }
      }
      if (!this.store.closed) this.store.setMirroredPin(id, pair, false);
    }

    for (const from of PLATFORMS) {
      const to = otherPlatform(from);
      for (const [message, timestamp] of pins[from]) {
        if (!canApply()) return;
        if (timestamp < since) continue;
        const copy = this.store.pinCounterpart(id, from, message);
        if (!copy || this.store.pinCounterpart(id, to, copy) !== message) continue;
        const pair = from === 'discord' ? { discord: message, fluxer: copy } : { discord: copy, fluxer: message };
        if (tracked.has(key(pair))) continue;
        const targetTimestamp = pins[to].get(copy);
        // An older, independent pin must never become eligible for removal.
        if (targetTimestamp !== undefined && targetTimestamp < since) continue;
        if (targetTimestamp === undefined) {
          if (!(await confirmUnpinned(to, copy))) continue;
          if (!canApply()) return;
          if (!(await write(to, copy, true))) continue;
        }
        if (!this.current(id, 'pins')) return;
        this.store.setMirroredPin(id, pair, true);
        tracked.add(key(pair));
      }
    }
  }

  // Records both current topics without writing, so only later changes are mirrored.
  private async baseline(link: Link, version: object): Promise<void> {
    if (!this.current(link.id, 'topic') || this.topicVersions.get(link.id) !== version) return;
    this.store.clearTopicHashes(link.id);
    const [discord, fluxer] = await Promise.all([
      this.sides.discord.channels.topic(link.sides.discord.channelId),
      this.sides.fluxer.channels.topic(link.sides.fluxer.channelId),
    ]);
    if (!this.current(link.id, 'topic') || this.topicVersions.get(link.id) !== version) return;
    this.store.setTopicHash(link.id, 'discord', topicHash(discord.topic));
    this.store.setTopicHash(link.id, 'fluxer', topicHash(fluxer.topic));
  }

  private async syncTopic(link: Link, from: PlatformName, sourceHash?: string): Promise<void> {
    const run: TopicRun = { from, retry: new AbortController(), sourceHash };
    this.topicRuns.set(link.id, run);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.applyTopic(link, from, run);
          return;
        } catch (error) {
          if (!(error instanceof RateLimitError) || attempt === 2) throw error;
          const signal = AbortSignal.any([this.shutdown.signal, run.retry.signal]);
          await delay(Math.max(1000, error.retryAfter, error.timeToReset), undefined, { signal }).catch(
            () => undefined,
          );
          if (signal.aborted) return;
        }
      }
    } finally {
      this.topicRuns.delete(link.id);
    }
  }

  private async applyTopic(link: Link, from: PlatformName, run: TopicRun): Promise<void> {
    const { id } = link;
    if (!this.current(id, 'topic') || this.topicVersions.has(id)) return;
    const source = await this.sides[from].channels.topic(link.sides[from].channelId);
    if (!this.current(id, 'topic') || this.topicVersions.has(id) || this.jobs.get('topic:' + id)?.next) return;
    const hash = topicHash(source.topic);
    run.sourceHash = hash;
    const previous = this.store.topicHash(id, from);
    if (hash === previous) return;
    // First sight of this side's topic: record it, do not overwrite the other side.
    if (previous === undefined) {
      this.store.setTopicHash(id, from, hash);
      return;
    }
    const to = otherPlatform(from);
    const channel = link.sides[to].channelId;
    const target = await this.sides[to].channels.topic(channel);
    if (!this.current(id, 'topic') || this.topicVersions.has(id) || this.jobs.get('topic:' + id)?.next) return;
    // Forum and media channels (types 15 and 16) allow longer topics. The replace drops a split surrogate pair.
    const limit = target.type === 15 || target.type === 16 ? 4096 : 1024;
    const topic = source.topic?.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') || null;
    let applied = topic;
    if (target.topic !== topic) {
      run.expected = topicHash(topic);
      try {
        applied = await this.sides[to].channels.setTopic(channel, topic);
      } finally {
        run.expected = undefined;
      }
    }
    if (!this.current(id, 'topic') || this.topicVersions.has(id)) return;
    this.store.setTopicHash(id, to, topicHash(applied));
    this.store.setTopicHash(id, from, hash);
  }
}
