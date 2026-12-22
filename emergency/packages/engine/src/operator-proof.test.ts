import {
  keccak256,
  parseEther,
  parseTransaction,
  type Hex,
  type TransactionSerializable,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { operatorFundedSession } from "./operator-proof";

const operator = privateKeyToAccount(generatePrivateKey());
const session = privateKeyToAccount(generatePrivateKey()).address;
const hex = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;

/** A node's eth_getTransactionByHash answer for a signed transaction. */
async function asRpc(
  signer: typeof operator,
  tx: TransactionSerializable,
  typeTag: number,
) {
  const raw = await signer.signTransaction(tx);
  const parsed = parseTransaction(raw);
  return {
    hash: keccak256(raw),
    rpc: {
      hash: keccak256(raw),
      type: hex(typeTag),
      nonce: hex(parsed.nonce ?? 0),
      to: parsed.to,
      from: signer.address,
      value: hex(parsed.value ?? 0n),
      input: parsed.data ?? "0x",
      gas: hex(parsed.gas ?? 0n),
      ...(parsed.gasPrice !== undefined
        ? { gasPrice: hex(parsed.gasPrice) }
        : {}),
      ...(parsed.maxFeePerGas !== undefined
        ? {
            maxFeePerGas: hex(parsed.maxFeePerGas),
            maxPriorityFeePerGas: hex(parsed.maxPriorityFeePerGas ?? 0n),
          }
        : {}),
      ...(parsed.chainId !== undefined && typeTag !== 0
        ? { chainId: hex(parsed.chainId) }
        : {}),
      accessList: [],
      r: parsed.r,
      s: parsed.s,
      v: hex(parsed.v ?? BigInt(parsed.yParity ?? 0)),
      ...(typeTag !== 0 ? { yParity: hex(parsed.yParity ?? 0) } : {}),
      blockNumber: "0x10",
    } as Record<string, unknown>,
  };
}
const funding = (chainId = 80_002): TransactionSerializable => ({
  type: "eip1559",
  chainId,
  nonce: 7,
  to: session,
  value: parseEther("0.1"),
  gas: 21_000n,
  maxFeePerGas: 60_000_000_000n,
  maxPriorityFeePerGas: 30_000_000_000n,
});
const check = (
  transaction: unknown,
  fundingHash: Hex,
  who = operator.address,
) =>
  operatorFundedSession({
    transaction,
    fundingHash,
    chainId: 80_002,
    operator: who,
    session,
  });

describe("operator proof: the funding transaction", () => {
  it("accepts the operator's own transfer to the session (EIP-1559 and legacy)", async () => {
    const modern = await asRpc(operator, funding(), 2);
    expect(await check(modern.rpc, modern.hash)).toBe(true);
    const legacy = await asRpc(
      operator,
      {
        type: "legacy",
        chainId: 80_002,
        nonce: 1,
        to: session,
        value: 5n,
        gas: 21_000n,
        gasPrice: 30_000_000_000n,
      },
      0,
    );
    expect(await check(legacy.rpc, legacy.hash)).toBe(true);
  });
  it("rejects another signer, even when the node claims the operator sent it", async () => {
    const attacker = privateKeyToAccount(generatePrivateKey());
    const forged = await asRpc(attacker, funding(), 2);
    expect(
      await check({ ...forged.rpc, from: operator.address }, forged.hash),
    ).toBe(false);
  });
  it("rejects a transfer to someone else, another chain, zero value or a swapped hash", async () => {
    const real = await asRpc(operator, funding(), 2);
    const elsewhere = await asRpc(
      operator,
      { ...funding(), to: operator.address },
      2,
    );
    expect(await check(elsewhere.rpc, elsewhere.hash)).toBe(false);
    const otherChain = await asRpc(operator, funding(137), 2);
    expect(await check(otherChain.rpc, otherChain.hash)).toBe(false);
    const empty = await asRpc(operator, { ...funding(), value: 0n }, 2);
    expect(await check(empty.rpc, empty.hash)).toBe(false);
    expect(await check(real.rpc, elsewhere.hash)).toBe(false);
    expect(await check({ ...real.rpc, value: hex(1n) }, real.hash)).toBe(false);
    expect(await check(null, real.hash)).toBe(false);
  });
});
