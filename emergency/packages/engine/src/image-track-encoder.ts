import {
  IMAGE_TRACK_FRAME_HEADER_BYTES,
  IMAGE_TRACK_MAX_FRAMES,
  ImageTrackCodec,
  type ImageTrackFrame,
} from "@patio/protocol";

/** Camera frames for the voice + image video mode. Runs beside the voice
 * recorder and never touches it: every packet asks for frames that fit the
 * bytes the voice left free, and anything that does not fit is dropped here.
 * A failure only turns the image off. Each packet's frames begin with a key
 * frame, so a listener decodes them without any earlier packet. */

export const IMAGE_TRACK_CODEC_NAMES: Partial<Record<ImageTrackCodec, string>> =
  {
    [ImageTrackCodec.VP9]: "vp09.00.10.08",
    [ImageTrackCodec.VP8]: "vp8",
  };

const INITIAL_RATE = 0.6;

export interface ImageTrackSize {
  width: number;
  height: number;
}

/** Even dimensions with the camera's aspect ratio and this long side. */
export function imageTrackSize(
  sourceWidth: number,
  sourceHeight: number,
  longSide: number,
): ImageTrackSize {
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  if (!(sourceWidth > 0 && sourceHeight > 0))
    return { width: even(longSide), height: even((longSide * 9) / 16) };
  return sourceWidth >= sourceHeight
    ? {
        width: even(longSide),
        height: even((longSide * sourceHeight) / sourceWidth),
      }
    : {
        width: even((longSide * sourceWidth) / sourceHeight),
        height: even(longSide),
      };
}

/** Frames in order that fit the budget, starting at the first key frame. */
export function fitFrames(
  frames: readonly ImageTrackFrame[],
  budgetBytes: number,
): { frames: ImageTrackFrame[]; overflow: boolean } {
  const start = frames.findIndex((frame) => frame.key);
  if (start < 0) return { frames: [], overflow: false };
  const fitted: ImageTrackFrame[] = [];
  let used = 0;
  for (const frame of frames.slice(start)) {
    const size = IMAGE_TRACK_FRAME_HEADER_BYTES + frame.data.length;
    if (used + size > budgetBytes || fitted.length >= IMAGE_TRACK_MAX_FRAMES)
      return { frames: fitted, overflow: true };
    fitted.push(frame);
    used += size;
  }
  return { frames: fitted, overflow: false };
}

export interface ImageTrackTake {
  codec: ImageTrackCodec;
  width: number;
  height: number;
  frames: ImageTrackFrame[];
}

interface Options {
  longSide: number;
  frameRate: number;
  packetDurationMs: number;
  /** Bytes per packet the frames can expect before the first packet. */
  expectedBudgetBytes: number;
  /** Media time (ms) on the voice recorder's timeline. */
  mediaTimeMs: () => number;
  onFailure?: (reason: string) => void;
}

async function supportedVideoCodec(
  size: ImageTrackSize,
  bitrate: number,
  frameRate: number,
): Promise<{ codec: ImageTrackCodec; config: VideoEncoderConfig } | null> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined")
    return null;
  for (const codec of [ImageTrackCodec.VP9, ImageTrackCodec.VP8]) {
    const config: VideoEncoderConfig = {
      codec: IMAGE_TRACK_CODEC_NAMES[codec]!,
      width: size.width,
      height: size.height,
      bitrate,
      framerate: frameRate,
      latencyMode: "realtime",
    };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported)
        return { codec, config };
    } catch {
      // Try the next codec.
    }
  }
  return null;
}

export class ImageTrackEncoder {
  readonly codec: ImageTrackCodec;
  readonly size: ImageTrackSize;
  private pending: ImageTrackFrame[] = [];
  private forceKey = true;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Share of the per-packet budget the encoder aims for; adapts to overflow.
   * Starts low: a dropped tail freezes the image, a low rate only softens it. */
  private rate = INITIAL_RATE;
  private budgetBytes: number;
  private jpegQuality = 0.5;
  private jpegAverageBytes = 2_000;
  private readonly context: CanvasRenderingContext2D;

  private constructor(
    private readonly video: HTMLVideoElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly options: Options,
    choice: { codec: ImageTrackCodec; config?: VideoEncoderConfig },
    private encoder: VideoEncoder | null,
  ) {
    this.codec = choice.codec;
    this.size = { width: canvas.width, height: canvas.height };
    this.budgetBytes = options.expectedBudgetBytes;
    this.context = canvas.getContext("2d", { alpha: false })!;
    this.schedule();
  }

  static async start(
    track: MediaStreamTrack,
    options: Options,
  ): Promise<ImageTrackEncoder> {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    await video.play();
    const settings = track.getSettings();
    const size = imageTrackSize(
      video.videoWidth || settings.width || 0,
      video.videoHeight || settings.height || 0,
      options.longSide,
    );
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const bitrate = Math.round(
      ((options.expectedBudgetBytes * 8) / (options.packetDurationMs / 1_000)) *
        INITIAL_RATE,
    );
    const chosen = await supportedVideoCodec(size, bitrate, options.frameRate);
    let encoder: VideoEncoder | null = null;
    let instance: ImageTrackEncoder | null = null;
    if (chosen) {
      encoder = new VideoEncoder({
        output: (chunk) => instance?.collect(chunk),
        error: () => instance?.fail("encoder-error"),
      });
      encoder.configure(chosen.config);
    }
    instance = new ImageTrackEncoder(
      video,
      canvas,
      options,
      chosen ?? { codec: ImageTrackCodec.JPEG },
      encoder,
    );
    return instance;
  }

  private collect(chunk: EncodedVideoChunk) {
    if (this.closed) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.pending.push({
      timestampMs: Math.max(0, Math.round(chunk.timestamp / 1_000)),
      key: chunk.type === "key",
      data,
    });
    // Bounded: never more than a few packets' worth while voice is slow.
    if (this.pending.length > IMAGE_TRACK_MAX_FRAMES * 2)
      this.pending.splice(0, this.pending.length - IMAGE_TRACK_MAX_FRAMES);
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.close();
    this.options.onFailure?.(reason);
  }

  private interval() {
    if (this.codec !== ImageTrackCodec.JPEG)
      return 1_000 / this.options.frameRate;
    // JPEG frames are independent: spread them so a packet's share lasts.
    const perPacket = Math.max(
      1,
      Math.floor((this.budgetBytes * this.rate) / this.jpegAverageBytes),
    );
    return Math.min(
      this.options.packetDurationMs,
      Math.max(
        1_000 / this.options.frameRate,
        this.options.packetDurationMs / perPacket,
      ),
    );
  }

  private schedule() {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      void this.capture().finally(() => this.schedule());
    }, this.interval());
  }

  private draw() {
    const { videoWidth, videoHeight } = this.video;
    if (!videoWidth || !videoHeight) return false;
    const { width, height } = this.size;
    // Cover: crop the camera to the track's aspect ratio.
    const scale = Math.max(width / videoWidth, height / videoHeight);
    const sw = width / scale;
    const sh = height / scale;
    this.context.drawImage(
      this.video,
      (videoWidth - sw) / 2,
      (videoHeight - sh) / 2,
      sw,
      sh,
      0,
      0,
      width,
      height,
    );
    // Watermark burned into every transmitted frame, so a capture or a
    // recording still says where it came from (27 Oct 2026).
    const size = Math.max(7, Math.round(height * 0.085));
    this.context.save();
    this.context.font = `600 ${size}px ui-monospace, Menlo, monospace`;
    this.context.textAlign = "right";
    this.context.textBaseline = "bottom";
    this.context.fillStyle = "rgb(0 0 0 / 0.35)";
    this.context.fillText(
      "patio.fm",
      width - size * 0.6 + 1,
      height - size * 0.45 + 1,
    );
    this.context.fillStyle = "rgb(255 255 255 / 0.55)";
    this.context.fillText("patio.fm", width - size * 0.6, height - size * 0.45);
    this.context.restore();
    return true;
  }

  private async capture() {
    if (this.closed || !this.draw()) return;
    const timestampMs = Math.max(0, Math.round(this.options.mediaTimeMs()));
    if (this.encoder) {
      if (
        this.encoder.state !== "configured" ||
        this.encoder.encodeQueueSize > 2
      )
        return;
      const frame = new VideoFrame(this.canvas, {
        timestamp: timestampMs * 1_000,
      });
      try {
        this.encoder.encode(frame, { keyFrame: this.forceKey });
        this.forceKey = false;
      } catch {
        this.fail("encode-failed");
      } finally {
        frame.close();
      }
      return;
    }
    const blob = await new Promise<Blob | null>((resolve) =>
      this.canvas.toBlob(resolve, "image/jpeg", this.jpegQuality),
    );
    if (!blob || this.closed) return;
    const data = new Uint8Array(await blob.arrayBuffer());
    this.jpegAverageBytes = this.jpegAverageBytes * 0.7 + data.length * 0.3;
    this.pending.push({ timestampMs, key: true, data });
    if (this.pending.length > IMAGE_TRACK_MAX_FRAMES)
      this.pending.splice(0, this.pending.length - IMAGE_TRACK_MAX_FRAMES);
  }

  /** Frames for the packet being sent, within the bytes the voice left. */
  take(budgetBytes: number): ImageTrackTake {
    const available = this.pending;
    this.pending = [];
    this.forceKey = true;
    this.budgetBytes = Math.max(0, budgetBytes);
    const { frames, overflow } = this.closed
      ? { frames: [], overflow: false }
      : fitFrames(available, this.budgetBytes);
    this.adapt(frames, overflow);
    return { codec: this.codec, ...this.size, frames };
  }

  private adapt(frames: ImageTrackFrame[], overflow: boolean) {
    if (this.closed || this.budgetBytes <= 0) return;
    const used = frames.reduce(
      (total, frame) =>
        total + IMAGE_TRACK_FRAME_HEADER_BYTES + frame.data.length,
      0,
    );
    const previous = this.rate;
    if (overflow) this.rate = Math.max(0.2, this.rate * 0.75);
    else if (used < this.budgetBytes * 0.6)
      this.rate = Math.min(0.9, this.rate * 1.1);
    if (this.codec === ImageTrackCodec.JPEG) {
      if (overflow) this.jpegQuality = Math.max(0.2, this.jpegQuality - 0.05);
      else if (used < this.budgetBytes * 0.6)
        this.jpegQuality = Math.min(0.7, this.jpegQuality + 0.02);
      return;
    }
    if (!this.encoder || Math.abs(this.rate - previous) / previous < 0.05)
      return;
    try {
      this.encoder.configure({
        codec: IMAGE_TRACK_CODEC_NAMES[this.codec]!,
        width: this.size.width,
        height: this.size.height,
        bitrate: Math.max(
          4_000,
          Math.round(
            ((this.budgetBytes * 8) / (this.options.packetDurationMs / 1_000)) *
              this.rate,
          ),
        ),
        framerate: this.options.frameRate,
        latencyMode: "realtime",
      });
    } catch {
      this.fail("reconfigure-failed");
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.pending = [];
    try {
      if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    } catch {
      // Already closed.
    }
    this.encoder = null;
    this.video.pause();
    this.video.srcObject = null;
  }
}
