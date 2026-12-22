import { describe, expect, it } from "vitest";

import {
  audioDiscontinuityRecoveryPosition,
  chooseAudioStartupPosition,
  stalledAudioRecoveryPosition,
  liveCatchUpPosition,
} from "./audio-playback-policy";

describe("audio playback policy", () => {
  it("waits for roughly two reported audio chunks before an early start", () => {
    expect(
      chooseAudioStartupPosition([{ start: 0, end: 2.94 }], { force: false }),
    ).toBeNull();
    expect(
      chooseAudioStartupPosition([{ start: 0, end: 6 }], { force: false }),
    ).toEqual({ targetTime: 0, bufferedSeconds: 6 });
  });

  it("positions a recorded 15-packet backlog once with six seconds of cushion", () => {
    const decision = chooseAudioStartupPosition([{ start: 0, end: 45.48 }], {
      force: false,
    });
    expect(decision).toEqual({ targetTime: 39.48, bufferedSeconds: 6 });
  });

  it("does not seek when a normal three-second append extends a continuous range", () => {
    expect(
      audioDiscontinuityRecoveryPosition([{ start: 0, end: 48.54 }], 45.48),
    ).toBeNull();
    expect(
      audioDiscontinuityRecoveryPosition([{ start: 0, end: 60.72 }], 57.630667),
    ).toBeNull();
  });

  it("recovers only across a real discontinuity", () => {
    const ranges = [
      { start: 0, end: 3 },
      { start: 5, end: 8 },
    ];
    expect(audioDiscontinuityRecoveryPosition(ranges, 2.5)).toBeNull();
    expect(audioDiscontinuityRecoveryPosition(ranges, 4)).toBe(5);
  });

  it("escapes a stalled range end without skipping audio that is still playing", () => {
    const ranges = [
      { start: 0, end: 3 },
      { start: 5, end: 8 },
    ];
    expect(audioDiscontinuityRecoveryPosition(ranges, 3, 0.05, true)).toBe(5);
    expect(audioDiscontinuityRecoveryPosition(ranges, 2.97, 0.05, true)).toBe(
      5,
    );
    expect(
      audioDiscontinuityRecoveryPosition(ranges, 2.5, 0.05, true),
    ).toBeNull();
    expect(audioDiscontinuityRecoveryPosition(ranges, 3)).toBeNull();
    expect(
      audioDiscontinuityRecoveryPosition([{ start: 0, end: 3 }], 3, 0.05, true),
    ).toBeNull();
  });

  it("starts a late joiner at the latest of equal backlog fragments", () => {
    expect(
      chooseAudioStartupPosition(
        [
          { start: 30, end: 36 },
          { start: 54, end: 60 },
          { start: 96, end: 102 },
        ],
        { force: true, targetBufferSeconds: 12 },
      ),
    ).toEqual({ targetTime: 96, bufferedSeconds: 6 });
  });

  it("leaves a range tail the browser never renders after a real stall", () => {
    // Measured on a live channel: stuck 0.3 s before the reported range end.
    const ranges = [
      { start: 30.058, end: 36.059 },
      { start: 54.178, end: 60.238 },
    ];
    expect(
      audioDiscontinuityRecoveryPosition(ranges, 35.757754, 0.05, true),
    ).toBeNull();
    expect(stalledAudioRecoveryPosition(ranges, 35.757754, 2_000)).toBeNull();
    expect(stalledAudioRecoveryPosition(ranges, 35.757754, 3_500)).toBe(54.178);
  });

  it("never skips audio with more than a second left, or past the last range", () => {
    const ranges = [
      { start: 0, end: 6 },
      { start: 10, end: 16 },
    ];
    expect(stalledAudioRecoveryPosition(ranges, 4.5, 10_000)).toBeNull();
    expect(stalledAudioRecoveryPosition(ranges, 15.8, 10_000)).toBeNull();
    expect(stalledAudioRecoveryPosition(ranges, 8, 10_000)).toBe(10);
  });

  it("bounds startup with the best available continuous range", () => {
    expect(
      chooseAudioStartupPosition([{ start: 1, end: 3.5 }], { force: true }),
    ).toEqual({ targetTime: 1, bufferedSeconds: 2.5 });
  });
});

describe("liveCatchUpPosition", () => {
  it("leaves a listener near live alone", () => {
    expect(liveCatchUpPosition([{ start: 0, end: 30 }], 10)).toBeNull();
  });

  it("brings a listener minutes behind back to just behind live", () => {
    // 4 Nov 2026: 96 s behind on Lo-fi Sunset, the picture never showed.
    expect(liveCatchUpPosition([{ start: 313.9, end: 476.7 }], 380.1)).toBe(
      464.7,
    );
  });

  it("jumps into the newest range, never back", () => {
    const ranges = [
      { start: 0, end: 60 },
      { start: 100, end: 105 },
    ];
    expect(liveCatchUpPosition(ranges, 20)).toBe(100);
    expect(liveCatchUpPosition(ranges, 101)).toBeNull();
  });
});
