import { describe, expect, it } from "vitest";

import {
  decodeVoiceImagePayload,
  encodeVoiceImagePayload,
  IMAGE_TRACK_HEADER_BYTES,
  ImageTrackCodec,
  imageTrackBytes,
  type VoiceImagePayload,
} from "./image-track";
import { PatioPacketError } from "./types";

const voice = new Uint8Array([1, 2, 3, 4, 5]);
const payload = (): VoiceImagePayload => ({
  audio: voice,
  image: {
    codec: ImageTrackCodec.VP9,
    width: 192,
    height: 108,
    frames: [
      { timestampMs: 120_000, key: true, data: new Uint8Array([9, 9, 9]) },
      { timestampMs: 120_200, key: false, data: new Uint8Array([7]) },
    ],
  },
});

describe("voice and image payload", () => {
  it("round-trips voice and frames", () => {
    const bytes = encodeVoiceImagePayload(payload());
    expect(bytes.length).toBe(
      IMAGE_TRACK_HEADER_BYTES + voice.length + imageTrackBytes([3, 1]),
    );
    expect(decodeVoiceImagePayload(bytes)).toEqual(payload());
  });

  it("keeps a voice-only packet valid", () => {
    const bytes = encodeVoiceImagePayload({
      audio: voice,
      image: { codec: ImageTrackCodec.NONE, width: 0, height: 0, frames: [] },
    });
    expect(decodeVoiceImagePayload(bytes).audio).toEqual(voice);
    expect(decodeVoiceImagePayload(bytes).image.frames).toEqual([]);
  });

  it("rejects truncated, padded and malformed payloads", () => {
    const bytes = encodeVoiceImagePayload(payload());
    expect(() => decodeVoiceImagePayload(bytes.slice(0, -1))).toThrow(
      PatioPacketError,
    );
    expect(() =>
      decodeVoiceImagePayload(new Uint8Array([...bytes, 0])),
    ).toThrow(/trailing/);
    const wrongMagic = bytes.slice();
    wrongMagic[0] = 0;
    expect(() => decodeVoiceImagePayload(wrongMagic)).toThrow(PatioPacketError);
    const unknownCodec = bytes.slice();
    unknownCodec[3] = 9;
    expect(() => decodeVoiceImagePayload(unknownCodec)).toThrow(/codec/);
    expect(() =>
      encodeVoiceImagePayload({ ...payload(), audio: new Uint8Array() }),
    ).toThrow(PatioPacketError);
    expect(() =>
      encodeVoiceImagePayload({
        audio: voice,
        image: {
          codec: ImageTrackCodec.NONE,
          width: 0,
          height: 0,
          frames: payload().image.frames,
        },
      }),
    ).toThrow(/codec/);
  });
});
