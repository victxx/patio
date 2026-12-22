/** Validated audio packets in, WebM bytes for MediaSource out, in sequence
 * order: the app's queueOrderedAudio (direct-tune-console.tsx) without
 * React. A missing sequence is waited for once, for the network's reorder
 * hold; after a gap the next chunk restarts at a fresh Cluster with the
 * parser reset (webm.ts). No DOM, so it is tested on its own. */
import { AudioPacketReorder } from "./audio-playback-policy";
import { prepareWebmMediaSourceChunk } from "./webm";

/** As the app: a hostile stream must not grow the held packets forever. */
export const MAX_HELD_AUDIO_PACKETS = 2_000;

export interface SequencedChunk {
  sequence: number;
  payload: Uint8Array;
  /** Abort the SourceBuffer's parser before appending (after loss). */
  resetParser: boolean;
}

export interface AudioSequencerOptions {
  /** The network's playback.audioReorderWaitMs. */
  reorderWaitMs: number;
  emit: (chunk: SequencedChunk) => void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export class AudioSequencer {
  private readonly held = new Map<number, Uint8Array>();
  private readonly reorder = new AudioPacketReorder();
  private startSequence: number | null = null;
  private lastQueued = -1;
  private initializationLength: number | null = null;
  private needsSync = false;
  private ended = false;
  private timer: unknown = null;
  /** Sequences skipped (never played) after their wait expired. */
  public skipped = 0;
  /** Packets that arrived after a later one had been played. */
  public late = 0;

  public constructor(private readonly options: AudioSequencerOptions) {}

  private now() {
    return (this.options.now ?? (() => performance.now()))();
  }

  /** `start`: the packet is a resync point (PatioPacketType.START). */
  public push(sequence: number, start: boolean, payload: Uint8Array) {
    if (sequence <= this.lastQueued) {
      this.late++;
      return;
    }
    this.held.set(sequence, payload);
    if (this.held.size > MAX_HELD_AUDIO_PACKETS)
      this.held.delete(Math.min(...this.held.keys()));
    if (start && (this.startSequence === null || sequence < this.startSequence))
      this.startSequence = sequence;
    this.drain();
  }

  /** The broadcast ended: release held packets without waiting for gaps. */
  public end() {
    this.ended = true;
    this.drain();
  }

  public get waiting(): boolean {
    return this.timer !== null;
  }

  private clearTimer() {
    if (this.timer === null) return;
    (this.options.clearTimer ?? ((t) => clearTimeout(t as number)))(this.timer);
    this.timer = null;
  }

  private drain() {
    this.clearTimer();
    const startSequence = this.startSequence;
    if (startSequence === null) return;
    const next = [...this.held.entries()]
      .filter(
        ([sequence]) => sequence >= startSequence && sequence > this.lastQueued,
      )
      .toSorted(([left], [right]) => left - right);
    for (const [sequence, payload] of next) {
      const decision = this.reorder.beforePacket(
        sequence,
        this.lastQueued,
        this.now(),
        this.options.reorderWaitMs,
        this.ended,
      );
      if (decision.waitMs > 0) {
        this.timer = (
          this.options.setTimer ?? ((run, ms) => setTimeout(run, ms))
        )(() => {
          this.timer = null;
          this.drain();
        }, decision.waitMs);
        return;
      }
      if (this.lastQueued >= 0 && sequence > this.lastQueued + 1) {
        this.skipped += sequence - this.lastQueued - 1;
        this.needsSync = true;
      }
      const prepared = prepareWebmMediaSourceChunk(
        payload,
        this.initializationLength,
        this.needsSync,
      );
      this.lastQueued = sequence;
      this.held.delete(sequence);
      if (!prepared.payload.length) continue;
      if (prepared.resetParser) this.needsSync = false;
      this.initializationLength = prepared.initializationLength;
      this.options.emit({
        sequence,
        payload: prepared.payload,
        resetParser: Boolean(prepared.resetParser),
      });
    }
    // Anything held below the start point can never play.
    for (const sequence of this.held.keys())
      if (sequence < startSequence) this.held.delete(sequence);
  }
}
