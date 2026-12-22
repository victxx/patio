import type { Address, Hex } from "viem";
import type {
  BrowserEthereumRpc,
  DirectSessionDescriptor,
} from "./direct-hoodi";
import { parseClassicReturnHint } from "./classic-return-hint";
import { patioNetworkByChainId } from "@patio/config";

/** Networks whose sessions end by the bounded return at nonce g. */
function closesByReturn(chainId: number): boolean {
  return (
    patioNetworkByChainId(chainId)?.transport.closure?.mode === "return-at-gap"
  );
}

/** Optional Amoy discovery over the existing protected route. Missing/evicted
 * hints leave end unconfirmed. No pool candidate or cached status can end it.
 * This is a return, not classic nonce retirement or a finality assertion. */
async function readAmoyReturn(
  rpc: Parameters<typeof readClassicEnd>[0],
  session: DirectSessionDescriptor,
): ReturnType<typeof readClassicEnd> {
  const pending = { ended: false, reason: "classic-return-pending-or-unknown" };
  // Archived/shared post-return links work even after cache expiry. The hash
  // is still untrusted and follows exactly the same canonical validation.
  const value = session.classicEnd?.returnHash
    ? {
        version: 1,
        chainId: session.chainId,
        sessionAddress: session.sessionAddress,
        streamId: session.streamId,
        transactionHash: session.classicEnd.returnHash,
      }
    : await rpc.request<unknown>("patio_getReturnHint", []);
  if (!value) return pending;
  const hint = parseClassicReturnHint(value, session);
  const receipt = await rpc.receipt(hint.transactionHash);
  if (!receipt) return pending;
  const tx = await rpc.transaction(hint.transactionHash);
  if (
    receipt.transactionHash.toLowerCase() !==
      hint.transactionHash.toLowerCase() ||
    !receipt.blockHash ||
    BigInt(receipt.status) !== 1n ||
    receipt.gasUsed === undefined ||
    BigInt(receipt.gasUsed) !== 21_000n ||
    !tx ||
    tx.hash.toLowerCase() !== hint.transactionHash.toLowerCase() ||
    tx.from.toLowerCase() !== session.sessionAddress.toLowerCase() ||
    tx.to?.toLowerCase() !== session.operator.toLowerCase() ||
    BigInt(tx.nonce) !== 0n ||
    BigInt(tx.value) <= 0n ||
    tx.input !== "0x" ||
    tx.type === undefined ||
    BigInt(tx.type) !== 2n ||
    tx.gas === undefined ||
    BigInt(tx.gas) !== 21_000n
  )
    throw new Error("Classic return evidence invalid; end unconfirmed");
  const block = await rpc.request<{ hash: Hex; number: Hex }>(
    "eth_getBlockByNumber",
    ["latest", false],
  );
  const [nonce, returnBlock, chain] = await Promise.all([
    rpc.request<Hex>("eth_getTransactionCount", [
      session.sessionAddress,
      block.number,
    ]),
    rpc.request<{ hash: Hex } | null>("eth_getBlockByNumber", [
      receipt.blockNumber,
      false,
    ]),
    rpc.request<Hex>("eth_chainId", []),
  ]);
  const anchor = await rpc.request<{ hash: Hex }>("eth_getBlockByNumber", [
    block.number,
    false,
  ]);
  if (
    BigInt(chain) !== BigInt(session.chainId) ||
    !closesByReturn(session.chainId) ||
    returnBlock?.hash !== receipt.blockHash ||
    anchor.hash !== block.hash ||
    BigInt(block.number) < BigInt(receipt.blockNumber)
  )
    throw new Error(
      "Classic return canonical evidence changed; end unconfirmed",
    );
  if (BigInt(nonce) !== 1n) return pending;
  return {
    ended: true,
    reason: "classic-funds-returned-not-seal-release-completion",
    nonce: "1",
    blockHash: block.hash,
    transactionHash: hint.transactionHash,
  };
}

/** Canonical consumption of the gap nonce, read at one block that is checked
 * again afterwards. */
async function readGapConsumed(
  rpc: Pick<BrowserEthereumRpc, "request">,
  session: DirectSessionDescriptor,
): ReturnType<typeof readClassicEnd> {
  const block = await rpc.request<{ hash: Hex; number: Hex }>(
    "eth_getBlockByNumber",
    ["latest", false],
  );
  const nonce = BigInt(
    await rpc.request<Hex>("eth_getTransactionCount", [
      session.sessionAddress,
      block.number,
    ]),
  );
  const recheck = await rpc.request<{ hash: Hex }>("eth_getBlockByNumber", [
    block.number,
    false,
  ]);
  if (recheck.hash !== block.hash)
    throw new Error("Classic canonical end changed; possible reorg");
  return {
    ended: nonce > BigInt(session.nonceStart),
    reason: "legacy-gap-consumed-terminal-bound-unknown",
    nonce: nonce.toString(),
    blockHash: block.hash,
  };
}

/** Driven by the existing media poll, with no timer of its own. Slow canonical
 * reads must not hold the txpool poll hostage and miss video replacements. */
export function createClassicEndProbe(
  rpc: Parameters<typeof readClassicEnd>[0],
  session: DirectSessionDescriptor,
  now = Date.now,
) {
  let evidence: Awaited<ReturnType<typeof readClassicEnd>> | undefined;
  let pending = false;
  let disposed = false;
  let nextCheck = 0;
  return {
    poll() {
      if (!disposed && !pending && !evidence?.ended && now() >= nextCheck) {
        pending = true;
        // Every 6 s: one packet's length; the end shows within a packet.
        nextCheck = now() + 6_000;
        void readClassicEnd(rpc, session)
          .then((result) => {
            if (!disposed) evidence = result;
          })
          .catch(() => {
            // No evidence of end. Existing pool reads still surface connection
            // failures; this read is retried on a later bounded poll, never a send.
            if (!disposed) evidence = undefined;
          })
          .finally(() => {
            pending = false;
          });
      }
      return evidence;
    },
    dispose() {
      disposed = true;
    },
  };
}

/** Uses the existing poll, never a pending release. Registry v1 links have no
 * terminal bound: canonical consumption of the gap ends their live reception,
 * but makes no claim about all media winners, return or finality. */
export async function readClassicEnd(
  rpc: Pick<BrowserEthereumRpc, "receipt" | "transaction" | "request">,
  session: DirectSessionDescriptor,
): Promise<{
  ended: boolean;
  reason: string;
  nonce?: string;
  blockHash?: Hex;
  transactionHash?: Hex;
}> {
  if (session.transportMode !== "classic-v2" || !session.classicEnd) {
    return readGapConsumed(rpc, session);
  }
  const { releaseHash, mediaNonceEnd } = session.classicEnd;
  const receipt = await rpc.receipt(releaseHash);
  if (!receipt) {
    if (closesByReturn(session.chainId) && session.nonceStart === "0") {
      const returned = await readAmoyReturn(rpc, session);
      // The hint is kept for an hour at most and can be lost. The used gap
      // nonce is on chain for good: it ends reception without claiming that
      // the funds were returned.
      return returned.ended ? returned : readGapConsumed(rpc, session);
    }
    return { ended: false, reason: "classic-release-pending-or-unknown" };
  }
  if (
    receipt.transactionHash.toLowerCase() !== releaseHash.toLowerCase() ||
    !receipt.blockHash ||
    BigInt(receipt.status) !== 1n
  )
    throw new Error("Classic release evidence invalid; end unconfirmed");
  const tx = await rpc.transaction(releaseHash);
  const same = (address: Address | null | undefined) =>
    address?.toLowerCase() === session.sessionAddress.toLowerCase();
  if (
    !tx ||
    tx.hash.toLowerCase() !== releaseHash.toLowerCase() ||
    !same(tx.from) ||
    !same(tx.to) ||
    BigInt(tx.nonce) !== BigInt(session.nonceStart) ||
    BigInt(tx.value) !== 0n ||
    tx.input !== "0x" ||
    (tx.type !== undefined && BigInt(tx.type) !== 2n)
  )
    throw new Error("Classic release transaction mismatch");
  const block = await rpc.request<{ hash: Hex; number: Hex }>(
    "eth_getBlockByNumber",
    ["latest", false],
  );
  const nonce = BigInt(
    await rpc.request<Hex>("eth_getTransactionCount", [
      session.sessionAddress,
      block.number,
    ]),
  );
  const releaseBlock = await rpc.request<{ hash: Hex } | null>(
    "eth_getBlockByNumber",
    [receipt.blockNumber, false],
  );
  const recheck = await rpc.request<{ hash: Hex }>("eth_getBlockByNumber", [
    block.number,
    false,
  ]);
  if (releaseBlock?.hash !== receipt.blockHash || recheck.hash !== block.hash)
    throw new Error("Classic canonical end changed; possible reorg");
  return {
    ended: nonce > BigInt(mediaNonceEnd),
    reason:
      nonce > BigInt(mediaNonceEnd)
        ? "classic-media-nonces-consumed-not-finalized"
        : "classic-nonces-unreconciled",
    nonce: nonce.toString(),
    blockHash: block.hash,
  };
}
