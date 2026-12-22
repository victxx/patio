import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mediaTransactionGas } from "@patio/ethereum";
import {
  DEPOSIT_WATCH_MS,
  RECOVERY_VERSION,
  signRecoveryReturn,
  type RecoverableSession,
} from "./session-recovery";
import {
  RETURN_SETTLED_BLOCKS,
  decideRecovery,
  returnSignedPatch,
  type ReturnReads,
} from "./session-return-evidence";

// Deterministic fixture key; controlled read doubles, no network.
const account = privateKeyToAccount(`0x${"42".repeat(32)}`);
const operator = "0x1111111111111111111111111111111111111111" as Address;
const other: Hex = `0x${"55".repeat(32)}`;
const returnHash: Hex = `0x${"33".repeat(32)}`;
const hex = (value: bigint | number): Hex => `0x${value.toString(16)}`;
const NOW = 1_000_000;
const DEPOSIT = 10n ** 17n;

const session: RecoverableSession = {
  version: RECOVERY_VERSION,
  id: "patio-classic-fixture",
  createdAtMs: NOW,
  chainId: 80002,
  operator,
  sessionAddress: account.address,
  g: "0",
  sealMaxFeePerGasWei: "60000000000",
  sealPriorityFeePerGasWei: "30000000000",
  firstMediaFeePerGasWei: "40000000000",
  mediaGas: mediaTransactionGas(16 * 1024).toString(),
  fundingAmountWei: DEPOSIT.toString(),
  betaContext: {},
  encryptedKey: { iv: "", data: "" },
  returnHash,
};

/** A chain with the return included at block 100, unless told otherwise. */
function chain(
  options: {
    receipt?: Record<string, unknown> | null;
    tx?: Record<string, unknown> | null;
    nonce?: bigint;
    pending?: bigint;
    balance?: bigint;
    latest?: bigint;
    /** The canonical hash of block 100. */
    included?: Hex;
    /** The latest block's hash when it is read again. */
    recheck?: Hex;
    chainId?: number;
    knows?: Hex;
  } = {},
): ReturnReads {
  const {
    nonce = 1n,
    pending = nonce,
    balance = 0n,
    latest = 101n,
    knows = returnHash,
  } = options;
  const block100: Hex = `0x${"aa".repeat(32)}`;
  const tip: Hex = `0x${"bb".repeat(32)}`;
  const receipt =
    options.receipt === null
      ? null
      : {
          transactionHash: knows,
          blockNumber: hex(100),
          blockHash: block100,
          status: "0x1",
          gasUsed: hex(21_000),
          ...options.receipt,
        };
  const tx =
    options.tx === null
      ? null
      : {
          hash: knows,
          from: account.address,
          to: operator,
          nonce: "0x0",
          value: hex(DEPOSIT / 2n),
          input: "0x",
          type: "0x2",
          ...options.tx,
        };
  const answer = <T>(value: T) => Promise.resolve(value);
  return {
    chainId: () => answer(options.chainId ?? 80002),
    balance: () => answer(balance),
    latestTransactionCount: () => answer(nonce),
    pendingTransactionCount: () => answer(pending),
    code: () => answer("0x"),
    baseFee: () => answer(1_000n),
    receipt: (hash: Hex) => answer(hash === knows ? receipt : null),
    transaction: (hash: Hex) => answer(hash === knows ? tx : null),
    request: (method: string, params: unknown[] = []) => {
      if (method === "eth_getTransactionCount") return answer(hex(nonce));
      if (method === "eth_getBalance") return answer(hex(balance));
      if (params[0] === "latest")
        return answer({ number: hex(latest), hash: tip });
      if (params[0] === hex(100))
        return answer({
          number: hex(100),
          hash: options.included ?? block100,
        });
      return answer({ number: hex(latest), hash: options.recheck ?? tip });
    },
  } as unknown as ReturnReads;
}
const decide = (
  reads: ReturnReads,
  record: RecoverableSession = session,
  now = NOW,
) => decideRecovery(record, reads, now);
const LATER = NOW + DEPOSIT_WATCH_MS + 1;

describe("the seven cases of the 16 Dec review", () => {
  it("1. a valid return is shown as returned", async () => {
    expect(await decide(chain())).toEqual({
      row: { kind: "returned" },
      forget: false,
      patch: { returnSeenAtMs: NOW },
    });
  });
  it("2. a failed receipt is never a return, and keeps the copy", async () => {
    const decision = await decide(
      chain({ receipt: { status: "0x0" }, balance: DEPOSIT }),
    );
    expect(decision.forget).toBe(false);
    expect(decision.row?.kind).toBe("needs-reconciliation");
    expect(JSON.stringify(decision.row)).toContain(
      "The broadcast ended, but its return failed",
    );
  });
  it("3. a receipt of another operation keeps the copy", async () => {
    const decision = await decide(
      chain({ receipt: { transactionHash: other }, balance: DEPOSIT }),
    );
    expect(decision).toMatchObject({
      forget: false,
      row: { kind: "needs-reconciliation" },
    });
  });
  it("4. unseen by one node: offered again, without losing its trace", async () => {
    const decision = await decide(
      chain({ receipt: null, tx: null, nonce: 0n, balance: DEPOSIT }),
    );
    expect(decision).toMatchObject({
      forget: false,
      row: { kind: "returnable" },
    });
    expect(decision.patch).toBeUndefined();
  });
  it("5. only the pending nonce moved, and the balance reads low: kept", async () => {
    expect(
      await decide(chain({ receipt: null, tx: null, nonce: 0n, pending: 1n })),
    ).toEqual({ row: null, forget: false });
  });
  it("6. still visible without a receipt: on its way", async () => {
    expect(
      await decide(
        chain({ receipt: null, nonce: 0n, pending: 1n, balance: DEPOSIT }),
      ),
    ).toEqual({ row: { kind: "returning" }, forget: false });
  });
  it("7. a receipt without the nonce: waits, and signs nothing again", async () => {
    expect(await decide(chain({ nonce: 0n, balance: DEPOSIT }))).toEqual({
      row: { kind: "returning" },
      forget: false,
    });
  });
});

describe("what proves a return", () => {
  it.each([
    ["another sender", { from: operator }],
    ["another recipient", { to: account.address }],
    ["another nonce", { nonce: "0x1" }],
    ["no value", { value: "0x0" }],
    ["data", { input: "0x01" }],
    ["another hash", { hash: other }],
  ])("not a transaction with %s", async (_name, tx) => {
    expect(await decide(chain({ tx }))).toMatchObject({
      forget: false,
      row: { kind: "needs-reconciliation" },
    });
  });
  it("not on another network", async () => {
    expect(await decide(chain({ chainId: 1 }))).toMatchObject({
      forget: false,
      row: { kind: "needs-reconciliation" },
    });
  });
  it.each([
    ["its block was replaced", { included: other }],
    ["the chain moved during the reads", { recheck: other }],
    ["the node is behind the receipt", { latest: 99n }],
    ["one view has no transaction", { tx: null }],
    ["the receipt has no block", { receipt: { blockHash: undefined } }],
    [
      "a failed receipt in a replaced block",
      {
        receipt: { status: "0x0" },
        included: other,
      },
    ],
  ])("not while %s", async (_name, options) => {
    expect(await decide(chain(options))).toEqual({
      row: { kind: "returning" },
      forget: false,
    });
  });
  it("a read that fails decides nothing", async () => {
    const reads = chain();
    reads.transaction = () => Promise.reject(Error("node down"));
    await expect(decide(reads)).rejects.toThrow("node down");
  });
});

describe("when a copy goes", () => {
  const seen = { ...session, returnSeenAtMs: NOW };
  const deep = 100n + RETURN_SETTLED_BLOCKS;

  it("says returned once, and goes only when the block is deep", async () => {
    expect(await decide(chain(), seen)).toEqual({ row: null, forget: false });
    expect(await decide(chain({ latest: deep }), seen)).toEqual({
      row: null,
      forget: true,
    });
    expect(await decide(chain({ latest: deep }))).toMatchObject({
      row: { kind: "returned" },
      forget: true,
    });
  });
  it("a reorg after it was shown brings the session back", async () => {
    expect(
      await decide(
        chain({ receipt: null, tx: null, nonce: 0n, balance: DEPOSIT }),
        seen,
      ),
    ).toMatchObject({ forget: false, row: { kind: "returnable" } });
  });
  it("funds that arrived after the return keep it", async () => {
    expect(
      await decide(chain({ balance: DEPOSIT, latest: deep }), seen),
    ).toMatchObject({ forget: false, row: { kind: "needs-reconciliation" } });
  });
  it("empty without proof: silent, and put aside after the window, never forgotten", async () => {
    const { returnHash: _none, ...unrecorded } = session;
    for (const record of [session, unrecorded])
      for (const nonce of [0n, 1n]) {
        const empty = chain({ receipt: null, tx: null, nonce });
        // Its gap nonce is in a block: no deposit is waited for.
        const closed = nonce ? { closed: true } : {};
        expect(await decide(empty, record)).toEqual({
          row: null,
          forget: false,
          ...closed,
        });
        expect(await decide(empty, record, LATER)).toEqual({
          row: null,
          forget: false,
          ...closed,
          patch: { archivedAtMs: LATER },
        });
        expect(
          await decide(empty, { ...record, archivedAtMs: LATER }, LATER * 99),
        ).toEqual({ row: null, forget: false, ...closed });
      }
  });
  it("funds on a copy put aside bring it back", async () => {
    const decision = await decide(
      chain({ receipt: null, tx: null, nonce: 0n, balance: DEPOSIT }),
      { ...session, archivedAtMs: LATER },
      LATER * 2,
    );
    expect(decision).toMatchObject({
      forget: false,
      row: { kind: "returnable" },
    });
    expect({ archivedAtMs: LATER, ...decision.patch }.archivedAtMs).toBe(
      undefined,
    );
  });
  it("an old copy with funds is offered, however old it is", async () => {
    const { returnHash: _none, ...fresh } = session;
    expect(
      await decide(
        chain({ receipt: null, tx: null, nonce: 0n, balance: DEPOSIT }),
        fresh,
        LATER * 99,
      ),
    ).toMatchObject({ forget: false, row: { kind: "returnable" } });
  });
  it("a return signed after one was shown is news again", async () => {
    const again = {
      ...seen,
      archivedAtMs: LATER,
      ...returnSignedPatch(seen, other, LATER),
    };
    expect(await decide(chain({ knows: other }), again)).toMatchObject({
      row: { kind: "returned" },
    });
    expect(again.archivedAtMs).toBeUndefined();
  });
  it("the window starts again when a return is signed", async () => {
    const late = { ...session, ...returnSignedPatch(session, other, LATER) };
    const empty = chain({ receipt: null, tx: null, nonce: 0n });
    expect((await decide(empty, late, LATER + 1)).forget).toBe(false);
  });
  it("a late deposit still comes back (PR 178)", async () => {
    const { returnHash: _none, ...fresh } = session;
    const empty = chain({ receipt: null, tx: null, nonce: 0n });
    expect(await decide(empty, fresh)).toEqual({ row: null, forget: false });
    expect(
      await decide(
        chain({ receipt: null, tx: null, nonce: 0n, balance: DEPOSIT }),
        fresh,
        LATER - 2,
      ),
    ).toMatchObject({ row: { kind: "returnable" } });
  });
});

describe("a return is never paid twice", () => {
  it("signing again with the same balance gives the same bytes", async () => {
    const first = await signRecoveryReturn(session, account, DEPOSIT / 2n);
    const second = await signRecoveryReturn(session, account, DEPOSIT / 2n);
    expect(second).toEqual(first);
    const patch = returnSignedPatch(
      { ...session, returnHash: first.hash },
      second.hash,
      NOW,
    );
    expect(patch).toEqual({ returnHash: first.hash, returnSignedAtMs: NOW });
  });
  it("a different amount keeps the first trace, and either one proves it", async () => {
    const both = { ...session, ...returnSignedPatch(session, other, NOW) };
    expect(both).toMatchObject({
      returnHash: other,
      earlierReturnHashes: [returnHash],
    });
    for (const knows of [other, returnHash])
      expect(await decide(chain({ knows }), both)).toMatchObject({
        row: { kind: "returned" },
      });
  });
  it("in the pool but not found by hash: on its way, not offered", async () => {
    expect(
      await decide(
        chain({
          receipt: null,
          tx: null,
          nonce: 0n,
          pending: 1n,
          balance: DEPOSIT,
        }),
      ),
    ).toEqual({ row: { kind: "returning" }, forget: false });
  });
});

describe("independent return checks", () => {
  it("does not mistake the wrong receipt with low residual for success", async () => {
    const wrong = await decide(
      chain({ receipt: { transactionHash: other }, latest: 112n }),
    );
    expect(wrong).toMatchObject({
      forget: false,
      row: { kind: "needs-reconciliation" },
    });
  });
  it("keeps all depths 0 through 11 and only settles from 12", async () => {
    for (let d = 0; d <= 12; d++) {
      const reads = chain({ latest: 100n + BigInt(d) });
      if (!d) {
        const original = reads.request;
        reads.request = async <T>(method: string, args: unknown[] = []) =>
          method === "eth_getBlockByNumber"
            ? ({ number: hex(100), hash: "0x" + "aa".repeat(32) } as T)
            : original<T>(method, args);
      }
      expect(await decide(reads)).toMatchObject({
        row: { kind: "returned" },
        forget: d === 12,
      });
    }
  });
  it("keeps a visible operation when pending is behind", async () => {
    expect(
      await decide(
        chain({ receipt: null, nonce: 0n, pending: 0n, balance: DEPOSIT }),
      ),
    ).toMatchObject({ row: { kind: "returning" }, forget: false });
  });
  it("does not trust a conflicting block, missing input or conflicting aliases", async () => {
    for (const tx of [
      { blockHash: other },
      { blockNumber: "0x7" },
      { input: undefined },
      { input: undefined, data: "0xff" },
      { data: "0xff" },
    ]) {
      expect(await decide(chain({ tx, latest: 112n }))).toMatchObject({
        row: { kind: "needs-reconciliation" },
        forget: false,
      });
    }
  });
  it("waits when there is no latest block", async () => {
    const r = chain();
    r.request = <T>() => Promise.resolve(null as T);
    expect(await decide(r)).toMatchObject({
      row: { kind: "returning" },
      forget: false,
    });
  });
  it("keeps a used gap with funds visible even if pending also moved", async () => {
    expect(
      await decide(
        chain({
          receipt: null,
          tx: null,
          nonce: 1n,
          pending: 1n,
          balance: DEPOSIT,
        }),
      ),
    ).toMatchObject({ row: { kind: "needs-reconciliation" }, forget: false });
  });
  it("does not convert wrong network to pending when the gap is free", async () => {
    expect(
      await decide(
        chain({ receipt: null, tx: null, nonce: 0n, pending: 0n, chainId: 1 }),
      ),
    ).toMatchObject({ row: { kind: "needs-reconciliation" }, forget: false });
  });
  it("never calls it returned while another answer denies it", async () => {
    // Two returns at one nonce: at most one can be included.
    const both = { ...session, earlierReturnHashes: [other] };
    const first = chain({ latest: 112n });
    const second = (receipt: Record<string, unknown>) =>
      chain({ knows: other, latest: 112n, receipt });
    for (const receipt of [
      {},
      { status: "0x0" },
      { transactionHash: returnHash },
    ]) {
      const also = second(receipt);
      const reads: ReturnReads = {
        ...first,
        receipt: (hash) => (hash === other ? also : first).receipt(hash),
        transaction: (hash) =>
          (hash === other ? also : first).transaction(hash),
      };
      const decision = await decide(reads, both);
      expect(decision.forget).toBe(false);
      expect(decision.row).toMatchObject({
        kind: "needs-reconciliation",
        reason: expect.stringContaining("do not match") as string,
      });
    }
  });
  it("waits while the transaction's own node has it outside a block", async () => {
    for (const tx of [{ blockHash: null }, { blockNumber: null }])
      expect(await decide(chain({ tx, latest: 112n }))).toEqual({
        row: { kind: "returning" },
        forget: false,
      });
  });
});
