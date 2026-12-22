import { PATIO_DEFAULTS, PATIO_MEDIA_TYPE } from "@patio/config";

// Shared with the existing recorder. No device selection, codec or bitrate change.
export const PATIO_AUDIO_CONSTRAINTS = Object.freeze({
  channelCount: 1,
  echoCancellation: true,
});
export const patioAudioOptions = (
  audioBitsPerSecond: number = PATIO_DEFAULTS.audioBitsPerSecond,
) => ({
  mimeType: PATIO_MEDIA_TYPE,
  audioBitsPerSecond,
});

/** Safari's recorder (13 Nov 2026) encodes Opus in fixed tiers, whatever it
 * is asked: 16 kbps comes out at ~54 kbps, and 8 kbps or less at ~22 kbps,
 * its lowest. Chrome and Firefox follow the request. */
export const LOWEST_TIER_AUDIO_BITS = 8_000;
/** A recorder this far above the request is treated as tiered. Safari's
 * first 1.5 s at 16 kbps measured ~28 kbps (its steady state is higher);
 * Chrome follows the request closely. */
const OVERSHOOT = 1.35;

/** The bitrate to ask this browser for, from a short test recording that
 * stays in memory and is dropped (call it only after the person has opened
 * the microphone to broadcast). Patio's rate when the recorder follows it;
 * the lowest tier when it overshoots; Patio's rate if the test fails. */
export async function calibratedAudioBitrate(
  stream: MediaStream,
  sampleMs = 1_500,
): Promise<number> {
  const target = PATIO_DEFAULTS.audioBitsPerSecond;
  try {
    const recorder = new MediaRecorder(stream, patioAudioOptions(target));
    let bytes = 0;
    recorder.addEventListener("dataavailable", (event) => {
      bytes += event.data.size;
    });
    const stopped = new Promise<void>((resolve) =>
      recorder.addEventListener("stop", () => resolve(), { once: true }),
    );
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, sampleMs));
    recorder.stop();
    await Promise.race([
      stopped,
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    // The first bytes include the WebM header (well under 1 KB).
    const bitsPerSecond = (Math.max(0, bytes - 1_024) * 8 * 1_000) / sampleMs;
    return bitsPerSecond > target * OVERSHOOT ? LOWEST_TIER_AUDIO_BITS : target;
  } catch {
    return target;
  }
}
export type MicrophoneState = {
  status:
    | "unchecked"
    | "waiting"
    | "ready"
    | "interrupted"
    | "unavailable"
    | "unsupported"
    | "cancelled"
    | "off"
    | "transferred";
  pending: boolean;
  muted: boolean;
  level: number;
  meter: "off" | "active" | "suspended" | "unavailable";
  message: string;
};
export const initialMicrophoneState: MicrophoneState = {
  status: "unchecked",
  pending: false,
  muted: false,
  level: 0,
  meter: "off",
  message: "Microphone not checked",
};

export function microphoneError(error: unknown): string {
  const name = error instanceof Error ? error.name : "UnknownError";
  const explanations: Record<string, string> = {
    NotAllowedError: "Mic blocked. Allow it in your browser.",
    NotFoundError: "No microphone found.",
    NotReadableError: "Mic busy in another app.",
    OverconstrainedError: "This mic isn’t supported.",
    AbortError: "Mic check interrupted. Try again.",
    SecurityError: "Mic is disabled in this browser.",
    InvalidStateError: "Mic stopped. Try again.",
    NotSupportedError: "This browser can’t record audio.",
  };
  return (
    explanations[name] ??
    "Audio capture failed. Keep any funded session open; this does not refund or replace it."
  );
}
export function hasLiveAudio(
  stream: MediaStream | null,
): stream is MediaStream {
  return Boolean(
    stream &&
    stream.getAudioTracks().some((t) => t.readyState === "live" && t.enabled),
  );
}
type Input = {
  compatible(): boolean;
  open(): Promise<MediaStream>;
  meter(
    stream: MediaStream,
    sample: (level: number, state: MicrophoneState["meter"]) => void,
  ): () => void;
};

/** One bounded, non-recording analyser. Never connected to context.destination. */
export function localAudioMeter(
  stream: MediaStream,
  sample: (level: number, state: MicrophoneState["meter"]) => void,
): () => void {
  const context = new AudioContext();
  let source: MediaStreamAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    source?.disconnect();
    analyser?.disconnect();
    void context.close().catch(() => undefined);
  };
  try {
    source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const data = new Uint8Array(256); // overwritten, never retained/exported
    const tick = () => {
      if (closed) return;
      try {
        if (context.state === "running") {
          analyser!.getByteTimeDomainData(data);
          let squared = 0;
          for (const value of data) squared += ((value - 128) / 128) ** 2;
          sample(Math.min(1, Math.sqrt(squared / data.length)), "active");
        } else sample(0, "suspended");
        timer = setTimeout(tick, 100);
      } catch {
        sample(0, "unavailable");
        stop();
      }
    };
    void context.resume().catch(() => {
      if (!closed) sample(0, "suspended");
    });
    tick();
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

/** Owns only pre-Start capture, not financial/transport state. Construction is passive. */
export class AudioPreflight {
  private stream: MediaStream | null = null;
  private generation = 0;
  private disposed = false;
  private stopMeter: (() => void) | undefined;
  private detach: (() => void) | undefined;
  state = { ...initialMicrophoneState };
  constructor(
    private readonly changed: (state: MicrophoneState) => void,
    private readonly input: Input = {
      compatible: () =>
        globalThis.isSecureContext &&
        typeof navigator.mediaDevices?.getUserMedia === "function" &&
        typeof MediaRecorder !== "undefined" &&
        MediaRecorder.isTypeSupported(patioAudioOptions().mimeType),
      open: () =>
        navigator.mediaDevices.getUserMedia({
          audio: { ...PATIO_AUDIO_CONSTRAINTS },
          video: false,
        }),
      meter: localAudioMeter,
    },
  ) {}
  private update(patch: Partial<MicrophoneState>) {
    this.state = { ...this.state, ...patch };
    if (!this.disposed) this.changed(this.state);
  }
  private release(stopTracks: boolean) {
    this.detach?.();
    this.detach = undefined;
    this.stopMeter?.();
    this.stopMeter = undefined;
    if (stopTracks) this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }
  async check() {
    if (
      this.disposed ||
      this.state.pending ||
      this.state.status === "transferred"
    )
      return;
    if (hasLiveAudio(this.stream)) {
      this.assertReady();
      return;
    }
    this.release(true);
    if (!this.input.compatible()) {
      this.update({
        status: "unsupported",
        message:
          "Secure context, microphone API and Patio audio recorder support are required.",
      });
      return;
    }
    const generation = ++this.generation;
    this.update({
      status: "waiting",
      pending: true,
      level: 0,
      message: "Waiting for microphone permission…",
    });
    try {
      const stream = await this.input.open();
      if (this.disposed || generation !== this.generation) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      if (!hasLiveAudio(stream) || stream.getVideoTracks().length) {
        stream.getTracks().forEach((t) => t.stop());
        throw new DOMException("No live audio-only track", "NotReadableError");
      }
      this.stream = stream;
      const track = stream.getAudioTracks()[0]!;
      const ended = () => {
        this.release(true);
        this.update({
          status: "interrupted",
          level: 0,
          meter: "off",
          message:
            "Microphone interrupted. Check it again; any prepared session is retained.",
        });
      };
      const mute = () => this.update({ muted: track.muted });
      track.addEventListener("ended", ended);
      track.addEventListener("mute", mute);
      track.addEventListener("unmute", mute);
      this.detach = () => {
        track.removeEventListener("ended", ended);
        track.removeEventListener("mute", mute);
        track.removeEventListener("unmute", mute);
      };
      this.update({
        status: "ready",
        muted: track.muted,
        message: "Microphone available",
      });
      try {
        this.stopMeter = this.input.meter(stream, (level, meter) => {
          if (
            !this.disposed &&
            generation === this.generation &&
            this.stream === stream
          ) {
            if (!hasLiveAudio(stream)) ended();
            else this.update({ level, meter });
          }
        });
      } catch {
        this.update({ meter: "unavailable", level: 0 });
      }
    } catch (error) {
      if (!this.disposed && generation === this.generation)
        this.update({
          status: "unavailable",
          message: microphoneError(error),
          meter: "off",
        });
    } finally {
      this.update({ pending: false });
    }
  }
  assertReady() {
    if (
      this.disposed ||
      this.state.status !== "ready" ||
      !hasLiveAudio(this.stream)
    ) {
      if (this.state.status === "ready") {
        this.release(true);
        this.update({
          status: "interrupted",
          meter: "off",
          level: 0,
          message: "Microphone interrupted. Check it again.",
        });
      }
      throw new Error(
        "Check a live microphone before preparation or Start. Existing session retained.",
      );
    }
    return this.stream;
  }
  /** The checked microphone, for a level meter only (null when off). */
  get meterStream(): MediaStream | null {
    return hasLiveAudio(this.stream) ? this.stream : null;
  }
  takeForCapture() {
    const stream = this.assertReady();
    ++this.generation;
    this.release(false); // ownership now belongs exclusively to the recorder
    this.update({
      status: "transferred",
      level: 0,
      meter: "off",
      message: "Microphone handed to broadcast capture",
    });
    return stream;
  }
  captureReleased() {
    if (this.state.status === "transferred")
      this.update({
        status: "off",
        message: "Microphone off. Session state is unchanged.",
      });
  }
  turnOff() {
    if (this.state.status === "transferred") return;
    ++this.generation;
    this.release(true);
    this.update({
      status: this.state.pending ? "cancelled" : "off",
      meter: "off",
      level: 0,
      muted: false,
      message: this.state.pending
        ? "Local wait cancelled. The browser dialog may remain open; resolve it before another check."
        : "Microphone off. Any prepared session is retained.",
    });
  }
  dispose() {
    this.turnOff();
    this.disposed = true;
  }
}

/** Called by the existing recorder owner, not the preflight. Mute is not ended. */
export function stopOnAudioEnded(stream: MediaStream, stop: () => void) {
  let stopped = false;
  const ended = () => {
    if (!stopped) {
      stopped = true;
      stop();
    }
  };
  const tracks = stream.getAudioTracks();
  tracks.forEach((t) => t.addEventListener("ended", ended));
  return () => tracks.forEach((t) => t.removeEventListener("ended", ended));
}
