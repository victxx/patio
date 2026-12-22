/** Fund by transfer (12 Nov 2026): going live without a connected wallet.
 * The broadcast is signed by the session key in this tab, exactly as with a
 * wallet. Only the deposit changes: the person sends it from any wallet or
 * exchange to the session's address, and everything comes back to a return
 * address they gave, which is the descriptor's operator. Nothing in this
 * file signs or sends; it validates, formats and reads. */
import { getAddress, isAddress, type Address, type Hex } from "viem";

/** How often the deposit screen reads the session's balance. */
export const DEPOSIT_POLL_MS = 3_000;

export type ReturnAddressCheck =
  { ok: true; address: Address } | { ok: false; reason: string };

/** A pasted return address. A mixed-case address must carry a valid EIP-55
 * checksum (a typo is refused, never "corrected"); an all-lowercase or
 * all-uppercase one has no checksum to check and is accepted as written. */
export function parseReturnAddress(input: string): ReturnAddressCheck {
  const value = input.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(value))
    return {
      ok: false,
      reason: "Paste a full address: 0x and 40 letters or digits.",
    };
  const body = value.slice(2);
  const mixedCase = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixedCase && !isAddress(value, { strict: true }))
    return {
      ok: false,
      reason: "This address has a typo: its checksum does not match.",
    };
  const address = getAddress(value.toLowerCase());
  if (BigInt(address) === 0n)
    return { ok: false, reason: "That is the zero address. Paste your own." };
  return { ok: true, address };
}

/** The return must reach a plain account: a contract or a smart account
 * (EIP-7702 delegation) is refused here, like the server's review does. */
export function returnAccountProblem(code: Hex): string | null {
  return code === "0x"
    ? null
    : "This is a contract or smart account. Paste a plain wallet address.";
}

/** 0x1234…abcd, the checksummed form. */
export function shortReturnAddress(address: Address): string {
  const value = getAddress(address);
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** The amount asked for: the required funding rounded UP to six decimals,
 * so a wallet or exchange that allows few decimals never sends a few wei
 * short. The difference comes back with the rest. */
export function depositAmountWei(requiredWei: bigint): bigint {
  if (requiredWei <= 0n) throw Error("Nothing to deposit");
  const step = 10n ** 12n;
  return ((requiredWei + step - 1n) / step) * step;
}

/** EIP-681 payment request: a plain transfer of `valueWei` (in wei) to the
 * session on this chain. Wallets that scan it fill in address, network and
 * amount. */
export function depositUri(input: {
  session: Address;
  chainId: number;
  valueWei: bigint;
}): string {
  if (
    !isAddress(input.session, { strict: false }) ||
    !Number.isSafeInteger(input.chainId) ||
    input.chainId <= 0 ||
    input.valueWei <= 0n
  )
    throw Error("Invalid deposit request");
  return `ethereum:${getAddress(input.session)}@${input.chainId}?value=${input.valueWei.toString()}`;
}

export type DepositProgress =
  | { kind: "waiting"; received: 0n }
  | { kind: "partial"; received: bigint; missing: bigint }
  | { kind: "funded"; received: bigint; extra: bigint };

/** What the session's balance means against the required funding. */
export function depositProgress(
  balance: bigint,
  required: bigint,
): DepositProgress {
  if (balance <= 0n) return { kind: "waiting", received: 0n };
  if (balance < required)
    return { kind: "partial", received: balance, missing: required - balance };
  return { kind: "funded", received: balance, extra: balance - required };
}

export interface DepositReads {
  request<T>(method: string, params: unknown[]): Promise<T>;
}

export interface FoundDeposit {
  hash: Hex;
  from: Address;
  value: bigint;
  blockNumber: bigint;
  /** The node's eth_getTransactionByHash answer, for the operator proof. */
  transaction: Record<string, unknown>;
}

/** Bounds of one search, through Patio's route: historical balance reads to
 * find the block (a full node keeps about 128 blocks of state), then blocks
 * and transaction lookups. A search costs at most ~60 provider calls. */
export const DEPOSIT_SCAN_LIMITS = {
  bisectReads: 7,
  blocks: 3,
  lookups: 48,
  parallel: 6,
} as const;

const HASH = /^0x[0-9a-fA-F]{64}$/;
const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

/** Finds the transactions that raised the session's balance between two
 * observations: `before` at block `after`, more than that at block `upTo`.
 * Bounded (DEPOSIT_SCAN_LIMITS). A deposit paid by a contract (an exchange's
 * batch payout) has no transaction to the session and is not found, which is
 * fine: the broadcast goes on without the operator proof. Never throws. */
export async function findDepositTransactions(input: {
  read: DepositReads;
  session: Address;
  after: bigint;
  before: bigint;
  upTo: bigint;
  limits?: Partial<typeof DEPOSIT_SCAN_LIMITS>;
}): Promise<{
  deposits: FoundDeposit[];
  balanceReads: number;
  blocks: number;
  lookups: number;
}> {
  const limits = { ...DEPOSIT_SCAN_LIMITS, ...input.limits };
  const result = {
    deposits: [] as FoundDeposit[],
    balanceReads: 0,
    blocks: 0,
    lookups: 0,
  };
  let lo = input.after,
    hi = input.upTo;
  if (hi <= lo) return result;
  // Narrow to the first block whose balance exceeds `before`. A failed read
  // (a pruned or lagging node) stops narrowing; the scan below stays bounded.
  while (hi - lo > 1n && result.balanceReads < limits.bisectReads) {
    const mid = lo + (hi - lo) / 2n;
    result.balanceReads++;
    try {
      const balance = BigInt(
        await input.read.request<Hex>("eth_getBalance", [
          input.session,
          hex(mid),
        ]),
      );
      if (balance > input.before) hi = mid;
      else lo = mid;
    } catch {
      break;
    }
  }
  // The deposit is in (lo, hi]; with a narrowed window that is block hi.
  for (
    let block = hi;
    block > lo && result.blocks < limits.blocks;
    block -= 1n
  ) {
    result.blocks++;
    let hashes: Hex[];
    try {
      const body = await input.read.request<{ transactions?: unknown } | null>(
        "eth_getBlockByNumber",
        [hex(block), false],
      );
      hashes = (Array.isArray(body?.transactions) ? body.transactions : [])
        .filter((h): h is Hex => typeof h === "string" && HASH.test(h))
        .slice(0, limits.lookups);
    } catch {
      continue;
    }
    for (
      let at = 0;
      at < hashes.length && result.lookups < limits.lookups;
      at += limits.parallel
    ) {
      const batch = hashes.slice(
        at,
        at + Math.min(limits.parallel, limits.lookups - result.lookups),
      );
      result.lookups += batch.length;
      const transactions = await Promise.all(
        batch.map((hash) =>
          input.read
            .request<Record<string, unknown> | null>(
              "eth_getTransactionByHash",
              [hash],
            )
            .catch(() => null),
        ),
      );
      for (const tx of transactions) {
        if (
          !tx ||
          !same(tx.to, input.session) ||
          typeof tx.hash !== "string" ||
          !HASH.test(tx.hash) ||
          typeof tx.from !== "string" ||
          !isAddress(tx.from, { strict: false }) ||
          typeof tx.value !== "string"
        )
          continue;
        let value: bigint;
        try {
          value = BigInt(tx.value);
        } catch {
          continue;
        }
        if (value <= 0n) continue;
        result.deposits.push({
          hash: tx.hash as Hex,
          from: getAddress(tx.from),
          value,
          blockNumber: block,
          transaction: tx,
        });
      }
    }
    if (result.deposits.length) break;
  }
  return result;
}
