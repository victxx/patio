/** The IPFS CIDs of this page's own bytes, as `ipfs add --cid-version=1
 * --raw-leaves` gives them (Kubo's defaults: 256 KiB raw leaves under one
 * UnixFS file node), and of the folder that holds it as index.html, which
 * is what an ENS content hash points to. build.mjs gives the same two with
 * the reference importer; cid.test.ts checks they agree.
 *
 * Only what the page needs: one layer of leaves (files up to 174 × 256 KiB,
 * about 43 MiB), CIDv1, sha2-256, base32. */

const CHUNK = 262_144;
/** Kubo's widest balanced node; past this a second layer would be needed. */
const MAX_LINKS = 174;
const RAW = 0x55;
const DAG_PB = 0x70;
const SHA2_256 = 0x12;

type Digest = (bytes: Uint8Array) => Promise<Uint8Array>;

const sha256: Digest = async (bytes) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  out.push(rest);
  return out;
}

function concat(parts: (Uint8Array | number[])[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A protobuf length-delimited field. */
const field = (tag: number, bytes: Uint8Array | number[]) =>
  concat([[tag], varint(bytes.length), bytes]);

async function cidBytes(codec: number, block: Uint8Array, digest: Digest) {
  const hash = await digest(block);
  return concat([[0x01], varint(codec), [SHA2_256, hash.length], hash]);
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Multibase base32 (lowercase, no padding), the "b…" form. */
export function cidString(bytes: Uint8Array): string {
  let out = "b";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** A dag-pb link: Hash, Name, Tsize (links come before Data). */
const link = (hash: Uint8Array, name: string, tsize: number) =>
  field(
    0x12,
    concat([
      field(0x0a, hash),
      field(0x12, new TextEncoder().encode(name)),
      [0x18],
      varint(tsize),
    ]),
  );

export interface PageCids {
  /** The file itself (`ipfs add`, or a `<cid>.ipfs.…` file URL). */
  file: string;
  /** A folder holding it as index.html (the ENS content hash). */
  folder: string;
}

/** Both CIDs of these bytes, or null past one layer of leaves. */
export async function pageCids(
  bytes: Uint8Array,
  digest: Digest = sha256,
): Promise<PageCids | null> {
  const leaves: { cid: Uint8Array; size: number }[] = [];
  let offset = 0;
  do {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    leaves.push({
      cid: await cidBytes(RAW, chunk, digest),
      size: chunk.length,
    });
    offset += CHUNK;
  } while (offset < bytes.length);
  if (leaves.length > MAX_LINKS) return null;
  let file: Uint8Array;
  let fileTsize: number;
  if (leaves.length === 1) {
    // One chunk: the file is its raw leaf.
    file = leaves[0]!.cid;
    fileTsize = bytes.length;
  } else {
    // UnixFS Data: Type file (2), filesize, one blocksize per leaf.
    const data = concat([
      [0x08, 0x02, 0x18],
      varint(bytes.length),
      ...leaves.flatMap(({ size }) => [[0x20], varint(size)]),
    ]);
    const node = concat([
      ...leaves.map(({ cid, size }) => link(cid, "", size)),
      field(0x0a, data),
    ]);
    file = await cidBytes(DAG_PB, node, digest);
    fileTsize = node.length + bytes.length;
  }
  // The folder: one link named index.html, UnixFS Data Type directory (1).
  const folder = concat([
    link(file, "index.html", fileTsize),
    field(0x0a, [0x08, 0x01]),
  ]);
  return {
    file: cidString(file),
    folder: cidString(await cidBytes(DAG_PB, folder, digest)),
  };
}
