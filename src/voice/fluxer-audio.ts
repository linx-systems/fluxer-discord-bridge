import {
  AudioSource,
  LocalAudioTrack,
  type LocalParticipant,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import { SAMPLE_RATE } from './mixer.js';

const RETRY_DELAY = 500;

export class FluxerOutput {
  private publication?: { track: LocalAudioTrack; source: AudioSource; generation: number };
  private updating = false;
  private allowed = false;
  private closed = false;
  private retryAt = 0;
  private generation = 0;

  constructor(private readonly participant: LocalParticipant) {}

  get source() {
    return this.allowed && this.publication?.generation === this.generation ? this.publication.source : undefined;
  }

  update(allowed: boolean) {
    if (this.allowed !== allowed) {
      this.retryAt = 0;
      // Fluxer can remove the published track on server mute or deaf without an SDK event.
      if (!allowed) this.generation++;
    }
    this.allowed = allowed;
    if (!allowed) this.publication?.source.clearQueue();
  }

  async reconcile(now: number) {
    if (this.closed || this.updating || now < this.retryAt) return;
    if (this.publication ? this.source : !this.allowed) return;
    this.updating = true;
    try {
      if (this.publication) {
        const { track } = this.publication;
        this.publication = undefined;
        try {
          if (track.sid && this.participant.trackPublications.has(track.sid)) {
            await this.participant.unpublishTrack(track.sid);
          }
        } catch (error) {
          if (
            !this.closed &&
            !(error instanceof Error && /NOT_ALLOWED|track (?:not found|does not exist)/i.test(error.message))
          )
            throw error;
        } finally {
          await track.close();
        }
      } else {
        // A restriction change during publish makes the resulting track stale.
        const generation = this.generation;
        const source = new AudioSource(SAMPLE_RATE, 1, 60);
        const track = LocalAudioTrack.createAudioTrack('Bridge microphone', source);
        try {
          await this.participant.publishTrack(
            track,
            new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
          );
          if (this.closed) await track.close();
          else this.publication = { track, source, generation };
        } catch (error) {
          await track.close();
          if (!this.closed && !(error instanceof Error && /\bNOT_ALLOWED\b/.test(error.message))) throw error;
          this.retryAt = generation === this.generation ? now + RETRY_DELAY : 0;
        }
      }
    } finally {
      this.updating = false;
    }
  }

  close() {
    this.closed = true;
    const track = this.publication?.track;
    this.publication = undefined;
    return track?.close();
  }
}
