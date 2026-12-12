export const SAMPLE_RATE = 48_000;
export const FRAME_SAMPLES = 960;
const MAX_FRAMES = 4;
const MAX_SPEAKERS = 128;

interface Speaker {
  frames: Int16Array[];
  remainder: Int16Array;
  started: boolean;
  emptyTicks: number;
}

export class Mixer {
  private readonly speakers = new Map<string, Speaker>();

  push(id: string, pcm: Int16Array) {
    let speaker = this.speakers.get(id);
    if (!speaker) {
      if (this.speakers.size >= MAX_SPEAKERS) return;
      speaker = { frames: [], remainder: new Int16Array(), started: false, emptyTicks: 0 };
      this.speakers.set(id, speaker);
    }
    speaker.emptyTicks = 0;
    const samples = new Int16Array(speaker.remainder.length + pcm.length);
    samples.set(speaker.remainder);
    samples.set(pcm, speaker.remainder.length);
    let offset = 0;
    while (offset + FRAME_SAMPLES <= samples.length) {
      speaker.frames.push(samples.slice(offset, offset + FRAME_SAMPLES));
      if (speaker.frames.length > MAX_FRAMES) speaker.frames.shift();
      offset += FRAME_SAMPLES;
    }
    speaker.remainder = samples.slice(offset);
  }

  pullAudio(): Int16Array | undefined {
    const sum = new Int32Array(FRAME_SAMPLES);
    let peak = 32767;
    let hasAudio = false;
    for (const [id, speaker] of this.speakers) {
      if (!speaker.frames.length) {
        if (++speaker.emptyTicks >= MAX_FRAMES) this.speakers.delete(id);
        continue;
      }
      if (!speaker.started) {
        speaker.started = true;
        continue;
      }
      const frame = speaker.frames.shift()!;
      hasAudio = true;
      for (let i = 0; i < frame.length; i++) sum[i] = sum[i]! + frame[i]!;
    }
    if (!hasAudio) return undefined;
    for (const n of sum) peak = Math.max(peak, Math.abs(n));
    return Int16Array.from(sum, (n) => Math.round((n * 32767) / peak));
  }

  pull() {
    return this.pullAudio() ?? new Int16Array(FRAME_SAMPLES);
  }

  clear() {
    this.speakers.clear();
  }
}
