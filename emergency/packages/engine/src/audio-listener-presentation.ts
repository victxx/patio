/** Presentation only: not a transport lifecycle or a source of canonical evidence. */
export function audioListenerPresentation(input: {
  session: boolean;
  compatible: boolean;
  observerReady: boolean;
  waitingForPacket?: boolean;
  received: boolean;
  playable: boolean;
  requested: boolean;
  userPaused: boolean;
  progressing: boolean;
  started: boolean;
  ended: boolean;
  transportEnded: boolean;
  blocked: boolean;
  blockReason?: "permission" | "interrupted" | "unsupported" | null;
  contextSuspended: boolean;
  error: string | null;
  connectionError: boolean;
  receptionStalled?: boolean;
}) {
  const view = (
    message: string,
    detail: string,
    action: "play" | "pause" | "enable" | "none",
    tone = "waiting",
  ) => ({ message, detail, action, tone });
  if (input.error) return view("Playback error", input.error, "none", "error");
  if (!input.session)
    return view(
      "Waiting for broadcast",
      "Open a valid session link. No sound starts automatically.",
      "none",
    );
  if (!input.compatible)
    return view(
      "Playback unavailable",
      "This browser cannot play Patio. Try an updated Safari or desktop Chrome.",
      "none",
      "error",
    );
  if (input.ended)
    return view(
      input.started
        ? "Thanks for listening"
        : "Broadcast ended — audio did not play",
      input.started
        ? "The received audio has finished."
        : "Not enough playable audio arrived in this listener.",
      "none",
      input.started ? "complete" : "warning",
    );
  if (input.waitingForPacket && !input.transportEnded)
    return view(
      "Waiting for broadcast",
      "This link needs a compatible media packet before playback can be enabled.",
      "none",
    );
  if (input.transportEnded && !input.playable)
    return view(
      "Broadcast ended",
      "Reception has ended. There is no local recording to replay.",
      "none",
      "complete",
    );
  if (input.userPaused)
    return view(
      input.transportEnded ? "Broadcast ended — audio paused" : "Paused by you",
      "Press Play to resume.",
      "play",
    );
  if (input.blocked || input.contextSuspended)
    return view(
      input.blockReason === "interrupted" && !input.contextSuspended
        ? "Playback interrupted"
        : "Tap Play to listen",
      // Plain words (13 Nov 2026): the person only needs to tap once; what
      // is already received stays.
      input.blockReason === "interrupted" && !input.contextSuspended
        ? "Sound stopped for a moment. Tap Play to carry on."
        : "Your browser needs one tap before it plays sound.",
      "enable",
      "warning",
    );
  if (input.progressing)
    return view(
      input.transportEnded
        ? "Broadcast ended — playing remaining audio"
        : "Playing",
      input.connectionError
        ? "Connection lost. Trying again…"
        : "Playing live.",
      "pause",
      "playing",
    );
  if (input.transportEnded && !input.requested)
    return view(
      "Broadcast ended — audio available locally",
      "Play the received remainder; it is not a complete or permanent recording.",
      "play",
    );
  if (!input.observerReady && !input.playable)
    return view(
      "Connection unavailable",
      "Checking the broadcast…",
      "none",
      "warning",
    );
  if (input.requested)
    return view(
      input.receptionStalled
        ? "Waiting for the broadcaster…"
        : input.playable && !input.started
          ? "Preparing audio"
          : "Waiting for more audio",
      input.receptionStalled
        ? "No new audio for a moment. If the broadcast ended, this closes by itself."
        : input.connectionError
          ? "Connection unavailable. Existing audio is retained; waiting for reception."
          : input.received && !input.playable
            ? "Waiting for the existing audio sync point; earlier content cannot be recovered."
            : "Buffering. Sound starts in a few seconds.",
      "pause",
    );
  return view(
    input.received ? "Ready to listen" : "Waiting for broadcast",
    "Press Play. You need no wallet.",
    "play",
  );
}

/** A seek, append, paused element or implausible time jump is not natural progress. */
export function naturalAudioProgress(
  previous: { atMs: number; currentTime: number },
  current: {
    atMs: number;
    currentTime: number;
    paused: boolean;
    seeking: boolean;
  },
) {
  const elapsed = (current.atMs - previous.atMs) / 1000;
  const delta = current.currentTime - previous.currentTime;
  return (
    !current.paused &&
    !current.seeking &&
    elapsed >= 0.2 &&
    delta > 0 &&
    delta <= elapsed * 1.5 + 0.1
  );
}

/** Serializes play promises only. Cannot read RPC, sign, fund, send or clean up. */
export class AudioPlayRequests {
  generation = 0;
  blocked = false;
  pending: Promise<void> | null = null;
  allow() {
    this.blocked = false;
    return ++this.generation;
  }
  cancel(element: Pick<HTMLMediaElement, "pause"> | null) {
    ++this.generation;
    this.blocked = false;
    element?.pause();
  }
  reset() {
    this.cancel(null);
    this.pending = null;
  }
  attempt(
    element: Pick<HTMLMediaElement, "play">,
    rejected: (reason: "permission" | "interrupted" | "unsupported") => void,
  ) {
    if (this.pending || this.blocked) return;
    const generation = this.generation;
    const promise = element
      .play()
      .catch((error: unknown) => {
        if (generation !== this.generation) return;
        this.blocked = true;
        const name = error instanceof Error ? error.name : "UnknownError";
        rejected(
          name === "NotAllowedError"
            ? "permission"
            : name === "NotSupportedError"
              ? "unsupported"
              : "interrupted",
        );
      })
      .finally(() => {
        if (this.pending === promise) this.pending = null;
      });
    this.pending = promise;
  }
}
