export const AUDIO_STARTUP_TARGET_BUFFER_SECONDS = 6;
export const AUDIO_STARTUP_MAX_WAIT_MS = 6_500;

interface AudioReorderEvent {
  phase: "waiting" | "recovered" | "expired" | "end-flush";
  sequence: number;
  durationMs: number;
  skippedSequences: number;
}

/** One bounded wait per sequence gap. Metadata only; caller owns the timer. */
export class AudioPacketReorder {
  private gap: { sequence: number; startedAtMs: number } | null = null;

  public reset(): void {
    this.gap = null;
  }

  public beforePacket(
    sequence: number,
    lastQueued: number,
    nowMs: number,
    maximumWaitMs: number,
    ended: boolean,
  ): { waitMs: number; event?: AudioReorderEvent } {
    const expected = lastQueued + 1;
    const missing = lastQueued >= 0 && sequence > expected;
    if (!missing) {
      const previous = this.gap;
      this.reset();
      return {
        waitMs: 0,
        ...(previous
          ? {
              event: {
                phase: "recovered" as const,
                sequence: previous.sequence,
                durationMs: Math.max(0, nowMs - previous.startedAtMs),
                skippedSequences: 0,
              },
            }
          : {}),
      };
    }
    if (maximumWaitMs <= 0 || ended) {
      const previous = this.gap;
      this.reset();
      return {
        waitMs: 0,
        ...(previous
          ? {
              event: {
                phase: "end-flush" as const,
                sequence: previous.sequence,
                durationMs: Math.max(0, nowMs - previous.startedAtMs),
                skippedSequences: sequence - expected,
              },
            }
          : {}),
      };
    }
    if (!this.gap || this.gap.sequence !== expected) {
      this.gap = { sequence: expected, startedAtMs: nowMs };
      return {
        waitMs: maximumWaitMs,
        event: {
          phase: "waiting",
          sequence: expected,
          durationMs: 0,
          skippedSequences: 0,
        },
      };
    }
    const elapsed = Math.max(0, nowMs - this.gap.startedAtMs);
    if (elapsed < maximumWaitMs) return { waitMs: maximumWaitMs - elapsed };
    this.reset();
    return {
      waitMs: 0,
      event: {
        phase: "expired",
        sequence: expected,
        durationMs: elapsed,
        skippedSequences: sequence - expected,
      },
    };
  }
}

export interface AudioBufferedRange {
  start: number;
  end: number;
}

export interface BufferedRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export function snapshotBufferedRanges(
  ranges: BufferedRangesLike,
): AudioBufferedRange[] {
  const result: AudioBufferedRange[] = [];
  for (let index = 0; index < ranges.length; index += 1) {
    const start = ranges.start(index);
    const end = ranges.end(index);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      result.push({ start, end });
    }
  }
  return result;
}

/**
 * Audio starts once a useful continuous cushion exists. A bounded timeout may
 * force startup with the best range available, but normal appends never cause
 * another live-edge seek.
 */
export function chooseAudioStartupPosition(
  ranges: readonly AudioBufferedRange[],
  options: {
    force: boolean;
    targetBufferSeconds?: number;
  },
): { targetTime: number; bufferedSeconds: number } | null {
  if (ranges.length === 0) return null;
  const targetBufferSeconds =
    options.targetBufferSeconds ?? AUDIO_STARTUP_TARGET_BUFFER_SECONDS;
  // Ties go to the later range: a late joiner's mempool backlog arrives as
  // equal six-second fragments, and the oldest one is furthest from live.
  const best = ranges.reduce((selected, candidate) =>
    candidate.end - candidate.start >= selected.end - selected.start
      ? candidate
      : selected,
  );
  const bufferedSeconds = best.end - best.start;
  if (!options.force && bufferedSeconds < targetBufferSeconds) return null;
  return {
    targetTime: Math.max(best.start, best.end - targetBufferSeconds),
    bufferedSeconds: Math.min(bufferedSeconds, targetBufferSeconds),
  };
}

/**
 * Recover outside buffered ranges, or at an exhausted range end after an
 * actual waiting event. Browsers stall AT the end, not beyond it. Never chase
 * the live edge or skip a range that still has playable audio.
 */
export function audioDiscontinuityRecoveryPosition(
  ranges: readonly AudioBufferedRange[],
  currentTime: number,
  toleranceSeconds = 0.05,
  waiting = false,
): number | null {
  if (
    ranges.some(
      (range) =>
        currentTime >= range.start - toleranceSeconds &&
        currentTime <= range.end + toleranceSeconds &&
        !(waiting && currentTime >= range.end - toleranceSeconds),
    )
  ) {
    return null;
  }
  const next = ranges.find((range) => range.start > currentTime);
  return next ? next.start : null;
}

/**
 * A range can report a tail the browser never renders (about 0.3 s seen on
 * 3 Nov 2026): playback waits just short of the end, so the end check above
 * never fires. After a real stall with under a second left in the range, move
 * to the next range. Audio with more than a second left is never skipped.
 */
export function stalledAudioRecoveryPosition(
  ranges: readonly AudioBufferedRange[],
  currentTime: number,
  stalledMs: number,
  toleranceSeconds = 0.05,
): number | null {
  if (stalledMs < 3_500) return null;
  const current = ranges.find(
    (range) =>
      currentTime >= range.start - toleranceSeconds &&
      currentTime <= range.end + toleranceSeconds,
  );
  if (current && current.end - currentTime > 1) return null;
  const next = ranges.find(
    (range) => range.start > currentTime + toleranceSeconds,
  );
  return next ? next.start : null;
}

/** Live radio, not a recording (4 Nov 2026): a late joiner's mempool backlog
 * can leave playback minutes behind the newest audio, where the picture's
 * frames are already gone. Past this lag, jump to just behind live. */
export const LIVE_MAX_LAG_SECONDS = 24;
export const LIVE_TARGET_LAG_SECONDS = 12;

export function liveCatchUpPosition(
  ranges: readonly AudioBufferedRange[],
  currentTime: number,
  maximumLagSeconds = LIVE_MAX_LAG_SECONDS,
  targetLagSeconds = LIVE_TARGET_LAG_SECONDS,
): number | null {
  const newest = ranges.reduce<AudioBufferedRange | null>(
    (latest, range) => (!latest || range.end > latest.end ? range : latest),
    null,
  );
  if (!newest || newest.end - currentTime <= maximumLagSeconds) return null;
  const target = Math.max(newest.start, newest.end - targetLagSeconds);
  return target > currentTime ? target : null;
}
