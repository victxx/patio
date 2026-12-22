import { ImageTrackCodec, type VoiceImagePayload } from "@patio/protocol";
import { IMAGE_TRACK_CODEC_NAMES } from "./image-track-encoder";

/** Listener side of the voice + image video mode. Frames are decoded as their
 * packet arrives and drawn when the voice playback reaches their timestamp,
 * so the image follows the voice and never drives it. Each packet decodes on
 * its own (it starts with a key frame); a missing packet is a frozen image. */

interface DecodedFrame {
  timestampMs: number;
  bitmap: ImageBitmap;
}

// About 30 s at 8 fps: enough for playback up to the live catch-up lag.
const MAX_FRAMES = 240;
/** Frames are tiny (192×144 here). Anything much larger is refused before
 * decoding, so a hostile broadcaster cannot make listeners hold huge
 * bitmaps (a near-empty 1024×1024 key frame is only bytes on the wire). */
const MAX_FRAME_PIXELS = 320 * 320;
const KEEP_BEHIND_MS = 1_000;
/** Packets waiting to decode; a flood drops frames, never the voice. */
const MAX_PENDING_DECODES = 16;

/** The size a JPEG really declares (its SOF marker), read before decoding. */
export function jpegPixels(data: Uint8Array): number | null {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 <= data.length) {
    if (data[at] !== 0xff) return null;
    const marker = data[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrame)
      return (
        ((data[at + 5]! << 8) | data[at + 6]!) *
        ((data[at + 7]! << 8) | data[at + 8]!)
      );
    at += 2 + ((data[at + 2]! << 8) | data[at + 3]!);
  }
  return null;
}

/** The size a VP8 key frame really declares, read before decoding. */
export function vp8KeyPixels(data: Uint8Array): number | null {
  if (
    data.length < 10 ||
    data[3] !== 0x9d ||
    data[4] !== 0x01 ||
    data[5] !== 0x2a
  )
    return null;
  return (
    (((data[7]! << 8) | data[6]!) & 0x3fff) *
    (((data[9]! << 8) | data[8]!) & 0x3fff)
  );
}

export type ImageTrackStatus = "waiting" | "showing" | "unsupported";

export class ImageTrackPlayer {
  private frames: DecodedFrame[] = [];
  private decoder: VideoDecoder | null = null;
  private decoderCodec: ImageTrackCodec | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private shownTimestamp = -1;
  private closed = false;
  status: ImageTrackStatus = "waiting";

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly changed?: (status: ImageTrackStatus) => void,
  ) {}

  private setStatus(status: ImageTrackStatus) {
    if (this.status === status) return;
    this.status = status;
    this.changed?.(status);
  }

  push(image: VoiceImagePayload["image"]) {
    if (
      this.closed ||
      !image.frames.length ||
      this.pending >= MAX_PENDING_DECODES
    )
      return;
    this.pending += 1;
    this.queue = this.queue
      .then(() => this.decode(image))
      .catch(() => undefined)
      .finally(() => {
        this.pending -= 1;
      });
  }

  private keep(timestampMs: number, bitmap: ImageBitmap) {
    if (this.closed) {
      bitmap.close();
      return;
    }
    const index = this.frames.findIndex((f) => f.timestampMs >= timestampMs);
    if (index >= 0 && this.frames[index]!.timestampMs === timestampMs) {
      bitmap.close();
      return;
    }
    this.frames.splice(index < 0 ? this.frames.length : index, 0, {
      timestampMs,
      bitmap,
    });
    while (this.frames.length > MAX_FRAMES) this.frames.shift()!.bitmap.close();
  }

  private async decode(image: VoiceImagePayload["image"]) {
    if (image.width * image.height > MAX_FRAME_PIXELS) return;
    if (image.codec === ImageTrackCodec.JPEG) {
      for (const frame of image.frames) {
        const pixels = jpegPixels(frame.data);
        if (pixels === null || pixels > MAX_FRAME_PIXELS) continue;
        const bitmap = await createImageBitmap(
          new Blob([frame.data.slice().buffer], { type: "image/jpeg" }),
        );
        if (bitmap.width * bitmap.height > MAX_FRAME_PIXELS) {
          bitmap.close();
          continue;
        }
        this.keep(frame.timestampMs, bitmap);
      }
      return;
    }
    const name = IMAGE_TRACK_CODEC_NAMES[image.codec];
    if (!name || typeof VideoDecoder === "undefined") {
      this.setStatus("unsupported");
      return;
    }
    if (!image.frames[0]!.key) return;
    // Patio's encoder sends VP8 or VP9. VP8 headers are checked here; a VP9
    // frame is only checked when it comes out, so its declared size must fit.
    if (image.codec === ImageTrackCodec.VP8)
      for (const frame of image.frames)
        if (frame.key) {
          const pixels = vp8KeyPixels(frame.data);
          if (pixels === null || pixels > MAX_FRAME_PIXELS) return;
        }
    if (!this.decoder || this.decoderCodec !== image.codec) {
      const config = {
        codec: name,
        codedWidth: image.width,
        codedHeight: image.height,
      };
      const support = await VideoDecoder.isConfigSupported(config).catch(
        () => null,
      );
      if (!support?.supported) {
        this.setStatus("unsupported");
        return;
      }
      this.decoder?.close();
      this.decoder = new VideoDecoder({
        output: (frame) => {
          const timestampMs = Math.round(frame.timestamp / 1_000);
          // Decoded size can differ from the declared one: check it too.
          if (frame.displayWidth * frame.displayHeight > MAX_FRAME_PIXELS) {
            frame.close();
            return;
          }
          void createImageBitmap(frame)
            .then((bitmap) => this.keep(timestampMs, bitmap))
            .catch(() => undefined)
            .finally(() => frame.close());
        },
        error: () => {
          this.decoder = null;
          this.decoderCodec = null;
        },
      });
      this.decoder.configure(config);
      this.decoderCodec = image.codec;
    }
    const decoder = this.decoder;
    for (const frame of image.frames)
      decoder.decode(
        new EncodedVideoChunk({
          type: frame.key ? "key" : "delta",
          timestamp: frame.timestampMs * 1_000,
          data: frame.data,
        }),
      );
    await decoder.flush();
  }

  /** Draws the newest frame at or before the voice's playback time. */
  render(currentTimeMs: number) {
    if (this.closed) return;
    let latest: DecodedFrame | null = null;
    for (const frame of this.frames) {
      if (frame.timestampMs > currentTimeMs) break;
      latest = frame;
    }
    while (
      this.frames.length > 1 &&
      this.frames[1]!.timestampMs < currentTimeMs - KEEP_BEHIND_MS
    )
      this.frames.shift()!.bitmap.close();
    if (!latest || latest.timestampMs === this.shownTimestamp) return;
    const { bitmap } = latest;
    if (
      this.canvas.width !== bitmap.width ||
      this.canvas.height !== bitmap.height
    ) {
      this.canvas.width = bitmap.width;
      this.canvas.height = bitmap.height;
    }
    this.canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    this.shownTimestamp = latest.timestampMs;
    this.setStatus("showing");
  }

  close() {
    this.closed = true;
    try {
      this.decoder?.close();
    } catch {
      // Already closed.
    }
    this.decoder = null;
    for (const frame of this.frames) frame.bitmap.close();
    this.frames = [];
  }
}
