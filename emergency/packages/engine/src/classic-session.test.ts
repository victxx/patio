import { describe, expect, it, vi } from "vitest";
import { keccak256, parseTransaction, type Hex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ClassicSession,
  classicReceiptFee,
  type ClassicRpc,
  hasUserRejectionCode,
} from "./classic-session";
import {
  createPatioReturnPlan,
  snapshotReturnRecipient,
} from "./atomic-public-setup";
import type {
  BrowserEthereumRpc,
  RpcReceipt,
  RpcTransaction,
} from "./direct-hoodi";
import { createFeePlan, MEDIA_TRANSACTION_GAS } from "@patio/ethereum";
import {
  classicExposurePlan,
  createRequiredDirectPlan,
  directFundingRequirementForSweepGas,
} from "./direct-plan";
import { observeClassicMedia } from "./classic-media-observation";

// Deterministic fixture key, no user account. RPC/receipts below are controlled
// doubles, NOT EVM execution or public admission evidence.
const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const operator = "0x2222222222222222222222222222222222222222" as Address;
const blockHash: Hex = `0x${"aa".repeat(32)}`;
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
function fixture(windows = 2, chainId = 1337, funding?: "transfer") {
  const plan = classicExposurePlan(
    createFeePlan({
      baseFeePerGasWei: 1_040_000n,
      priorityFeePerGasWei: 75_000_000n,
      replacementsPerWindow: 5,
      requestedWindows: windows,
    }),
  );
  const returnPlan = createPatioReturnPlan({
    recipient: operator,
    recipientSnapshot: snapshotReturnRecipient("0x"),
    feePlan: plan,
  });
  const state = {
    nonce: 0n,
    balance: returnPlan.requiredFundingWei,
    code: "0x" as Hex,
    blockHash,
    baseFee: 1_040_000n,
  };
  const receipts = new Map<Hex, RpcReceipt>(),
    transactions = new Map<Hex, RpcTransaction>();
  const rpc: ClassicRpc = {
    chainId: vi.fn(async () => await Promise.resolve(chainId)),
    request: vi.fn(async (method: string) => {
      await Promise.resolve();
      if (method === "eth_getBlockByNumber")
        return {
          number: "0x10",
          hash: state.blockHash,
          baseFeePerGas: `0x${state.baseFee.toString(16)}`,
        };
      if (method === "eth_getTransactionCount")
        return `0x${state.nonce.toString(16)}`;
      if (method === "eth_getBalance") return `0x${state.balance.toString(16)}`;
      if (method === "eth_getCode") return state.code;
      throw new Error("Unexpected fixture read");
    }) as ClassicRpc["request"],
    receipt: vi.fn(
      async (hash: Hex) => await Promise.resolve(receipts.get(hash) ?? null),
    ),
    transaction: vi.fn(
      async (hash: Hex) =>
        await Promise.resolve(transactions.get(hash) ?? null),
    ),
    latestTransactionCount: vi.fn(
      async () => await Promise.resolve(state.nonce),
    ),
    balance: vi.fn(async () => await Promise.resolve(state.balance)),
    code: vi.fn(async () => await Promise.resolve(state.code)),
    estimateGas: vi.fn(async () => await Promise.resolve(21_000n)),
    sendRawTransaction: vi.fn(async (raw: Hex) => {
      await Promise.resolve();
      const tx = parseTransaction(raw),
        hash = keccak256(raw);
      transactions.set(hash, {
        hash,
        from: account.address,
        to: tx.to ?? null,
        nonce: `0x${(tx.nonce ?? 0).toString(16)}`,
        value: `0x${(tx.value ?? 0n).toString(16)}`,
      });
      return hash;
    }),
  };
  const session = new ClassicSession({
    attemptId: "fixture",
    account,
    operator,
    chainId,
    g: 0n,
    plan,
    replacements: 5,
    returnPlan,
    fromBlock: 1n,
    clients: { read: rpc, send: rpc, observer: rpc as BrowserEthereumRpc },
    ...(funding ? { funding } : {}),
  });
  const tx = (role: "media" | "seal" | "release", index = 0) => ({
    type: "eip1559" as const,
    chainId,
    to: account.address,
    value: 0n,
    data: role === "media" ? ("0xab" as Hex) : ("0x" as Hex),
    nonce:
      role === "release"
        ? 0
        : role === "seal"
          ? 1 + index
          : 1 + Math.floor(index / 5),
    gas: role === "media" ? MEDIA_TRANSACTION_GAS : 21_000n,
    maxFeePerGas:
      role === "media"
        ? plan.mediaFeeLadderWei[index % 5]!
        : plan.sealMaxFeePerGasWei,
    maxPriorityFeePerGas:
      role === "media"
        ? plan.mediaPriorityFeeLadderWei[index % 5]!
        : plan.sealPriorityFeePerGasWei,
  });
  const include = (hash: Hex, status: Hex = "0x1") => {
    receipts.set(hash, {
      transactionHash: hash,
      blockNumber: "0x10",
      blockHash,
      status,
      gasUsed: "0x5208",
      effectiveGasPrice: "0x1",
    });
  };
  const close = async (mediaWins = false) => {
    const release = await session.sign("release", tx("release"));
    await session.send(release);
    include(keccak256(release));
    for (let i = 0; i < windows; i++) {
      const role = mediaWins ? "media" : "seal";
      if (mediaWins && i > 0)
        for (let j = (i - 1) * 5 + 1; j < i * 5; j++)
          await session.sign("media", tx("media", j), j);
      const raw = await session.sign(
        role,
        tx(role, mediaWins ? i * 5 : i),
        mediaWins ? i * 5 : i,
      );
      await session.send(raw);
      include(keccak256(raw), mediaWins ? "0x0" : "0x1");
    }
    state.nonce = session.sweepNonce;
    session.beginCleanup();
  };
  return {
    session,
    plan,
    returnPlan,
    rpc,
    state,
    receipts,
    transactions,
    tx,
    include,
    close,
  };
}

describe("Cast pre-media cancellation, real fixture signatures / mocked canonical reads", () => {
  function funded(count = 2) {
    const f = fixture(1);
    const value = f.state.balance;
    const hashes = Array.from({ length: count }, (_, i) => h(100 + i));
    for (const hash of hashes) {
      f.transactions.set(hash, {
        hash,
        from: operator,
        to: account.address,
        nonce: "0x2f",
        type: "0x0",
        value: `0x${value.toString(16)}`,
        input: "0x",
      });
      f.include(hash);
    }
    f.state.balance = value * BigInt(count);
    return { ...f, hashes };
  }
  it("accepts legacy receipts, deduplicates two deposits without expanding plan, returns once despite prepared empty signatures", async () => {
    const f = funded();
    const original = f.session.input.plan.maximumExposureWei;
    const seal = await f.session.sign("seal", f.tx("seal"));
    await f.session.sign("release", f.tx("release"));
    const review = await f.session.reviewCancellation([
      ...f.hashes,
      f.hashes[0]!,
    ]);
    expect(f.session.fundings.size).toBe(2);
    expect(f.session.input.plan.maximumExposureWei).toBe(original);
    expect(review.value).toBe(f.state.balance - review.maximumGasCost);
    const result = f.session.cancelBeforeMedia(review);
    expect(() => f.session.claimCapture()).toThrow();
    expect(() => f.session.beginCleanup()).toThrow();
    await expect(f.session.cancelBeforeMedia(review)).rejects.toThrow();
    await expect(f.session.send(seal)).rejects.toThrow();
    const hash = await result;
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(1);
    expect(f.session.signatures.find((s) => s.hash === hash)?.role).toBe(
      "cancel",
    );
    f.include(hash);
    f.state.nonce = 1n;
    f.state.balance = 123n;
    expect(await f.session.confirmCancellation()).toBe(true);
    expect(f.session.residual).toBe(123n);
  });
  it("accepts one funding but rejects unknown extra balance, media signatures and uncertain sends", async () => {
    const f = funded(1);
    expect((await f.session.reviewCancellation(f.hashes)).balance).toBe(
      f.state.balance,
    );
    f.state.balance++;
    await expect(f.session.reviewCancellation(f.hashes)).rejects.toThrow();
    f.state.balance--;
    await f.session.sign("media", f.tx("media"));
    await expect(f.session.reviewCancellation(f.hashes)).rejects.toThrow();
    const g = funded(1);
    const seal = await g.session.sign("seal", g.tx("seal"));
    vi.mocked(g.rpc.sendRawTransaction).mockRejectedValueOnce(Error("timeout"));
    await expect(g.session.send(seal)).rejects.toThrow();
    await expect(g.session.reviewCancellation(g.hashes)).rejects.toThrow();
  });
  it("Start wins exclusively and late cancellation cannot sign", async () => {
    const f = funded(1);
    const review = await f.session.reviewCancellation(f.hashes);
    f.session.claimCapture();
    await expect(f.session.cancelBeforeMedia(review)).rejects.toThrow();
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });
});

describe("B2 classic cumulative exposure regression", () => {
  it("covers a media winner at every authorized nonce, release and sweep", () => {
    const plan = createFeePlan({
      baseFeePerGasWei: 1_040_000n,
      priorityFeePerGasWei: 75_000_000n,
      replacementsPerWindow: 5,
      requestedWindows: 4,
    });
    const required =
      BigInt(plan.windows) *
        MEDIA_TRANSACTION_GAS *
        plan.mediaFeeLadderWei.at(-1)! +
      42_000n * plan.sealMaxFeePerGasWei;
    expect(
      directFundingRequirementForSweepGas(classicExposurePlan(plan))
        .maximumExposureWei,
    ).toBe(required);
  });
  it("does not add all replacements as simultaneous winners", () => {
    const { plan } = fixture(4);
    expect(plan.maximumExposureWei).toBe(
      4n * MEDIA_TRANSACTION_GAS * plan.mediaFeeLadderWei.at(-1)! +
        42_000n * plan.sealMaxFeePerGasWei,
    );
    expect(plan.maximumExposureWei).toBeLessThan(
      4n *
        MEDIA_TRANSACTION_GAS *
        plan.mediaFeeLadderWei.reduce((a, b) => a + b, 0n),
    );
  });
  it("rejects the same duration after cumulative exposure exceeds the selected budget", () => {
    expect(
      createRequiredDirectPlan(
        1_040_000n,
        75_000_000n,
        90,
        1_000_000_000_000_000n,
      ),
    ).not.toBeNull();
    expect(
      createRequiredDirectPlan(
        1_040_000n,
        75_000_000n,
        90,
        1_000_000_000_000_000n,
        3000,
        undefined,
        "classic-per-nonce-v2",
      ),
    ).toBeNull();
  });
});

describe("new classic in-memory financial coordinator (RPC doubles)", () => {
  it("retains a hash when the next read fails, without second funding", async () => {
    const { session, rpc, returnPlan } = fixture();
    const send = vi.fn(async () => await Promise.resolve(h(1)));
    await session.financialRequest(
      "funding",
      account.address,
      returnPlan.requiredFundingWei,
      async () => {
        await Promise.resolve();
      },
      send,
    );
    vi.mocked(rpc.receipt).mockRejectedValueOnce(new Error("read unavailable"));
    await expect(session.confirmFinancial("funding")).rejects.toThrow(
      "unavailable",
    );
    expect(session.financial[0]).toMatchObject({
      hash: h(1),
      state: "uncertain",
    });
    await expect(
      session.financialRequest(
        "funding",
        account.address,
        1n,
        async () => {
          await Promise.resolve();
        },
        send,
      ),
    ).rejects.toThrow("already retained");
    expect(send).toHaveBeenCalledTimes(1);
    expect(session.input.account).toBe(account);
  });
  it("retains unknown no-hash wallet result and does not infer it from balance", async () => {
    const { session } = fixture();
    await expect(
      session.financialRequest(
        "funding",
        account.address,
        1n,
        async () => {
          await Promise.resolve();
        },
        async () => {
          await Promise.resolve();
          throw new Error("popup disconnected");
        },
      ),
    ).rejects.toThrow();
    expect(session.financial[0]).toMatchObject({ state: "uncertain" });
    expect(session.financial[0]?.hash).toBeUndefined();
    await expect(session.confirmFinancial("funding")).rejects.toThrow(
      "no exact hash",
    );
  });
  it("claims the attempt synchronously while readiness is pending", async () => {
    const { session } = fixture();
    let resolve!: () => void;
    const readiness = new Promise<void>((r) => {
      resolve = r;
    });
    const send = vi.fn(async () => await Promise.resolve(h(2)));
    const first = session.financialRequest(
      "funding",
      account.address,
      1n,
      () => readiness,
      send,
    );
    await expect(
      session.financialRequest(
        "funding",
        account.address,
        1n,
        async () => {
          await Promise.resolve();
        },
        send,
      ),
    ).rejects.toThrow();
    resolve();
    await first;
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["microphone ended", "chain mismatch", "observer missing"])(
    "revalidates %s before wallet dispatch",
    async (message) => {
      const { session } = fixture();
      const send = vi.fn();
      await expect(
        session.financialRequest(
          "funding",
          account.address,
          1n,
          async () => {
            await Promise.resolve();
            throw new Error(message);
          },
          send,
        ),
      ).rejects.toThrow(message);
      expect(send).not.toHaveBeenCalled();
      expect(session.financial[0]?.state).toBe("rejected");
    },
  );
  it("does not fund after an uncertain registry request", async () => {
    const { session } = fixture();
    const fund = vi.fn();
    await expect(
      session.financialRequest(
        "registry",
        operator,
        0n,
        async () => {
          await Promise.resolve();
        },
        async () => {
          await Promise.resolve();
          throw new Error("timeout");
        },
      ),
    ).rejects.toThrow();
    await expect(
      session.financialRequest(
        "funding",
        account.address,
        1n,
        async () => {
          await Promise.resolve();
        },
        fund,
      ),
    ).rejects.toThrow("Earlier");
    expect(fund).not.toHaveBeenCalled();
  });
  it("accepts exact confirmed funding, not a different destination/value", async () => {
    const { session, transactions, include } = fixture();
    await session.financialRequest(
      "funding",
      account.address,
      99n,
      async () => {
        await Promise.resolve();
      },
      async () => await Promise.resolve(h(3)),
    );
    include(h(3));
    transactions.set(h(3), {
      hash: h(3),
      from: operator,
      to: operator,
      nonce: "0x0",
      value: "0x63",
    });
    await expect(session.confirmFinancial("funding")).rejects.toThrow(
      "reviewed action",
    );
    transactions.get(h(3))!.to = account.address;
    await session.confirmFinancial("funding");
    expect(session.financial[0]?.state).toBe("confirmed");
  });
  it("reads a wallet refusal that viem wrapped, and nothing else, as a rejection", () => {
    const wallet = Object.assign(new Error("User rejected the request."), {
      code: 4001,
    });
    // viem: TransactionExecutionError -> UserRejectedRequestError -> wallet.
    const wrapped = new Error("Transaction failed", {
      cause: new Error("User rejected the request.", { cause: wallet }),
    });
    expect(hasUserRejectionCode(wrapped)).toBe(true);
    expect(
      hasUserRejectionCode({ data: { originalError: { code: 4001 } } }),
    ).toBe(true);
    expect(hasUserRejectionCode(new Error("User rejected the request."))).toBe(
      false,
    );
    expect(
      hasUserRejectionCode(new Error("timeout", { cause: { code: -32603 } })),
    ).toBe(false);
  });
  it("polls again after a throttled receipt read instead of holding the session", async () => {
    const { session, rpc, transactions, include } = fixture();
    await session.financialRequest(
      "funding",
      account.address,
      99n,
      async () => {
        await Promise.resolve();
      },
      async () => await Promise.resolve(h(3)),
    );
    include(h(3));
    transactions.set(h(3), {
      hash: h(3),
      from: operator,
      to: account.address,
      nonce: "0x0",
      value: "0x63",
    });
    const busy = new Error("The network RPC free quota is busy.");
    busy.name = "TransientRpcError";
    vi.mocked(rpc.receipt).mockRejectedValueOnce(busy);
    await session.confirmFinancial("funding", 3, () => Promise.resolve());
    expect(session.financial[0]?.state).toBe("confirmed");
    // On the last attempt the throttled read is reported, not swallowed.
    vi.mocked(rpc.receipt).mockRejectedValueOnce(busy);
    await expect(
      session.confirmFinancial("funding", 1, () => Promise.resolve()),
    ).rejects.toThrow("busy");
  });
  it("recovers readiness by reads after confirmed funding followed by a balance-read failure", async () => {
    const { session, rpc, transactions, include } = fixture();
    const wallet = vi.fn(async () => await Promise.resolve(h(3)));
    const revalidate = async () => {
      await Promise.resolve();
    };
    await session.financialRequest(
      "funding",
      account.address,
      99n,
      revalidate,
      wallet,
    );
    include(h(3));
    transactions.set(h(3), {
      hash: h(3),
      from: operator,
      to: account.address,
      nonce: "0x0",
      value: "0x63",
    });
    vi.mocked(rpc.balance).mockRejectedValueOnce(
      new Error("balance read unavailable"),
    );
    await expect(session.reconcileFunding()).rejects.toThrow(
      "balance read unavailable",
    );
    expect(session.financial[0]?.state).toBe("confirmed");
    expect(session.held).toBe(true);
    await expect(
      session.financialRequest(
        "funding",
        account.address,
        99n,
        revalidate,
        wallet,
      ),
    ).rejects.toThrow("already retained");
    await session.reconcileFunding();
    expect(session.held).toBe(false);
    expect(wallet).toHaveBeenCalledTimes(1);
  });
});

describe("classic signature inventory and irreversible stop", () => {
  it("records every signature before uncertain send, with no raw payload in inventory", async () => {
    const { session, rpc, tx } = fixture();
    const raw = await session.sign("media", tx("media"));
    vi.mocked(rpc.sendRawTransaction).mockImplementationOnce(async () => {
      await Promise.resolve();
      expect(session.signatures[0]?.hash).toBe(keccak256(raw));
      throw new Error("timeout");
    });
    await expect(session.send(raw)).rejects.toThrow();
    expect(session.signatures[0]?.outcome).toBe("uncertain");
    expect(session.frozen).toBe(true);
    await expect(session.send(raw)).rejects.toThrow("already attempted");
    expect(Object.keys(session.signatures[0]!)).not.toContain("raw");
    expect(Object.keys(session.signatures[0]!)).not.toContain("data");
  });
  it("pre-signed seal/release do not freeze media; Stop does and cleanup runs once", async () => {
    const { session, tx } = fixture();
    await session.sign("release", tx("release"));
    await session.sign("seal", tx("seal"));
    expect(session.frozen).toBe(false);
    await session.sign("media", tx("media"));
    session.beginCleanup();
    await expect(session.sign("media", tx("media", 1), 1)).rejects.toThrow(
      "frozen",
    );
    expect(() => session.beginCleanup()).toThrow("already");
  });
  it("checks nonce, index, fees, gas and capacity before signing", async () => {
    const { session, tx } = fixture(1);
    await expect(
      session.sign("media", { ...tx("media"), nonce: 2 }),
    ).rejects.toThrow("outside");
    await expect(
      session.sign("media", { ...tx("media"), maxFeePerGas: 1n }),
    ).rejects.toThrow("outside");
    for (let i = 0; i < 5; i++) await session.sign("media", tx("media", i), i);
    await expect(session.sign("media", tx("media", 5), 5)).rejects.toThrow(
      "sequence",
    );
    expect(session.signatures).toHaveLength(5);
  });
  it("keeps all 25 media slots plus prepared cleanup and sweep capacity across failed/missing observer snapshots", async () => {
    const { session, tx, rpc } = fixture(5);
    for (let w = 0; w < 5; w++) await session.sign("seal", tx("seal", w), w);
    await session.sign("release", tx("release"));
    const observer = {
      txpoolContentFrom: vi.fn(async () => {
        await Promise.resolve();
        if (observer.txpoolContentFrom.mock.calls.length % 2)
          throw Error("read unavailable");
        return { pending: {}, queued: {} };
      }),
    };
    for (let i = 0; i < 25; i++) {
      const raw = await session.sign("media", tx("media", i), i);
      const hash = await session.send(raw);
      expect(
        await observeClassicMedia(observer, account.address, hash),
      ).not.toBe("observed");
    }
    expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(25);
    expect(observer.txpoolContentFrom).toHaveBeenCalledTimes(25);
    expect(session.signatures).toHaveLength(31);
    expect(session.capacity).toBe(32); // one reserved final sweep
    expect(session.frozen).toBe(false);
    expect(new Set(session.signatures.map((s) => s.hash)).size).toBe(31);
  });
  it("identifies a duplicate signing slot rather than falsely reporting inventory exhaustion", async () => {
    const { session, tx } = fixture();
    await session.sign("media", tx("media"));
    await expect(session.sign("media", tx("media"))).rejects.toThrow(
      "Signature already reserved for media:0",
    );
    expect(session.signatures.length).toBeLessThan(session.capacity);
  });
  it("refuses unregistered raw transactions", async () => {
    const { session, rpc } = fixture();
    await expect(session.send("0x1234")).rejects.toThrow("Unregistered");
    expect(rpc.sendRawTransaction).not.toHaveBeenCalled();
  });
});

describe("canonical winner and one dynamic sweep (controlled canonical doubles)", () => {
  it("allows a new head during return preparation when the snapshot remains canonical and funds are unchanged", async () => {
    const { session, close, rpc } = fixture();
    await close();
    const original = rpc.request;
    let heads = 0;
    rpc.request = vi.fn(async (method: string, params: unknown[] = []) => {
      if (
        method === "eth_getBlockByNumber" &&
        params?.[0] === "latest" &&
        ++heads > 1
      )
        return { number: "0x11", hash: h(17), baseFeePerGas: "0xfde80" };
      return original(method, params);
    }) as ClassicRpc["request"];
    await expect(session.sweep()).resolves.toMatch(/^0x/);
    expect(session.signatures.filter((s) => s.role === "sweep")).toHaveLength(
      1,
    );
  });
  it("reconciles media winners including reverted media without waiting for losing seals", async () => {
    const { session, close } = fixture();
    await close(true);
    await session.reconcile();
    expect(session.mediaIncluded.size).toBe(2);
    expect(session.held).toBe(false);
  });
  it("holds unknown winners rather than inventing seals", async () => {
    const { session, close, receipts } = fixture();
    await close();
    receipts.clear();
    await expect(session.reconcile()).rejects.toThrow("UNKNOWN WINNER");
  });
  it("invalidates a receipt on block hash change", async () => {
    const { session, close, state } = fixture();
    await close();
    state.blockHash = h(8);
    await expect(session.reconcile()).rejects.toThrow("reorg");
  });
  it("signs a single sweep from the reconciled lower balance; uncertainty cannot sign again", async () => {
    const { session, close, state, rpc } = fixture();
    await close();
    state.balance = 200_000_000_000_000n;
    vi.mocked(rpc.sendRawTransaction).mockRejectedValueOnce(
      new Error("sweep timeout"),
    );
    await expect(session.sweep()).rejects.toThrow("timeout");
    const sweep = session.signatures.find((s) => s.role === "sweep")!;
    expect(sweep.outcome).toBe("uncertain");
    expect(session.sweepSnapshot?.balance).toBe(state.balance);
    await expect(session.sweep()).rejects.toThrow("already attempted");
    expect(session.signatures.filter((s) => s.role === "sweep")).toHaveLength(
      1,
    );
  });
  it("does not erase media inclusion after a confirmed sweep; reconciles exact returned value and residual", async () => {
    const { session, close, state, include, transactions } = fixture();
    await close(true);
    state.balance = 200_000_000_000_000n;
    const original = state.balance;
    const hash = await session.sweep();
    expect(hash).not.toBeNull();
    const value = BigInt(transactions.get(hash!)!.value);
    expect(value).toBe(
      original -
        session.input.returnPlan.sweepGasLimit *
          session.input.plan.sealMaxFeePerGasWei,
    );
    include(hash!);
    state.nonce++;
    state.balance = original - value - 21_000n;
    await session.confirmSweep();
    expect(session.returned).toBe(value);
    expect(session.residual).toBe(state.balance);
    expect(session.mediaIncluded.size).toBe(2);
  });
  it("leaves a non-transferable residual without signing a useless sweep", async () => {
    const { session, close, state } = fixture();
    await close();
    state.balance = 1n;
    expect(await session.sweep()).toBeNull();
    expect(session.residual).toBe(1n);
    expect(session.signatures.some((s) => s.role === "sweep")).toBe(false);
  });
  it("invalidates an earlier return confirmation on reorg without losing its hash or media incident", async () => {
    const { session, close, state, include } = fixture();
    await close(true);
    const hash = await session.sweep();
    include(hash!);
    state.nonce++;
    await session.confirmSweep();
    expect(session.returned).not.toBeNull();
    state.blockHash = h(99);
    await expect(session.confirmSweep()).rejects.toThrow("reorg");
    expect(session.held).toBe(true);
    expect(session.returned).toBeNull();
    expect(session.residual).toBeNull();
    expect(session.mediaIncluded.size).toBe(2);
    expect(session.signatures.find((s) => s.role === "sweep")?.hash).toBe(hash);
    await expect(session.sweep()).rejects.toThrow("already attempted");
  });
  it("does not raise fees to overcome the approved cap", async () => {
    const { session, close, state } = fixture();
    await close();
    state.baseFee = session.input.plan.sealMaxFeePerGasWei + 1n;
    await expect(session.sweep()).rejects.toThrow("reviewed nonce/code/fees");
  });
  it("keeps code-bearing return simulation and gas bounds", async () => {
    const { session, close, state, rpc } = fixture();
    session.input.returnPlan.recipientCode = "0x6000";
    state.code = "0x6000";
    await close();
    vi.mocked(rpc.estimateGas).mockResolvedValue(200_000n);
    await expect(session.sweep()).rejects.toThrow("exceeds reviewed gas");
    expect(rpc.estimateGas).toHaveBeenCalledTimes(1);
  });
  it("retains the same RPC instances and does not switch on a lease error", async () => {
    const { session, rpc, tx } = fixture();
    const clients = session.input.clients;
    const raw = await session.sign("media", tx("media"));
    vi.mocked(rpc.sendRawTransaction).mockRejectedValueOnce(
      new Error("lease expired"),
    );
    await expect(session.send(raw)).rejects.toThrow("lease");
    expect(session.input.clients).toBe(clients);
    expect(clients.read).toBe(rpc);
    expect(clients.send).toBe(rpc);
  });
  it("reports missing receipt gas as unknown, never zero", () => {
    expect(
      classicReceiptFee({
        transactionHash: h(1),
        blockNumber: "0x1",
        status: "0x1",
      }),
    ).toBeNull();
  });
});

describe("Amoy return close (controlled doubles, fixture signatures)", () => {
  async function prepared(media = 3, chainId = 80002) {
    const f = fixture(2, chainId);
    const { session, tx, transactions, include, state } = f;
    // The console pre-signs every seal and the release before Start.
    const seals = [
      await session.sign("seal", tx("seal", 0), 0),
      await session.sign("seal", tx("seal", 1), 1),
    ];
    const release = await session.sign("release", tx("release"));
    await session.financialRequest(
      "funding",
      account.address,
      state.balance,
      async () => {
        await Promise.resolve();
      },
      async () => await Promise.resolve(h(3)),
    );
    include(h(3));
    transactions.set(h(3), {
      hash: h(3),
      from: operator,
      to: account.address,
      nonce: "0x0",
      value: `0x${state.balance.toString(16)}`,
    });
    await session.confirmFinancial("funding");
    for (let i = 0; i < media; i++)
      await session.send(await session.sign("media", tx("media", i), i));
    return { ...f, seals, release };
  }

  it("freezes media and never exposes seals, release, sweep or redistribution", async () => {
    const { session, rpc, tx, seals, release } = await prepared();
    const sent = vi.mocked(rpc.sendRawTransaction).mock.calls.length;
    session.beginReturnClose();
    expect(session.returnClose).toBe(true);
    await expect(session.sign("media", tx("media", 3), 3)).rejects.toThrow(
      "frozen",
    );
    await expect(session.send(seals[0]!)).rejects.toThrow("Return close owns");
    await expect(session.send(release)).rejects.toThrow("Return close owns");
    await expect(session.sweep()).rejects.toThrow("unavailable");
    await expect(session.reconcile()).rejects.toThrow("Held return owns");
    await expect(
      session.redistributeAcceptedSeals(seals, performance.now() + 10_000),
    ).rejects.toThrow("unavailable");
    expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(sent);
    expect(() => session.beginReturnClose()).toThrow("already");
  });

  it("signs one bounded return at nonce g; confirmation proves no signed candidate can pay", async () => {
    const { session, rpc, transactions, receipts, state, plan } =
      await prepared();
    session.beginReturnClose();
    expect(session.canReviewHeldRecovery).toBe(true);
    const review = await session.reviewHeldRecovery();
    const fee = plan.sealMaxFeePerGasWei,
      tip = plan.sealPriorityFeePerGasWei;
    expect(review.value).toBe(state.balance - 21_000n * fee);
    expect(review.maximumResidual).toBe(21_000n * (fee - tip));
    expect(review.maximumResidual).toBeLessThan(review.minimumCandidateCost);
    const hash = await session.recoverHeldFunds(review);
    const raw = vi.mocked(rpc.sendRawTransaction).mock.lastCall![0];
    const signed = parseTransaction(raw);
    expect(signed.nonce).toBe(0);
    expect(signed.to).toBe(operator);
    expect(signed.value).toBe(review.value);
    expect(signed.gas).toBe(21_000n);
    // No second return, no other send after the claim.
    await expect(session.recoverHeldFunds(review)).rejects.toThrow();
    expect(await session.confirmHeldRecovery()).toBe(false);
    // Worst-case residual: the block charged only the tip.
    Object.assign(transactions.get(hash)!, {
      input: "0x",
      type: "0x2",
      gas: "0x5208",
      maxFeePerGas: `0x${fee.toString(16)}`,
      maxPriorityFeePerGas: `0x${tip.toString(16)}`,
      accessList: [],
    });
    receipts.set(hash, {
      transactionHash: hash,
      blockNumber: "0x10",
      blockHash,
      status: "0x1",
      gasUsed: "0x5208",
      effectiveGasPrice: `0x${tip.toString(16)}`,
    });
    state.nonce = 1n;
    state.balance = review.maximumResidual;
    expect(await session.confirmHeldRecovery()).toBe(true);
    expect(session.returned).toBe(review.value);
    expect(session.residual).toBe(review.maximumResidual);
    expect(session.held).toBe(false);
  });

  it("writes the return down before sending it, and sends it even if it cannot", async () => {
    for (const result of ["written", "refused"]) {
      const { session, rpc } = await prepared();
      const sent = vi.mocked(rpc.sendRawTransaction).mock.calls.length;
      const written: Hex[] = [];
      session.input.onReturnSigned = async (hash) => {
        await Promise.resolve();
        expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(sent);
        written.push(hash);
        if (result === "refused") throw Error("disk full");
      };
      session.beginReturnClose();
      const hash = await session.recoverHeldFunds(
        await session.reviewHeldRecovery(),
      );
      expect(written).toEqual([hash]);
      expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(sent + 1);
    }
  });

  it("a store that never answers does not hold the return back", async () => {
    const { session, rpc } = await prepared();
    const sent = vi.mocked(rpc.sendRawTransaction).mock.calls.length;
    session.input.onReturnSigned = () => new Promise(() => undefined);
    session.beginReturnClose();
    const review = await session.reviewHeldRecovery();
    vi.useFakeTimers();
    try {
      const returning = session.recoverHeldFunds(review);
      await vi.advanceTimersByTimeAsync(3_000);
      await returning;
    } finally {
      vi.useRealTimers();
    }
    expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(sent + 1);
  });

  it("sends the identical return again only when the node never received it", async () => {
    const { session, rpc, transactions } = await prepared();
    session.beginReturnClose();
    const review = await session.reviewHeldRecovery();
    // The provider refuses the send (a 429 under load): nothing reached it.
    vi.mocked(rpc.sendRawTransaction).mockRejectedValueOnce(
      new Error(
        "Hoodi is busy. Checking transaction status without resending.",
      ),
    );
    await expect(session.recoverHeldFunds(review)).rejects.toThrow("busy");
    const firstRaw = vi.mocked(rpc.sendRawTransaction).mock.lastCall![0];
    const hash = keccak256(firstRaw);
    expect(transactions.has(hash)).toBe(false);
    expect(await session.confirmHeldRecovery()).toBe(false);
    // Unknown to the node: the same bytes go out again (same hash).
    expect(await session.rebroadcastHeldRecovery()).toBe(true);
    expect(vi.mocked(rpc.sendRawTransaction).mock.lastCall![0]).toBe(firstRaw);
    expect(transactions.has(hash)).toBe(true);
    // Known now: nothing more is sent.
    const sends = vi.mocked(rpc.sendRawTransaction).mock.calls.length;
    expect(await session.rebroadcastHeldRecovery()).toBe(false);
    expect(vi.mocked(rpc.sendRawTransaction).mock.calls.length).toBe(sends);
  });

  it("can close before the first packet, unlike a held Classic session", async () => {
    const early = await prepared(0);
    early.session.beginReturnClose();
    expect(early.session.canReviewHeldRecovery).toBe(true);
    await expect(early.session.reviewHeldRecovery()).resolves.toMatchObject({
      value: early.state.balance - 21_000n * early.plan.sealMaxFeePerGasWei,
    });
    const held = await prepared(0);
    held.session.beginCleanup();
    held.session.held = true;
    expect(held.session.canReviewHeldRecovery).toBe(false);
  });

  it("is refused on classic-close networks and after Classic cleanup started", async () => {
    const classicNetwork = await prepared(1, 1337);
    expect(() => classicNetwork.session.beginReturnClose()).toThrow(
      "return-close networks",
    );
    const classic = await prepared(1);
    classic.session.beginCleanup();
    expect(() => classic.session.beginReturnClose()).toThrow("already");
    expect(classic.session.returnClose).toBe(false);
  });

  it("changed conditions refuse to sign and release the claim for a fresh review", async () => {
    const { session, rpc, state } = await prepared();
    session.beginReturnClose();
    const review = await session.reviewHeldRecovery();
    const sent = vi.mocked(rpc.sendRawTransaction).mock.calls.length;
    state.balance += 1n;
    await expect(session.recoverHeldFunds(review)).rejects.toThrow(
      "conditions changed",
    );
    expect(session.heldRecoveryClaimed).toBe(false);
    expect(session.signatures.some((s) => s.role === "recovery")).toBe(false);
    expect(rpc.sendRawTransaction).toHaveBeenCalledTimes(sent);
    await expect(session.reviewHeldRecovery()).rejects.toThrow(
      "cannot support",
    );
  });

  it("refuses a review older than two minutes", async () => {
    const { session } = await prepared();
    session.beginReturnClose();
    const review = await session.reviewHeldRecovery();
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(review.reviewedAt + 120_001);
    try {
      await expect(session.recoverHeldFunds(review)).rejects.toThrow(
        "Review the held return again",
      );
      expect(session.heldRecoveryClaimed).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
});

describe("fund by transfer (controlled doubles, fixture signatures)", () => {
  async function prepared(chainId = 80002) {
    const f = fixture(2, chainId, "transfer");
    const { session, tx } = f;
    // As the console: seals and release are signed before the deposit.
    const seals = [
      await session.sign("seal", tx("seal", 0), 0),
      await session.sign("seal", tx("seal", 1), 1),
    ];
    const release = await session.sign("release", tx("release"));
    return { ...f, seals, release, required: f.returnPlan.requiredFundingWei };
  }
  const maxGas = (f: Awaited<ReturnType<typeof prepared>>) =>
    21_000n * f.plan.sealMaxFeePerGasWei;

  it("exists only on return-close networks", () => {
    expect(() => fixture(2, 1337, "transfer")).toThrow("return-close network");
    expect(fixture(2, 80002, "transfer").session.fundedByTransfer).toBe(true);
    expect(fixture(2, 80002).session.fundedByTransfer).toBe(false);
  });

  it("reconciles an exact deposit by balance, never a partial one", async () => {
    const f = await prepared();
    f.state.balance = f.required - 1n;
    await expect(
      f.session.reconcileTransferFunding(f.required),
    ).rejects.toThrow("Deposit not reconciled");
    expect(f.session.financial).toEqual([]);
    expect(f.session.transferFunding).toBeNull();
    f.state.balance = f.required;
    expect(await f.session.reconcileTransferFunding(f.required)).toBe(
      f.required,
    );
    expect(f.session.financial).toEqual([
      {
        id: "fixture:funding",
        role: "funding",
        to: account.address,
        value: f.required,
        state: "confirmed",
      },
    ]);
    await expect(
      f.session.reconcileTransferFunding(f.required),
    ).rejects.toThrow("already reconciled");
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("keeps an overpayment as the funded balance and records a found deposit hash", async () => {
    const f = await prepared();
    f.state.balance = f.required * 2n;
    expect(await f.session.reconcileTransferFunding(f.required, [h(9)])).toBe(
      f.required * 2n,
    );
    expect(f.session.transferFunding?.balance).toBe(f.required * 2n);
    expect(f.session.transferFunding?.deposits).toEqual([h(9)]);
    expect(f.session.financial[0]?.hash).toBe(h(9));
  });

  it("refuses a deposit once the gap nonce moved or the session has code", async () => {
    const moved = await prepared();
    moved.state.nonce = 1n;
    await expect(
      moved.session.reconcileTransferFunding(moved.required),
    ).rejects.toThrow("Deposit not reconciled");
    const coded = await prepared();
    coded.state.code = "0x60";
    await expect(
      coded.session.reconcileTransferFunding(coded.required),
    ).rejects.toThrow("Deposit not reconciled");
  });

  it("has no wallet requests: no registry, no wallet funding, no hash cancellation", async () => {
    const f = await prepared();
    const send = vi.fn(async () => await Promise.resolve(h(1)));
    await expect(
      f.session.financialRequest(
        "registry",
        operator,
        0n,
        async () => await Promise.resolve(),
        send,
      ),
    ).rejects.toThrow("no wallet requests");
    expect(send).not.toHaveBeenCalled();
    await expect(f.session.reconcileFunding()).rejects.toThrow(
      "reconciles its deposit",
    );
    await expect(f.session.reviewCancellation([h(1)])).rejects.toThrow(
      "by its balance",
    );
  });

  it("cancel before any deposit: nothing to sign or send", async () => {
    const f = await prepared();
    f.state.balance = 0n;
    await expect(f.session.reviewTransferCancellation()).rejects.toThrow(
      "need reconciliation",
    );
    expect(f.session.signatures.some((s) => s.role === "cancel")).toBe(false);
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("cancel after a partial deposit returns all of it at the gap nonce to the return address", async () => {
    const f = await prepared();
    f.state.balance = f.required / 2n;
    const review = await f.session.reviewTransferCancellation();
    expect(review.fundingHashes).toEqual([]);
    expect(review.value).toBe(f.state.balance - maxGas(f));
    const written: Hex[] = [];
    f.session.input.onReturnSigned = async (signed) => {
      await Promise.resolve();
      expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
      written.push(signed);
    };
    const hash = await f.session.cancelBeforeMedia(review);
    expect(written).toEqual([hash]);
    const raw = vi.mocked(f.rpc.sendRawTransaction).mock.lastCall![0];
    expect(parseTransaction(raw)).toMatchObject({
      nonce: 0,
      to: operator,
      value: review.value,
      gas: 21_000n,
      maxFeePerGas: f.plan.sealMaxFeePerGasWei,
      maxPriorityFeePerGas: f.plan.sealPriorityFeePerGasWei,
    });
    // One signature: no second cancellation, no Start, no deposit afterwards.
    await expect(f.session.cancelBeforeMedia(review)).rejects.toThrow();
    expect(() => f.session.claimCapture()).toThrow();
    await expect(
      f.session.reconcileTransferFunding(f.required),
    ).rejects.toThrow();
    expect(await f.session.confirmCancellation()).toBe(false);
    f.include(hash);
    f.state.nonce = 1n;
    f.state.balance = 21_000n * f.plan.sealPriorityFeePerGasWei;
    expect(await f.session.confirmCancellation()).toBe(true);
    expect(f.session.returned).toBe(review.value);
    expect(f.session.residual).toBe(f.state.balance);
  });

  it("cancel after the full deposit, before Start, returns the whole balance including any extra", async () => {
    const f = await prepared();
    f.state.balance = f.required + 12_345n;
    await f.session.reconcileTransferFunding(f.required);
    const review = await f.session.reviewTransferCancellation();
    expect(review.value).toBe(f.required + 12_345n - maxGas(f));
    // A top-up after the review refuses to sign...
    f.state.balance += 1n;
    await expect(f.session.cancelBeforeMedia(review)).rejects.toThrow(
      "Cancellation review changed",
    );
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
    expect(f.session.signatures.some((s) => s.role === "cancel")).toBe(false);
    // ...and, nothing signed, a fresh review returns the new balance. The
    // session stays frozen: it can no longer go live.
    expect(() => f.session.claimCapture()).toThrow();
    const again = await f.session.reviewTransferCancellation();
    expect(again.value).toBe(f.required + 12_346n - maxGas(f));
    await f.session.cancelBeforeMedia(again);
    expect(
      parseTransaction(vi.mocked(f.rpc.sendRawTransaction).mock.lastCall![0])
        .value,
    ).toBe(again.value);
    // A signed cancellation keeps its claim: no second review.
    await expect(f.session.reviewTransferCancellation()).rejects.toThrow(
      "already claimed",
    );
  });

  it("a wallet-funded session never cancels without its funding hashes", async () => {
    const f = fixture(2, 80002);
    await f.session.sign("release", f.tx("release"));
    f.session.cancellationReview = {
      balance: f.state.balance,
      value: f.state.balance - 21_000n * f.plan.sealMaxFeePerGasWei,
      maximumGasCost: 21_000n * f.plan.sealMaxFeePerGasWei,
      gas: 21_000n,
      block: "0x10",
      blockHash,
      reviewedAt: Date.now(),
      fundingHashes: [],
    };
    await expect(
      f.session.cancelBeforeMedia(f.session.cancellationReview),
    ).rejects.toThrow("Exact canonical operator funding required");
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("closes by return with the whole balance, a late top-up included", async () => {
    const f = await prepared();
    await f.session.reconcileTransferFunding(f.required);
    for (let i = 0; i < 3; i++)
      await f.session.send(await f.session.sign("media", f.tx("media", i), i));
    f.session.beginReturnClose();
    f.state.balance = f.required + 777n;
    const review = await f.session.reviewHeldRecovery();
    expect(review.fundingHash).toBeNull();
    expect(review.value).toBe(f.required + 777n - maxGas(f));
    expect(review.maximumResidual).toBeLessThan(review.minimumCandidateCost);
    await f.session.recoverHeldFunds(review);
    const raw = vi.mocked(f.rpc.sendRawTransaction).mock.lastCall![0];
    expect(parseTransaction(raw)).toMatchObject({
      nonce: 0,
      to: operator,
      value: review.value,
      gas: 21_000n,
    });
  });

  it("refuses a return when the balance fell below the reconciled deposit", async () => {
    const f = await prepared();
    await f.session.reconcileTransferFunding(f.required);
    f.session.beginReturnClose();
    f.state.balance = f.required - 1n;
    await expect(f.session.reviewHeldRecovery()).rejects.toThrow(
      "cannot support",
    );
  });

  it("a wallet-funded return review without its funding hash cannot sign", async () => {
    const f = fixture(2, 80002);
    await f.session.sign("seal", f.tx("seal", 0), 0);
    await f.session.sign("release", f.tx("release"));
    await f.session.financialRequest(
      "funding",
      account.address,
      f.state.balance,
      async () => await Promise.resolve(),
      async () => await Promise.resolve(h(3)),
    );
    f.include(h(3));
    f.transactions.set(h(3), {
      hash: h(3),
      from: operator,
      to: account.address,
      nonce: "0x0",
      value: `0x${f.state.balance.toString(16)}`,
    });
    await f.session.confirmFinancial("funding");
    f.session.beginReturnClose();
    const review = await f.session.reviewHeldRecovery();
    expect(review.fundingHash).toBe(h(3));
    (review as { fundingHash: Hex | null }).fundingHash = null;
    const sent = vi.mocked(f.rpc.sendRawTransaction).mock.calls.length;
    await expect(f.session.recoverHeldFunds(review)).rejects.toThrow(
      "Confirmed original funding required",
    );
    expect(f.rpc.sendRawTransaction).toHaveBeenCalledTimes(sent);
  });
});

describe("close by return only (the emergency file)", () => {
  async function returnOnly() {
    const f = fixture(2, 80002, "transfer");
    const session = new ClassicSession({
      ...f.session.input,
      closeByReturnOnly: true,
    });
    // Signed locally like the app (the return review counts them), never sent.
    const seals = [
      await session.sign("seal", f.tx("seal", 0), 0),
      await session.sign("seal", f.tx("seal", 1), 1),
    ];
    const release = await session.sign("release", f.tx("release"));
    return { ...f, session, seals, release };
  }

  it("needs fund by transfer", () => {
    const f = fixture(2, 80002);
    expect(
      () => new ClassicSession({ ...f.session.input, closeByReturnOnly: true }),
    ).toThrow("funded by transfer");
  });

  it("never sends a seal, the release or a sweep, and has no classic cleanup", async () => {
    const f = await returnOnly();
    expect(f.session.closesByReturnOnly).toBe(true);
    for (const raw of [...f.seals, f.release])
      await expect(f.session.send(raw)).rejects.toThrow("return only");
    expect(() => f.session.beginCleanup()).toThrow("return only");
    await expect(f.session.sweep()).rejects.toThrow();
    await expect(
      f.session.redistributeAcceptedSeals(f.seals, performance.now() + 60_000),
    ).rejects.toThrow("unavailable");
    expect(f.rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("streams media and closes by the bounded return at the gap", async () => {
    const f = await returnOnly();
    await f.session.reconcileTransferFunding(f.returnPlan.requiredFundingWei);
    f.session.claimCapture();
    for (let i = 0; i < 2; i++)
      await f.session.send(await f.session.sign("media", f.tx("media", i), i));
    f.session.beginReturnClose();
    // Still nothing but the return: the seals stay local.
    await expect(f.session.send(f.seals[0]!)).rejects.toThrow("return only");
    const review = await f.session.reviewHeldRecovery();
    const hash = await f.session.recoverHeldFunds(review);
    const sent = vi
      .mocked(f.rpc.sendRawTransaction)
      .mock.calls.map(([raw]) => raw);
    expect(sent).toHaveLength(3);
    expect(
      sent.filter((raw) => parseTransaction(raw).to === operator),
    ).toHaveLength(1);
    expect(parseTransaction(sent.at(-1)!)).toMatchObject({
      nonce: 0,
      to: operator,
    });
    expect(hash).toBe(keccak256(sent.at(-1)!));
  });

  it("cancels before media through the same single return", async () => {
    const f = await returnOnly();
    f.state.balance = f.returnPlan.requiredFundingWei / 3n;
    const review = await f.session.reviewTransferCancellation();
    await f.session.cancelBeforeMedia(review);
    const sent = vi.mocked(f.rpc.sendRawTransaction).mock.calls;
    expect(sent).toHaveLength(1);
    expect(parseTransaction(sent[0]![0])).toMatchObject({
      nonce: 0,
      to: operator,
      value: review.value,
    });
  });
});
