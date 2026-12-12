import type { REST } from '@discordjs/rest';
import type { Dispatch } from '../platforms/gateway.js';
import type { PlatformName } from '../types.js';

interface PresenceGateway {
  rest: Pick<REST, 'get'>;
  botUserId(): string | undefined;
}

interface Presence {
  guild: string;
  channel: string;
  user: string;
  human?: boolean;
  retryLookupAt?: number;
}

export class VoicePresence {
  private readonly present = { discord: new Map<string, Presence>(), fluxer: new Map<string, Presence>() };
  private readonly fluxerSnapshots = new Set<string>();

  constructor(private readonly gateways: Record<PlatformName, PresenceGateway>) {}

  clear(platform: PlatformName) {
    this.present[platform].clear();
    if (platform === 'fluxer') this.fluxerSnapshots.clear();
  }

  fluxerOccupied(channel: string) {
    return [...this.present.fluxer.values()].some((state) => state.channel === channel && state.human !== false);
  }

  hasFluxerSnapshot(guild: string) {
    return this.fluxerSnapshots.has(guild);
  }

  snapshot(platform: PlatformName, guild: Dispatch['d']) {
    if (platform === 'fluxer') {
      if (Array.isArray(guild.voice_states)) this.fluxerSnapshots.add(guild.id);
      else this.fluxerSnapshots.delete(guild.id);
    }
    for (const [key, state] of this.present[platform]) {
      if (state.guild === guild.id) this.present[platform].delete(key);
    }
    const members = new Map(
      (Array.isArray(guild.members) ? guild.members : []).map((member: { user?: { id: string } }) => [
        member.user?.id,
        member,
      ]),
    );
    for (const state of Array.isArray(guild.voice_states) ? guild.voice_states : []) {
      this.updatePresence(platform, guild.id, { ...state, member: state.member ?? members.get(state.user_id) });
    }
  }

  updatePresence(platform: PlatformName, guild: unknown, state: Dispatch['d']) {
    if (typeof guild !== 'string' || typeof state.user_id !== 'string') return;
    const key = `${guild}:${platform === 'fluxer' ? (state.connection_id ?? state.user_id) : state.user_id}`;
    const previous = this.present[platform].get(key);
    if (typeof state.channel_id !== 'string') {
      this.present[platform].delete(key);
      return;
    }
    const user = state.member?.user;
    this.present[platform].set(key, {
      guild,
      channel: state.channel_id,
      user: state.user_id,
      retryLookupAt: previous?.retryLookupAt,
      human:
        state.user_id !== this.gateways[platform].botUserId() &&
        (user?.id === state.user_id ? !user.bot : previous?.human),
    });
  }

  humans(platform: PlatformName, channel: string, now: number) {
    const people = new Set<string>();
    for (const [key, state] of this.present[platform]) {
      if (state.channel !== channel) continue;
      if (state.human === true) people.add(state.user);
      if (state.human !== undefined || (state.retryLookupAt ?? 0) > now) continue;
      state.retryLookupAt = now + 30_000;
      void this.gateways[platform].rest
        .get(`/guilds/${state.guild}/members/${state.user}`)
        .then((member) => {
          const user = (member as { user?: { id: string; bot?: boolean } }).user;
          const current = this.present[platform].get(key);
          if (current?.user === state.user && current.human === undefined && user?.id === state.user)
            current.human = !user.bot;
        })
        .catch(() => undefined);
    }
    return [...people];
  }
}
