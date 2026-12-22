import { describe, expect, it } from "vitest";
import { encode } from "uqr";
import { qrSvgPath } from "./qr-svg";

/** The dark cells a path draws, read back from its M x y h w … runs. */
function cells(path: string, size: number): boolean[][] {
  const grid = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  for (const [, x, y, w] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g))
    for (let i = 0; i < Number(w); i++) grid[Number(y)]![Number(x) + i] = true;
  return grid;
}

describe("deposit QR code", () => {
  it("draws exactly uqr's dark modules, quiet zone included", () => {
    const uri =
      "ethereum:0xFA60E5BE00c9B7bC65Cffa9f0A2bAe8b4b597Cd8@80002?value=64183000000000000";
    const { size, path } = qrSvgPath(uri);
    const reference = encode(uri, { ecc: "M", border: 2 });
    expect(size).toBe(reference.size);
    expect(cells(path, size)).toEqual(reference.data);
    // Two modules of quiet zone: the border rows and columns stay light.
    expect(cells(path, size)[0]!.some(Boolean)).toBe(false);
    expect(cells(path, size).every((row) => !row[size - 1])).toBe(true);
  });
  it("changes with the request", () => {
    expect(qrSvgPath("ethereum:0x1@1?value=1").path).not.toBe(
      qrSvgPath("ethereum:0x1@1?value=2").path,
    );
  });
});
