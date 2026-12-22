import {
  keccak256,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { FeePlan } from "@patio/ethereum";
import { patioNetworkByChainId } from "@patio/config";
import type { BrowserEthereumRpc, RpcReceipt } from "./direct-hoodi";
import {
  KnownTransactionSubmissionError,
  submitKnownTransaction,
} from "./direct-transaction-submission";
import {
  createPatioReturnPlan,
  snapshotReturnRecipient,
  type PatioReturnPlan,
} from "./atomic-public-setup";

export type ClassicRole =
  "media" | "seal" | "release" | "sweep" | "cancel" | "recovery";
export type HeldRecoveryReview = {
  balance: bigint;
  value: bigint;
  maximumGasCost: bigint;
  maximumResidual: bigint;
  minimumCandidateCost: bigint;
  block: Hex;
  blockHash: Hex;
  reviewedAt: number;
  /** The operator's funding transaction; null when funded by transfer,
   * where the reconciled deposit balance is the funding evidence. */
  fundingHash: Hex | null;
};
export type CancellationReview = {
  balance: bigint;
  value: bigint;
  maximumGasCost: bigint;
  gas: bigint;
  block: Hex;
  blockHash: Hex;
  reviewedAt: number;
  fundingHashes: Hex[];
};
export type ClassicSignature = {
  role: ClassicRole;
  hash: Hex;
  nonce: bigint;
  index: number;
  window: number;
  gas: bigint;
  maxFee: bigint;
  tip: bigint;
  signedAt: number;
  outcome:
    | "signed"
    | "send-attempted"
    | "accepted"
    | "known"
    | "uncertain"
    | "rejected"
    | "included";
};
export type FinancialAttempt = {
  id: string;
  role: "registry" | "funding";
  to: Address;
  value: bigint;
  state: "requested" | "rejected" | "hash-received" | "uncertain" | "confirmed";
  hash?: Hex;
};
/** "wallet": the operator's wallet sends the funding (financialRequest).
 * "transfer": anyone sends it to the session's address (fund by transfer,
 * 12 Nov 2026); the evidence is the session's own reconciled balance. */
export type ClassicFundingMode = "wallet" | "transfer";
export type TransferFunding = {
  balance: bigint;
  block: Hex;
  blockHash: Hex;
  /** Found transactions that paid the session, if any; informational. */
  deposits: Hex[];
};
export type ClassicRpc = Pick<
  BrowserEthereumRpc,
  | "request"
  | "chainId"
  | "receipt"
  | "transaction"
  | "latestTransactionCount"
  | "balance"
  | "code"
  | "sendRawTransaction"
  | "estimateGas"
>;
type Block = { number: Hex; hash: Hex; baseFeePerGas: Hex };
const same = (a: string | null | undefined, b: string) =>
  a?.toLowerCase() === b.toLowerCase();
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Exact receipt identity + canonical block, not a balance or pending nonce heuristic.
 * No chain scan, no claim of finality. A later reconciliation can invalidate inclusion. */
/** An EIP-1193 4001 anywhere in the error's cause chain (viem wraps it). */
export function hasUserRejectionCode(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (typeof current !== "object") return false;
    const record = current as {
      code?: unknown;
      data?: { originalError?: { code?: unknown } };
      cause?: unknown;
    };
    if (record.code === 4001 || record.data?.originalError?.code === 4001)
      return true;
    current = record.cause;
  }
  return false;
}

export async function classicCanonicalReceipt(
  rpc: ClassicRpc,
  hash: Hex,
  from: Address,
  nonce?: bigint,
): Promise<RpcReceipt | null> {
  const receipt = await rpc.receipt(hash);
  if (!receipt) return null;
  if (!same(receipt.transactionHash, hash) || !receipt.blockHash)
    throw new Error("Canonical receipt identity unavailable");
  const [block, tx] = await Promise.all([
    rpc.request<Block | null>("eth_getBlockByNumber", [
      receipt.blockNumber,
      false,
    ]),
    rpc.transaction(hash),
  ]);
  if (!block || !same(block.hash, receipt.blockHash))
    throw new Error(
      "Canonical evidence changed (possible reorg); keep session open",
    );
  if (
    !tx ||
    !same(tx.hash, hash) ||
    !same(tx.from, from) ||
    (nonce !== undefined && BigInt(tx.nonce) !== nonce)
  )
    throw new Error("Canonical transaction identity mismatch");
  return receipt;
}

export function classicReceiptFee(receipt: RpcReceipt): bigint | null {
  return receipt.gasUsed === undefined ||
    receipt.effectiveGasPrice === undefined
    ? null
    : BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
}

/** Scoped to NEW classic-v2 sessions. In-memory ownership only; never a public
 * authorization or sender capability. Retirement and legacy pre-signed sweeps
 * cannot enter this class. The coordinator retains it BEFORE any wallet call. */
export class ClassicSession {
  readonly mode = "classic-v2";
  readonly signatures: ClassicSignature[] = [];
  readonly financial: FinancialAttempt[] = [];
  readonly financialFees = new Map<FinancialAttempt["role"], bigint | null>();
  readonly mediaIncluded = new Set<Hex>(); // sticky even across later sweep/reorg
  readonly receipts = new Map<Hex, RpcReceipt>();
  frozen = false;
  cleanupStarted = false;
  held = false;
  sweepClaimed = false;
  returned: bigint | null = null;
  residual: bigint | null = null;
  sweepSnapshot: {
    blockNumber: Hex;
    blockHash: Hex;
    balance: bigint;
    nonce: bigint;
  } | null = null;
  private signing = false;
  private captureClaimed = false;
  private sealRedistributionRounds = 0;
  private sealRedistributionActive = false;
  cancellationClaimed = false;
  cancellationReview: CancellationReview | null = null;
  heldRecoveryClaimed = false;
  heldRecoveryReview: HeldRecoveryReview | null = null;
  /** Return close chosen at Stop: seals, release and sweep are never exposed. */
  returnClose = false;
  /** Fund by transfer: the reconciled deposit, once it covers the plan. */
  transferFunding: TransferFunding | null = null;
  readonly fundings = new Map<
    Hex,
    { value: bigint; gas: bigint | null; blockHash: Hex }
  >();
  private readonly usedSlots = new Set<string>();
  private nextMedia = 0;
  constructor(
    readonly input: {
      attemptId: string;
      account: PrivateKeyAccount;
      operator: Address;
      chainId: number;
      g: bigint;
      plan: FeePlan;
      replacements: number;
      returnPlan: PatioReturnPlan;
      fromBlock: bigint;
      confirmationPollMs?: number;
      /** Default "wallet". */
      funding?: ClassicFundingMode;
      /** The emergency file (docs/emergency-broadcaster.md): the only exit is
       * the bounded return at the gap. Seals, release and the classic sweep
       * can never be sent, whatever the page asks: beginCleanup(), sweep()
       * and redistributeAcceptedSeals() throw, and send() refuses them. */
      closeByReturnOnly?: boolean;
      /** Writes a signed return (or cancellation) down before it is sent, so
       * a tab that closes right after leaves the trace of what it sent. */
      onReturnSigned?: (hash: Hex) => Promise<unknown>;
      clients: {
        read: ClassicRpc;
        send: ClassicRpc;
        observer: BrowserEthereumRpc;
      };
    },
  ) {
    if (
      input.plan.windows < 1 ||
      !("exposurePolicy" in input.plan) ||
      input.plan.exposurePolicy !== "classic-per-nonce-v2" ||
      input.replacements !== input.plan.mediaFeeLadderWei.length
    )
      throw new Error("Invalid classic inventory capacity");
    // A deposit from anyone can only be closed by the bounded return at the
    // gap, to a plain account: the return-close machinery is its only exit.
    if (
      input.funding === "transfer" &&
      (patioNetworkByChainId(input.chainId)?.transport.closure?.mode !==
        "return-at-gap" ||
        input.g !== 0n ||
        input.returnPlan.recipientCode !== "0x" ||
        input.returnPlan.sweepGasLimit !== 21_000n ||
        !same(input.returnPlan.recipient, input.operator))
    )
      throw new Error(
        "Fund by transfer needs a return-close network and a plain return account",
      );
    if (input.closeByReturnOnly && input.funding !== "transfer")
      throw new Error("A return-only session is funded by transfer");
  }
  get closesByReturnOnly(): boolean {
    return this.input.closeByReturnOnly === true;
  }
  get fundedByTransfer(): boolean {
    return this.input.funding === "transfer";
  }
  get sweepNonce() {
    return this.input.g + BigInt(this.input.plan.windows) + 1n;
  }
  get capacity() {
    return (
      this.input.plan.windows * this.input.replacements +
      this.input.plan.windows +
      2
    );
  }
  freeze() {
    this.frozen = true;
  }
  beginCleanup() {
    if (this.closesByReturnOnly)
      throw new Error(
        "This session closes by its return only; cleanup is never sent",
      );
    this.startCleanup();
  }
  private startCleanup() {
    if (this.cancellationClaimed || this.heldRecoveryClaimed)
      throw new Error(
        "Cancellation owns this session; streaming cleanup forbidden",
      );
    this.freeze();
    if (this.cleanupStarted || this.signing)
      throw new Error(
        "Cleanup already requested or signing still active; reconciliation only",
      );
    this.cleanupStarted = true;
  }
  /** Return close: the normal end where the provider's txpools do not
   * converge (Amoy, docs/research/patio-amoy-pool-fingerprints-2026-10-22.md;
   * Hoodi, the held classic close of 26 Oct 2026). Stop
   * freezes media; the only later signature is the bounded return at nonce g,
   * which leaves less than any signed candidate can pay. Not seal/release
   * completion, nonce retirement or a Classic close. */
  beginReturnClose() {
    if (
      patioNetworkByChainId(this.input.chainId)?.transport.closure?.mode !==
        "return-at-gap" ||
      this.input.g !== 0n
    )
      throw new Error(
        "Return close is limited to fresh sessions on return-close networks",
      );
    this.startCleanup();
    this.returnClose = true;
  }
  claimCapture() {
    if (
      this.captureClaimed ||
      this.heldRecoveryClaimed ||
      this.cancellationClaimed ||
      this.frozen ||
      this.held ||
      this.signing
    )
      throw new Error("Capture unavailable for this retained session");
    this.captureClaimed = true;
  }
  private assertPreMediaCancellation() {
    if (
      this.captureClaimed ||
      this.heldRecoveryClaimed ||
      this.cleanupStarted ||
      this.signing ||
      this.sweepClaimed ||
      this.financial.some((f) => f.state === "requested") ||
      this.signatures.some(
        (s) => !["seal", "release"].includes(s.role) || s.outcome !== "signed",
      )
    )
      throw new Error(
        "Pre-media cancellation requires exclusively local, unexposed empty cleanup signatures and idle operations",
      );
    // sign() enforces zero value/data, self destination, approved nonces/fees for
    // these slots. Raw bytes remain exclusively owned by this browser session.
  }
  async reviewCancellation(
    hashes: readonly Hex[],
  ): Promise<CancellationReview> {
    if (this.cancellationClaimed)
      throw new Error("Cancellation already claimed; reconcile only");
    if (this.fundedByTransfer)
      throw new Error(
        "A transfer-funded session cancels by its balance, not by hashes",
      );
    this.assertPreMediaCancellation();
    const { read } = this.input.clients;
    const unique = [...new Set(hashes.map((h) => h.toLowerCase() as Hex))];
    if (!unique.length || unique.length > 16)
      throw new Error("Provide bounded exact funding hashes");
    let total = 0n;
    for (const hash of unique) {
      const receipt = await classicCanonicalReceipt(
        read,
        hash,
        this.input.operator,
      );
      const tx = await read.transaction(hash);
      if (
        !receipt ||
        !tx ||
        BigInt(receipt.status) !== 1n ||
        !same(tx.to, this.input.account.address) ||
        (tx.input ?? tx.data ?? "0x") !== "0x" ||
        BigInt(tx.value) <= 0n
      )
        throw new Error("Exact canonical operator funding required");
      total += BigInt(tx.value);
      this.fundings.set(hash, {
        value: BigInt(tx.value),
        gas: classicReceiptFee(receipt),
        blockHash: receipt.blockHash!,
      });
    }
    return this.reviewCancellationState(total, unique);
  }
  /** Fund by transfer: deposits may come from anyone (an exchange), so there
   * is no operator-signed funding to check. Whatever the session holds goes
   * back to the return address through the same pre-media cancellation:
   * one signature at the gap nonce, never another path. A partial deposit
   * (below the plan) cancels the same way. */
  async reviewTransferCancellation(): Promise<CancellationReview> {
    if (this.cancellationClaimed)
      throw new Error("Cancellation already claimed; reconcile only");
    if (!this.fundedByTransfer)
      throw new Error("Wallet funding cancels with its exact funding hashes");
    this.assertPreMediaCancellation();
    return this.reviewCancellationState(null, []);
  }
  /** Shared state checks of a pre-media cancellation. `expected` is the
   * exact balance the funding hashes prove, or null for a transfer-funded
   * session, which returns its whole current balance. */
  private async reviewCancellationState(
    expected: bigint | null,
    unique: Hex[],
  ): Promise<CancellationReview> {
    const { read } = this.input.clients;
    const block = await read.request<Block>("eth_getBlockByNumber", [
      "latest",
      false,
    ]);
    const [balance, nonce, pending, sessionCode, recipientCode, chain] =
      await Promise.all([
        read.request<Hex>("eth_getBalance", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          "pending",
        ]),
        read.request<Hex>("eth_getCode", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getCode", [this.input.operator, block.number]),
        read.chainId(),
      ]);
    const gas = this.input.returnPlan.sweepGasLimit;
    const maximumGasCost = gas * this.input.plan.sealMaxFeePerGasWei;
    const total = expected ?? BigInt(balance);
    if (
      chain !== this.input.chainId ||
      BigInt(nonce) !== this.input.g ||
      BigInt(pending) !== this.input.g ||
      sessionCode !== "0x" ||
      !same(recipientCode, this.input.returnPlan.recipientCode) ||
      BigInt(balance) !== total ||
      BigInt(block.baseFeePerGas) + this.input.plan.sealPriorityFeePerGasWei >
        this.input.plan.sealMaxFeePerGasWei ||
      total <= maximumGasCost
    )
      throw new Error(
        "Cancellation balance, nonce, code or fees need reconciliation; no signature",
      );
    if (recipientCode !== "0x") {
      const estimate = await read.estimateGas({
        from: this.input.account.address,
        to: this.input.operator,
        value: total - maximumGasCost,
        data: "0x",
      });
      const simulated = createPatioReturnPlan({
        recipient: this.input.operator,
        recipientSnapshot: snapshotReturnRecipient(recipientCode),
        feePlan: this.input.plan,
        estimatedSweepGas: estimate,
      });
      if (simulated.sweepGasLimit > gas)
        throw new Error("Cancellation simulation exceeds reviewed reserve");
    }
    this.assertPreMediaCancellation();
    return (this.cancellationReview = {
      balance: total,
      value: total - maximumGasCost,
      maximumGasCost,
      gas,
      block: block.number,
      blockHash: block.hash,
      reviewedAt: Date.now(),
      fundingHashes: unique,
    });
  }
  async cancelBeforeMedia(approved: CancellationReview): Promise<Hex> {
    if (
      approved !== this.cancellationReview ||
      Date.now() - approved.reviewedAt > 120_000 ||
      this.cancellationClaimed
    )
      throw new Error("Separate current cancellation approval required");
    // Only a transfer-funded session may cancel without funding hashes.
    if (!approved.fundingHashes.length && !this.fundedByTransfer)
      throw new Error("Exact canonical operator funding required");
    this.assertPreMediaCancellation();
    // Synchronous exclusive claim wins against Start and cleanup before reads.
    this.cancellationClaimed = true;
    this.freeze();
    let signatureAttempted = false;
    try {
      // reviewCancellation is deliberately unavailable after the claim; validate
      // again through the same checks without releasing the ownership latch.
      const read = this.input.clients.read;
      const [chain, balance, nonce, pending, code, recipientCode, block] =
        await Promise.all([
          read.chainId(),
          read.balance(this.input.account.address),
          read.latestTransactionCount(this.input.account.address),
          read.request<Hex>("eth_getTransactionCount", [
            this.input.account.address,
            "pending",
          ]),
          read.code(this.input.account.address),
          read.code(this.input.operator),
          read.request<Block>("eth_getBlockByNumber", ["latest", false]),
        ]);
      for (const hash of approved.fundingHashes) {
        const receipt = await classicCanonicalReceipt(
          read,
          hash,
          this.input.operator,
        );
        if (
          !receipt ||
          receipt.blockHash !== this.fundings.get(hash)?.blockHash
        )
          throw new Error("Funding canonical evidence changed");
      }
      if (
        chain !== this.input.chainId ||
        balance !== approved.balance ||
        nonce !== this.input.g ||
        BigInt(pending) !== nonce ||
        code !== "0x" ||
        !same(recipientCode, this.input.returnPlan.recipientCode) ||
        BigInt(block.baseFeePerGas) + this.input.plan.sealPriorityFeePerGasWei >
          this.input.plan.sealMaxFeePerGasWei
      )
        throw new Error(
          "Cancellation review changed; retained without automatic retry",
        );
      this.signing = true;
      signatureAttempted = true;
      const raw = await this.input.account.signTransaction({
        type: "eip1559",
        chainId: chain,
        nonce: Number(nonce),
        to: this.input.operator,
        value: approved.value,
        data: "0x",
        gas: approved.gas,
        maxFeePerGas: this.input.plan.sealMaxFeePerGasWei,
        maxPriorityFeePerGas: this.input.plan.sealPriorityFeePerGasWei,
      });
      const hash = keccak256(raw);
      this.signatures.push({
        role: "cancel",
        hash,
        nonce,
        index: 0,
        window: -1,
        gas: approved.gas,
        maxFee: this.input.plan.sealMaxFeePerGasWei,
        tip: this.input.plan.sealPriorityFeePerGasWei,
        signedAt: Date.now(),
        outcome: "signed",
      });
      this.signing = false;
      await this.recordReturn(hash);
      return await this.send(raw);
    } catch (cause) {
      this.held = true;
      // Fund by transfer: a top-up can land between review and approval.
      // Nothing was signed, so the claim is released for a fresh review of
      // the new balance; the session stays frozen (it can never go live).
      if (!signatureAttempted && this.fundedByTransfer) {
        this.cancellationClaimed = false;
        this.cancellationReview = null;
      }
      throw cause;
    } finally {
      this.signing = false;
    }
  }
  async confirmCancellation(): Promise<boolean> {
    const signature = this.signatures.find((s) => s.role === "cancel");
    if (!signature || !this.cancellationReview)
      throw new Error("No cancellation signature to reconcile");
    const receipt = await classicCanonicalReceipt(
      this.input.clients.read,
      signature.hash,
      this.input.account.address,
      this.input.g,
    );
    if (!receipt) return false;
    const tx = await this.input.clients.read.transaction(signature.hash);
    if (
      !tx ||
      !same(tx.to, this.input.operator) ||
      BigInt(tx.value) !== this.cancellationReview.value ||
      BigInt(receipt.status) !== 1n
    )
      throw new Error("Cancellation did not confirm the reviewed return");
    signature.outcome = "included";
    this.receipts.set(signature.hash, receipt);
    this.returned = BigInt(tx.value);
    this.residual = await this.input.clients.read.balance(
      this.input.account.address,
    );
    this.held = false;
    return true;
  }
  async financialRequest(
    role: FinancialAttempt["role"],
    to: Address,
    value: bigint,
    revalidate: () => Promise<void>,
    send: () => Promise<Hex>,
  ): Promise<Hex> {
    if (this.frozen || this.cancellationClaimed || this.heldRecoveryClaimed)
      throw new Error("Financial actions unavailable after this session stops");
    // No wallet: no registry announce and no wallet funding (unlisted only).
    if (this.fundedByTransfer)
      throw new Error("A transfer-funded session has no wallet requests");
    if (this.financial.some((entry) => entry.role === role))
      throw new Error("Financial attempt already retained; no retry");
    if (this.financial.some((entry) => entry.state !== "confirmed"))
      throw new Error("Earlier financial attempt unresolved");
    // Claim before the first await; a double click cannot enter the wallet twice.
    const entry: FinancialAttempt = {
      id: `${this.input.attemptId}:${role}`,
      role,
      to,
      value,
      state: "requested",
    };
    this.financial.push(entry);
    let dispatched = false;
    try {
      await revalidate();
      dispatched = true;
      const hash = await send();
      entry.hash = hash;
      entry.state = "hash-received";
      return hash;
    } catch (cause) {
      // Only an explicit EIP-1193 user rejection proves no wallet submission.
      // viem wraps the wallet's 4001 inside its own errors, so the whole
      // cause chain is read (27 Oct 2026).
      const rejected = hasUserRejectionCode(cause);
      entry.state = !dispatched || rejected ? "rejected" : "uncertain";
      this.held = true;
      throw cause;
    }
  }
  async confirmFinancial(
    role: FinancialAttempt["role"],
    attempts = 1,
    wait = delay,
  ): Promise<RpcReceipt> {
    const entry = this.financial.find((item) => item.role === role);
    if (!entry?.hash)
      throw new Error(
        "Financial result unknown: no exact hash; do not prepare again",
      );
    try {
      for (let i = 0; i < attempts; i++) {
        let receipt: RpcReceipt | null;
        try {
          receipt = await classicCanonicalReceipt(
            this.input.clients.read,
            entry.hash,
            this.input.operator,
          );
        } catch (cause) {
          // A throttled read is not evidence: poll again while attempts
          // remain, instead of holding the session (27 Oct 2026).
          if (
            cause instanceof Error &&
            cause.name === "TransientRpcError" &&
            i + 1 < attempts
          ) {
            await wait(this.input.confirmationPollMs ?? 2_000);
            continue;
          }
          throw cause;
        }
        if (receipt) {
          const tx = await this.input.clients.read.transaction(entry.hash);
          if (
            !tx ||
            !same(tx.to, entry.to) ||
            BigInt(tx.value) !== entry.value ||
            BigInt(receipt.status) !== 1n
          )
            throw new Error(
              "Financial transaction did not confirm the reviewed action",
            );
          entry.state = "confirmed";
          this.financialFees.set(role, classicReceiptFee(receipt));
          return receipt;
        }
        if (i + 1 < attempts)
          await wait(this.input.confirmationPollMs ?? 2_000);
      }
      throw new Error("Financial confirmation pending; keep this tab open");
    } catch (cause) {
      entry.state = "uncertain";
      this.held = true;
      throw cause;
    }
  }
  async reconcileFunding(attempts = 1): Promise<void> {
    if (this.fundedByTransfer)
      throw new Error("A transfer-funded session reconciles its deposit");
    if (this.frozen || this.signatures.some((entry) => entry.role === "media"))
      throw new Error("Funding readiness cannot restart an exposed session");
    try {
      await this.confirmFinancial("funding", attempts);
      const funding = this.financial.find((entry) => entry.role === "funding")!;
      if (
        (await this.input.clients.read.balance(this.input.account.address)) <
        funding.value
      )
        throw new Error(
          "Confirmed funding balance changed; retained for reconciliation",
        );
      this.held = false;
    } catch (cause) {
      this.held = true;
      throw cause;
    }
  }
  /** Fund by transfer: there is no operator-signed funding transaction to
   * confirm (an exchange may pay). The funding evidence is the session's own
   * balance at the latest block, read through the beta route, while its
   * nonce is still the gap g, nothing is pending and it has no code: then
   * nothing but this browser can move those funds, and only by the bounded
   * return at g. Read-only; nothing is signed. A failed read leaves the
   * session unfunded so the caller can read again. `deposits` are found
   * transactions that paid the session, kept for history only. */
  async reconcileTransferFunding(
    required: bigint,
    deposits: readonly Hex[] = [],
  ): Promise<bigint> {
    const exposed = () =>
      this.frozen ||
      this.captureClaimed ||
      this.cancellationClaimed ||
      this.heldRecoveryClaimed ||
      this.signing ||
      this.signatures.some((entry) => entry.role === "media");
    if (!this.fundedByTransfer)
      throw new Error("Only a transfer-funded session reconciles a deposit");
    if (exposed())
      throw new Error("Funding readiness cannot restart an exposed session");
    if (this.financial.length || this.transferFunding)
      throw new Error("Deposit already reconciled");
    if (
      required <= 0n ||
      deposits.length > 16 ||
      !deposits.every((hash) => /^0x[0-9a-fA-F]{64}$/.test(hash))
    )
      throw new Error("Invalid deposit reconciliation");
    const read = this.input.clients.read;
    const block = await read.request<Block>("eth_getBlockByNumber", [
      "latest",
      false,
    ]);
    const address = this.input.account.address;
    const [chain, balance, nonce, pending, code, recipientCode] =
      await Promise.all([
        read.chainId(),
        read.request<Hex>("eth_getBalance", [address, block.number]),
        read.request<Hex>("eth_getTransactionCount", [address, block.number]),
        read.request<Hex>("eth_getTransactionCount", [address, "pending"]),
        read.request<Hex>("eth_getCode", [address, block.number]),
        read.request<Hex>("eth_getCode", [this.input.operator, block.number]),
      ]);
    if (
      chain !== this.input.chainId ||
      BigInt(nonce) !== this.input.g ||
      BigInt(pending) !== this.input.g ||
      code !== "0x" ||
      recipientCode !== "0x" ||
      BigInt(balance) < required
    )
      throw new Error(
        "Deposit not reconciled: balance, nonce or code differ. Nothing was signed.",
      );
    if (exposed() || this.financial.length || this.transferFunding)
      throw new Error("Session changed while the deposit was read");
    this.transferFunding = {
      balance: BigInt(balance),
      block: block.number,
      blockHash: block.hash,
      deposits: [...deposits],
    };
    this.financial.push({
      id: `${this.input.attemptId}:funding`,
      role: "funding",
      to: address,
      value: BigInt(balance),
      state: "confirmed",
      ...(deposits[0] ? { hash: deposits[0] } : {}),
    });
    this.held = false;
    return BigInt(balance);
  }
  /** Explicit recovery of a frozen Hoodi/Amoy/Chiado session whose gap has NEVER been sent.
   * This returns funds; it is NOT seal/release completion or nonce retirement.
   * Never fund this account again: old signatures are not revoked globally.
   */
  private assertHeldRecovery() {
    const release = this.signatures.filter((s) => s.role === "release");
    if (
      ![560048, 80002, 10200].includes(this.input.chainId) ||
      this.input.g !== 0n ||
      !this.frozen ||
      !this.cleanupStarted ||
      !(this.held || this.returnClose) ||
      this.signing ||
      this.cancellationClaimed ||
      this.heldRecoveryClaimed ||
      this.sweepClaimed ||
      this.financial.some((f) => f.state !== "confirmed") ||
      release.length !== 1 ||
      release[0]!.outcome !== "signed" ||
      this.signatures.some(
        (s) =>
          ["sweep", "cancel", "recovery"].includes(s.role) ||
          s.outcome === "send-attempted",
      ) ||
      // A held session without media belongs to pre-media cancellation. A
      // return close may stop before the first packet; seals still bound it.
      (!this.returnClose && !this.signatures.some((s) => s.role === "media")) ||
      this.signatures.length >= this.capacity ||
      this.input.returnPlan.sweepGasLimit !== 21_000n ||
      this.input.returnPlan.recipientCode !== "0x" ||
      !same(this.input.returnPlan.recipient, this.input.operator)
    )
      throw new Error(
        "Return requires an idle stopped Hoodi, Amoy or Chiado session with release never attempted.",
      );
  }
  get canReviewHeldRecovery(): boolean {
    try {
      this.assertHeldRecovery();
      return true;
    } catch {
      return false;
    }
  }
  async reviewHeldRecovery(): Promise<HeldRecoveryReview> {
    this.assertHeldRecovery();
    const read = this.input.clients.read;
    const funding = this.financial.find((f) => f.role === "funding");
    // The balance the funding evidence vouches for. A transfer-funded
    // session may hold more (a late top-up): it all goes back.
    let fundedBalance: bigint;
    let fundingHash: Hex | null = null;
    if (this.fundedByTransfer) {
      if (!this.transferFunding || funding?.state !== "confirmed")
        throw new Error("Reconciled deposit required for held return.");
      fundedBalance = this.transferFunding.balance;
    } else {
      if (!funding?.hash || funding.state !== "confirmed")
        throw new Error("Confirmed original funding required for held return.");
      const receipt = await classicCanonicalReceipt(
        read,
        funding.hash,
        this.input.operator,
      );
      const tx = await read.transaction(funding.hash);
      if (
        !receipt ||
        BigInt(receipt.status) !== 1n ||
        !tx ||
        !same(tx.to, this.input.account.address) ||
        BigInt(tx.value) !== funding.value
      )
        throw new Error(
          "Original funding evidence changed; no recovery signature.",
        );
      fundedBalance = funding.value;
      fundingHash = funding.hash;
    }
    const block = await read.request<Block>("eth_getBlockByNumber", [
      "latest",
      false,
    ]);
    const [balance, nonce, pending, code, recipientCode, chain] =
      await Promise.all([
        read.request<Hex>("eth_getBalance", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          "pending",
        ]),
        read.request<Hex>("eth_getCode", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getCode", [this.input.operator, block.number]),
        read.chainId(),
      ]);
    const fee = this.input.plan.sealMaxFeePerGasWei;
    const tip = this.input.plan.sealPriorityFeePerGasWei;
    const maximumGasCost = 21_000n * fee;
    // Plain EOA transfer, no data/access list: gasUsed is exactly 21,000.
    // effectiveGasPrice >= min(tip, fee), for every block admitting this tx.
    const maximumResidual = maximumGasCost - 21_000n * (tip < fee ? tip : fee);
    const candidates = this.signatures.filter((s) => s.nonce > this.input.g);
    if (!candidates.length)
      throw new Error("Missing future signature inventory.");
    const minimumCandidateCost = candidates.reduce((minimum, s) => {
      const cost = s.gas * s.maxFee;
      return cost < minimum ? cost : minimum;
    }, candidates[0]!.gas * candidates[0]!.maxFee);
    // EIP-1559 requires gasLimit * feeCap + value BEFORE execution. Check all
    // signed future candidates, not just the latest media in each pool window.
    if (
      chain !== this.input.chainId ||
      BigInt(nonce) !== this.input.g ||
      BigInt(pending) !== this.input.g ||
      code !== "0x" ||
      recipientCode !== "0x" ||
      (this.fundedByTransfer
        ? BigInt(balance) < fundedBalance
        : BigInt(balance) !== fundedBalance) ||
      BigInt(balance) <= maximumGasCost ||
      BigInt(block.baseFeePerGas) + tip > fee ||
      maximumResidual >= minimumCandidateCost
    )
      throw new Error(
        "Balance, nonce, fees or residual cannot support a bounded held return.",
      );
    this.assertHeldRecovery();
    return (this.heldRecoveryReview = {
      balance: BigInt(balance),
      value: BigInt(balance) - maximumGasCost,
      maximumGasCost,
      maximumResidual,
      minimumCandidateCost,
      block: block.number,
      blockHash: block.hash,
      reviewedAt: Date.now(),
      fundingHash,
    });
  }
  async recoverHeldFunds(approved: HeldRecoveryReview): Promise<Hex> {
    this.assertHeldRecovery();
    if (
      approved !== this.heldRecoveryReview ||
      Date.now() - approved.reviewedAt > 120_000
    )
      throw new Error("Review the held return again before confirming.");
    if (approved.fundingHash === null && !this.fundedByTransfer)
      throw new Error("Confirmed original funding required for held return.");
    // Claim synchronously. No concurrent Start, cleanup or second return can win.
    this.heldRecoveryClaimed = true;
    this.freeze();
    let signatureAttempted = false;
    try {
      const read = this.input.clients.read;
      const [
        chain,
        balance,
        nonce,
        pending,
        code,
        recipientCode,
        block,
        anchor,
        funding,
      ] = await Promise.all([
        read.chainId(),
        read.balance(this.input.account.address),
        read.latestTransactionCount(this.input.account.address),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          "pending",
        ]),
        read.code(this.input.account.address),
        read.code(this.input.operator),
        read.request<Block>("eth_getBlockByNumber", ["latest", false]),
        read.request<Block | null>("eth_getBlockByNumber", [
          approved.block,
          false,
        ]),
        // A transfer-funded session's evidence is the exact reviewed balance
        // checked below; there is no operator transaction to re-read.
        approved.fundingHash === null
          ? Promise.resolve(null)
          : classicCanonicalReceipt(
              read,
              approved.fundingHash,
              this.input.operator,
            ),
      ]);
      if (
        chain !== this.input.chainId ||
        balance !== approved.balance ||
        nonce !== this.input.g ||
        BigInt(pending) !== nonce ||
        code !== "0x" ||
        recipientCode !== "0x" ||
        !anchor ||
        !same(anchor.hash, approved.blockHash) ||
        (approved.fundingHash !== null &&
          (!funding || BigInt(funding.status) !== 1n)) ||
        BigInt(block.baseFeePerGas) + this.input.plan.sealPriorityFeePerGasWei >
          this.input.plan.sealMaxFeePerGasWei
      )
        throw new Error(
          "Held return conditions changed; no signature or automatic retry.",
        );
      this.signing = true;
      signatureAttempted = true;
      const raw = await this.input.account.signTransaction({
        type: "eip1559",
        chainId: chain,
        nonce: Number(nonce),
        to: this.input.operator,
        value: approved.value,
        data: "0x",
        gas: 21_000n,
        maxFeePerGas: this.input.plan.sealMaxFeePerGasWei,
        maxPriorityFeePerGas: this.input.plan.sealPriorityFeePerGasWei,
      });
      this.signatures.push({
        role: "recovery",
        hash: keccak256(raw),
        nonce,
        index: 0,
        window: -1,
        gas: 21_000n,
        maxFee: this.input.plan.sealMaxFeePerGasWei,
        tip: this.input.plan.sealPriorityFeePerGasWei,
        signedAt: Date.now(),
        outcome: "signed",
      });
      this.signing = false;
      this.recoveryRaw = raw;
      await this.recordReturn(keccak256(raw));
      return await this.send(raw);
    } catch (cause) {
      this.held = true;
      if (!signatureAttempted) {
        this.heldRecoveryClaimed = false;
        this.heldRecoveryReview = null;
      }
      throw cause;
    } finally {
      this.signing = false;
    }
  }
  /** A browser that cannot write, or takes too long, never stops a return:
   * this tab has the key, and only one can enter at this nonce. */
  private async recordReturn(hash: Hex): Promise<void> {
    const { onReturnSigned } = this.input;
    if (!onReturnSigned) return;
    await Promise.race([
      onReturnSigned(hash).catch(() => undefined),
      delay(3_000),
    ]);
  }
  /** The signed return, kept so the identical bytes can be sent again. */
  private recoveryRaw: Hex | null = null;
  /** Sends the identical signed return again when the network does not
   * know it (a refused or lost first send, 27 Oct 2026). Same bytes, same
   * hash, same nonce g: it cannot create a second transaction or let a
   * packet in. Returns true when it was sent again. */
  async rebroadcastHeldRecovery(): Promise<boolean> {
    const signature = this.signatures.find((s) => s.role === "recovery");
    if (!signature || !this.recoveryRaw || !this.heldRecoveryClaimed)
      return false;
    if (keccak256(this.recoveryRaw) !== signature.hash) return false;
    // Unknown to the node (null), not merely unreadable (throws).
    if ((await this.input.clients.read.transaction(signature.hash)) !== null)
      return false;
    if (await this.input.clients.read.receipt(signature.hash)) return false;
    const result = await submitKnownTransaction(
      this.input.clients.send,
      this.recoveryRaw,
    );
    signature.outcome = result.evidence === "accepted" ? "accepted" : "known";
    return true;
  }
  async confirmHeldRecovery(): Promise<boolean> {
    const signature = this.signatures.find((s) => s.role === "recovery");
    const approved = this.heldRecoveryReview;
    if (!signature || !approved || !this.heldRecoveryClaimed)
      throw new Error("No held return to reconcile.");
    this.returned = null;
    this.residual = null;
    this.receipts.delete(signature.hash);
    this.held = true;
    const read = this.input.clients.read;
    const receipt = await classicCanonicalReceipt(
      read,
      signature.hash,
      this.input.account.address,
      this.input.g,
    );
    if (!receipt) return false;
    const block = await read.request<Block>("eth_getBlockByNumber", [
      "latest",
      false,
    ]);
    const [tx, nonce, balance, anchor] = await Promise.all([
      read.transaction(signature.hash),
      read.request<Hex>("eth_getTransactionCount", [
        this.input.account.address,
        block.number,
      ]),
      read.request<Hex>("eth_getBalance", [
        this.input.account.address,
        block.number,
      ]),
      read.request<Block | null>("eth_getBlockByNumber", [
        receipt.blockNumber,
        false,
      ]),
    ]);
    const currentAnchor = await read.request<Block | null>(
      "eth_getBlockByNumber",
      [block.number, false],
    );
    const actualFee = classicReceiptFee(receipt);
    if (
      !tx ||
      !same(tx.to, this.input.operator) ||
      BigInt(tx.value) !== approved.value ||
      (tx.input ?? tx.data) !== "0x" ||
      BigInt(receipt.status) !== 1n ||
      receipt.gasUsed === undefined ||
      BigInt(receipt.gasUsed) !== 21_000n ||
      actualFee === null ||
      actualFee > approved.maximumGasCost ||
      tx.type !== "0x2" ||
      tx.gas === undefined ||
      BigInt(tx.gas) !== signature.gas ||
      tx.maxFeePerGas === undefined ||
      BigInt(tx.maxFeePerGas) !== signature.maxFee ||
      tx.maxPriorityFeePerGas === undefined ||
      BigInt(tx.maxPriorityFeePerGas) !== signature.tip ||
      (tx.accessList?.length ?? 0) !== 0 ||
      (tx.authorizationList?.length ?? 0) !== 0 ||
      !anchor ||
      !same(anchor.hash, receipt.blockHash!) ||
      !currentAnchor ||
      !same(currentAnchor.hash, block.hash) ||
      BigInt(block.number) < BigInt(receipt.blockNumber) ||
      BigInt(nonce) !== this.input.g + 1n ||
      BigInt(balance) > approved.maximumResidual ||
      BigInt(balance) >= approved.minimumCandidateCost
    )
      throw new Error(
        "Held return needs reconciliation: recipient, nonce or remaining balance changed.",
      );
    signature.outcome = "included";
    this.receipts.set(signature.hash, receipt);
    this.returned = approved.value;
    this.residual = BigInt(balance);
    this.held = false;
    return true;
  }
  async sign(
    role: ClassicRole,
    tx: TransactionSerializableEIP1559,
    index = 0,
  ): Promise<Hex> {
    if (
      this.cancellationClaimed ||
      this.heldRecoveryClaimed ||
      role === "cancel" ||
      role === "recovery"
    )
      throw new Error("Cancellation owns signing; no streaming signatures");
    const { plan, g, replacements, account, chainId, operator, returnPlan } =
      this.input;
    const window =
      role === "media"
        ? Math.floor(index / replacements)
        : role === "seal"
          ? index
          : -1;
    const nonce =
      role === "release"
        ? g
        : role === "sweep"
          ? this.sweepNonce
          : g + 1n + BigInt(window);
    const step = index % replacements;
    const maxFee =
      role === "media"
        ? plan.mediaFeeLadderWei[step]!
        : plan.sealMaxFeePerGasWei;
    const tip =
      role === "media"
        ? plan.mediaPriorityFeeLadderWei[step]!
        : plan.sealPriorityFeePerGasWei;
    const gas =
      role === "media"
        ? plan.mediaGas
        : role === "sweep"
          ? returnPlan.sweepGasLimit
          : 21_000n;
    const slot = `${role}:${index}`;
    if (this.signing)
      throw new Error(`Signing already in progress; cannot sign ${slot}`);
    if (this.usedSlots.has(slot))
      throw new Error(
        `Signature already reserved for ${slot}; never sign it twice`,
      );
    if (this.signatures.length >= this.capacity)
      throw new Error(
        `Signature inventory full (${this.signatures.length}/${this.capacity}); cannot sign ${slot}`,
      );
    if (
      role === "media" &&
      (this.frozen ||
        this.held ||
        index !== this.nextMedia ||
        index >= plan.windows * replacements)
    )
      throw new Error("Media signing frozen or outside approved sequence");
    if (
      role === "sweep" &&
      (!this.sweepClaimed || !this.frozen || !this.sweepSnapshot)
    )
      throw new Error("Sweep not reconciled");
    if (
      role === "sweep" &&
      tx.value !== this.sweepSnapshot!.balance - gas * maxFee
    )
      throw new Error("Sweep value outside reconciled reserve");
    if (role === "seal" && (index < 0 || index >= plan.windows))
      throw new Error("Seal outside plan");
    if (
      tx.type !== "eip1559" ||
      tx.chainId !== chainId ||
      BigInt(tx.nonce ?? -1) !== nonce ||
      !same(tx.to, role === "sweep" ? operator : account.address) ||
      tx.gas !== gas ||
      tx.maxFeePerGas !== maxFee ||
      tx.maxPriorityFeePerGas !== tip ||
      (role !== "sweep" && tx.value !== 0n) ||
      (role !== "media" && tx.data !== "0x")
    )
      throw new Error("Signature outside approved classic plan");
    this.signing = true;
    this.usedSlots.add(slot);
    try {
      const raw = await account.signTransaction(tx);
      this.signatures.push({
        role,
        hash: keccak256(raw),
        nonce,
        index,
        window,
        gas,
        maxFee,
        tip,
        signedAt: Date.now(),
        outcome: "signed",
      });
      if (role === "media") this.nextMedia++;
      return raw;
    } catch (cause) {
      this.held = true;
      this.freeze();
      throw cause;
    } finally {
      this.signing = false;
    }
  }
  async send(raw: Hex): Promise<Hex> {
    const signature = this.signatures.find((item) =>
      same(item.hash, keccak256(raw)),
    );
    if (!signature) throw new Error("Unregistered signature: send forbidden");
    if (
      this.closesByReturnOnly &&
      !["media", "cancel", "recovery"].includes(signature.role)
    )
      throw new Error(
        "This session closes by its return only; seals, release and sweep are never sent",
      );
    if (this.sealRedistributionActive)
      throw new Error(
        "Empty-seal redistribution in progress; other sends forbidden.",
      );
    if (this.cancellationClaimed && signature.role !== "cancel")
      throw new Error("Prepared cleanup disabled by exclusive cancellation");
    if (this.heldRecoveryClaimed && signature.role !== "recovery")
      throw new Error("Prepared cleanup disabled by exclusive held return");
    if (this.returnClose && signature.role !== "recovery")
      throw new Error("Return close owns this session; cleanup never sent");
    if (signature.outcome !== "signed") {
      if (
        signature.outcome === "accepted" ||
        signature.outcome === "known" ||
        signature.outcome === "included"
      )
        return signature.hash;
      throw new Error("Submission already attempted; reconciliation only");
    }
    if (signature.role === "media" && (this.frozen || this.held))
      throw new Error("Media exposure frozen before send");
    signature.outcome = "send-attempted";
    try {
      const result = await submitKnownTransaction(this.input.clients.send, raw);
      signature.outcome = result.evidence === "accepted" ? "accepted" : "known";
      return result.hash;
    } catch (cause) {
      signature.outcome = "uncertain";
      this.held = true;
      if (signature.role === "media") this.freeze();
      throw cause;
    }
  }
  /** Bounded Amoy-only redistribution of exact, previously accepted empty seals.
   * Never retries media, an uncertain first submission, release or a return.
   * Submission acknowledgements do not replace the complete-set pool barrier.
   */
  async redistributeAcceptedSeals(
    raws: readonly Hex[],
    deadline: number,
    onObservation?: (observation: {
      hash: Hex;
      round: number;
      outcome: "accepted" | "known-exact" | "known-unverified";
    }) => void,
  ): Promise<void> {
    const assertEligible = () => {
      const release = this.signatures.filter((s) => s.role === "release");
      if (
        this.closesByReturnOnly ||
        !Number.isFinite(deadline) ||
        performance.now() >= deadline ||
        this.input.chainId !== 80002 ||
        !this.frozen ||
        !this.cleanupStarted ||
        this.held ||
        this.signing ||
        this.returnClose ||
        this.cancellationClaimed ||
        this.heldRecoveryClaimed ||
        this.sweepClaimed ||
        release.length !== 1 ||
        release[0]!.outcome !== "signed" ||
        raws.length !== this.input.plan.windows ||
        new Set(raws.map((raw) => keccak256(raw))).size !== raws.length ||
        raws.some(
          (raw, index) =>
            !this.signatures.some(
              (s) =>
                s.hash === keccak256(raw) &&
                s.role === "seal" &&
                s.nonce === this.input.g + 1n + BigInt(index) &&
                (s.outcome === "accepted" || s.outcome === "known"),
            ),
        )
      )
        throw new Error("Empty-seal redistribution unavailable; release held.");
    };
    assertEligible();
    if (this.sealRedistributionActive || this.sealRedistributionRounds >= 2)
      throw new Error(
        "Empty-seal redistribution budget exhausted; release held.",
      );
    this.sealRedistributionActive = true;
    this.sealRedistributionRounds++;
    try {
      for (const raw of raws) {
        assertEligible();
        if (
          (await this.input.clients.send.latestTransactionCount(
            this.input.account.address,
          )) !== this.input.g
        )
          throw new Error(
            "Session nonce changed; seal redistribution stopped.",
          );
        assertEligible();
        const hash = keccak256(raw);
        let outcome: "accepted" | "known-exact" | "known-unverified";
        try {
          const result = await submitKnownTransaction(
            this.input.clients.send,
            raw,
          );
          if (result.evidence === "included-exact")
            throw new Error(
              "Seal already included; reconcile before continuing.",
            );
          outcome = result.evidence;
        } catch (cause) {
          // Only this redistribution of previously accepted exact seals may
          // continue after an already-known reply with unavailable lookup.
          // It proves nothing about the current pool. The full fresh barrier
          // still decides release. First submissions and all other roles retain
          // their strict submission semantics; all other failures still hold.
          if (
            !(cause instanceof KnownTransactionSubmissionError) ||
            cause.classification !== "known-exact-unverified" ||
            cause.expectedHash !== hash
          )
            throw cause;
          outcome = "known-unverified";
        }
        try {
          onObservation?.({
            hash,
            round: this.sealRedistributionRounds,
            outcome,
          });
        } catch {
          /* Diagnostics never authorize or interrupt closure. */
        }
      }
    } catch (cause) {
      this.held = true;
      throw cause;
    } finally {
      this.sealRedistributionActive = false;
    }
  }
  async reconcile(
    attempts = 1,
    wait = delay,
    afterSweep = false,
  ): Promise<void> {
    if (this.heldRecoveryClaimed || this.returnClose)
      throw new Error(
        "Held return owns this session; check that return instead of classic closure",
      );
    const { read } = this.input.clients;
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const nonce = await read.latestTransactionCount(
          this.input.account.address,
        );
        let complete = true;
        for (let n = this.input.g; n < this.sweepNonce; n++) {
          const candidates = this.signatures.filter((item) => item.nonce === n);
          let winner: ClassicSignature | undefined;
          for (const candidate of candidates) {
            const receipt = await classicCanonicalReceipt(
              read,
              candidate.hash,
              this.input.account.address,
              n,
            );
            if (!receipt) {
              this.receipts.delete(candidate.hash);
              continue;
            }
            if (BigInt(receipt.blockNumber) < this.input.fromBlock || winner)
              throw new Error("Inconsistent canonical winner evidence");
            winner = candidate;
            candidate.outcome = "included";
            this.receipts.set(candidate.hash, receipt);
            if (candidate.role === "media")
              this.mediaIncluded.add(candidate.hash);
            else if (BigInt(receipt.status) !== 1n)
              throw new Error(
                "Classic cleanup reverted; reconciliation required",
              );
          }
          if (nonce > n && !winner)
            throw new Error(
              "UNKNOWN WINNER: consumed nonce without an identified canonical candidate",
            );
          if (!winner || nonce <= n) complete = false;
        }
        if (
          complete &&
          (nonce === this.sweepNonce ||
            (afterSweep && nonce === this.sweepNonce + 1n))
        ) {
          this.held = false;
          return;
        }
        if (nonce > this.sweepNonce)
          throw new Error(
            "Sweep nonce already consumed; do not sign another transaction",
          );
        if (attempt + 1 < attempts)
          await wait(this.input.confirmationPollMs ?? 2_000);
      }
      throw new Error(
        "Classic closure pending: not all media nonces reconciled",
      );
    } catch (cause) {
      this.held = true;
      throw cause;
    }
  }
  async sweep(): Promise<Hex | null> {
    if (
      this.closesByReturnOnly ||
      this.heldRecoveryClaimed ||
      this.returnClose ||
      this.sweepClaimed ||
      !this.frozen ||
      !this.cleanupStarted
    )
      throw new Error(
        "Sweep unavailable or already attempted; reconciliation only",
      );
    this.sweepClaimed = true; // never released on timeout/error
    const { read } = this.input.clients;
    try {
      await this.reconcile();
      const block = await read.request<Block>("eth_getBlockByNumber", [
        "latest",
        false,
      ]);
      const [balanceHex, nonceHex, code] = await Promise.all([
        read.request<Hex>("eth_getBalance", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getTransactionCount", [
          this.input.account.address,
          block.number,
        ]),
        read.request<Hex>("eth_getCode", [this.input.operator, block.number]),
      ]);
      const balance = BigInt(balanceHex),
        nonce = BigInt(nonceHex);
      const plan = this.input.returnPlan,
        fee = this.input.plan.sealMaxFeePerGasWei;
      if (
        nonce !== this.sweepNonce ||
        !same(code, plan.recipientCode) ||
        BigInt(block.baseFeePerGas) + this.input.plan.sealPriorityFeePerGasWei >
          fee
      )
        throw new Error(
          "Return snapshot outside reviewed nonce/code/fees; held",
        );
      this.sweepSnapshot = {
        blockNumber: block.number,
        blockHash: block.hash,
        balance,
        nonce,
      };
      const value = balance - plan.sweepGasLimit * fee;
      if (value <= 0n) {
        this.residual = balance;
        return null;
      }
      if (code !== "0x") {
        const estimatedSweepGas = await read.estimateGas({
          from: this.input.account.address,
          to: this.input.operator,
          value,
          data: "0x",
        });
        const simulated = createPatioReturnPlan({
          recipient: this.input.operator,
          recipientSnapshot: snapshotReturnRecipient(code),
          feePlan: this.input.plan,
          estimatedSweepGas,
        });
        if (simulated.sweepGasLimit > plan.sweepGasLimit)
          throw new Error("Return simulation exceeds reviewed gas reserve");
      }
      const [
        current,
        anchored,
        currentCode,
        currentBalance,
        currentNonce,
        chainId,
      ] = await Promise.all([
        read.request<Block>("eth_getBlockByNumber", ["latest", false]),
        read.request<Block | null>("eth_getBlockByNumber", [
          block.number,
          false,
        ]),
        read.code(this.input.operator),
        read.balance(this.input.account.address),
        read.latestTransactionCount(this.input.account.address),
        read.chainId(),
      ]);
      if (
        // A normal new block is not a reorg. Keep the snapshot anchored and
        // recheck the actual nonce/balance/code/fee conditions before signing.
        !anchored ||
        !same(anchored.hash, block.hash) ||
        BigInt(current.baseFeePerGas) +
          this.input.plan.sealPriorityFeePerGasWei >
          fee ||
        !same(currentCode, code) ||
        currentBalance !== balance ||
        currentNonce !== nonce ||
        chainId !== this.input.chainId
      )
        throw new Error(
          "Return snapshot changed before signing; held without automatic retry",
        );
      const raw = await this.sign("sweep", {
        type: "eip1559",
        chainId,
        to: this.input.operator,
        nonce: Number(nonce),
        gas: plan.sweepGasLimit,
        value,
        data: "0x",
        maxFeePerGas: fee,
        maxPriorityFeePerGas: this.input.plan.sealPriorityFeePerGasWei,
      });
      return await this.send(raw);
    } catch (cause) {
      this.held = true;
      throw cause;
    }
  }
  async confirmSweep(attempts = 1, wait = delay): Promise<void> {
    try {
      await this.verifySweep(attempts, wait);
    } catch (cause) {
      this.held = true;
      // Earlier inclusion is not a current confirmation after missing evidence
      // or reorg. The signed hash and sticky media incident remain retained.
      this.returned = null;
      this.residual = null;
      throw cause;
    }
  }
  private async verifySweep(
    attempts: number,
    wait: typeof delay,
  ): Promise<void> {
    const signature = this.signatures.find((item) => item.role === "sweep");
    if (!signature || !this.sweepSnapshot)
      throw new Error("No signed sweep to reconcile");
    const read = this.input.clients.read;
    for (let i = 0; i < attempts; i++) {
      const receipt = await classicCanonicalReceipt(
        read,
        signature.hash,
        this.input.account.address,
        this.sweepNonce,
      );
      if (receipt) {
        await this.reconcile(1, wait, true);
        if (BigInt(receipt.status) !== 1n)
          throw new Error("Sweep reverted; return not confirmed");
        const tx = await read.transaction(signature.hash);
        if (
          !tx ||
          !same(tx.to, this.input.operator) ||
          BigInt(tx.value) !==
            this.sweepSnapshot.balance - signature.gas * signature.maxFee
        )
          throw new Error("Sweep value/recipient mismatch");
        signature.outcome = "included";
        this.receipts.set(signature.hash, receipt);
        this.returned = BigInt(tx.value);
        this.residual = await read.balance(this.input.account.address);
        this.held = false;
        return;
      }
      if (i + 1 < attempts) await wait(this.input.confirmationPollMs ?? 2_000);
    }
    this.held = true;
    throw new Error("Sweep pending; do not submit another return");
  }
}
