import { describe, expect, it } from "vitest";
import { jpegPixels, vp8KeyPixels } from "./image-track-player";

const jpeg = (width: number, height: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    // An APP0 segment to skip, then the frame header.
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  ]);
const vp8 = (width: number, height: number) =>
  new Uint8Array([
    0x10,
    0x00,
    0x00,
    0x9d,
    0x01,
    0x2a,
    width & 0xff,
    width >> 8,
    height & 0xff,
    height >> 8,
  ]);

describe("image sizes read before decoding", () => {
  it("reads what a JPEG really declares, whatever the packet says", () => {
    expect(jpegPixels(jpeg(192, 144))).toBe(192 * 144);
    expect(jpegPixels(jpeg(60_000, 60_000))).toBe(3_600_000_000);
  });
  it("refuses data that is not a readable JPEG", () => {
    expect(jpegPixels(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(jpegPixels(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
    expect(jpegPixels(jpeg(10, 10).slice(0, 12))).toBeNull();
  });
  it("reads a VP8 key frame's size and refuses other data", () => {
    expect(vp8KeyPixels(vp8(192, 144))).toBe(192 * 144);
    expect(vp8KeyPixels(vp8(16_000, 16_000))).toBe(256_000_000);
    expect(vp8KeyPixels(new Uint8Array(10))).toBeNull();
  });
});
