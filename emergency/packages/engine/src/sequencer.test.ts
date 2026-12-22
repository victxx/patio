import { describe, expect, it } from "vitest";
import { frameWebmAudioPayload } from "./webm";
import { AudioSequencer, type SequencedChunk } from "./sequencer";

// A minimal WebM-shaped stream: EBML header + Tracks, then Clusters.
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const CLUSTER = [0x1f, 0x43, 0xb6, 0x75];
const header = new Uint8Array([...EBML, 1, 2, 3, 4]);
const cluster = (n: number) => new Uint8Array([...CLUSTER, n, n, n]);
/** A resyncable packet: header + this packet's cluster, framed as Patio does. */
const packet = (n: number) => {
  const webm = new Uint8Array([...header, ...cluster(n)]);
  return frameWebmAudioPayload(webm, header.length);
};

function harness(reorderWaitMs = 3_000) {
  let now = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const chunks: SequencedChunk[] = [];
  const sequencer = new AudioSequencer({
    reorderWaitMs,
    emit: (chunk) => chunks.push(chunk),
    now: () => now,
    setTimer: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      const index = timers.indexOf(timer as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.run();
    }
  };
  return { sequencer, chunks, advance };
}

describe("ordering audio for MediaSource", () => {
  it("waits for a start point, then appends in sequence order", () => {
    const { sequencer, chunks } = harness();
    sequencer.push(1, false, packet(1));
    expect(chunks).toEqual([]);
    sequencer.push(0, true, packet(0));
    expect(chunks.map((c) => c.sequence)).toEqual([0, 1]);
    // The first chunk carries the initialization; later ones only clusters.
    expect([...chunks[0]!.payload.slice(0, 4)]).toEqual(EBML);
    expect([...chunks[1]!.payload]).toEqual([...cluster(1)]);
    expect(chunks.every((c) => !c.resetParser)).toBe(true);
  });

  it("holds a later packet while a missing one may still arrive", () => {
    const { sequencer, chunks, advance } = harness();
    sequencer.push(0, true, packet(0));
    sequencer.push(2, false, packet(2));
    expect(chunks.map((c) => c.sequence)).toEqual([0]);
    expect(sequencer.waiting).toBe(true);
    advance(1_000);
    sequencer.push(1, false, packet(1));
    expect(chunks.map((c) => c.sequence)).toEqual([0, 1, 2]);
    expect(sequencer.skipped).toBe(0);
  });

  it("after the hold, skips the gap and restarts the parser at a cluster", () => {
    const { sequencer, chunks, advance } = harness();
    sequencer.push(0, true, packet(0));
    sequencer.push(2, false, packet(2));
    advance(3_000);
    expect(chunks.map((c) => c.sequence)).toEqual([0, 2]);
    expect(chunks[1]!.resetParser).toBe(true);
    expect([...chunks[1]!.payload.slice(0, 4)]).toEqual(EBML);
    expect(sequencer.skipped).toBe(1);
    // The late packet is dropped, never appended out of order.
    sequencer.push(1, false, packet(1));
    expect(chunks).toHaveLength(2);
    expect(sequencer.late).toBe(1);
  });

  it("releases everything at once when the broadcast ends", () => {
    const { sequencer, chunks } = harness();
    sequencer.push(0, true, packet(0));
    sequencer.push(3, false, packet(3));
    sequencer.push(5, false, packet(5));
    expect(chunks).toHaveLength(1);
    sequencer.end();
    expect(chunks.map((c) => c.sequence)).toEqual([0, 3, 5]);
  });

  it("a late joiner starts at its first start packet", () => {
    const { sequencer, chunks } = harness(0);
    sequencer.push(7, true, packet(7));
    sequencer.push(8, false, packet(8));
    expect(chunks.map((c) => c.sequence)).toEqual([7, 8]);
    expect([...chunks[0]!.payload.slice(0, 4)]).toEqual(EBML);
  });
});
