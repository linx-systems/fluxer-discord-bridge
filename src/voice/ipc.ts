import type { GatewayVoiceServerUpdateDispatchData, GatewayVoiceStateUpdateDispatchData } from 'discord-api-types/v10';

export interface VoiceRestrictions {
  mute: boolean;
  deaf: boolean;
}

export interface VoiceChannel {
  guildId: string;
  channelId: string;
  botId: string;
}

export type ToMedia =
  | { type: 'configure'; revision: number; discord?: VoiceChannel; fluxer?: VoiceChannel }
  | { type: 'discord-state'; data: GatewayVoiceStateUpdateDispatchData }
  | { type: 'discord-server'; data: GatewayVoiceServerUpdateDispatchData }
  | { type: 'fluxer-state'; connection: string; value: VoiceRestrictions }
  | { type: 'fluxer-server'; connection: string; endpoint: string; token: string }
  | { type: 'discord-restrictions'; value: VoiceRestrictions }
  | { type: 'humans'; discord: string[]; fluxer: string[] };

export type FromMedia =
  | { type: 'failure'; reason: string; fluxerConnection?: string; fluxerRemoved?: boolean }
  | { type: 'discord-send'; channelId: string | null }
  | { type: 'ready'; revision: number; ready: boolean };
