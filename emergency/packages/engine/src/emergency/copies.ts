/** When the emergency file drops the copy of a broadcast it keeps in this
 * browser (18 Dec 2026).
 *
 * It used to drop it at the first block that held the return. That block can
 * still be replaced, and then the funds are back in the session with no copy
 * here to return them (only the recovery file, if it was saved). Now the copy
 * goes by the app's rule (session-return-evidence.ts): the recorded return
 * itself, successful, in a block RETURN_SETTLED_BLOCKS deep. Doubt keeps it.
 *
 * Read-only: nothing here signs or sends. */
import type { Hex } from "viem";
import type { NodeRpc } from "../node-rpc";
import type { RecoverableSession } from "../session-recovery";
import {
  decideRecovery,
  RETURN_SETTLED_BLOCKS,
  type ReturnReads,
} from "../session-return-evidence";
import type { RecoveryStore } from "../storage";

/** The shared rules' reads, from the node the person chose. */
export function returnReads(node: NodeRpc): ReturnReads {
  return {
    chainId: () => node.chainId(),
    balance: (address) => node.balance(address),
    latestTransactionCount: (address) => node.latestTransactionCount(address),
    pendingTransactionCount: (address) => node.pendingTransactionCount(address),
    code: (address) => node.code(address),
    baseFee: () => node.latestBaseFee(),
    receipt: (hash) => node.receipt(hash),
    transaction: (hash) => node.transaction(hash),
    request: (method, params) => node.request(method, params),
  };
}

/** Whether this copy is no longer needed. True in two cases only:
 * 1. its recorded return is in a block deep enough (the app's rule);
 * 2. the session is empty and its gap nonce was already used
 *    RETURN_SETTLED_BLOCKS ago, with no return on record that this node
 *    knows by hash (returned from the recovery file, or by a page that
 *    closed before writing the hash down). Nothing else is ever signed at
 *    the gap, and it cannot be used twice.
 * A read that fails throws: the caller keeps the copy. */
export async function copySettled(
  session: RecoverableSession,
  node: NodeRpc,
): Promise<boolean> {
  const decision = await decideRecovery(session, returnReads(node));
  if (decision.forget) return true;
  if (!decision.closed) return false;
  const latest = await node.blockNumber();
  if (latest < RETURN_SETTLED_BLOCKS) return false;
  const before: Hex = `0x${(latest - RETURN_SETTLED_BLOCKS).toString(16)}`;
  const [usedThen, emptyNow] = await Promise.all([
    node.request<Hex>("eth_getTransactionCount", [
      session.sessionAddress,
      before,
    ]),
    // Read again after the block number: still empty at the end.
    node.balance(session.sessionAddress),
  ]);
  return (
    BigInt(usedThen) > BigInt(session.g) &&
    emptyNow <= 21_000n * BigInt(session.sealMaxFeePerGasWei)
  );
}

/** A return this page saw in a block: written on the copy, which stays. */
export async function markCopyReturned(
  store: RecoveryStore,
  id: string,
  hash: Hex | null,
  now = Date.now(),
): Promise<void> {
  await store.update(id, {
    ...(hash ? { returnHash: hash } : {}),
    returnSeenAtMs: now,
  });
}

/** Asks until the copy can go, then drops it; stops if the copy is gone or
 * the tries run out (it is then checked again by Recover). */
export async function forgetCopyWhenSettled(input: {
  store: RecoveryStore;
  id: string;
  node: NodeRpc;
  pollMs?: number;
  tries?: number;
  wait?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const { store, id, node } = input;
  const wait =
    input.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < (input.tries ?? 120); attempt++) {
    try {
      const session = (await store.list()).find((copy) => copy.id === id);
      if (!session) return true;
      if (await copySettled(session, node)) {
        await store.forget(id);
        return true;
      }
    } catch {
      /* Doubt keeps the copy: ask again. */
    }
    await wait(input.pollMs ?? 5_000);
  }
  return false;
}
