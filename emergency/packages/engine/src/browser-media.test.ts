import { describe, expect, it, vi } from "vitest";
import {
  createPatioMediaSource,
  isManagedMediaSource,
  observeManagedMediaSource,
  selectMediaSource,
  type MediaSourceConstructor,
} from "./browser-media";

function constructor(supported: boolean): MediaSourceConstructor {
  return Object.assign(vi.fn(), {
    isTypeSupported: vi.fn(() => supported),
  });
}

describe("browser media compatibility", () => {
  it.each([
    "audio/webm;codecs=opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9,opus",
  ])("preserves desktop selection for %s even when both APIs exist", (mime) => {
    const standard = constructor(true),
      managed = constructor(true);
    expect(
      selectMediaSource(mime, {
        MediaSource: standard,
        ManagedMediaSource: managed,
      }),
    ).toEqual({ constructor: standard, managed: false });
    expect(standard.isTypeSupported).toHaveBeenCalledWith(mime);
    expect(managed.isTypeSupported).not.toHaveBeenCalled();
  });
  it.each([undefined, constructor(false)])(
    "supports managed-only browsers and codec-specific fallback",
    (standard) => {
      const managed = constructor(true);
      expect(
        selectMediaSource("audio/webm;codecs=opus", {
          MediaSource: standard,
          ManagedMediaSource: managed,
        }),
      ).toEqual({ constructor: managed, managed: true });
    },
  );
  it("does not claim support when neither API accepts the codec", () => {
    expect(selectMediaSource("video/webm", {})).toBeNull();
    expect(
      selectMediaSource("video/webm", {
        ManagedMediaSource: constructor(false),
      }),
    ).toBeNull();
  });
  it("survives partial browser implementations", () => {
    const standard = constructor(true),
      managed = constructor(true);
    vi.mocked(standard.isTypeSupported).mockImplementation(() => {
      throw new Error("unsupported");
    });
    expect(
      selectMediaSource("audio/webm", {
        MediaSource: standard,
        ManagedMediaSource: managed,
      })?.managed,
    ).toBe(true);
  });
  it("disables remote playback before constructing Apple's source", () => {
    const element = { disableRemotePlayback: false } as HTMLMediaElement;
    const Source = vi.fn(function () {
      expect(element.disableRemotePlayback).toBe(true);
    });
    createPatioMediaSource(
      {
        constructor: Source as unknown as MediaSourceConstructor,
        managed: true,
      },
      element,
    );
    expect(Source).toHaveBeenCalledOnce();
  });
  it("does not change desktop remote playback", () => {
    const element = { disableRemotePlayback: false } as HTMLMediaElement;
    createPatioMediaSource(
      { constructor: constructor(true), managed: false },
      element,
    );
    expect(element.disableRemotePlayback).toBe(false);
  });
  it("reacts to managed demand and eviction, and detaches on reset", () => {
    const source = Object.assign(new EventTarget(), {
      streaming: false,
    }) as unknown as MediaSource;
    const buffer = new EventTarget() as SourceBuffer;
    const changed = vi.fn();
    const detach = observeManagedMediaSource(source, buffer, changed);
    expect(isManagedMediaSource(source)).toBe(true);
    source.dispatchEvent(new Event("startstreaming"));
    buffer.dispatchEvent(new Event("bufferedchange"));
    expect(changed).toHaveBeenCalledTimes(2);
    detach();
    source.dispatchEvent(new Event("startstreaming"));
    buffer.dispatchEvent(new Event("bufferedchange"));
    expect(changed).toHaveBeenCalledTimes(2);
  });
  it("does not add managed listeners to desktop sources", () => {
    const source = new EventTarget() as MediaSource,
      buffer = new EventTarget() as SourceBuffer;
    const changed = vi.fn();
    const detach = observeManagedMediaSource(source, buffer, changed);
    source.dispatchEvent(new Event("startstreaming"));
    buffer.dispatchEvent(new Event("bufferedchange"));
    expect(changed).not.toHaveBeenCalled();
    expect(isManagedMediaSource(source)).toBe(false);
    expect(isManagedMediaSource(null)).toBe(false);
    detach();
  });
});
