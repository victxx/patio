/** Proof that an operator stands behind a broadcast session (11 Nov 2026).
 * A share link's `sig` is signed by the session key alone, so a session can
 * name any operator. What only the operator can produce is the transaction
 * that funded the session: signed by the operator, paying the session. The
 * link carries its hash; the listener fetches it and checks the signature
 * here, so even a dishonest node cannot invent one. */
import {
  isAddress,
  keccak256,
  recoverTransactionAddress,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializable,
} from "viem";

const HASH = /^0x[0-9a-f]{64}$/i;
export const isFundingHash = (value: unknown): value is Hex =>
  typeof value === "string" && HASH.test(value);

const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

function quantity(value: unknown): bigint {
  if (
    typeof value !== "string" ||
    !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value) ||
    value.length > 66
  )
    throw Error("Invalid transaction quantity");
  return BigInt(value);
}

function scalar(value: unknown): Hex {
  if (typeof value !== "string" || !/^0x[0-9a-f]{1,64}$/i.test(value))
    throw Error("Invalid signature scalar");
  return `0x${value.slice(2).padStart(64, "0")}`;
}

/** Whether `transaction` (a node's eth_getTransactionByHash answer) is a
 * transfer signed by `operator` that pays `session` on this chain, with the
 * hash the link named. Mined or still pending: the signature is the proof.
 * Never throws. */
export async function operatorFundedSession(input: {
  transaction: unknown;
  fundingHash: Hex;
  chainId: number;
  operator: Address;
  session: Address;
}): Promise<boolean> {
  try {
    const t = input.transaction as Record<string, unknown> | null;
    if (!t || typeof t !== "object") return false;
    if (
      !same(t.hash, input.fundingHash) ||
      !isAddress(t.to as string) ||
      !same(t.to, input.session) ||
      quantity(t.value) <= 0n ||
      typeof t.input !== "string" ||
      !/^0x(?:[0-9a-f]{2})*$/i.test(t.input)
    )
      return false;
    const type = t.type === undefined ? 0n : quantity(t.type);
    const base = {
      nonce: Number(quantity(t.nonce)),
      to: t.to as Address,
      value: quantity(t.value),
      data: t.input as Hex,
      gas: quantity(t.gas),
    };
    const accessList = (
      Array.isArray(t.accessList) ? t.accessList : []
    ) as TransactionSerializable["accessList"];
    let unsigned: TransactionSerializable;
    let signature:
      { r: Hex; s: Hex; v: bigint } | { r: Hex; s: Hex; yParity: number };
    const r = scalar(t.r);
    const s = scalar(t.s);
    if (type === 0n) {
      const v = quantity(t.v);
      // EIP-155 only: an unprotected transfer could be replayed from
      // another chain and would prove nothing about this one.
      if (
        v !== 35n + 2n * BigInt(input.chainId) &&
        v !== 36n + 2n * BigInt(input.chainId)
      )
        return false;
      unsigned = {
        ...base,
        type: "legacy",
        chainId: input.chainId,
        gasPrice: quantity(t.gasPrice),
      };
      signature = { r, s, v };
    } else {
      if (quantity(t.chainId) !== BigInt(input.chainId)) return false;
      const yParity = Number(
        t.yParity === undefined ? quantity(t.v) : quantity(t.yParity),
      );
      if (yParity > 1) return false;
      signature = { r, s, yParity };
      if (type === 1n)
        unsigned = {
          ...base,
          type: "eip2930",
          chainId: input.chainId,
          gasPrice: quantity(t.gasPrice),
          accessList,
        };
      else if (type === 2n)
        unsigned = {
          ...base,
          type: "eip1559",
          chainId: input.chainId,
          maxFeePerGas: quantity(t.maxFeePerGas),
          maxPriorityFeePerGas: quantity(t.maxPriorityFeePerGas),
          accessList,
        };
      else return false;
    }
    const raw = serializeTransaction(unsigned, signature);
    return (
      same(keccak256(raw), input.fundingHash) &&
      same(
        await recoverTransactionAddress({ serializedTransaction: raw }),
        input.operator,
      )
    );
  } catch {
    return false;
  }
}
