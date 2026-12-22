import { describe, expect, it } from "vitest";
import { IMAGE_TRACK_FRAME_HEADER_BYTES } from "@patio/protocol";
import { fitFrames, imageTrackSize } from "./image-track-encoder";

const frame = (timestampMs: number, key: boolean, size: number) => ({
  timestampMs,
  key,
  data: new Uint8Array(size),
});

describe("image track encoder helpers", () => {
  it("keeps the camera aspect ratio with even sides", () => {
    expect(imageTrackSize(1280, 720, 192)).toEqual({ width: 192, height: 108 });
    expect(imageTrackSize(480, 640, 192)).toEqual({ width: 144, height: 192 });
    expect(imageTrackSize(0, 0, 192)).toEqual({ width: 192, height: 108 });
  });

  it("starts at a key frame and stops at the voice's leftover bytes", () => {
    const frames = [
      frame(0, false, 50), // a delta of the previous packet's group
      frame(100, true, 1_000),
      frame(300, false, 200),
      frame(500, false, 200),
    ];
    const header = IMAGE_TRACK_FRAME_HEADER_BYTES;
    expect(fitFrames(frames, 10_000)).toEqual({
      frames: frames.slice(1),
      overflow: false,
    });
    const tight = fitFrames(frames, 1_000 + 200 + 2 * header);
    expect(tight.frames.map((f) => f.timestampMs)).toEqual([100, 300]);
    expect(tight.overflow).toBe(true);
    // No room even for the key frame: the packet carries only voice.
    expect(fitFrames(frames, 500)).toEqual({ frames: [], overflow: true });
    expect(fitFrames([frame(0, false, 10)], 10_000).frames).toEqual([]);
  });
});
