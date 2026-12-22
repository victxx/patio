import type { SeekableWebmChunk } from "./webm";

const CLUSTER = 0x1f43b675;
const MAX_PENDING_BYTES = 128 * 1024;

function concat(parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function vint(bytes: Uint8Array, offset: number, id = false) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset]!;
  let width = 1;
  while (width <= 8 && !(first & (0x80 >> (width - 1)))) width++;
  if (width > (id ? 4 : 8)) throw new Error("Invalid WebM element header.");
  if (offset + width > bytes.length) return null;
  let value = BigInt(id ? first : first & ((1 << (8 - width)) - 1));
  for (let i = 1; i < width; i++)
    value = (value << 8n) | BigInt(bytes[offset + i]!);
  const unknown = !id && value === (1n << BigInt(width * 7)) - 1n;
  if (!unknown && value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("WebM element is too large.");
  return { width, value: Number(value), unknown };
}

function size(value: number): Uint8Array {
  let width = 1;
  while (value >= 2 ** (7 * width) - 1) width++;
  const result = new Uint8Array(width);
  let remaining = value;
  for (let i = width - 1; i >= 0; i--) {
    result[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  result[0]! |= 1 << (8 - width);
  return result;
}

/**
 * MediaRecorder timeslices are NOT complete WebM clusters. A packet can start
 * with continuation blocks and end with only part of a new cluster.
 * Re-wrap complete encoded blocks with their ORIGINAL cluster timecode, so
 * transported audio and video retain complete encoded blocks after loss.
 * All tracks keep their original timestamps and order, preserving AV sync.
 * No re-encoding, timestamp shifting, repeated media, or extra recorder.
 */
export class WebmAudioPacketizer {
  private initialization: Uint8Array | null = null;
  private pending: Uint8Array = new Uint8Array();
  private timecode: Uint8Array | null = null;

  push(chunk: Uint8Array): SeekableWebmChunk | null {
    this.pending = concat([this.pending, chunk]);
    if (this.pending.length > MAX_PENDING_BYTES)
      throw new Error("Audio framing exceeded its bounded buffer.");
    if (!this.initialization) {
      let cluster = -1;
      for (let i = 0; i <= this.pending.length - 4; i++) {
        if (
          this.pending[i] === 0x1f &&
          this.pending[i + 1] === 0x43 &&
          this.pending[i + 2] === 0xb6 &&
          this.pending[i + 3] === 0x75
        ) {
          cluster = i;
          break;
        }
      }
      if (cluster < 0) return null;
      if (
        cluster === 0 ||
        this.pending[0] !== 0x1a ||
        this.pending[1] !== 0x45 ||
        this.pending[2] !== 0xdf ||
        this.pending[3] !== 0xa3
      )
        throw new Error("Audio recorder did not provide WebM initialization.");
      this.initialization = this.pending.slice(0, cluster);
      this.pending = this.pending.slice(cluster);
    }
    const clusters: Uint8Array[] = [];
    let blocks: Uint8Array[] = [];
    const flush = () => {
      if (!blocks.length) return;
      if (!this.timecode) throw new Error("Audio block has no WebM timecode.");
      const body = concat([this.timecode, ...blocks]);
      clusters.push(
        concat([
          new Uint8Array([0x1f, 0x43, 0xb6, 0x75]),
          size(body.length),
          body,
        ]),
      );
      blocks = [];
    };
    let offset = 0;
    while (offset < this.pending.length) {
      const id = vint(this.pending, offset, true);
      if (!id) break;
      const length = vint(this.pending, offset + id.width);
      if (!length) break;
      const bodyStart = offset + id.width + length.width;
      if (id.value === CLUSTER) {
        flush();
        this.timecode = null;
        offset = bodyStart;
        continue;
      }
      if (length.unknown || length.value > MAX_PENDING_BYTES)
        throw new Error("Unsupported audio WebM element size.");
      const end = bodyStart + length.value;
      if (end > this.pending.length) break;
      const element = this.pending.slice(offset, end);
      if (id.value === 0xe7) {
        flush();
        this.timecode = element;
      } else if (id.value === 0xa3 || id.value === 0xa0) {
        if (!this.timecode) throw new Error("Audio block precedes timecode.");
        blocks.push(element);
      } else if (![0xec, 0xbf, 0xa7, 0xab, 0x1c53bb6b].includes(id.value)) {
        throw new Error("Unexpected audio WebM element.");
      }
      offset = end;
    }
    flush();
    this.pending = this.pending.slice(offset);
    if (!clusters.length) return null;
    return {
      initializationSegment: this.initialization,
      payload: concat([this.initialization, ...clusters]),
      resyncable: true,
    };
  }
}

/** The existing block framing also handles multiplexed VP8/VP9 + Opus. */
export { WebmAudioPacketizer as WebmMediaPacketizer };
