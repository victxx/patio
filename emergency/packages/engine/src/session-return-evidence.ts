import type { Hex } from "viem";
import type { BrowserEthereumRpc } from "./direct-hoodi";
import {
  DEPOSIT_WATCH_MS,
  keepWatchingForDeposit,
  reviewRecoverableSession,
  type RecoverableSession,
  type RecoveryReads,
  type RecoveryStatus,
} from "./session-recovery";

/** What the recovery panel does with a saved copy (16 Dec 2026). A receipt
 * and a used nonce are not enough to say "returned": a failed receipt, or one
 * that is not this return's, also looked like one, and the copy was deleted.
 *
 * Two rules:
 * 1. "Returned" needs the recorded operation itself, successful, in a block
 *    that is still canonical.
 * 2. Doubt keeps the copy. Neither a missing answer nor its age deletes it.
 *
 * A return cannot be paid twice: every one is signed at the gap nonce, so at
 * most one enters the chain. With the same balance it is even the same bytes. */

/** A shown return this deep is no longer expected to leave the chain. */
export const RETURN_SETTLED_BLOCKS = 12n;

export type ReturnReads = RecoveryReads &
  Pick<BrowserEthereumRpc, "receipt" | "transaction" | "request">;

export type ReturnEvidence =
  /** This return, successful and canonical. `balance` is what is left. */
  | { kind: "returned"; balance: bigint; settled: boolean }
  /** Included and failed: the nonce is used and nothing was paid back. */
  | { kind: "failed" }
  /** The answers describe some other operation. */
  | { kind: "contradictory" }
  /** Known to the network, or included but not settled between the reads. */
  | { kind: "waiting" }
  /** This node knows nothing about it now. Says nothing about other nodes. */
  | { kind: "unseen" };

const same = (a: string | null | undefined, b: string) =>
  a?.toLowerCase() === b.toLowerCase();

type Block = { hash: Hex; number: Hex };

export async function readReturnEvidence(
  session: RecoverableSession,
  hash: Hex,
  reads: ReturnReads,
): Promise<ReturnEvidence> {
  const receipt = await reads.receipt(hash);
  const tx = await reads.transaction(hash);
  if (!receipt) return { kind: tx ? "waiting" : "unseen" };
  if (!same(receipt.transactionHash, hash)) return { kind: "contradictory" };
  // One view has it and the other does not: wait for both.
  if (!tx || !receipt.blockHash) return { kind: "waiting" };
  if (tx.blockHash === null || tx.blockNumber === null)
    return { kind: "waiting" };
  if (
    // Both must name the same block, when the node says which.
    (tx.blockHash !== undefined && !same(tx.blockHash, receipt.blockHash)) ||
    (tx.blockNumber !== undefined &&
      BigInt(tx.blockNumber) !== BigInt(receipt.blockNumber)) ||
    !same(tx.hash, hash) ||
    !same(tx.from, session.sessionAddress) ||
    !same(tx.to, session.operator) ||
    BigInt(tx.nonce) !== BigInt(session.g) ||
    BigInt(tx.value) <= 0n ||
    // Nodes name the call data either way; an answer without it proves nothing.
    (tx.input ?? tx.data) !== "0x" ||
    (tx.data ?? "0x") !== "0x" ||
    (await reads.chainId()) !== session.chainId
  )
    return { kind: "contradictory" };
  const at = (number: Hex) =>
    reads.request<Block | null>("eth_getBlockByNumber", [number, false]);
  const latest = await at("latest" as Hex);
  if (!latest) return { kind: "waiting" };
  const [nonce, balance, included] = await Promise.all([
    reads.request<Hex>("eth_getTransactionCount", [
      session.sessionAddress,
      latest.number,
    ]),
    reads.request<Hex>("eth_getBalance", [
      session.sessionAddress,
      latest.number,
    ]),
    at(receipt.blockNumber),
  ]);
  // Read again after the others: a reorg in between invalidates them all.
  const recheck = await at(latest.number);
  const depth = BigInt(latest.number) - BigInt(receipt.blockNumber);
  if (
    !same(included?.hash, receipt.blockHash) ||
    !same(recheck?.hash, latest.hash) ||
    depth < 0n ||
    BigInt(nonce) <= BigInt(session.g)
  )
    return { kind: "waiting" };
  if (BigInt(receipt.status) !== 1n) return { kind: "failed" };
  return {
    kind: "returned",
    balance: BigInt(balance),
    settled: depth >= RETURN_SETTLED_BLOCKS,
  };
}

export type RecoveryRow =
  | Exclude<RecoveryStatus, { kind: "nothing-to-return" }>
  | { kind: "returning" }
  | { kind: "returned" };

export interface RecoveryDecision {
  /** Nothing to show when null. */
  row: RecoveryRow | null;
  /** The only way a copy is deleted. */
  forget: boolean;
  /** Empty, and its gap nonce is in a block: no deposit could be returned. */
  closed?: boolean;
  patch?: Partial<RecoverableSession>;
}

const keep = (row: RecoveryRow | null): RecoveryDecision => ({
  row,
  forget: false,
});
const look = (reason: string) => keep({ kind: "needs-reconciliation", reason });

export const recordedReturns = (session: RecoverableSession): Hex[] => [
  ...(session.returnHash ? [session.returnHash] : []),
  ...(session.earlierReturnHashes ?? []),
];

/** Records a return before it is sent. A different one signed later (a late
 * deposit changes the amount) never replaces the trace of the first: either
 * may be the one that gets included. */
export function returnSignedPatch(
  session: RecoverableSession,
  hash: Hex,
  now = Date.now(),
): Partial<RecoverableSession> {
  const earlier = recordedReturns(session).filter((known) => known !== hash);
  return {
    returnHash: hash,
    returnSignedAtMs: now,
    // A new return is news again, and is watched again.
    returnSeenAtMs: undefined,
    archivedAtMs: undefined,
    ...(earlier.length ? { earlierReturnHashes: earlier } : {}),
  };
}

/** Read-only: what to show for a saved copy, and whether it can go. */
export async function decideRecovery(
  session: RecoverableSession,
  reads: ReturnReads,
  now = Date.now(),
): Promise<RecoveryDecision> {
  const decision = await decide(session, reads, now);
  // Something to show again: it is back among the ones checked on every page.
  return session.archivedAtMs && decision.row
    ? { ...decision, patch: { ...decision.patch, archivedAtMs: undefined } }
    : decision;
}

async function decide(
  session: RecoverableSession,
  reads: ReturnReads,
  now: number,
): Promise<RecoveryDecision> {
  const found: ReturnEvidence[] = [];
  for (const hash of recordedReturns(session))
    found.push(await readReturnEvidence(session, hash, reads));
  const has = (kind: ReturnEvidence["kind"]) =>
    found.some((evidence) => evidence.kind === kind);

  const returned = found.find((evidence) => evidence.kind === "returned");
  // Every return uses the same nonce, so only one can ever be included. Two
  // that look included mean some answer is wrong, whichever one it is.
  const included = found.filter(
    ({ kind }) => kind === "returned" || kind === "failed",
  );
  if (has("contradictory") || included.length > 1)
    return look(
      "The network’s answers about this return do not match. This browser keeps its copy; check again later.",
    );
  if (returned) {
    // The same bound as the review: above it, something else is still there.
    if (returned.balance > 21_000n * BigInt(session.sealMaxFeePerGasWei))
      return look(
        "Returned, but the session wallet received funds afterwards. They cannot be returned from here; this browser keeps its copy.",
      );
    // Shown once. The copy goes when the block is deep enough, silently.
    return session.returnSeenAtMs
      ? { row: null, forget: returned.settled }
      : {
          row: { kind: "returned" },
          forget: returned.settled,
          patch: { returnSeenAtMs: now },
        };
  }
  if (has("failed"))
    return look(
      "The broadcast ended, but its return failed: the funds were not sent back. This browser keeps its copy.",
    );
  if (has("waiting")) return keep({ kind: "returning" });

  const status = await reviewRecoverableSession(session, reads);
  if (status.kind === "returnable") return keep(status);
  const gap = BigInt(session.g);
  const mined = await reads.latestTransactionCount(session.sessionAddress);
  if (status.kind === "nothing-to-return") {
    // Empty, without proof of how it emptied: silent, and kept, since a
    // deposit could still arrive. Never called "returned". After the window
    // it is only put aside.
    const since = Math.max(session.createdAtMs, session.returnSignedAtMs ?? 0);
    const watching =
      now - since < DEPOSIT_WATCH_MS ||
      keepWatchingForDeposit(session, status, now);
    return {
      row: null,
      forget: false,
      ...(mined > gap ? { closed: true } : {}),
      ...(watching || session.archivedAtMs
        ? {}
        : { patch: { archivedAtMs: now } }),
    };
  }
  // Only a return is ever signed at the gap. In the pool and not in a block
  // yet, it is on its way even if this node does not show it by hash.
  if (
    mined <= gap &&
    (await reads.pendingTransactionCount(session.sessionAddress)) > gap
  )
    return keep({ kind: "returning" });
  return keep(status);
}
