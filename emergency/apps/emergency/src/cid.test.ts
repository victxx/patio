import { describe, expect, it } from "vitest";
import { importer } from "ipfs-unixfs-importer";
import { MemoryBlockstore } from "blockstore-core/memory";
import { pageCids } from "./cid";

/** The reference: what build.mjs (and `ipfs add --cid-version=1
 * --raw-leaves`, with and without -w) gives the same bytes. */
async function reference(bytes: Uint8Array) {
  const out: Record<string, string> = {};
  for await (const entry of importer(
    [{ path: "index.html", content: bytes }],
    new MemoryBlockstore(),
    {
      cidVersion: 1,
      rawLeaves: true,
      reduceSingleLeafToSelf: true,
      wrapWithDirectory: true,
    },
  ))
    out[entry.path === "index.html" ? "file" : "folder"] = entry.cid.toString();
  return out;
}

function bytesOf(length: number, seed: number) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

describe("pageCids", () => {
  it.each([
    ["one byte", 1],
    ["a small page", 12_345],
    ["exactly one chunk", 262_144],
    ["one byte past a chunk", 262_145],
    ["the size of the emergency page", 442_657],
    ["five chunks", 5 * 262_144 + 17],
  ])("matches the IPFS importer for %s", async (_, length) => {
    const bytes = bytesOf(length, length);
    expect(await pageCids(bytes)).toEqual(await reference(bytes));
  });

  it("gives up past one layer of leaves", async () => {
    expect(await pageCids(new Uint8Array(175 * 262_144))).toBeNull();
  });
});
