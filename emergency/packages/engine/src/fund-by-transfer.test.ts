import { describe, expect, it } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import {
  DEPOSIT_SCAN_LIMITS,
  depositAmountWei,
  depositProgress,
  depositUri,
  findDepositTransactions,
  parseReturnAddress,
  returnAccountProblem,
  shortReturnAddress,
} from "./fund-by-transfer";

// Fixture addresses only; reads below are controlled doubles, no network.
const checksummed = getAddress("0x52908400098527886e0f7030069857d2e4169ee7");
const session = "0x3333333333333333333333333333333333333333" as Address;
const sender = "0x4444444444444444444444444444444444444444" as Address;
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

describe("return address", () => {
  it("accepts a checksummed or all-lowercase address and returns its checksum form", () => {
    expect(parseReturnAddress(` ${checksummed} `)).toEqual({
      ok: true,
      address: checksummed,
    });
    expect(parseReturnAddress(checksummed.toLowerCase())).toEqual({
      ok: true,
      address: checksummed,
    });
  });
  it("refuses a checksum typo instead of correcting it", () => {
    // Flip the case of one letter: still hex, now a wrong checksum.
    const index = [...checksummed].findIndex(
      (c, i) => i > 1 && /[a-f]/i.test(c),
    );
    const c = checksummed[index]!;
    const typo =
      checksummed.slice(0, index) +
      (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) +
      checksummed.slice(index + 1);
    const result = parseReturnAddress(typo);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/checksum/);
  });
  it("refuses partial input, ENS names and the zero address", () => {
    for (const input of [
      "",
      "0x1234",
      "patio.eth",
      `${checksummed}00`,
      "0x0000000000000000000000000000000000000000",
    ])
      expect(parseReturnAddress(input).ok).toBe(false);
  });
  it("refuses contracts and smart accounts (EIP-7702 delegations)", () => {
    expect(returnAccountProblem("0x")).toBeNull();
    expect(returnAccountProblem("0x6080604052")).toMatch(/contract/);
    expect(returnAccountProblem(`0xef0100${"12".repeat(20)}` as Hex)).toMatch(
      /smart account/,
    );
  });
  it("shows the address shortened, checksummed", () => {
    expect(shortReturnAddress(checksummed.toLowerCase() as Address)).toBe(
      `${checksummed.slice(0, 6)}…${checksummed.slice(-4)}`,
    );
  });
});

describe("deposit request", () => {
  it("encodes an EIP-681 transfer: checksummed address, chain id, value in wei", () => {
    expect(
      depositUri({
        session: session.toLowerCase() as Address,
        chainId: 80002,
        valueWei: 612_346_000_000_000_000n,
      }),
    ).toBe(`ethereum:${getAddress(session)}@80002?value=612346000000000000`);
  });
  it("refuses an empty value, a bad chain or address", () => {
    expect(() =>
      depositUri({ session, chainId: 80002, valueWei: 0n }),
    ).toThrow();
    expect(() => depositUri({ session, chainId: 0, valueWei: 1n })).toThrow();
    expect(() =>
      depositUri({
        session: "0x12",
        chainId: 80002,
        valueWei: 1n,
      }),
    ).toThrow();
  });
  it("asks for the required funding rounded up to six decimals, never less", () => {
    expect(depositAmountWei(612_345_678_901_234_567n)).toBe(
      612_346_000_000_000_000n,
    );
    expect(depositAmountWei(500_000_000_000_000_000n)).toBe(
      500_000_000_000_000_000n,
    );
    expect(depositAmountWei(1n)).toBe(1_000_000_000_000n);
    expect(() => depositAmountWei(0n)).toThrow();
  });
});

describe("deposit detection", () => {
  const required = 600n;
  it("waits for nothing, reports a partial deposit and what is missing", () => {
    expect(depositProgress(0n, required)).toEqual({
      kind: "waiting",
      received: 0n,
    });
    expect(depositProgress(250n, required)).toEqual({
      kind: "partial",
      received: 250n,
      missing: 350n,
    });
  });
  it("is funded at exactly the amount, and above it (the extra comes back)", () => {
    expect(depositProgress(600n, required)).toEqual({
      kind: "funded",
      received: 600n,
      extra: 0n,
    });
    expect(depositProgress(900n, required)).toEqual({
      kind: "funded",
      received: 900n,
      extra: 300n,
    });
  });
});

/** A chain double: balance by block, block contents, transactions by hash.
 * Every call is counted. */
function chain(input: {
  depositBlock: bigint;
  amount: bigint;
  head: bigint;
  txsPerBlock?: number;
  depositFrom?: Address;
  failBalanceBelow?: bigint;
}) {
  const calls: { method: string; params: unknown[] }[] = [];
  const perBlock = input.txsPerBlock ?? 3;
  const hashFor = (block: bigint, i: number) =>
    h(Number(block) * 1_000 + i + 1);
  const read = {
    async request<T>(method: string, params: unknown[]): Promise<T> {
      await Promise.resolve();
      calls.push({ method, params });
      if (method === "eth_getBalance") {
        const block = BigInt(params[1] as string);
        if (
          input.failBalanceBelow !== undefined &&
          block < input.failBalanceBelow
        )
          throw new Error("No state available for block");
        return `0x${(block >= input.depositBlock ? input.amount : 0n).toString(16)}` as T;
      }
      if (method === "eth_getBlockByNumber") {
        const block = BigInt(params[0] as string);
        return {
          number: params[0],
          transactions: Array.from({ length: perBlock }, (_, i) =>
            hashFor(block, i),
          ),
        } as T;
      }
      if (method === "eth_getTransactionByHash") {
        const hash = params[0] as Hex;
        const n = BigInt(hash);
        const block = n / 1_000n;
        const index = Number(n % 1_000n) - 1;
        const paysSession =
          block === input.depositBlock && index === perBlock - 1;
        return {
          hash,
          from: paysSession ? (input.depositFrom ?? sender) : sender,
          to: paysSession ? session : sender,
          value: `0x${(paysSession ? input.amount : 5n).toString(16)}`,
          input: "0x",
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };
  return {
    read,
    calls,
    depositHash: hashFor(input.depositBlock, perBlock - 1),
  };
}

describe("funding hash discovery", () => {
  it("narrows to the deposit's block by historical balance, then finds its transaction", async () => {
    const c = chain({ depositBlock: 117n, amount: 600n, head: 140n });
    const found = await findDepositTransactions({
      read: c.read,
      session,
      after: 100n,
      before: 0n,
      upTo: 140n,
    });
    expect(found.deposits).toHaveLength(1);
    expect(found.deposits[0]).toMatchObject({
      hash: c.depositHash,
      from: sender,
      value: 600n,
      blockNumber: 117n,
    });
    // log2(40) reads, one block, its three transactions.
    expect(found.balanceReads).toBeLessThanOrEqual(6);
    expect(found.blocks).toBe(1);
    expect(found.lookups).toBe(3);
  });
  it("stays within its bounds: balance reads, blocks and transaction lookups", async () => {
    const c = chain({
      depositBlock: 5n,
      amount: 600n,
      head: 10_000n,
      txsPerBlock: 200,
    });
    const found = await findDepositTransactions({
      read: c.read,
      session,
      after: 0n,
      before: 0n,
      upTo: 10_000n,
    });
    const count = (method: string) =>
      c.calls.filter((call) => call.method === method).length;
    expect(count("eth_getBalance")).toBeLessThanOrEqual(
      DEPOSIT_SCAN_LIMITS.bisectReads,
    );
    expect(count("eth_getBlockByNumber")).toBeLessThanOrEqual(
      DEPOSIT_SCAN_LIMITS.blocks,
    );
    expect(count("eth_getTransactionByHash")).toBeLessThanOrEqual(
      DEPOSIT_SCAN_LIMITS.lookups,
    );
    // Too wide to narrow in seven reads, too full to read whole: not found,
    // and that is an answer, not an error.
    expect(found.deposits).toEqual([]);
  });
  it("finds nothing for an internal transfer (no transaction to the session)", async () => {
    const c = chain({ depositBlock: 7n, amount: 600n, head: 8n });
    const read = {
      request: async <T>(method: string, params: unknown[]): Promise<T> => {
        const value = await c.read.request<Record<string, unknown>>(
          method,
          params,
        );
        return (
          method === "eth_getTransactionByHash"
            ? { ...value, to: sender }
            : value
        ) as T;
      },
    };
    const found = await findDepositTransactions({
      read,
      session,
      after: 6n,
      before: 0n,
      upTo: 8n,
    });
    expect(found.deposits).toEqual([]);
  });
  it("never throws: failed historical reads fall back to a bounded scan of the newest blocks", async () => {
    const c = chain({
      depositBlock: 30n,
      amount: 600n,
      head: 31n,
      failBalanceBelow: 1_000n,
    });
    const found = await findDepositTransactions({
      read: c.read,
      session,
      after: 0n,
      before: 0n,
      upTo: 31n,
    });
    expect(found.balanceReads).toBe(1);
    expect(found.blocks).toBeLessThanOrEqual(DEPOSIT_SCAN_LIMITS.blocks);
    expect(found.deposits.map((d) => d.hash)).toEqual([c.depositHash]);
    const broken = {
      request: () => Promise.reject(new Error("node down")),
    };
    await expect(
      findDepositTransactions({
        read: broken,
        session,
        after: 0n,
        before: 0n,
        upTo: 3n,
      }),
    ).resolves.toMatchObject({ deposits: [] });
  });
  it("does nothing for an empty window", async () => {
    const c = chain({ depositBlock: 7n, amount: 600n, head: 8n });
    const found = await findDepositTransactions({
      read: c.read,
      session,
      after: 8n,
      before: 0n,
      upTo: 8n,
    });
    expect(found).toEqual({
      deposits: [],
      balanceReads: 0,
      blocks: 0,
      lookups: 0,
    });
    expect(c.calls).toEqual([]);
  });
  it("records a top-up's sender as found, the operator check is the caller's", async () => {
    const c = chain({
      depositBlock: 3n,
      amount: 600n,
      head: 3n,
      depositFrom: checksummed,
    });
    const found = await findDepositTransactions({
      read: c.read,
      session,
      after: 2n,
      before: 0n,
      upTo: 3n,
    });
    expect(found.deposits[0]?.from).toBe(checksummed);
    expect(found.deposits[0]?.transaction.hash).toBe(c.depositHash);
  });
});
