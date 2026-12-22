/** Live audio through MediaSource (`audio/webm;codecs=opus`), as the app's
 * listener plays it (direct-tune-console.tsx): one SourceBuffer in
 * "segments" mode, chunks appended one at a time, playback held until a
 * startup cushion is buffered (the network's playback.audioStartup), small
 * holes in the buffer stepped over, and a far-behind listener moved back
 * toward live. The same policy functions as the app. */
import { PATIO_MEDIA_TYPE } from "@patio/config";
import {
  audioDiscontinuityRecoveryPosition,
  AUDIO_STARTUP_MAX_WAIT_MS,
  chooseAudioStartupPosition,
  liveCatchUpPosition,
  snapshotBufferedRanges,
  stalledAudioRecoveryPosition,
} from "@patio/engine/audio-playback-policy";
import { naturalAudioProgress } from "@patio/engine/audio-listener-presentation";
import {
  createPatioMediaSource,
  observeManagedMediaSource,
  selectMediaSource,
} from "@patio/engine/browser-media";
import type { SequencedChunk } from "@patio/engine/sequencer";

export interface AudioPlayerOptions {
  startup?: { targetSeconds: number; maximumWaitMs: number } | undefined;
  /** First natural progress of the audio: the listener hears sound. */
  firstAudio?: () => void;
  /** A problem the person should see, or null when it is gone. */
  problem?: (message: string | null) => void;
  /** Autoplay was refused: the person must press Play again. */
  blocked?: () => void;
}

export function audioPlaybackSupported(): boolean {
  return selectMediaSource(PATIO_MEDIA_TYPE) !== null;
}

export class AudioPlayer {
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private url: string | null = null;
  private queue: SequencedChunk[] = [];
  private resets = new WeakSet<Uint8Array>();
  private appending = false;
  private positioned = false;
  private startupExpired = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private transportEnded = false;
  private sourceEnded = false;
  private waiting = false;
  private lastProgressAt = 0;
  private sample = { atMs: 0, currentTime: 0 };
  private heard = false;
  private catchUp: ReturnType<typeof setInterval> | null = null;
  private detachManaged: (() => void) | null = null;
  private closed = false;

  public constructor(
    private readonly audio: HTMLAudioElement,
    private readonly options: AudioPlayerOptions = {},
  ) {
    audio.addEventListener("waiting", this.onWaiting);
    audio.addEventListener("playing", this.onPlaying);
    audio.addEventListener("timeupdate", this.onTimeUpdate);
  }

  public get started(): boolean {
    return this.mediaSource !== null;
  }

  public get heardAudio(): boolean {
    return this.heard;
  }

  /** Opens the media buffer. Call from the person's click (autoplay). */
  public start(): boolean {
    if (this.mediaSource || this.closed) return true;
    const selection = selectMediaSource(PATIO_MEDIA_TYPE);
    if (!selection) {
      this.options.problem?.(
        "This browser cannot play Patio's audio format (WebM Opus through MediaSource). Try an up-to-date Chrome, Firefox, Edge or Safari.",
      );
      return false;
    }
    const mediaSource = createPatioMediaSource(selection, this.audio);
    this.mediaSource = mediaSource;
    if (attachDirectly(this.audio, mediaSource)) this.url = null;
    else {
      this.url = URL.createObjectURL(mediaSource);
      this.audio.src = this.url;
    }
    mediaSource.addEventListener(
      "sourceopen",
      () => {
        if (this.mediaSource !== mediaSource || this.closed) return;
        try {
          const buffer = mediaSource.addSourceBuffer(PATIO_MEDIA_TYPE);
          // MediaRecorder's timeline is continuous: keep its timestamps.
          buffer.mode = "segments";
          this.sourceBuffer = buffer;
          buffer.addEventListener("updateend", this.onUpdateEnd);
          buffer.addEventListener("error", this.onAppendError);
          buffer.addEventListener("abort", () => {
            this.appending = false;
          });
          this.detachManaged = observeManagedMediaSource(
            mediaSource,
            buffer,
            () => this.flush(),
          );
          this.flush();
        } catch {
          this.options.problem?.(
            "The browser could not open the audio buffer.",
          );
        }
      },
      { once: true },
    );
    this.lastProgressAt = performance.now();
    this.catchUp = setInterval(() => this.catchUpToLive(), 3_000);
    // Inside the person's click: lets the element play later, when the
    // startup cushion is buffered (Safari asks for this). Paused at once,
    // so nothing plays before that cushion exists.
    void this.audio.play().catch(() => undefined);
    this.audio.pause();
    return true;
  }

  public push(chunk: SequencedChunk) {
    if (this.closed) return;
    if (chunk.resetParser) this.resets.add(chunk.payload);
    this.queue.push(chunk);
    this.flush();
  }

  /** No more media will come: play what is buffered, then finish. */
  public end() {
    this.transportEnded = true;
    this.flush();
  }

  public async play() {
    try {
      await this.audio.play();
      this.options.problem?.(null);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "NotAllowedError")
        this.options.blocked?.();
      else if (cause instanceof DOMException && cause.name === "AbortError")
        return; // A seek interrupted it; the next flush tries again.
      else this.options.problem?.("The browser could not decode this audio.");
    }
  }

  private readonly onUpdateEnd = () => {
    this.appending = false;
    this.flush();
  };

  private readonly onAppendError = () => {
    this.appending = false;
    this.options.problem?.("The browser could not append a Patio audio chunk.");
  };

  private readonly onWaiting = () => {
    this.waiting = true;
    this.flush();
  };

  private readonly onPlaying = () => {
    this.waiting = false;
  };

  private readonly onTimeUpdate = () => {
    const now = performance.now();
    const previous = this.sample;
    if (now - previous.atMs < 200) return;
    this.sample = { atMs: now, currentTime: this.audio.currentTime };
    if (
      naturalAudioProgress(previous, {
        atMs: now,
        currentTime: this.audio.currentTime,
        paused: this.audio.paused,
        seeking: this.audio.seeking,
      })
    ) {
      this.lastProgressAt = now;
      if (!this.heard) {
        this.heard = true;
        this.options.firstAudio?.();
      }
    }
  };

  private catchUpToLive() {
    if (!this.positioned || this.audio.paused || this.audio.seeking) return;
    const target = liveCatchUpPosition(
      snapshotBufferedRanges(this.audio.buffered),
      this.audio.currentTime,
    );
    if (target !== null) this.audio.currentTime = target;
  }

  private maybeStart(force: boolean) {
    const buffer = this.sourceBuffer;
    if (
      !this.mediaSource ||
      !buffer ||
      buffer.updating ||
      this.appending ||
      this.queue.length
    )
      return;
    if (!this.positioned) {
      const ranges = snapshotBufferedRanges(this.audio.buffered);
      const startup = this.options.startup;
      if (
        startup &&
        ranges.length > 0 &&
        this.startupTimer === null &&
        !this.startupExpired &&
        !this.transportEnded
      )
        this.startupTimer = setTimeout(() => {
          this.startupTimer = null;
          this.startupExpired = true;
          this.maybeStart(true);
        }, startup.maximumWaitMs);
      const decision = chooseAudioStartupPosition(ranges, {
        ...(startup ? { targetBufferSeconds: startup.targetSeconds } : {}),
        force: force || this.startupExpired || this.transportEnded,
      });
      if (!decision) return;
      if (Math.abs(decision.targetTime - this.audio.currentTime) > 0.05)
        this.audio.currentTime = decision.targetTime;
      this.positioned = true;
      if (this.startupTimer) clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.audio.paused && !this.audio.ended) void this.play();
  }

  private finalize() {
    const mediaSource = this.mediaSource;
    const buffer = this.sourceBuffer;
    if (
      !this.transportEnded ||
      this.sourceEnded ||
      this.queue.length ||
      this.appending ||
      !mediaSource ||
      !buffer ||
      mediaSource.readyState !== "open" ||
      buffer.updating
    )
      return;
    try {
      mediaSource.endOfStream();
      this.sourceEnded = true;
    } catch {
      /* Already ended or closed: nothing left to finish. */
    }
  }

  private flush() {
    const buffer = this.sourceBuffer;
    const mediaSource = this.mediaSource;
    if (!buffer || !mediaSource || buffer.updating || this.closed) return;
    if (this.audio.buffered.length > 0 && this.positioned) {
      const ranges = snapshotBufferedRanges(this.audio.buffered);
      let recovery = audioDiscontinuityRecoveryPosition(
        ranges,
        this.audio.currentTime,
        0.05,
        this.waiting,
      );
      if (recovery === null && this.waiting)
        recovery = stalledAudioRecoveryPosition(
          ranges,
          this.audio.currentTime,
          performance.now() - this.lastProgressAt,
        );
      if (recovery !== null) {
        const range = ranges.find((r) => r.start === recovery);
        // A recovered Cluster can start with only milliseconds: build some
        // cushion first, as the app does, unless the stream has ended.
        if (
          !range ||
          range.end - range.start >= 3 ||
          this.transportEnded ||
          performance.now() - this.lastProgressAt > AUDIO_STARTUP_MAX_WAIT_MS
        )
          this.audio.currentTime = recovery;
      }
    }
    const next = this.queue[0];
    if (!next) {
      this.maybeStart(false);
      this.finalize();
      return;
    }
    if (mediaSource.readyState !== "open") return;
    try {
      if (this.resets.has(next.payload)) {
        buffer.abort();
        this.resets.delete(next.payload);
      }
      this.appending = true;
      buffer.appendBuffer(next.payload.slice().buffer);
      this.queue.shift();
    } catch (cause) {
      this.appending = false;
      if (
        cause instanceof DOMException &&
        cause.name === "QuotaExceededError" &&
        buffer.buffered.length > 0
      ) {
        const before = Math.max(0, this.audio.currentTime - 12);
        if (before > buffer.buffered.start(0)) {
          buffer.remove(buffer.buffered.start(0), before);
          return;
        }
      }
      this.queue.shift();
      this.options.problem?.(
        "A Patio audio chunk could not be appended; playback continues with the next one.",
      );
    }
  }

  public close() {
    this.closed = true;
    if (this.catchUp) clearInterval(this.catchUp);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.detachManaged?.();
    this.audio.removeEventListener("waiting", this.onWaiting);
    this.audio.removeEventListener("playing", this.onPlaying);
    this.audio.removeEventListener("timeupdate", this.onTimeUpdate);
    this.audio.pause();
    this.audio.removeAttribute("src");
    if ("srcObject" in this.audio)
      (this.audio as { srcObject: unknown }).srcObject = null;
    this.audio.load();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

/** Safari (13 Nov 2026) never opens a MediaSource behind a blob: URL when
 * the page itself is a file: (the saved emergency file), while the same
 * source given as srcObject plays. Only there, and only in a browser with
 * ManagedMediaSource (WebKit): elsewhere the object URL is unchanged. */
function attachDirectly(audio: HTMLAudioElement, source: MediaSource): boolean {
  if (
    globalThis.location?.protocol !== "file:" ||
    typeof (globalThis as { ManagedMediaSource?: unknown })
      .ManagedMediaSource === "undefined" ||
    !("srcObject" in audio)
  )
    return false;
  try {
    (audio as { srcObject: unknown }).srcObject = source;
    return true;
  } catch {
    return false;
  }
}
