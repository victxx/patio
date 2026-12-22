/** Recover: the deposit of a broadcast whose page closed goes back to its
 * return address, from this browser's saved copy or a recovery file. One
 * possible action, as in the app (session-recovery.ts): the bounded return
 * at the gap nonce, reviewed against the node first, checked by the shared
 * send policy before it leaves, and sent again only as the identical bytes. */
import { keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { patioNetworkByChainId } from "@patio/config";
import { checkClassicSend } from "../classic-send-policy";
import {
  reviewRecoverableSession,
  signRecoveryReturn,
  type RecoverableSession,
  type RecoveryStatus,
} from "../session-recovery";
import { submitKnownTransaction } from "../direct-transaction-submission";
import { assertEmergencyReturnAllowed, type PageOrigin } from "./gate";
import { NodeRpc } from "../node-rpc";
import { SecondOpinion, witnessUrls } from "../witness";

/** The page's second opinion for a record: kept across Recover clicks so a
 * witness that disagreed must agree before a later click signs. */
export function recoverySecondOpinion(record: RecoveryRecord, node: NodeRpc) {
  return new SecondOpinion(() =>
    witnessUrls(record.chainId, node.endpoint).map(
      (url) => new NodeRpc(url, { timeoutMs: 6_000 }),
    ),
  );
}
import type { RecoveryRecord } from "../recovery-file";

/** A saved copy: the full record (the key is passed separately). */
const asSession = (record: RecoveryRecord): RecoverableSession => ({
  ...record,
  encryptedKey: { iv: "", data: "" },
});

/** Read-only: what the node says about this session now. */
export async function reviewRecovery(
  record: RecoveryRecord,
  node: NodeRpc,
): Promise<RecoveryStatus> {
  return reviewRecoverableSession(asSession(record), {
    chainId: () => node.chainId(),
    balance: (address) => node.balance(address),
    latestTransactionCount: (address) => node.latestTransactionCount(address),
    pendingTransactionCount: (address) => node.pendingTransactionCount(address),
    code: (address) => node.code(address),
    baseFee: () => node.latestBaseFee(),
  });
}

export interface RecoveryOutcome {
  hash: Hex;
  value: bigint;
  raw: Hex;
}

/** Signs and sends the single return. `node` is the plain node; the send
 * goes through a copy of it that runs the shared policy first. */
export async function sendRecoveryReturn(input: {
  record: RecoveryRecord;
  privateKey: Hex;
  node: NodeRpc;
  build: boolean;
  origin: PageOrigin;
  /** Other nodes asked first (witness.ts), kept by the page per record. */
  opinion: SecondOpinion;
}): Promise<RecoveryOutcome> {
  const { record, node } = input;
  const profile = patioNetworkByChainId(record.chainId);
  if (!profile) throw Error("Unknown network.");
  let nodeChainId: number | null = null;
  try {
    nodeChainId = await node.chainId();
  } catch {
    nodeChainId = null;
  }
  assertEmergencyReturnAllowed({
    build: input.build,
    chainId: record.chainId,
    nodeUrl: node.endpoint,
    nodeChainId,
    origin: input.origin,
  });
  const status = await reviewRecovery(record, node);
  if (status.kind !== "returnable")
    throw Error(
      status.kind === "nothing-to-return"
        ? "Nothing to return: the session is empty."
        : status.reason,
    );
  // A second opinion before anything is signed: another node must see the
  // same balance at the gap nonce (or none answers).
  try {
    await input.opinion.check({
      address: record.sessionAddress,
      balance: status.balance,
      nonce: BigInt(record.g),
    });
  } catch (cause) {
    throw Error(
      `Not returned yet: ${cause instanceof Error ? cause.message : "no second opinion"}. Try again in a minute.`,
    );
  }
  const account = privateKeyToAccount(input.privateKey);
  const signed = await signRecoveryReturn(
    asSession(record),
    account,
    status.value,
  );
  const sender = node.withPolicy(async (raw) => {
    await checkClassicSend([raw], record.betaContext, {
      profile,
      upstream: (method, params) => node.request(method, params),
      videoEnabled: false,
      closeByReturnOnly: true,
    });
  });
  const result = await submitKnownTransaction(sender, signed.raw);
  return { hash: result.hash, value: status.value, raw: signed.raw };
}

/** Whether the return is in a block, as signed: to the return address, at
 * the gap nonce, the reviewed value. Re-sends the identical bytes when the
 * node no longer knows them. */
export async function confirmRecoveryReturn(input: {
  record: RecoveryRecord;
  outcome: RecoveryOutcome;
  node: NodeRpc;
  resend: boolean;
}): Promise<{ returned: bigint; residual: bigint } | null> {
  const { record, outcome, node } = input;
  const receipt = await node.receipt(outcome.hash);
  if (!receipt) {
    if (input.resend && (await node.transaction(outcome.hash)) === null) {
      const profile = patioNetworkByChainId(record.chainId)!;
      const sender = node.withPolicy(async (raw) => {
        if (keccak256(raw) !== outcome.hash)
          throw Error("Not the same return.");
        await checkClassicSend([raw], record.betaContext, {
          profile,
          upstream: (method, params) => node.request(method, params),
          videoEnabled: false,
          closeByReturnOnly: true,
        });
      });
      await submitKnownTransaction(sender, outcome.raw).catch(() => undefined);
    }
    return null;
  }
  const tx = await node.transaction(outcome.hash);
  if (
    BigInt(receipt.status) !== 1n ||
    !tx ||
    tx.to?.toLowerCase() !== record.operator.toLowerCase() ||
    BigInt(tx.value) !== outcome.value ||
    BigInt(tx.nonce) !== BigInt(record.g)
  )
    throw Error("The return in the block is not the one signed here.");
  return {
    returned: outcome.value,
    residual: await node.balance(record.sessionAddress),
  };
}
