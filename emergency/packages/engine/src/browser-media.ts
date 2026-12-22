export type MediaSourceConstructor = {
  new (): MediaSource;
  isTypeSupported: (mimeType: string) => boolean;
};

type MediaGlobals = {
  MediaSource?: MediaSourceConstructor | undefined;
  ManagedMediaSource?: MediaSourceConstructor | undefined;
};

/** Prefer the established desktop path; use Apple's API only as a fallback. */
export function selectMediaSource(
  mimeType: string,
  host: MediaGlobals = globalThis,
): { constructor: MediaSourceConstructor; managed: boolean } | null {
  for (const [constructor, managed] of [
    [host.MediaSource, false],
    [host.ManagedMediaSource, true],
  ] as const) {
    try {
      if (constructor?.isTypeSupported(mimeType))
        return { constructor, managed };
    } catch {
      // A partial implementation must not prevent trying the other API.
    }
  }
  return null;
}

export function isManagedMediaSource(source: MediaSource | null): boolean {
  return source !== null && "streaming" in source;
}

/** AirPlay requires a separate URL, which Patio's live mempool stream lacks. */
export function createPatioMediaSource(
  selection: NonNullable<ReturnType<typeof selectMediaSource>>,
  element: HTMLMediaElement,
): MediaSource {
  if (selection.managed) element.disableRemotePlayback = true;
  return new selection.constructor();
}

/** Recheck live ranges after Safari resumes demand or evicts buffered media. */
export function observeManagedMediaSource(
  source: MediaSource,
  buffer: SourceBuffer,
  changed: () => void,
): () => void {
  if (!isManagedMediaSource(source)) return () => {};
  source.addEventListener("startstreaming", changed);
  buffer.addEventListener("bufferedchange", changed);
  // Keep consuming live packets even when streaming=false: mempool packets
  // cannot be fetched again later like ordinary on-demand media segments.
  return () => {
    source.removeEventListener("startstreaming", changed);
    buffer.removeEventListener("bufferedchange", changed);
  };
}
