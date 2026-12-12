import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, Mixer } from '../../src/voice/mixer.js';

const frame = (value: number, size = FRAME_SAMPLES) => new Int16Array(size).fill(value);

describe('voice mixer', () => {
  it('accumulates short inputs, mixes speakers and prevents clipping', () => {
    const mixer = new Mixer();
    mixer.push('one', frame(20_000, FRAME_SAMPLES / 2));
    mixer.push('one', frame(20_000, FRAME_SAMPLES / 2));
    mixer.push('two', frame(20_000));
    expect(mixer.pull()).toEqual(frame(0));
    expect(mixer.pull()).toEqual(frame(32767));
    expect(mixer.pull()).toEqual(frame(0));
  });

  it('retains a partial frame across clock ticks', () => {
    const mixer = new Mixer();
    mixer.push('speaker', frame(123, FRAME_SAMPLES / 2));
    expect(mixer.pullAudio()).toBeUndefined();
    mixer.push('speaker', frame(123, FRAME_SAMPLES / 2));
    expect(mixer.pullAudio()).toBeUndefined();
    expect(mixer.pullAudio()).toEqual(frame(123));
  });

  it('drops old audio on overflow and clears queued audio', () => {
    const mixer = new Mixer();
    for (let n = 1; n <= 6; n++) mixer.push('one', frame(n));
    mixer.pull();
    expect(mixer.pull()).toEqual(frame(3));
    mixer.clear();
    expect(mixer.pull()).toEqual(frame(0));
  });
});
