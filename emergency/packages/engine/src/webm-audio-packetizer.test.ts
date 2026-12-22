import { describe, expect, it } from "vitest";
import {
  WebmAudioPacketizer,
  WebmMediaPacketizer,
} from "./webm-audio-packetizer";
import { frameWebmAudioPayload, prepareWebmMediaSourceChunk } from "./webm";

const init = [0x1a, 0x45, 0xdf, 0xa3, 0x80];
const cluster = [0x1f, 0x43, 0xb6, 0x75, 0xff];
const tc = [0xe7, 0x82, 0x03, 0xe8];
const block = (marker: number) => [0xa3, 0x85, 0x81, 0, 0, 0x80, marker];

describe("complete audio clusters", () => {
  it("keeps both video and audio track blocks in order with their shared original timeline", () => {
    const p = new WebmMediaPacketizer();
    p.push(new Uint8Array([...init, ...cluster, ...tc, ...block(1)]));
    const videoBlock = [0xa3, 0x85, 0x82, 0, 0x14, 0x80, 9];
    const next = p.push(new Uint8Array([...videoBlock, ...block(2)]))!;
    expect([...next.payload]).toEqual([
      ...init,
      ...cluster.slice(0, 4),
      0x92,
      ...tc,
      ...videoBlock,
      ...block(2),
    ]);
    const recovered = prepareWebmMediaSourceChunk(
      frameWebmAudioPayload(next.payload, init.length),
      init.length,
      true,
    );
    expect(recovered.resetParser).toBe(true);
    expect([...recovered.payload]).toEqual([...next.payload]);
  });
  it("makes continuation-only timeslices independently decodable with original timecodes", () => {
    const p = new WebmAudioPacketizer();
    p.push(new Uint8Array([...init, ...cluster, ...tc, ...block(1)]));
    const next = p.push(new Uint8Array(block(2)))!;
    expect(next.resyncable).toBe(true);
    expect([...next.payload]).toEqual([
      ...init,
      ...cluster.slice(0, 4),
      0x8b,
      ...tc,
      ...block(2),
    ]);
    const recovered = prepareWebmMediaSourceChunk(
      frameWebmAudioPayload(next.payload, init.length),
      init.length,
      true,
    );
    expect(recovered.resetParser).toBe(true);
    expect([...recovered.payload]).toEqual([...next.payload]);
  });

  it("keeps the audio BEFORE a new cluster rather than discarding most of a received packet", () => {
    const p = new WebmAudioPacketizer();
    p.push(new Uint8Array([...init, ...cluster, ...tc, ...block(1)]));
    const next = p.push(
      new Uint8Array([
        ...block(2),
        ...cluster,
        0xe7,
        0x82,
        0x07,
        0xd0,
        ...block(3),
      ]),
    )!;
    expect([...next.payload]).toEqual([
      ...init,
      ...cluster.slice(0, 4),
      0x8b,
      ...tc,
      ...block(2),
      ...cluster.slice(0, 4),
      0x8b,
      0xe7,
      0x82,
      0x07,
      0xd0,
      ...block(3),
    ]);
  });

  it("retains incomplete blocks only until complete, without duplication", () => {
    const p = new WebmAudioPacketizer();
    expect(
      p.push(new Uint8Array([...init, ...cluster, ...tc, 0xa3, 0x85, 0x81])),
    ).toBeNull();
    const complete = p.push(new Uint8Array([0, 0, 0x80, 7]))!;
    expect([...complete.payload].slice(-7)).toEqual(block(7));
    expect(p.push(new Uint8Array())).toBeNull();
  });

  it("bounds incomplete media and rejects malformed element headers", () => {
    expect(() =>
      new WebmAudioPacketizer().push(new Uint8Array(131073)),
    ).toThrow(/bounded/);
    expect(() =>
      new WebmAudioPacketizer().push(new Uint8Array([...init, ...cluster, 0])),
    ).toThrow(/header/);
  });
});
