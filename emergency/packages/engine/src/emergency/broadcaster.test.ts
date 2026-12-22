import { describe, expect, it, vi } from "vitest";
import { parseTransaction, type Hex, type TransactionSerialized } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { packetFromHex } from "@patio/protocol";
import { parseShareLink } from "../link";
import {
  EmergencyBroadcaster,
  type AudioCapture,
  type BroadcasterDeps,
} from "./broadcaster";
import { FakeChain } from "../fake-node";
import { NodeRpc } from "../node-rpc";
import { SecondOpinion, witnessUrls } from "../witness";
import { decryptRecoveryFile, parseRecoveryFile } from "../recovery-file";
import type { RecoveryStore } from "../storage";
import type { RecoverableSession } from "../session-recovery";
import { confirmRecoveryReturn, sendRecoveryReturn } from "./recover";
import { copySettled, forgetCopyWhenSettled } from "./copies";

// Offline: a fake chain behind NodeRpc, fixture keys, real signatures.
const operatorKey = `0x${"5a".repeat(32)}` as const;
const operator = privateKeyToAccount(operatorKey);
const sessionKey = `0x${"6b".repeat(32)}` as const;
const FILE = {
  origin: "null",
  protocol: "file:",
  hostname: "",
  pathname: "/x.html",
};

/** WebM as MediaRecorder slices it: initialization + a cluster, then
 * continuation blocks (webm-audio-packetizer.test.ts). */
const init = [0x1a, 0x45, 0xdf, 0xa3, 0x80];
const cluster = [0x1f, 0x43, 0xb6, 0x75, 0xff];
const tc = [0xe7, 0x82, 0x03, 0xe8];
const block = (marker: number) => [0xa3, 0x85, 0x81, 0, 0, 0x80, marker];
const slices = [
  new Uint8Array([...init, ...cluster, ...tc, ...block(1)]),
  new Uint8Array(block(2)),
  new Uint8Array(block(3)),
];

function memoryStore() {
  const sessions = new Map<string, RecoverableSession>();
  const store: RecoveryStore = {
    save: (session) => {
      sessions.set(session.id, session);
      return Promise.resolve();
    },
    update: (id, patch) => {
      const current = sessions.get(id);
      if (current) sessions.set(id, { ...current, ...patch });
      return Promise.resolve();
    },
    list: () => Promise.resolve([...sessions.values()]),
    forget: (id) => {
      sessions.delete(id);
      return Promise.resolve();
    },
    encrypt: (key) => Promise.resolve({ iv: "test", data: key }),
    decrypt: (encrypted) => Promise.resolve(encrypted.data as Hex),
  };
  return { store, sessions };
}

function setup(
  overrides:
    | Partial<BroadcasterDeps>
    | ((chain: FakeChain) => Partial<BroadcasterDeps>) = {},
) {
  const chain = new FakeChain();
  chain.credit(operator.address, 10n ** 20n);
  const published: number[] = [];
  const deps: BroadcasterDeps = {
    build: true,
    origin: FILE,
    store: null,
    node: (url) =>
      new NodeRpc(url, { fetcher: chain.fetcher, retryDelayMs: 1 }),
    publisher: () => ({
      publish: (hint) => void published.push(hint.sequence),
      close: () => undefined,
    }),
    privateKey: () => sessionKey,
    depositPollMs: 5,
    listenerMarginMs: 0,
    confirmPollMs: 5,
    retryMs: 5,
    settlePollMs: 5,
    paced: false,
    ...(typeof overrides === "function" ? overrides(chain) : overrides),
  };
  const broadcaster = new EmergencyBroadcaster(deps);
  const prepare = () =>
    broadcaster.prepare({
      chainId: 80002,
      nodeUrl: "https://node.example/",
      returnAddress: operator.address.toLowerCase(),
      durationSeconds: 60,
      relays: ["wss://relay.example"],
    });
  /** The operator's deposit, signed by its key (the operator proof). */
  const deposit = async (value: bigint) => {
    const raw = await operator.signTransaction({
      type: "eip1559",
      chainId: 80002,
      nonce: Number(chain.nonce(operator.address)),
      to: broadcaster.classic!.input.account.address,
      value,
      gas: 21_000n,
      maxFeePerGas: chain.baseFee * 2n,
      maxPriorityFeePerGas: chain.tip,
    });
    return chain.submit(raw);
  };
  const until = async (check: () => boolean, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end)
        throw Error(
          `Timed out in phase ${broadcaster.phase}: ${broadcaster.error}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const sent = () =>
    chain.sent.map((raw) => parseTransaction(raw as TransactionSerialized));
  return { chain, broadcaster, prepare, deposit, until, sent, published };
}

/** A witness on the same fake chain that adds `lie()` to every balance it
 * reports (0: honest), or that never answers (`lie()` null). */
function witness(chain: FakeChain, lie: () => bigint | null) {
  const fetcher: typeof fetch = async (input, init) => {
    const extra = lie();
    if (extra === null) throw new TypeError("Failed to fetch");
    const { method, params } = JSON.parse(
      typeof init?.body === "string" ? init.body : "{}",
    ) as { method: string; params: unknown[] };
    // As free public endpoints do: no state at a numbered block.
    if (/^eth_get/.test(method) && /^0x/.test(String(params[1])))
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: 1, message: "no available upstreams" },
        }),
        { headers: { "content-type": "application/json" } },
      );
    const response = await chain.fetcher(input, init);
    if (method !== "eth_getBalance" || extra === 0n) return response;
    const body = (await response.json()) as { result: Hex };
    return new Response(
      JSON.stringify({
        ...body,
        result: `0x${(BigInt(body.result) + extra).toString(16)}`,
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  return new NodeRpc("https://witness.example/", { fetcher, retryDelayMs: 1 });
}

function fakeMicrophone(): AudioCapture & { chunks: Uint8Array[] } {
  let ended: (() => void) | null = null;
  let data: ((bytes: Uint8Array) => void) | null = null;
  const capture = {
    chunks: [...slices],
    start(
      _ms: number,
      onData: (bytes: Uint8Array) => void,
      onEnded: () => void,
    ) {
      data = onData;
      ended = onEnded;
      for (const chunk of capture.chunks) data(chunk);
    },
    stop() {
      setTimeout(() => ended?.(), 0);
    },
  };
  return capture;
}

describe("the emergency broadcaster", () => {
  it("storage blocked: the recovery file comes before any deposit address", async () => {
    const t = setup();
    await t.prepare();
    expect(t.broadcaster.phase).toBe("recovery-file");
    expect(t.broadcaster.deposit?.shownAt).toBe(0);
    const text = await t.broadcaster.recoveryFile("correct horse battery");
    const file = parseRecoveryFile(text);
    expect(file.record.operator.toLowerCase()).toBe(
      operator.address.toLowerCase(),
    );
    expect(await decryptRecoveryFile(file, "correct horse battery")).toBe(
      sessionKey,
    );
    t.broadcaster.recoveryFileDone();
    expect(t.broadcaster.phase).toBe("deposit");
    expect(t.broadcaster.deposit?.uri).toMatch(
      /^ethereum:0x[0-9a-fA-F]{40}@80002\?value=\d+$/,
    );
    t.broadcaster.stop();
    await t.broadcaster.cancel();
    expect(t.broadcaster.phase).toBe("cancelled");
    expect(t.broadcaster.result?.kind).toBe("cancelled-empty");
    expect(t.chain.sent).toEqual([]);
  });

  it("deposit from the return address → live → stop → one return at the gap", async () => {
    const { store, sessions } = memoryStore();
    const t = setup({ store });
    await t.prepare();
    expect(t.broadcaster.phase).toBe("deposit");
    expect(sessions.size).toBe(1);
    const required = t.broadcaster.deposit!.required;
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    expect(t.broadcaster.deposit?.proofHash).toMatch(/^0x[0-9a-f]{64}$/);
    const link = parseShareLink(t.broadcaster.listenerUrl!)!;
    expect(link.funding).toBe(t.broadcaster.deposit?.proofHash);
    expect(link.mediaHintAuthor).toMatch(/^[0-9a-f]{64}$/);
    expect(link.operator).toBe(operator.address);
    expect(link.transportMode).toBe("classic-v2");
    expect([...sessions.values()][0]?.fundingHash).toBe(link.funding);

    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    t.broadcaster.stop();
    await t.until(() => t.broadcaster.phase === "closed");

    const sent = t.sent();
    const media = sent.filter((tx) => (tx.data ?? "0x") !== "0x");
    const transfers = sent.filter((tx) => (tx.data ?? "0x") === "0x");
    expect(media.map((tx) => packetFromHex(tx.data!).sequence)).toEqual([
      0, 1, 2,
    ]);
    expect(media.every((tx) => tx.nonce === 1)).toBe(true);
    // Exactly one transfer: the return at nonce 0 to the return address.
    // No seal and no release ever left (closeByReturnOnly).
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({
      nonce: 0,
      to: operator.address.toLowerCase(),
    });
    const balance = t.broadcaster.deposit!.received;
    expect(balance).toBeGreaterThanOrEqual(required);
    expect(t.broadcaster.result?.returned).toBe(
      balance - 21_000n * t.broadcaster.classic!.input.plan.sealMaxFeePerGasWei,
    );
    expect(t.broadcaster.result!.residual!).toBeLessThan(
      21_000n * t.broadcaster.classic!.input.plan.sealMaxFeePerGasWei,
    );
    expect(t.published).toEqual([0, 1, 2]);
    expect(t.broadcaster.listenerUrl).toContain(
      `return=${t.broadcaster.result?.hash}`,
    );
    expect(t.broadcaster.resultText()).toMatch(
      /^Closed · [\d.]+ POL back to 0x/,
    );
    // In a block, which can still be replaced: the copy stays, marked as
    // returned, until that block is 12 deep (copies.ts).
    await t.until(() => Boolean([...sessions.values()][0]?.returnSeenAtMs));
    expect([...sessions.values()][0]?.returnHash).toBe(
      t.broadcaster.result?.hash,
    );
    for (let block = 0; block < 11; block++) t.chain.mineEmpty();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sessions.size).toBe(1);
    t.chain.mineEmpty();
    expect(await t.broadcaster.copySettling).toBe(true);
    expect(sessions.size).toBe(0);
  });

  it("a deposit from someone else goes live unverified", async () => {
    const t = setup({ store: memoryStore().store });
    await t.prepare();
    t.chain.credit(
      t.broadcaster.classic!.input.account.address,
      t.broadcaster.deposit!.amount,
    );
    t.chain.mineEmpty();
    await t.until(() => t.broadcaster.phase === "ready");
    expect(t.broadcaster.deposit?.proofHash).toBeNull();
    expect(parseShareLink(t.broadcaster.listenerUrl!)?.funding).toBeUndefined();
  });

  it("cancel after a partial deposit returns all of it, nothing else", async () => {
    const t = setup({ store: memoryStore().store });
    await t.prepare();
    const half = t.broadcaster.deposit!.amount / 2n;
    await t.deposit(half);
    await t.until(() => t.broadcaster.deposit!.received === half);
    expect(t.broadcaster.phase).toBe("deposit");
    await t.broadcaster.cancel();
    expect(t.broadcaster.phase).toBe("cancel-review");
    const fee = 21_000n * t.broadcaster.classic!.input.plan.sealMaxFeePerGasWei;
    expect(t.broadcaster.cancelReview?.value).toBe(half - fee);
    await t.broadcaster.confirmCancel();
    expect(t.broadcaster.phase).toBe("cancelled");
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toMatchObject({
      nonce: 0,
      to: operator.address.toLowerCase(),
      value: half - fee,
    });
    expect(t.broadcaster.resultText()).toMatch(/^Cancelled · /);
  });

  it("cancel after the full deposit, before Start", async () => {
    const t = setup({ store: memoryStore().store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.cancel();
    expect(t.broadcaster.phase).toBe("cancel-review");
    t.broadcaster.keepGoing();
    expect(t.broadcaster.phase).toBe("ready");
    await t.broadcaster.cancel();
    await t.broadcaster.confirmCancel();
    expect(t.broadcaster.phase).toBe("cancelled");
    await t.broadcaster.start(fakeMicrophone());
    expect(t.broadcaster.phase).toBe("cancelled");
    expect(t.sent()).toHaveLength(1);
  });

  it("a page closed mid-broadcast is recovered from its saved copy", async () => {
    const { store, sessions } = memoryStore();
    const t = setup({ store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    // The page is gone: nothing more from this broadcaster.
    const saved = [...sessions.values()][0]!;
    const { encryptedKey, ...record } = saved;
    const node = new NodeRpc("https://node.example/", {
      fetcher: t.chain.fetcher,
    });
    const outcome = await sendRecoveryReturn({
      record,
      privateKey: await store.decrypt(encryptedKey),
      node,
      build: true,
      origin: FILE,
      opinion: new SecondOpinion(() => [node]),
    });
    expect(
      await confirmRecoveryReturn({ record, outcome, node, resend: false }),
    ).toMatchObject({ returned: outcome.value });
    const transfers = t.sent().filter((tx) => (tx.data ?? "0x") === "0x");
    expect(transfers).toEqual([
      expect.objectContaining({ nonce: 0, to: operator.address.toLowerCase() }),
    ]);
  });

  it("refuses to show a deposit address where the gate is closed", async () => {
    for (const overrides of [
      { build: false },
      {
        origin: {
          origin: "https://gateway.example",
          protocol: "https:",
          hostname: "gateway.example",
          pathname: "/ipfs/bafy/patio-emergency.html",
        },
      },
    ]) {
      const t = setup(overrides);
      await t.prepare();
      expect(t.broadcaster.phase).toBe("error");
      expect(t.broadcaster.deposit).toBeNull();
      expect(t.chain.sent).toEqual([]);
    }
  });

  it("refuses a node on another chain and a contract return address", async () => {
    const t = setup();
    t.chain.chainId = 10200;
    await t.prepare();
    expect(t.broadcaster.phase).toBe("error");
    expect(t.broadcaster.error).toMatch(/not Polygon Amoy/);
    const bad = setup();
    await bad.broadcaster.prepare({
      chainId: 80002,
      nodeUrl: "https://node.example/",
      returnAddress: "0x1234",
      durationSeconds: 60,
      relays: [],
    });
    expect(bad.broadcaster.error).toMatch(/full address/);
  });

  it("a send the node refuses freezes media and still closes by the return", async () => {
    const t = setup({ store: memoryStore().store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    t.chain.failNextSend = "something odd";
    const microphone = fakeMicrophone();
    await t.broadcaster.start(microphone);
    await t.until(() => t.broadcaster.phase === "closed");
    const media = t.sent().filter((tx) => (tx.data ?? "0x") !== "0x");
    expect(media).toHaveLength(0);
    expect(t.broadcaster.classic?.frozen).toBe(true);
    expect(t.broadcaster.result?.kind).toBe("closed");
    void vi;
  });
});

describe("when the saved copy goes (copies.ts)", () => {
  /** A broadcast whose page closed mid-way, returned with Recover. */
  const recovered = async () => {
    const { store, sessions } = memoryStore();
    const t = setup({ store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    const saved = [...sessions.values()][0]!;
    const { encryptedKey, ...record } = saved;
    const node = new NodeRpc("https://node.example/", {
      fetcher: t.chain.fetcher,
      retryDelayMs: 1,
    });
    const outcome = await sendRecoveryReturn({
      record,
      privateKey: await store.decrypt(encryptedKey),
      node,
      build: true,
      origin: FILE,
      opinion: new SecondOpinion(() => [node]),
    });
    return { ...t, store, sessions, saved, node, outcome };
  };

  it("a return on record: kept for 11 blocks, gone at 12", async () => {
    const t = await recovered();
    const copy = { ...t.saved, returnHash: t.outcome.hash };
    expect(await copySettled(copy, t.node)).toBe(false);
    for (let block = 0; block < 11; block++) t.chain.mineEmpty();
    expect(await copySettled(copy, t.node)).toBe(false);
    t.chain.mineEmpty();
    expect(await copySettled(copy, t.node)).toBe(true);
  });

  it("no return on record (the page closed before writing it): the gap must have been used 12 blocks ago", async () => {
    const t = await recovered();
    expect(t.saved.returnHash).toBeUndefined();
    expect(await copySettled(t.saved, t.node)).toBe(false);
    for (let block = 0; block < 11; block++) t.chain.mineEmpty();
    expect(await copySettled(t.saved, t.node)).toBe(false);
    t.chain.mineEmpty();
    expect(await copySettled(t.saved, t.node)).toBe(true);
  });

  it("a session that still holds its deposit is never settled", async () => {
    const { store, sessions } = memoryStore();
    const t = setup({ store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    const node = new NodeRpc("https://node.example/", {
      fetcher: t.chain.fetcher,
      retryDelayMs: 1,
    });
    for (let block = 0; block < 20; block++) t.chain.mineEmpty();
    expect(await copySettled([...sessions.values()][0]!, node)).toBe(false);
  });

  it("a node that does not answer keeps the copy", async () => {
    const t = await recovered();
    for (let block = 0; block < 20; block++) t.chain.mineEmpty();
    const silent = new NodeRpc("https://node.example/", {
      fetcher: () => Promise.reject(new TypeError("Failed to fetch")),
      retryDelayMs: 1,
      timeoutMs: 50,
    });
    expect(
      await forgetCopyWhenSettled({
        store: t.store,
        id: t.saved.id,
        node: silent,
        pollMs: 1,
        tries: 2,
      }),
    ).toBe(false);
    expect(t.sessions.size).toBe(1);
    // The same copy, asked of a node that answers: gone.
    expect(
      await forgetCopyWhenSettled({
        store: t.store,
        id: t.saved.id,
        node: t.node,
        pollMs: 1,
        tries: 2,
      }),
    ).toBe(true);
    expect(t.sessions.size).toBe(0);
  });
});

describe("a second opinion before money moves (witness.ts)", () => {
  const transfers = (t: ReturnType<typeof setup>) =>
    t.sent().filter((tx) => (tx.data ?? "0x") === "0x");

  it("the return waits while another node disagrees, then closes once it agrees", async () => {
    let lie: bigint | null = 1n;
    const t = setup((chain) => ({
      witnesses: () => [witness(chain, () => lie)],
    }));
    await t.prepare();
    t.broadcaster.recoveryFileDone();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    t.broadcaster.stop();
    await t.until(() => /different balance/.test(t.broadcaster.notice ?? ""));
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Held: nothing signed, nothing sent, the page says to keep it open.
    expect(t.broadcaster.phase).toBe("closing");
    expect(t.broadcaster.notice).toContain("Nothing was signed");
    expect(
      t.broadcaster.classic?.signatures.some((s) => s.role === "recovery"),
    ).toBe(false);
    expect(transfers(t)).toEqual([]);
    lie = 0n;
    await t.until(() => t.broadcaster.phase === "closed");
    expect(t.broadcaster.witness).toBe("witness.example");
    expect(transfers(t)).toEqual([
      expect.objectContaining({ nonce: 0, to: operator.address.toLowerCase() }),
    ]);
  });

  it("no witness answers for the grace period: the chosen node decides alone", async () => {
    const t = setup((chain) => ({
      witnesses: () => [witness(chain, () => null)],
      silenceGraceMs: 40,
    }));
    await t.prepare();
    t.broadcaster.recoveryFileDone();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    t.broadcaster.stop();
    await t.until(() => t.broadcaster.phase === "closed");
    expect(t.broadcaster.witness).toBe("none");
    expect(transfers(t)).toHaveLength(1);
  });

  it("a witness that disagreed must agree: its later silence signs nothing", async () => {
    let lie: bigint | null = 1n;
    const t = setup((chain) => ({
      witnesses: () => [witness(chain, () => lie)],
      silenceGraceMs: 0,
    }));
    await t.prepare();
    t.broadcaster.recoveryFileDone();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    t.broadcaster.stop();
    await t.until(() => /different balance/.test(t.broadcaster.notice ?? ""));
    lie = null; // The witness goes silent; the node may still be lying.
    await t.until(() =>
      /not confirmed|no other node/.test(t.broadcaster.notice ?? ""),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(t.broadcaster.phase).toBe("closing");
    expect(transfers(t)).toEqual([]);
    lie = 0n;
    await t.until(() => t.broadcaster.phase === "closed");
    expect(t.broadcaster.witness).toBe("witness.example");
    expect(transfers(t)).toHaveLength(1);
  });

  it("a cancellation is not reviewed while another node disagrees", async () => {
    let lie: bigint | null = -1n;
    const t = setup((chain) => ({
      witnesses: () => [witness(chain, () => lie)],
    }));
    await t.prepare();
    t.broadcaster.recoveryFileDone();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.cancel();
    expect(t.broadcaster.phase).toBe("ready");
    expect(t.broadcaster.cancelReview).toBeNull();
    expect(t.broadcaster.notice).toMatch(/different balance/);
    lie = 0n;
    await t.broadcaster.cancel();
    expect(t.broadcaster.phase).toBe("cancel-review");
    await t.broadcaster.confirmCancel();
    expect(t.broadcaster.phase).toBe("cancelled");
    expect(transfers(t)).toHaveLength(1);
  });

  it("Recover signs nothing while another node disagrees", async () => {
    const { store, sessions } = memoryStore();
    const t = setup({ store });
    await t.prepare();
    await t.deposit(t.broadcaster.deposit!.amount);
    await t.until(() => t.broadcaster.phase === "ready");
    await t.broadcaster.start(fakeMicrophone());
    await t.until(() => t.broadcaster.stats.packets === 3);
    const { encryptedKey, ...record } = [...sessions.values()][0]!;
    const node = new NodeRpc("https://node.example/", {
      fetcher: t.chain.fetcher,
    });
    await expect(
      sendRecoveryReturn({
        record,
        privateKey: await store.decrypt(encryptedKey),
        node,
        build: true,
        origin: FILE,
        opinion: new SecondOpinion(() => [witness(t.chain, () => 5n)]),
      }),
    ).rejects.toThrow(/different balance/);
    expect(transfers(t)).toEqual([]);
  });

  it("witnesses are other hosts than the chosen node, at most two", () => {
    expect(
      witnessUrls(80002, "https://polygon-amoy-bor-rpc.publicnode.com/"),
    ).toEqual(["https://polygon-amoy.drpc.org"]);
    expect(witnessUrls(10200, "https://my-node.example/rpc")).toEqual([
      "https://gnosis-chiado-rpc.publicnode.com",
      "https://rpc.chiadochain.net",
    ]);
    expect(witnessUrls(560048, "https://x.example/")).toEqual([]);
  });
});
