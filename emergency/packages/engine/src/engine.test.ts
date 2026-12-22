import { afterEach, describe, expect, it, vi } from "vitest";
import { packetToHex, PatioCodec, PatioPacketType } from "@patio/protocol";
import { MEDIA_TRANSACTION_GAS } from "@patio/ethereum";
import { finalizeEvent, type Event } from "nostr-tools/pure";
import { keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { DirectSessionDescriptor } from "./direct-hoodi";
import {
  createMediaHintKey,
  encodeMediaHintEvent,
  type NostrHintRelayPool,
} from "./nostr-media-hints";
import {
  checkNode,
  EmergencyListener,
  packetGapCount,
  readEnd,
  validPoolPackets,
  verifyOperator,
  type NodeReads,
  type ReceivedPacket,
} from "./engine";

// Synthetic offline keys only; no node, relay or account is contacted.
const sessionKey = privateKeyToAccount(`0x${"51".repeat(32)}`);
const operatorKey = privateKeyToAccount(`0x${"52".repeat(32)}`);
const strangerKey = privateKeyToAccount(`0x${"53".repeat(32)}`);
const CHAIN = 10_200;
const hintKey = createMediaHintKey();
const session: DirectSessionDescriptor = {
  version: 1,
  chainId: CHAIN,
  operator: operatorKey.address,
  sessionAddress: sessionKey.address,
  streamId: `0x${"5a".repeat(16)}`,
  nonceStart: "0",
  transportMode: "classic-v2",
  classicEnd: { mediaNonceEnd: "20", releaseHash: `0x${"77".repeat(32)}` },
  mediaHintAuthor: hintKey.publicKey,
};

const hex = (value: bigint | number) => `0x${value.toString(16)}`;

/** A transaction as a node returns it, signed by `signer`. */
async function nodeTransaction(input: {
  signer?: typeof sessionKey;
  to?: Hex;
  nonce: number;
  value?: bigint;
  data?: Hex;
  gas?: bigint;
}) {
  const signer = input.signer ?? sessionKey;
  const fields = {
    type: "eip1559" as const,
    chainId: CHAIN,
    to: input.to ?? signer.address,
    nonce: input.nonce,
    value: input.value ?? 0n,
    data: input.data ?? "0x",
    gas: input.gas ?? MEDIA_TRANSACTION_GAS,
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 1n,
  };
  const raw = await signer.signTransaction(fields);
  const parsed = parseTransaction(raw);
  return {
    hash: keccak256(raw),
    type: "0x2",
    chainId: hex(CHAIN),
    from: signer.address,
    to: fields.to,
    nonce: hex(fields.nonce),
    value: hex(fields.value),
    input: fields.data,
    gas: hex(fields.gas),
    maxFeePerGas: "0x64",
    maxPriorityFeePerGas: "0x1",
    accessList: [],
    r: parsed.r,
    s: parsed.s,
    yParity: `0x${parsed.yParity}`,
    blockHash: null,
    blockNumber: null,
    transactionIndex: null,
  };
}

function packetInput(
  sequence: number,
  windowIndex = sequence,
  overrides: Partial<{ streamId: Hex; codec: number; type: number }> = {},
) {
  return packetToHex({
    version: 1,
    type:
      overrides.type ??
      (sequence === 0 ? PatioPacketType.START : PatioPacketType.AUDIO),
    codec: overrides.codec ?? PatioCodec.OPUS_WEBM,
    flags: 0,
    streamId: overrides.streamId ?? session.streamId,
    sequence,
    windowIndex,
    capturedAtMs: 0n,
    payload: new Uint8Array(64).fill(sequence + 1),
  });
}

const mediaTransaction = (sequence: number, windowIndex = sequence) =>
  nodeTransaction({
    nonce: windowIndex + 1,
    data: packetInput(sequence, windowIndex),
  });

/** A txpool_contentFrom answer holding these transactions. */
const pool = (...transactions: { nonce: string }[]) => ({
  pending: {},
  queued: Object.fromEntries(
    transactions.map((t) => [String(BigInt(t.nonce)), t]),
  ),
});

function fakeNode(state: {
  chainId?: number;
  pool?: () => unknown;
  nonce?: () => bigint;
  byHash?: Map<string, unknown>;
}) {
  const calls: string[] = [];
  const node: NodeReads = {
    endpoint: "https://node.example",
    chainId: vi.fn(() => {
      calls.push("eth_chainId");
      return Promise.resolve(state.chainId ?? CHAIN);
    }),
    pool: vi.fn(() => {
      calls.push("txpool_contentFrom");
      return Promise.resolve(state.pool?.() ?? {});
    }),
    transaction: vi.fn((hash: Hex) => {
      calls.push("eth_getTransactionByHash");
      return Promise.resolve(state.byHash?.get(hash.toLowerCase()) ?? null);
    }),
    canonical: vi.fn((method: string) => {
      calls.push(method);
      if (method === "eth_getTransactionCount")
        return Promise.resolve(hex(state.nonce?.() ?? 0n));
      return Promise.reject(Error(`unexpected ${method}`));
    }),
  };
  return { node, calls };
}

function fakeRelays() {
  const subscriptions: Array<{
    filter: unknown;
    onevent: (event: Event) => void;
  }> = [];
  const pool: NostrHintRelayPool = {
    publish: () => [],
    subscribe: (_relays, filter, params) => {
      subscriptions.push({ filter, onevent: (event) => params.onevent(event) });
      return { close: () => undefined };
    },
    close: () => undefined,
  };
  return { pool, subscriptions };
}

afterEach(() => vi.useRealTimers());

describe("before listening", () => {
  it("checks the node's chain", async () => {
    expect(await checkNode(fakeNode({}).node, CHAIN)).toEqual({ ok: true });
    expect(await checkNode(fakeNode({ chainId: 1 }).node, CHAIN)).toMatchObject(
      { ok: false, reason: expect.stringMatching(/chain 1/) as string },
    );
    const down = {
      chainId: () => Promise.reject(Error("offline")),
    };
    expect(await checkNode(down, CHAIN)).toMatchObject({ ok: false });
  });

  it("verifies the operator by the funding transaction's signature", async () => {
    const funding = await nodeTransaction({
      signer: operatorKey,
      to: session.sessionAddress,
      nonce: 7,
      value: 10n ** 15n,
      gas: 21_000n,
    });
    const forged = await nodeTransaction({
      signer: strangerKey,
      to: session.sessionAddress,
      nonce: 7,
      value: 10n ** 15n,
      gas: 21_000n,
    });
    const byHash = new Map<string, unknown>([
      [funding.hash, funding],
      [forged.hash, { ...forged, from: operatorKey.address }],
    ]);
    const { node } = fakeNode({ byHash });
    expect(await verifyOperator(node, session)).toBe("no-proof");
    expect(
      await verifyOperator(node, { ...session, funding: funding.hash }),
    ).toBe("verified");
    // A node that claims "from: operator" for someone else's transfer.
    expect(
      await verifyOperator(node, { ...session, funding: forged.hash }),
    ).toBe("unverified");
    expect(
      await verifyOperator(node, {
        ...session,
        funding: `0x${"00".repeat(32)}`,
      }),
    ).toBe("unverified");
  });
});

describe("validating pool packets", () => {
  it("keeps the session's signed packets, in sequence order, once", async () => {
    const [a, b, c] = await Promise.all([
      mediaTransaction(0),
      mediaTransaction(1),
      mediaTransaction(2),
    ]);
    const seen = new Set<string>();
    const first = await validPoolPackets(pool(c, a, b), session, seen);
    expect(first.invalid).toBe(0);
    expect(first.packets.map((p) => p.packet.sequence)).toEqual([0, 1, 2]);
    const again = await validPoolPackets(pool(a, b, c), session, seen);
    expect(again.packets).toEqual([]);
  });

  it("refuses forged, misplaced and foreign packets", async () => {
    const real = await mediaTransaction(3);
    // Signed by someone else but claiming to be from the session.
    const forged = {
      ...(await nodeTransaction({
        signer: strangerKey,
        to: session.sessionAddress,
        nonce: 4,
        data: packetInput(3),
      })),
      from: session.sessionAddress,
    };
    // Signed by the session, but at a nonce its window does not use.
    const misplaced = await nodeTransaction({
      nonce: 9,
      data: packetInput(5, 5),
    });
    // Beyond the link's nonce range.
    const outside = await nodeTransaction({
      nonce: 31,
      data: packetInput(30, 30),
    });
    const otherStream = await nodeTransaction({
      nonce: 7,
      data: packetInput(6, 6, { streamId: `0x${"99".repeat(16)}` }),
    });
    const notMedia = await nodeTransaction({ nonce: 0 });
    const result = await validPoolPackets(
      {
        pending: {
          a: forged,
          b: misplaced,
          c: outside,
          d: otherStream,
          e: notMedia,
        },
        queued: { f: real },
      },
      session,
      new Set(),
    );
    expect(result.packets.map((p) => p.packet.sequence)).toEqual([3]);
    expect(result.invalid).toBe(4);
  });

  it("counts gaps as the app does", () => {
    expect(packetGapCount([])).toBe(0);
    expect(packetGapCount([3, 1, 2])).toBe(0);
    expect(packetGapCount([0, 2, 5])).toBe(3);
  });
});

describe("the end", () => {
  it("comes from the chain: the session's nonce past nonceStart", async () => {
    let nonce = 0n;
    const { node } = fakeNode({ nonce: () => nonce });
    expect(await readEnd(node, session)).toEqual({
      ended: false,
      nonce: 0n,
      returnConfirmed: false,
    });
    nonce = 1n;
    expect(await readEnd(node, session)).toEqual({
      ended: true,
      nonce: 1n,
      returnConfirmed: false,
    });
    const garbage = {
      ...node,
      canonical: () => Promise.resolve("0xzz"),
    };
    await expect(readEnd(garbage, session)).rejects.toThrow();
  });

  it("checks the link's return transaction when it has one", async () => {
    const returned = await nodeTransaction({
      to: session.operator,
      nonce: 0,
      value: 5n,
      gas: 21_000n,
    });
    const block = { hash: `0x${"bb".repeat(32)}`, number: "0x10" };
    const withReturn: DirectSessionDescriptor = {
      ...session,
      classicEnd: { ...session.classicEnd!, returnHash: returned.hash },
    };
    const node: NodeReads = {
      ...fakeNode({}).node,
      transaction: (hash) =>
        Promise.resolve(hash === returned.hash ? returned : null),
      canonical: (method, params) => {
        if (method === "eth_getTransactionCount") return Promise.resolve("0x1");
        if (method === "eth_chainId") return Promise.resolve(hex(CHAIN));
        if (method === "eth_getBlockByNumber") return Promise.resolve(block);
        if (method === "eth_getTransactionReceipt")
          return Promise.resolve(
            params[0] === returned.hash
              ? {
                  transactionHash: returned.hash,
                  blockHash: block.hash,
                  blockNumber: block.number,
                  status: "0x1",
                  gasUsed: "0x5208",
                }
              : null,
          );
        return Promise.reject(Error(method));
      },
    };
    expect(await readEnd(node, withReturn)).toEqual({
      ended: true,
      nonce: 1n,
      returnConfirmed: true,
    });
  });
});

describe("listening", () => {
  it("plays pool and relay packets once each and ends only on chain", async () => {
    vi.useFakeTimers();
    const [p0, p1, p2] = await Promise.all([
      mediaTransaction(0),
      mediaTransaction(1),
      mediaTransaction(2),
    ]);
    let content: unknown = pool(p0);
    let nonce = 0n;
    const byHash = new Map<string, unknown>([[p2.hash, p2]]);
    const { node, calls } = fakeNode({
      pool: () => content,
      nonce: () => nonce,
      byHash,
    });
    const relays = fakeRelays();
    const delivered: ReceivedPacket[] = [];
    const ended = vi.fn();
    const listener = new EmergencyListener({
      session,
      node,
      relays: ["wss://relay.example"],
      relayPool: relays.pool,
      deliver: (received) => delivered.push(received),
      ended,
      pollMs: 750,
    });
    await listener.start();
    expect(calls[0]).toBe("eth_chainId");
    // Pinned to the link's key.
    expect(relays.subscriptions[0]!.filter).toMatchObject({
      authors: [hintKey.publicKey],
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(delivered.map((d) => [d.packet.sequence, d.source])).toEqual([
      [0, "pool"],
    ]);
    expect(listener.state).toBe("live");

    // The pool moves on; packet 1 is seen there, packet 2 only as a hint.
    content = pool(p0, p1);
    const hint = (key: Uint8Array, sequence: number, hash: Hex) =>
      finalizeEvent(
        encodeMediaHintEvent({
          version: 1,
          chainId: CHAIN,
          sessionAddress: session.sessionAddress,
          streamId: session.streamId,
          sequence,
          transactionHash: hash,
        }),
        key,
      );
    // A fake hint from another key is never looked up.
    relays.subscriptions[0]!.onevent(
      hint(createMediaHintKey().secretKey, 2, `0x${"01".repeat(32)}`),
    );
    relays.subscriptions[0]!.onevent(hint(hintKey.secretKey, 2, p2.hash));
    await vi.advanceTimersByTimeAsync(800);
    expect(
      delivered.map((d) => [d.packet.sequence, d.source]).toSorted(),
    ).toEqual([
      [0, "pool"],
      [1, "pool"],
      [2, "nostr"],
    ]);
    expect(calls.filter((c) => c === "eth_getTransactionByHash")).toHaveLength(
      1,
    );
    expect(listener.stats).toMatchObject({ packets: 3, gaps: 0 });

    // An empty pool for a minute is not the end.
    content = {};
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listener.state).toBe("live");
    expect(ended).not.toHaveBeenCalled();

    // The return at the gap nonce is mined: ended, and reading stops.
    nonce = 1n;
    await vi.advanceTimersByTimeAsync(6_100);
    expect(listener.state).toBe("ended");
    expect(ended).toHaveBeenCalledWith({
      ended: true,
      nonce: 1n,
      returnConfirmed: false,
    });
    const after = calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.length).toBe(after);
    expect(delivered).toHaveLength(3);
  });

  it("reads nothing more from a node on the wrong chain", async () => {
    const { node, calls } = fakeNode({ chainId: 80_002 });
    const listener = new EmergencyListener({
      session,
      node,
      relays: [],
      deliver: () => undefined,
    });
    await listener.start();
    expect(listener.state).toBe("error");
    expect(listener.error).toMatch(/chain 80002/);
    expect(calls).toEqual(["eth_chainId"]);
  });
});
