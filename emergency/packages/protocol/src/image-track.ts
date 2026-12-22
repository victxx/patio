import { PatioPacketError } from "./types";

/** Video as two tracks in one packet: the voice payload exactly as an audio
 * packet carries it (framed WebM Opus), then camera frames that fill only the
 * bytes the voice leaves free. A packet without frames is still a complete
 * voice packet, so the image can never hold the voice back. Each packet's
 * frames start with a key frame and decode without any other packet. */
const MAGIC = new Uint8Array([0x56, 0x49]); // "VI"
const VERSION = 1;
export const IMAGE_TRACK_HEADER_BYTES = 11;
export const IMAGE_TRACK_FRAME_HEADER_BYTES = 7;
export const IMAGE_TRACK_MAX_FRAMES = 64;
const MAX_DIMENSION = 1024;
const KEY_FRAME = 1;

export enum ImageTrackCodec {
  NONE = 0,
  VP8 = 1,
  VP9 = 2,
  JPEG = 3,
}

export interface ImageTrackFrame {
  /** Capture time on the voice recorder's media timeline, in milliseconds. */
  timestampMs: number;
  key: boolean;
  data: Uint8Array;
}

export interface VoiceImagePayload {
  audio: Uint8Array;
  image: {
    codec: ImageTrackCodec;
    width: number;
    height: number;
    frames: ImageTrackFrame[];
  };
}

function assertRange(value: number, max: number, name: string, min = 0) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new PatioPacketError(`${name} is out of range`);
}

/** Bytes the frames add for this many frames of these sizes. */
export function imageTrackBytes(frameSizes: readonly number[]): number {
  return frameSizes.reduce(
    (total, size) => total + IMAGE_TRACK_FRAME_HEADER_BYTES + size,
    0,
  );
}

export function encodeVoiceImagePayload(
  payload: VoiceImagePayload,
): Uint8Array {
  const { audio, image } = payload;
  assertRange(audio.length, 0xffff, "Voice length", 1);
  assertRange(image.frames.length, IMAGE_TRACK_MAX_FRAMES, "Frame count");
  if (image.codec === ImageTrackCodec.NONE) {
    if (image.frames.length) throw new PatioPacketError("Frames need a codec");
  } else {
    if (!(image.codec in ImageTrackCodec))
      throw new PatioPacketError("Unknown image codec");
    assertRange(image.width, MAX_DIMENSION, "Image width", 1);
    assertRange(image.height, MAX_DIMENSION, "Image height", 1);
  }
  const bytes = new Uint8Array(
    IMAGE_TRACK_HEADER_BYTES +
      audio.length +
      imageTrackBytes(image.frames.map((frame) => frame.data.length)),
  );
  const view = new DataView(bytes.buffer);
  bytes.set(MAGIC, 0);
  bytes[2] = VERSION;
  bytes[3] = image.codec;
  view.setUint16(4, audio.length);
  view.setUint16(6, image.codec === ImageTrackCodec.NONE ? 0 : image.width);
  view.setUint16(8, image.codec === ImageTrackCodec.NONE ? 0 : image.height);
  bytes[10] = image.frames.length;
  bytes.set(audio, IMAGE_TRACK_HEADER_BYTES);
  let offset = IMAGE_TRACK_HEADER_BYTES + audio.length;
  for (const frame of image.frames) {
    assertRange(frame.timestampMs, 0xffff_ffff, "Frame timestamp");
    assertRange(frame.data.length, 0xffff, "Frame length", 1);
    view.setUint32(offset, frame.timestampMs);
    bytes[offset + 4] = frame.key ? KEY_FRAME : 0;
    view.setUint16(offset + 5, frame.data.length);
    bytes.set(frame.data, offset + IMAGE_TRACK_FRAME_HEADER_BYTES);
    offset += IMAGE_TRACK_FRAME_HEADER_BYTES + frame.data.length;
  }
  return bytes;
}

export function decodeVoiceImagePayload(bytes: Uint8Array): VoiceImagePayload {
  if (
    bytes.length < IMAGE_TRACK_HEADER_BYTES ||
    bytes[0] !== MAGIC[0] ||
    bytes[1] !== MAGIC[1]
  )
    throw new PatioPacketError("Invalid voice and image payload");
  if (bytes[2] !== VERSION)
    throw new PatioPacketError("Unsupported voice and image payload version");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!(bytes[3]! in ImageTrackCodec))
    throw new PatioPacketError("Unknown image codec");
  const codec = bytes[3] as ImageTrackCodec;
  const audioLength = view.getUint16(4);
  const width = view.getUint16(6);
  const height = view.getUint16(8);
  const frameCount = bytes[10]!;
  if (
    audioLength === 0 ||
    frameCount > IMAGE_TRACK_MAX_FRAMES ||
    (codec === ImageTrackCodec.NONE
      ? frameCount !== 0 || width !== 0 || height !== 0
      : width === 0 ||
        height === 0 ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION)
  )
    throw new PatioPacketError("Invalid voice and image header");
  let offset = IMAGE_TRACK_HEADER_BYTES + audioLength;
  if (offset > bytes.length)
    throw new PatioPacketError("Voice payload is truncated");
  const audio = bytes.slice(IMAGE_TRACK_HEADER_BYTES, offset);
  const frames: ImageTrackFrame[] = [];
  for (let i = 0; i < frameCount; i++) {
    if (offset + IMAGE_TRACK_FRAME_HEADER_BYTES > bytes.length)
      throw new PatioPacketError("Image frame is truncated");
    const length = view.getUint16(offset + 5);
    const start = offset + IMAGE_TRACK_FRAME_HEADER_BYTES;
    if (length === 0 || start + length > bytes.length)
      throw new PatioPacketError("Image frame is truncated");
    frames.push({
      timestampMs: view.getUint32(offset),
      key: (bytes[offset + 4]! & KEY_FRAME) !== 0,
      data: bytes.slice(start, start + length),
    });
    offset = start + length;
  }
  if (offset !== bytes.length)
    throw new PatioPacketError("Voice and image payload has trailing bytes");
  return { audio, image: { codec, width, height, frames } };
}
