import type { LocalParticipant } from '@livekit/rtc-node';
import { describe, expect, it, vi } from 'vitest';
import { FluxerOutput } from '../../src/voice/fluxer-audio.js';

vi.mock('@livekit/rtc-node', () => ({
  AudioSource: class {
    clearQueue = vi.fn();
  },
  LocalAudioTrack: {
    createAudioTrack: vi.fn((_name, source) => ({ sid: 'track', source, close: vi.fn(async () => {}) })),
  },
  TrackPublishOptions: class {},
  TrackSource: { SOURCE_MICROPHONE: 2 },
}));

function setup() {
  const trackPublications = new Map<string, unknown>();
  const publishTrack = vi.fn(async (track: { sid: string; close(): Promise<void> }) => {
    trackPublications.set(track.sid, track);
  });
  const unpublishTrack = vi.fn(async (sid: string) => {
    trackPublications.delete(sid);
  });
  const output = new FluxerOutput({ publishTrack, unpublishTrack, trackPublications } as unknown as LocalParticipant);
  return { output, publishTrack, unpublishTrack, trackPublications };
}

describe('Fluxer microphone publication', () => {
  it('starts closed and replaces a silently removed track even across a short mute', async () => {
    const { output, publishTrack, unpublishTrack, trackPublications } = setup();
    await output.reconcile(0);
    expect(publishTrack).not.toHaveBeenCalled();
    output.update(true);
    await output.reconcile(20);
    const original = output.source;
    expect(original).toBeDefined();
    output.update(false);
    expect(output.source).toBeUndefined();
    expect(original?.clearQueue).toHaveBeenCalledOnce();
    output.update(true);
    expect(output.source).toBeUndefined();
    // The local SDK still lists the track after the server removed it.
    unpublishTrack.mockRejectedValueOnce(new Error('track not found'));
    await output.reconcile(40);
    expect(publishTrack.mock.calls[0]?.[0].close).toHaveBeenCalledOnce();
    await output.reconcile(60);
    expect(output.source).toBeDefined();
    expect(output.source).not.toBe(original);
    expect(publishTrack).toHaveBeenCalledTimes(2);
    expect(trackPublications.size).toBe(1);
    await output.close();
  });

  it('retries a delayed publication grant in the same room and closes each failed track', async () => {
    const { output, publishTrack } = setup();
    publishTrack.mockRejectedValueOnce(new Error('signaling error: NOT_ALLOWED'));
    output.update(true);
    await output.reconcile(0);
    expect(output.source).toBeUndefined();
    expect(publishTrack.mock.calls[0]?.[0].close).toHaveBeenCalledOnce();
    await output.reconcile(20);
    expect(publishTrack).toHaveBeenCalledOnce();
    await output.reconcile(500);
    expect(output.source).toBeDefined();
    expect(publishTrack).toHaveBeenCalledTimes(2);
    await output.close();
  });
});
