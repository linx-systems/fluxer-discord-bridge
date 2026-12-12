// Runs in a child process. The parent owns both gateway connections.
import {
  createAudioPlayer,
  type DiscordGatewayAdapterLibraryMethods,
  joinVoiceChannel,
  NetworkingStatusCode,
  NoSubscriberBehavior,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import {
  AudioFrame,
  type AudioSource,
  AudioStream,
  DisconnectReason,
  type RemoteParticipant,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  TrackKind,
  TrackSource,
} from '@livekit/rtc-node';
import { DiscordInput, DiscordOutput } from './discord-audio.js';
import { FluxerOutput } from './fluxer-audio.js';
import type { FromMedia, ToMedia, VoiceChannel, VoiceRestrictions } from './ipc.js';
import { FRAME_SAMPLES, Mixer, SAMPLE_RATE } from './mixer.js';

const send = (message: FromMedia) => process.send?.(message);
let failing = false;
function fail(operation: string, error?: unknown) {
  if (failing) return;
  failing = true;
  const kind =
    error instanceof TypeError
      ? 'TypeError'
      : error instanceof RangeError
        ? 'RangeError'
        : error instanceof Error
          ? 'Error'
          : 'unknown error';
  if (!process.connected || !process.send) process.exit(1);
  process.send({ type: 'failure', reason: error === undefined ? operation : `${operation}: ${kind}` }, () =>
    process.exit(1),
  );
}
process.on('disconnect', () => process.exit(0));
process.on('uncaughtException', (error) => fail('uncaught media exception', error));
process.on('unhandledRejection', (error) => fail('unhandled media rejection', error));

let revision = 0;
let discord: ReturnType<typeof joinVoiceChannel> | undefined;
let input: DiscordInput | undefined;
let output: DiscordOutput | undefined;
let adapter: DiscordGatewayAdapterLibraryMethods | undefined;
let fluxerChannel: VoiceChannel | undefined;
let room: Room | undefined;
let fluxerOutput: FluxerOutput | undefined;
let fluxerConnection: string | undefined;
let fluxerState: { connection: string; value: VoiceRestrictions } | undefined;
let fluxerReady = false;
let publishing: AudioSource | undefined;
let discordHumans = new Set<string>();
let fluxerHumans = new Set<string>();
const toDiscord = new Mixer();
const toFluxer = new Mixer();
let discordRestrictions: VoiceRestrictions | undefined;
const requested = new WeakMap<RemoteTrackPublication, boolean>();

function fluxerHuman(identity: string): string | undefined {
  const user = /^user_(\d+)_/.exec(identity)?.[1];
  return user && user !== fluxerChannel?.botId && fluxerHumans.has(user) ? user : undefined;
}

function updateSubscription(publication: RemoteTrackPublication, participant: RemoteParticipant) {
  if (publication.kind !== TrackKind.KIND_AUDIO || publication.source !== TrackSource.SOURCE_MICROPHONE) return;
  const subscribe = Boolean(canSendToDiscord() && fluxerHuman(participant.identity));
  if ((requested.get(publication) ?? false) === subscribe) return;
  requested.set(publication, subscribe);
  publication.setSubscribed(subscribe);
}

function updateSubscriptions() {
  for (const participant of room?.remoteParticipants.values() ?? []) {
    for (const publication of participant.trackPublications.values()) updateSubscription(publication, participant);
  }
}

const confirmedFluxer = () =>
  fluxerConnection && fluxerState?.connection === fluxerConnection ? fluxerState.value : undefined;
const bridged = () =>
  Boolean(confirmedFluxer()) && fluxerReady && discord?.state.status === VoiceConnectionStatus.Ready;
const canPublishToFluxer = () => {
  const state = confirmedFluxer();
  return fluxerReady && Boolean(state && !state.mute && !state.deaf);
};
const canSendToDiscord = () => bridged() && !discordRestrictions?.mute && !confirmedFluxer()?.deaf;
const canSendToFluxer = () => bridged() && canPublishToFluxer() && !discordRestrictions?.deaf;

function updateAudio() {
  fluxerOutput?.update(canPublishToFluxer());
  if (!canSendToDiscord()) {
    output?.reset();
    toDiscord.clear();
  }
  if (!canSendToFluxer()) {
    fluxerOutput?.source?.clearQueue();
    toFluxer.clear();
  }
  input?.update(canSendToFluxer(), discordHumans);
  updateSubscriptions();
}

function reportReadiness() {
  updateAudio();
  send({
    type: 'ready',
    revision,
    ready:
      (!discord || discord.state.status === VoiceConnectionStatus.Ready) &&
      (!fluxerChannel || (fluxerReady && Boolean(confirmedFluxer()))),
  });
}

function startDiscord(channel: VoiceChannel) {
  const connection = joinVoiceChannel({
    guildId: channel.guildId,
    channelId: channel.channelId,
    selfDeaf: false,
    daveEncryption: true,
    adapterCreator(methods) {
      adapter = methods;
      return {
        sendPayload(payload) {
          send({ type: 'discord-send', channelId: payload.d.channel_id });
          return true;
        },
        destroy() {
          adapter = undefined;
        },
      };
    },
  });
  discord = connection;
  connection.on('error', (error) => fail('Discord voice connection', error));
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop, maxMissedFrames: 3 } });
  player.on('error', (error) => fail('Discord audio player', error));
  output = new DiscordOutput(player);
  connection.subscribe(player);
  connection.on('stateChange', (_, state) => {
    if (discord !== connection) return;
    if (state.status === VoiceConnectionStatus.Ready) {
      const network = state.networking.state;
      // Transport readiness alone does not establish that DAVE was negotiated.
      if (network.code !== NetworkingStatusCode.Ready || !network.dave?.protocolVersion)
        fail('Discord DAVE negotiation failed');
    }
    reportReadiness();
  });
  input = new DiscordInput(connection.receiver, (id, pcm) => toFluxer.push(id, pcm));
}

function stopDiscord() {
  const connection = discord;
  discord = undefined;
  output?.close();
  output = undefined;
  input?.close();
  input = undefined;
  if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
}

async function startFluxer(connection: string, endpoint: string, token: string) {
  if (room || !fluxerChannel) return;
  const localRoom = new Room();
  room = localRoom;
  fluxerConnection = connection;
  const failed = (operation: string, error: unknown) => {
    if (room === localRoom) fail(operation, error);
  };
  const disconnected = () => {
    if (room !== localRoom) return;
    fluxerReady = false;
    reportReadiness();
  };
  localRoom.on(RoomEvent.Disconnected, (reason) => {
    if (room !== localRoom) return;
    send({
      type: 'failure',
      fluxerConnection: connection,
      fluxerRemoved: reason === DisconnectReason.PARTICIPANT_REMOVED,
      reason: `Fluxer disconnected: ${DisconnectReason[reason] ?? 'UNKNOWN_REASON'}`,
    });
    disconnected();
  });
  localRoom.on(RoomEvent.Reconnecting, disconnected);
  localRoom.on(RoomEvent.Reconnected, () => {
    if (room !== localRoom) return;
    fluxerReady = true;
    reportReadiness();
  });
  localRoom.on(RoomEvent.TrackPublished, (publication, participant) => {
    if (room === localRoom) updateSubscription(publication, participant);
  });
  localRoom.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (
      room !== localRoom ||
      track.kind !== TrackKind.KIND_AUDIO ||
      publication.source !== TrackSource.SOURCE_MICROPHONE
    )
      return;
    const user = fluxerHuman(participant.identity);
    if (!user || !canSendToDiscord()) return;
    const stream = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
    void (async () => {
      for await (const frame of stream) {
        if (room !== localRoom) break;
        if (canSendToDiscord() && fluxerHumans.has(user)) toDiscord.push(participant.identity, frame.data);
      }
    })().catch((error) => failed('Fluxer audio input', error));
  });
  try {
    await localRoom.connect(endpoint, token, { autoSubscribe: false, dynacast: false });
    if (room !== localRoom) {
      await localRoom.disconnect();
      return;
    }
    fluxerOutput = new FluxerOutput(localRoom.localParticipant!);
    fluxerReady = true;
    reportReadiness();
  } catch (error) {
    failed('Fluxer connect', error);
  }
}

function stopFluxer() {
  const previousRoom = room;
  const previousOutput = fluxerOutput;
  room = undefined;
  fluxerOutput = undefined;
  fluxerConnection = undefined;
  fluxerState = undefined;
  fluxerReady = false;
  previousOutput?.update(false);
  void previousRoom
    ?.disconnect()
    .catch(() => undefined)
    .finally(() => previousOutput?.close())
    .catch(() => undefined);
}

const INTERVAL = 20;
let nextFrame = performance.now() + INTERVAL;
function tick() {
  const publisher = fluxerOutput;
  if (fluxerReady)
    void publisher?.reconcile(performance.now()).catch((error) => {
      if (fluxerOutput === publisher) fail('Fluxer microphone publication', error);
    });
  if (canSendToDiscord()) output?.write(toDiscord.pullAudio());
  if (canSendToFluxer()) {
    const target = publisher?.source;
    // Allow only one capture per source in flight to avoid queueing stale audio.
    if (target && publishing !== target) {
      publishing = target;
      void target
        .captureFrame(new AudioFrame(toFluxer.pull(), SAMPLE_RATE, 1, FRAME_SAMPLES))
        .catch((error) => {
          if (fluxerOutput?.source === target) fail('Fluxer audio output', error);
        })
        .finally(() => {
          if (publishing === target) publishing = undefined;
        });
    }
  }
  const now = performance.now();
  nextFrame += INTERVAL;
  if (nextFrame <= now) nextFrame = now + INTERVAL;
  setTimeout(tick, Math.max(1, nextFrame - now));
}
setTimeout(tick, INTERVAL);

process.on('message', (message: ToMedia) => {
  switch (message.type) {
    case 'configure':
      revision = message.revision;
      fluxerChannel = message.fluxer;
      if (!message.fluxer) {
        stopFluxer();
      }
      if (!message.discord) {
        discordRestrictions = undefined;
        stopDiscord();
      } else if (!discord) startDiscord(message.discord);
      reportReadiness();
      break;
    case 'discord-state':
      adapter?.onVoiceStateUpdate(message.data);
      break;
    case 'discord-server':
      adapter?.onVoiceServerUpdate(message.data);
      break;
    case 'fluxer-state':
      if (!fluxerConnection || fluxerConnection === message.connection) {
        fluxerState = message;
        reportReadiness();
      }
      break;
    case 'fluxer-server':
      void startFluxer(message.connection, message.endpoint, message.token);
      break;
    case 'discord-restrictions':
      discordRestrictions = message.value;
      updateAudio();
      break;
    case 'humans':
      discordHumans = new Set(message.discord);
      fluxerHumans = new Set(message.fluxer);
      input?.update(canSendToFluxer(), discordHumans);
      updateSubscriptions();
      break;
  }
});
