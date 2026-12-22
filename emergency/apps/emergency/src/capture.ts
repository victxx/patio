/** The microphone, as the app records it: the same constraints, codec and
 * bitrate (audio-preflight.ts), one MediaRecorder slice per packet, and a
 * level meter that never records or plays anything. Audio only. */
import { PATIO_MEDIA_TYPE } from "@patio/config";
import {
  calibratedAudioBitrate,
  hasLiveAudio,
  LOWEST_TIER_AUDIO_BITS,
  localAudioMeter,
  microphoneError,
  PATIO_AUDIO_CONSTRAINTS,
  patioAudioOptions,
} from "@patio/engine/audio-preflight";
import type { AudioCapture } from "@patio/engine/emergency/broadcaster";

export interface Microphone extends AudioCapture {
  /** 0–1, about ten times a second. */
  level: number;
  /** The rate this browser is asked for (calibratedAudioBitrate, lowered
   * once if the first slice is too large). */
  bitsPerSecond: number;
  close(): void;
}

export function recordingSupported(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    MediaRecorder.isTypeSupported(PATIO_MEDIA_TYPE) &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

/** Asks for the microphone (inside the person's click) and starts the
 * meter. Throws a short, plain reason. */
export async function openMicrophone(
  onLevel: (level: number) => void,
): Promise<Microphone> {
  if (!recordingSupported())
    throw Error("This browser cannot record Patio's audio (WebM Opus).");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...PATIO_AUDIO_CONSTRAINTS },
      video: false,
    });
  } catch (cause) {
    throw Error(microphoneError(cause));
  }
  // Safari ignores the requested rate (audio-preflight.ts): measured once,
  // here, so each 6 s packet fits the network's payload cap.
  const bitsPerSecond = await calibratedAudioBitrate(stream);
  let stopMeter: () => void = () => {};
  let recorder: MediaRecorder | null = null;
  let stopping = false;
  const microphone: Microphone = {
    level: 0,
    bitsPerSecond,
    start(timesliceMs, data, ended, maxSliceBytes = Infinity) {
      if (!hasLiveAudio(stream)) throw Error("The microphone stopped.");
      stopping = false;
      // Slices reach the broadcaster in order, and the end after the last.
      let delivered: Promise<void> = Promise.resolve();
      const record = (rate: number, mayRetry: boolean) => {
        const active = new MediaRecorder(stream, patioAudioOptions(rate));
        recorder = active;
        microphone.bitsPerSecond = rate;
        let first = true;
        let replaced = false;
        active.addEventListener("dataavailable", (event) => {
          if (replaced || event.data.size === 0) return;
          const blob = event.data;
          // The safety net under the calibration: a first slice too large
          // for one packet (Safari's tiers) is dropped, nothing having been
          // sent, and recording starts again at the lowest tier.
          if (first) {
            first = false;
            if (mayRetry && !stopping && blob.size > maxSliceBytes) {
              replaced = true;
              active.stop();
              record(LOWEST_TIER_AUDIO_BITS, false);
              return;
            }
          }
          delivered = delivered
            .then(() => blob.arrayBuffer())
            .then((buffer) => data(new Uint8Array(buffer)))
            .catch(() => undefined);
        });
        active.addEventListener(
          "stop",
          () => {
            if (!replaced) void delivered.then(() => ended());
          },
          { once: true },
        );
        active.start(timesliceMs);
      };
      for (const track of stream.getAudioTracks())
        track.addEventListener(
          "ended",
          () => {
            if (recorder && recorder.state !== "inactive") recorder.stop();
          },
          { once: true },
        );
      record(
        microphone.bitsPerSecond,
        microphone.bitsPerSecond > LOWEST_TIER_AUDIO_BITS,
      );
    },
    stop() {
      stopping = true;
      if (recorder && recorder.state !== "inactive") recorder.stop();
    },
    close() {
      stopMeter();
      if (recorder && recorder.state !== "inactive") recorder.stop();
      for (const track of stream.getTracks()) track.stop();
    },
  };
  try {
    stopMeter = localAudioMeter(stream, (level) => {
      microphone.level = level;
      onLevel(level);
    });
  } catch {
    stopMeter = () => {};
  }
  return microphone;
}
