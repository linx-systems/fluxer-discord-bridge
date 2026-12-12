import { type ChildProcess, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { REST } from '@discordjs/rest';
import type { Dispatch } from '../platforms/gateway.js';
import { fetchChannelPermissions, PERM } from '../platforms/permissions.js';
import type { Store } from '../store/store.js';
import { type Link, PLATFORMS, type PlatformName } from '../types.js';
import type { FromMedia, ToMedia, VoiceChannel, VoiceRestrictions } from './ipc.js';
import { VoicePresence } from './presence.js';

const LEAVE_GRACE = 3_000;
const JOIN_DEADLINE = 15_000;
const STABLE_CONNECTION = 30_000;
const FLUXER_EXIT_WAIT = 10_000;

interface Gateway {
  rest: REST;
  botUserId(): string | undefined;
  sendVoice(guild: string, channel: string | null, connection?: string): void;
  sendMessage(channel: string, content: string): Promise<void>;
}

interface Call {
  child: ChildProcess;
  sides: Partial<Record<PlatformName, VoiceChannel>>;
  connection?: string;
  sentFluxerJoin: boolean;
  sentDiscordJoin: boolean;
  confirmedDiscordJoin: boolean;
  pendingFluxerStates?: Map<string, Dispatch['d']>;
  timer: ReturnType<typeof setTimeout>;
  ready: boolean;
  stableSince?: number;
  revision: number;
  restrictions: Partial<Record<PlatformName, VoiceRestrictions>>;
}

export class VoiceControl {
  private readonly presence: VoicePresence;
  private readonly reachable = { discord: false, fluxer: false };
  private readonly calls = new Map<number, Call>();
  private readonly retiringFluxer = new Map<string, number>();
  private readonly discordLeaves = new Set<string>();
  private readonly fluxerLeaves = new Map<string, string>();
  private readonly owners = new Map<string, number>();
  private readonly grace = new Map<string, number>();
  private readonly retries = new Map<number, { until: number; delay: number }>();
  private readonly disconnectedFluxer = new Map<number, { connection: string; guild: string; until: number }>();
  private readonly fluxerPaused = new Set<number>();
  private readonly blocked = new Map<number, string>();
  private readonly statusText = new Map<number, string>();
  private fluxerQueue = Promise.resolve();
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: Store,
    private readonly gateways: Record<PlatformName, Gateway>,
    private readonly log: (msg: string) => void,
  ) {
    this.presence = new VoicePresence(gateways);
    this.timer = setInterval(() => this.refresh(), 500).unref();
  }

  status(id: number) {
    const status = this.statusText.get(id) ?? 'waiting for participants';
    const restrictions = this.calls.get(id)?.restrictions;
    const paused = PLATFORMS.flatMap((p) => {
      const flags = restrictions?.[p];
      return [
        (flags?.mute || (p === 'fluxer' && flags?.deaf)) && `audio to ${p} paused`,
        flags?.deaf && `audio from ${p} paused`,
      ].filter(Boolean);
    });
    return [status, ...paused].join('; ');
  }

  async validate(link: Link): Promise<string | undefined> {
    for (const p of PLATFORMS) {
      const { guildId, channelId } = link.sides[p];
      const portal = this.gateways[p];
      const bot = portal.botUserId();
      if (!guildId || !bot) return 'Both platforms must be online and linked to guild voice channels.';
      const channel = (await portal.rest.get(`/channels/${channelId}`)) as {
        type: number;
        guild_id: string;
        rtc_p2p?: boolean;
      };
      if (channel.type !== 2 || channel.guild_id !== guildId || (p === 'fluxer' && channel.rtc_p2p)) {
        return 'Both channels must be regular guild voice channels with supported media transport.';
      }
      const permissions = await fetchChannelPermissions((route) => portal.rest.get(route), guildId, bot, channelId);
      const required = PERM.VIEW_CHANNEL | PERM.CONNECT | PERM.SPEAK;
      if ((permissions & required) !== required) return `The ${p} bot needs View Channel, Connect and Speak.`;
    }
    return undefined;
  }

  changed(id: number) {
    const link = this.store.linkById(id);
    if (!link?.settings.enabled || !link.settings.voice) {
      this.stopCall(id);
      this.blocked.delete(id);
      this.retries.delete(id);
    }
    if (!link?.settings.voiceConsent?.fluxer) {
      this.fluxerPaused.delete(id);
      this.releaseDisconnectedFluxer(id);
    }
    this.refresh();
  }

  private refresh() {
    try {
      this.reconcile();
    } catch {
      this.log('Voice state refresh failed');
    }
  }

  gatewayLost(platform: PlatformName) {
    this.reachable[platform] = false;
    for (const id of this.calls.keys()) this.stopCall(id);
  }

  dispatch(platform: PlatformName, { t, d }: Dispatch) {
    if (this.closed) return;
    if (t === 'READY' || t === 'RESUMED') {
      this.reachable[platform] = true;
      if (platform === 'discord') {
        for (const guild of this.discordLeaves) this.gateways.discord.sendVoice(guild, null);
        this.discordLeaves.clear();
      } else {
        for (const [connection, guild] of this.fluxerLeaves) {
          this.queueFluxer(() => this.gateways.fluxer.sendVoice(guild, null, connection));
        }
        this.fluxerLeaves.clear();
      }
      if (t === 'READY') {
        this.presence.clear(platform);
        for (const guild of d.guilds ?? []) this.presence.snapshot(platform, guild);
      }
    } else if (t === 'GUILD_CREATE' || t === 'GUILD_DELETE') {
      this.presence.snapshot(platform, d);
    } else if (t === 'VOICE_STATE_UPDATE') {
      this.presence.updatePresence(platform, d.guild_id, d);
      if (d.user_id === this.gateways[platform].botUserId()) {
        if (platform === 'fluxer' && d.channel_id === null) {
          for (const [id, state] of this.disconnectedFluxer) {
            if (state.connection !== d.connection_id || state.guild !== d.guild_id) continue;
            this.disconnectedFluxer.delete(id);
            this.pauseFluxer(id);
            return;
          }
        }
        for (const [id, call] of this.calls) {
          const side = call.sides[platform];
          if (!side || side.guildId !== d.guild_id) continue;
          if (platform === 'fluxer' && (!call.connection || call.connection !== d.connection_id)) {
            if (call.sentFluxerJoin && !call.connection && typeof d.connection_id === 'string') {
              call.pendingFluxerStates ??= new Map();
              call.pendingFluxerStates.set(d.connection_id, d);
            }
            continue;
          }
          if (platform === 'discord' && !call.sentDiscordJoin) continue;
          if (platform === 'discord' && !call.confirmedDiscordJoin && d.channel_id === null) continue;
          if (platform === 'fluxer' && d.channel_id === null) {
            call.sentFluxerJoin = false;
            call.connection = undefined;
            this.pauseFluxer(id);
            return;
          } else if (d.channel_id !== side.channelId) {
            this.moderated(id, platform);
          } else {
            this.restrict(id, call, platform, d);
            if (platform === 'discord') {
              call.confirmedDiscordJoin = true;
              this.send(call, { type: 'discord-state', data: d as never });
            }
          }
        }
      }
      if (platform === 'fluxer' && this.fluxerPaused.size) this.refresh();
    } else if (t === 'VOICE_SERVER_UPDATE') {
      if (platform === 'discord') {
        const owner = this.owners.get(d.guild_id);
        const call = owner === undefined ? undefined : this.calls.get(owner);
        if (call) this.send(call, { type: 'discord-server', data: d as never });
      } else {
        this.fluxerGrant(d);
      }
    }
  }

  private fluxerGrant(d: Dispatch['d']) {
    if (typeof d.connection_id !== 'string' || typeof d.guild_id !== 'string' || typeof d.channel_id !== 'string')
      return;
    if (this.retiringFluxer.delete(d.channel_id)) {
      this.queueFluxer(() => this.gateways.fluxer.sendVoice(d.guild_id, null, d.connection_id));
      return;
    }
    const link = this.store.linkByChannel('fluxer', d.channel_id);
    const call = link && this.calls.get(link.id);
    if (
      !link ||
      !call?.sentFluxerJoin ||
      call.sides.fluxer?.guildId !== d.guild_id ||
      (call.connection && call.connection !== d.connection_id)
    ) {
      this.queueFluxer(() => this.gateways.fluxer.sendVoice(d.guild_id, null, d.connection_id));
      return;
    }
    const first = !call.connection;
    call.connection = d.connection_id;
    const pending = call.pendingFluxerStates?.get(d.connection_id);
    call.pendingFluxerStates = undefined;
    if (pending && pending.channel_id !== d.channel_id) {
      if (pending.channel_id === null) {
        call.sentFluxerJoin = false;
        call.connection = undefined;
        this.pauseFluxer(link.id);
      } else {
        this.moderated(link.id, 'fluxer');
      }
      return;
    }
    if (pending) this.restrict(link.id, call, 'fluxer', pending);
    if (
      d.e2ee_key != null ||
      d.p2p ||
      typeof d.token !== 'string' ||
      typeof d.endpoint !== 'string' ||
      !d.endpoint.startsWith('wss://')
    ) {
      const reason = d.e2ee_key != null ? 'Fluxer call media is encrypted' : 'Fluxer media transport is unsupported';
      this.blocked.set(link.id, reason);
      this.log(`Voice blocked channel=${d.channel_id}: ${reason}`);
      this.stopCall(link.id);
      for (const p of PLATFORMS)
        void this.gateways[p]
          .sendMessage(link.sides[p].channelId, `Voice bridge paused: ${reason}.`)
          .catch(() => undefined);
    } else if (first) {
      this.send(call, { type: 'fluxer-server', connection: d.connection_id, endpoint: d.endpoint, token: d.token });
    } else {
      this.crashed(link.id, 'Fluxer voice grant changed');
    }
  }

  private pauseFluxer(id: number) {
    const link = this.store.linkById(id);
    if (!link?.settings.voiceConsent?.fluxer) return;
    this.fluxerPaused.add(id);
    this.log(`Fluxer voice paused channel=${link.sides.fluxer.channelId} (gateway voice state cleared)`);
    this.notice(
      id,
      'The Fluxer bot was disconnected. Fluxer voice will resume after its channel empties and someone joins again.',
    );
    this.refresh();
  }

  private releaseDisconnectedFluxer(id: number) {
    const state = this.disconnectedFluxer.get(id);
    this.disconnectedFluxer.delete(id);
    if (!state) return;
    if (this.reachable.fluxer)
      this.queueFluxer(() => this.gateways.fluxer.sendVoice(state.guild, null, state.connection));
    else this.fluxerLeaves.set(state.connection, state.guild);
  }

  private restrict(id: number, call: Call, platform: PlatformName, state: Dispatch['d']) {
    const value = { mute: state.mute === true || state.suppress === true, deaf: state.deaf === true };
    const previous = call.restrictions[platform];
    if (previous?.mute === value.mute && previous?.deaf === value.deaf) return;
    call.restrictions[platform] = value;
    if (platform === 'fluxer' && call.connection) {
      this.send(call, { type: 'fluxer-state', connection: call.connection, value });
    } else {
      this.send(call, { type: 'discord-restrictions', value });
    }
    if (!previous && !value.mute && !value.deaf) return;
    const label = platform === 'discord' ? 'Discord' : 'Fluxer';
    const paused = [
      (value.mute || (platform === 'fluxer' && value.deaf)) && `to ${label}`,
      value.deaf && `from ${label}`,
    ].filter(Boolean);
    const message = paused.length
      ? `Voice bridge audio ${paused.join(' and ')} paused by server voice settings. It resumes automatically when those settings are cleared.`
      : `Voice bridge audio restrictions on ${label} cleared.`;
    this.notice(id, message);
  }

  private notice(id: number, message: string) {
    const link = this.store.linkById(id);
    if (!link) return;
    for (const side of PLATFORMS) {
      void this.gateways[side].sendMessage(link.sides[side].channelId, message).catch(() => undefined);
    }
  }

  private moderated(id: number, platform: PlatformName) {
    const link = this.store.linkById(id);
    if (!link?.settings.voice) return;
    const voiceConsent = { ...link.settings.voiceConsent };
    delete voiceConsent[platform];
    this.store.updateSettings(id, { voice: false, voiceConsent });
    this.changed(id);
    const label = platform === 'discord' ? 'Discord' : 'Fluxer';
    this.notice(
      id,
      `Voice bridge paused after a moderator action on ${label}. Run the voice on command there to approve it again.`,
    );
  }

  private reconcile() {
    if (this.closed) return;
    const now = Date.now();
    for (const [channel, until] of this.retiringFluxer) if (until <= now) this.retiringFluxer.delete(channel);
    for (const [key, until] of this.grace) if (until <= now) this.grace.delete(key);
    for (const [id, state] of this.disconnectedFluxer) {
      if (this.reachable.fluxer && state.until <= now) this.releaseDisconnectedFluxer(id);
    }
    const allLinks = this.store.allLinks();
    for (const id of this.fluxerPaused) {
      const link = allLinks.find((item) => item.id === id);
      if (!link?.settings.voiceConsent?.fluxer) {
        this.fluxerPaused.delete(id);
        continue;
      }
      const { guildId, channelId } = link.sides.fluxer;
      const occupied = this.presence.fluxerOccupied(channelId);
      if (this.reachable.fluxer && guildId && this.presence.hasFluxerSnapshot(guildId) && !occupied) {
        this.grace.delete(`${id}:fluxer`);
        this.fluxerPaused.delete(id);
      }
    }
    const links = allLinks.filter((l) => l.settings.enabled && l.settings.voice);
    const active = new Set(links.map((link) => link.id));
    for (const id of this.statusText.keys()) if (!active.has(id)) this.statusText.delete(id);
    for (const id of this.calls.keys()) if (!active.has(id)) this.stopCall(id);
    for (const link of links) {
      const blocked = this.blocked.get(link.id);
      if (blocked) {
        this.statusText.set(link.id, blocked);
        continue;
      }
      const owner = this.owners.get(link.sides.discord.guildId ?? '');
      const waitingForDiscord = owner !== undefined && owner !== link.id;
      const humans = {
        discord: this.presence.humans('discord', link.sides.discord.channelId, now),
        fluxer: this.presence.humans('fluxer', link.sides.fluxer.channelId, now),
      };
      const sides: Call['sides'] = {};
      for (const p of PLATFORMS) {
        const key = `${link.id}:${p}`;
        if (humans[p].length) this.grace.set(key, now + LEAVE_GRACE);
        const { guildId, channelId } = link.sides[p];
        const botId = this.gateways[p].botUserId();
        if (
          (p === 'discord' && waitingForDiscord) ||
          (p === 'fluxer' &&
            (this.fluxerPaused.has(link.id) ||
              this.disconnectedFluxer.has(link.id) ||
              this.retiringFluxer.has(channelId)))
        )
          continue;
        if (this.reachable[p] && guildId && botId && this.grace.has(key)) sides[p] = { guildId, channelId, botId };
      }
      let call = this.calls.get(link.id);
      if (call && !sides.discord && !sides.fluxer) {
        this.stopCall(link.id);
        call = undefined;
      }
      const retry = this.retries.get(link.id);
      if (!call && (sides.discord || sides.fluxer) && (!retry || retry.until <= now)) call = this.open(link.id);
      if (call) {
        this.send(call, { type: 'humans', ...humans });
        if (PLATFORMS.some((p) => Boolean(call?.sides[p]) !== Boolean(sides[p]))) this.configure(link.id, call, sides);
        if (call.stableSince !== undefined && now - call.stableSince >= STABLE_CONNECTION) this.retries.delete(link.id);
      }
      let status = 'waiting for participants';
      if (this.fluxerPaused.has(link.id)) status = 'Fluxer paused until its channel empties';
      else if (waitingForDiscord && humans.discord.length)
        status = 'waiting for the Discord server’s active voice link';
      else if (call?.ready) status = sides.discord && sides.fluxer ? 'connected' : 'waiting for the other channel';
      else if (call) status = 'connecting';
      else if (retry && retry.until > now) status = 'retrying after a connection error';
      this.statusText.set(link.id, status);
    }
  }

  private open(id: number): Call {
    // Isolate native audio failures from the gateway and relay process.
    const child = fork(fileURLToPath(new URL('./media.js', import.meta.url)), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH },
      execArgv: [],
    });
    const call: Call = {
      child,
      sides: {},
      sentFluxerJoin: false,
      sentDiscordJoin: false,
      confirmedDiscordJoin: false,
      ready: false,
      revision: 0,
      restrictions: {},
      timer: setTimeout(() => this.crashed(id, 'media readiness deadline'), JOIN_DEADLINE).unref(),
    };
    this.calls.set(id, call);
    child.on('error', () => {
      if (this.calls.get(id) === call) this.crashed(id, 'child process error');
    });
    child.on('exit', (code, signal) => {
      if (this.calls.get(id) === call) this.crashed(id, `media process exit ${signal ?? code}`);
    });
    child.on('message', (message: FromMedia) => {
      if (this.calls.get(id) !== call) return;
      if (message.type === 'failure') {
        if (message.fluxerConnection && message.fluxerConnection !== call.connection) return;
        // An explicit removal pauses at once: the gateway exit may arrive arbitrarily late.
        if (message.fluxerRemoved) return this.pauseFluxer(id);
        this.crashed(id, message.reason, message.fluxerConnection);
      } else if (message.type === 'ready') {
        // A readiness report can arrive after the parent has reconfigured the call.
        if (message.revision !== call.revision || message.ready === call.ready) return;
        call.ready = message.ready;
        call.stableSince = message.ready ? Date.now() : undefined;
        clearTimeout(call.timer);
        if (message.ready) {
          this.log(
            `Voice joined discord=${call.sides.discord?.channelId ?? '-'} fluxer=${call.sides.fluxer?.channelId ?? '-'}`,
          );
        } else {
          call.timer = setTimeout(() => this.crashed(id, 'media readiness deadline'), JOIN_DEADLINE).unref();
        }
      } else if (
        message.type === 'discord-send' &&
        call.sides.discord &&
        message.channelId === call.sides.discord.channelId
      ) {
        call.sentDiscordJoin = true;
        this.gateways.discord.sendVoice(call.sides.discord.guildId, message.channelId);
      }
    });
    return call;
  }

  private configure(id: number, call: Call, sides: Call['sides']) {
    const hadFluxer = Boolean(call.sides.fluxer);
    if (!sides.discord) this.leaveDiscord(call);
    if (!sides.fluxer) this.leaveFluxer(call);
    if (sides.discord) this.owners.set(sides.discord.guildId, id);
    call.sides = sides;
    call.ready = false;
    call.stableSince = undefined;
    clearTimeout(call.timer);
    call.timer = setTimeout(() => this.crashed(id, 'media readiness deadline'), JOIN_DEADLINE).unref();
    this.send(call, { type: 'configure', revision: ++call.revision, ...sides });
    const fluxer = sides.fluxer;
    if (fluxer && !hadFluxer) {
      this.queueFluxer(() => {
        if (this.calls.get(id) !== call || !call.sides.fluxer || call.sentFluxerJoin) return;
        call.sentFluxerJoin = true;
        this.gateways.fluxer.sendVoice(fluxer.guildId, fluxer.channelId);
      });
    }
  }

  private queueFluxer(send: () => void) {
    this.fluxerQueue = this.fluxerQueue
      .then(async () => {
        send();
        await new Promise<void>((resolve) => setTimeout(resolve, 600).unref());
      })
      .catch(() => this.log('Fluxer voice gateway send failed'));
  }

  private send(call: Call, message: ToMedia) {
    if (call.child.connected) call.child.send(message, () => undefined);
  }

  private crashed(id: number, reason: string, disconnectedConnection?: string) {
    const delay = Math.min(60_000, (this.retries.get(id)?.delay ?? 500) * 2);
    this.retries.set(id, { delay, until: Date.now() + delay });
    const call = this.calls.get(id);
    const guild = call?.sides.fluxer?.guildId;
    if (call && guild && disconnectedConnection) {
      // A late gateway exit must still pause this link, so Fluxer is not rejoined while it is outstanding.
      this.disconnectedFluxer.set(id, {
        connection: disconnectedConnection,
        guild,
        until: Date.now() + FLUXER_EXIT_WAIT,
      });
      call.sentFluxerJoin = false;
      call.connection = undefined;
    }
    this.log(
      `Voice connection failed discord=${call?.sides.discord?.channelId ?? '-'} fluxer=${call?.sides.fluxer?.channelId ?? '-'} (${reason}); will retry`,
    );
    this.stopCall(id, 'SIGKILL');
  }

  private stopCall(id: number, signal: NodeJS.Signals = 'SIGTERM') {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    clearTimeout(call.timer);
    call.child.kill(signal);
    if (signal === 'SIGTERM' && call.child.pid && call.child.exitCode === null && call.child.signalCode === null) {
      const forceExit = setTimeout(() => call.child.kill('SIGKILL'), 2000).unref();
      call.child.once('exit', () => clearTimeout(forceExit));
    }
    this.leaveDiscord(call);
    this.leaveFluxer(call);
    this.log(
      `Voice left discord=${call.sides.discord?.channelId ?? '-'} fluxer=${call.sides.fluxer?.channelId ?? '-'}`,
    );
  }

  private leaveDiscord(call: Call) {
    if (!call.sides.discord) return;
    const { guildId } = call.sides.discord;
    this.owners.delete(guildId);
    if (call.sentDiscordJoin) {
      if (this.reachable.discord) this.gateways.discord.sendVoice(guildId, null);
      else this.discordLeaves.add(guildId);
    }
    delete call.restrictions.discord;
    call.sentDiscordJoin = false;
    call.confirmedDiscordJoin = false;
  }

  private leaveFluxer(call: Call) {
    const fluxer = call.sides.fluxer;
    if (!fluxer) return;
    if (call.connection) {
      const connection = call.connection;
      if (this.reachable.fluxer)
        this.queueFluxer(() => this.gateways.fluxer.sendVoice(fluxer.guildId, null, connection));
      else this.fluxerLeaves.set(connection, fluxer.guildId);
    } else if (call.sentFluxerJoin) {
      this.retiringFluxer.set(fluxer.channelId, Date.now() + JOIN_DEADLINE);
    }
    delete call.restrictions.fluxer;
    call.connection = undefined;
    call.pendingFluxerStates = undefined;
    call.sentFluxerJoin = false;
  }

  async stop() {
    this.closed = true;
    clearInterval(this.timer);
    for (const id of this.calls.keys()) this.stopCall(id);
    for (const id of this.disconnectedFluxer.keys()) this.releaseDisconnectedFluxer(id);
    await this.fluxerQueue;
  }
}
