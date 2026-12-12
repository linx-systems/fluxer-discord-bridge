import { once } from 'node:events';
import {
  AudioPlayerStatus,
  AudioReceiveStream,
  createAudioPlayer,
  EndBehaviorType,
  SpeakingMap,
} from '@discordjs/voice';
import { Decoder, Encoder } from '@evan/opus';
import { expect, it, vi } from 'vitest';
import { DiscordInput, DiscordOutput } from '../../src/voice/discord-audio.js';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../src/voice/mixer.js';

const mono = { channels: 1, sample_rate: SAMPLE_RATE } as const;

function tone(frequency: number) {
  return Int16Array.from({ length: FRAME_SAMPLES }, (_, i) =>
    Math.round(12000 * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE)),
  );
}

function encode(encoder: Encoder, pcm: Int16Array) {
  return Buffer.from(encoder.encode(Buffer.from(pcm.buffer)));
}

it('subscribes to an already speaking human when ready without duplicating handlers', async () => {
  const speaking = new SpeakingMap();
  const subscriptions = new Map<string, AudioReceiveStream>();
  const subscribe = vi.fn((id: string) => {
    const stream = new AudioReceiveStream({ end: { behavior: EndBehaviorType.Manual } });
    subscriptions.set(id, stream);
    stream.once('close', () => subscriptions.delete(id));
    return stream;
  });
  const receiver = { speaking, subscriptions, subscribe };
  const push = vi.fn();
  const input = new DiscordInput(receiver, push);
  const humans = new Set(['user']);
  const packet = encode(new Encoder(mono), tone(1000));
  try {
    input.update(false, humans);
    speaking.onPacket('user');
    speaking.onPacket('bot');
    expect(subscribe).not.toHaveBeenCalled();

    input.update(true, humans);
    const first = subscriptions.get('user')!;
    speaking.emit('start', 'user');
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('user', { end: { behavior: EndBehaviorType.Manual } });
    expect(first.listenerCount('data')).toBe(1);
    first.emit('data', { payload: packet });
    expect(push).toHaveBeenCalledExactlyOnceWith('user', expect.any(Int16Array));

    const closed = once(first, 'close');
    input.update(false, humans);
    input.update(true, humans);
    await closed;
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(subscriptions.get('user')?.listenerCount('data')).toBe(1);
  } finally {
    input.close();
  }
});

it('decodes distinct mono tones with 128 concurrent codec states', () => {
  const codecs = Array.from({ length: 128 }, (_, i) => ({
    encoder: new Encoder(mono),
    decoder: new Decoder(mono),
    frequency: i % 2 ? 2000 : 1000,
  }));
  for (let frame = 0; frame < 5; frame++) {
    for (const { encoder, decoder, frequency } of codecs) {
      const decoded = decoder.decode(encode(encoder, tone(frequency)));
      expect(decoded.byteLength).toBe(FRAME_SAMPLES * 2);
      if (frame < 4) continue;
      const samples = new Int16Array(decoded.buffer, decoded.byteOffset, FRAME_SAMPLES);
      // A phase-independent check on the decoded signal rather than the encoded bytes.
      const power = (hz: number) => {
        let sin = 0;
        let cos = 0;
        for (const [i, sample] of samples.entries()) {
          const phase = (2 * Math.PI * hz * i) / SAMPLE_RATE;
          sin += sample * Math.sin(phase);
          cos += sample * Math.cos(phase);
        }
        return Math.hypot(sin, cos);
      };
      expect(power(frequency)).toBeGreaterThan(1_000_000);
      expect(power(frequency)).toBeGreaterThan(10 * power(3000 - frequency));
    }
  }
});

it('creates a fresh playable stream after Idle and never starts playback without audio', () => {
  const player = createAudioPlayer();
  const play = vi.spyOn(player, 'play').mockImplementation(() => {});
  const output = new DiscordOutput(player);
  try {
    output.write(undefined);
    expect(play).not.toHaveBeenCalled();
    const pcm = new Int16Array(FRAME_SAMPLES).fill(123);
    output.write(pcm);
    const first = play.mock.calls[0]![0];
    first.playStream.destroy();
    player.emit(AudioPlayerStatus.Idle, player.state, player.state);
    output.write(undefined);
    expect(play).toHaveBeenCalledOnce();
    output.write(pcm);
    expect(play).toHaveBeenCalledTimes(2);
    expect(play.mock.calls[1]![0].playStream).not.toBe(first.playStream);
  } finally {
    output.close();
  }
});

it('drains queued Discord packets across an empty tick and stops after a bounded gap', async () => {
  const player = createAudioPlayer({ behaviors: { maxMissedFrames: 3 } });
  const prepareAudioPacket = vi.fn();
  vi.spyOn(player, 'playable', 'get').mockReturnValue([{ prepareAudioPacket }] as never);
  const play = vi.spyOn(player, 'play');
  const output = new DiscordOutput(player);
  const prepare = () => Reflect.get(player, '_stepPrepare').call(player);
  try {
    const playing = once(player, AudioPlayerStatus.Playing);
    output.write(tone(1000));
    await playing;
    output.write(tone(1000));
    output.write(undefined);
    prepare();
    output.write(tone(2000));

    expect(play).toHaveBeenCalledOnce();
    prepare();
    prepare();
    expect(prepareAudioPacket).toHaveBeenCalledTimes(3);
    expect(prepareAudioPacket.mock.calls.every(([packet]) => packet.length > 3)).toBe(true);
    for (let i = 0; i < 3; i++) prepare();
    expect(player.state.status).toBe(AudioPlayerStatus.Idle);
    output.write(undefined);
    expect(play).toHaveBeenCalledOnce();
  } finally {
    output.close();
  }
});
