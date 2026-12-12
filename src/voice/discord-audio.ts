import { Readable } from 'node:stream';
import {
  type AudioPlayer,
  AudioPlayerStatus,
  createAudioResource,
  EndBehaviorType,
  StreamType,
  type VoiceReceiver,
} from '@discordjs/voice';
import { Decoder, Encoder } from '@evan/opus';
import { SAMPLE_RATE } from './mixer.js';

const MONO = { channels: 1, sample_rate: SAMPLE_RATE } as const;

export class DiscordInput {
  private readonly decoders = new Map<string, Decoder>();
  private ready = false;
  private humans: ReadonlySet<string> = new Set();

  constructor(
    private readonly receiver: Pick<VoiceReceiver, 'speaking' | 'subscriptions' | 'subscribe'>,
    private readonly push: (id: string, pcm: Int16Array) => void,
  ) {
    receiver.speaking.on('start', this.receive);
  }

  update(ready: boolean, humans: ReadonlySet<string>) {
    this.ready = ready;
    this.humans = humans;
    for (const id of this.decoders.keys()) {
      if (!humans.has(id)) this.decoders.delete(id);
    }
    for (const [id, stream] of this.receiver.subscriptions) {
      if (!ready || !humans.has(id)) stream.destroy();
    }
    if (ready) {
      for (const id of this.receiver.speaking.users.keys()) this.receive(id);
    }
  }

  close() {
    this.receiver.speaking.off('start', this.receive);
    this.update(false, new Set());
  }

  private mayReceive(id: string) {
    return this.ready && this.humans.has(id);
  }

  private readonly receive = (id: string) => {
    if (!this.mayReceive(id) || this.receiver.subscriptions.has(id)) return;
    let decoder = this.decoders.get(id);
    if (!decoder) {
      decoder = new Decoder(MONO);
      this.decoders.set(id, decoder);
    }
    const audio = this.receiver.subscribe(id, { end: { behavior: EndBehaviorType.Manual } });
    audio.on('error', () => audio.destroy());
    audio.once('close', () => {
      if (this.receiver.speaking.users.has(id)) this.receive(id);
    });
    audio.on('data', ({ payload }: { payload: Buffer }) => {
      if (!this.mayReceive(id)) return audio.destroy();
      let pcm: Uint8Array;
      try {
        pcm = decoder.decode(payload);
      } catch {
        return; // A malformed packet need not interrupt the next packet.
      }
      this.push(id, new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2));
    });
  };
}

export class DiscordOutput {
  private stream?: Readable;
  private readonly encoder = new Encoder({ ...MONO, application: 'voip' });
  private readonly idle = () => {
    this.stream = undefined;
  };

  constructor(private readonly player: Pick<AudioPlayer, 'on' | 'off' | 'play' | 'stop'>) {
    player.on(AudioPlayerStatus.Idle, this.idle);
  }

  write(pcm: Int16Array | undefined) {
    // The player handles brief underruns, then goes Idle after draining queued packets.
    if (!pcm?.some((sample) => sample !== 0)) return;
    const current = this.stream;
    // Drop frames under backpressure to keep latency bounded.
    if (current && !current.destroyed && current.readableLength >= 2) return;
    const packet = Buffer.from(this.encoder.encode(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
    if (current && !current.destroyed) {
      current.push(packet);
      return;
    }
    const stream = new Readable({ objectMode: true, highWaterMark: 2, read() {} });
    this.stream = stream;
    stream.push(packet);
    this.player.play(createAudioResource(stream, { inputType: StreamType.Opus, silencePaddingFrames: 0 }));
  }

  reset() {
    this.stream?.destroy();
    this.stream = undefined;
    this.player.stop(true);
  }

  close() {
    this.player.off(AudioPlayerStatus.Idle, this.idle);
    this.reset();
  }
}
