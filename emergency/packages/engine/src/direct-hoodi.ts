import { patioNetworkByChainId } from "@patio/config";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import type { HoodiBetaContext } from "./hoodi-beta";
import { AMOY_BETA_RPC } from "./hoodi-beta";
import { isFundingHash } from "./operator-proof";
import { advisoryReadAbort, advisoryReadDelay } from "./advisory-read-abort";

export interface DirectRpcConfig {
  url: string;
  /** Metadata only. The browser controller retains the signer and inventory. */
  betaContext?: HoodiBetaContext;
  /** Server-side credentialed read pool; selected once per RPC instance. */
  authHeader?: string;
  authToken?: string;
  /** Listener reads: advisory, so the beta route may share them per session. */
  listenerReads?: boolean;
}

export interface DirectSessionDescriptor {
  /** Only accepted via a trusted private-fixture injection, never a public profile. */
  transportMode?: "single-nonce-retirement-v1" | "classic-v2";
  /** New classic links can establish canonical end; old links lack this bound. */
  classicEnd?: { mediaNonceEnd: string; releaseHash: Hex; returnHash?: Hex };
  version: 1;
  chainId: number;
  operator: Address;
  sessionAddress: Address;
  streamId: Hex;
  nonceStart: string;
  /** Hash of the transaction with which `operator` funded this session
   * (operator-proof.ts). Without it, a link's operator is unproven. */
  funding?: Hex;
  /** The Nostr public key (64 lowercase hex) that signs this broadcast's
   * relay media hints (nostr-media-hints.ts). Made with the link, kept only
   * in the broadcaster's memory; listeners then accept relay hints from it
   * alone, so a flood of fakes cannot crowd the real ones out. */
  mediaHintAuthor?: string;
  /** The label of the node this broadcast was reviewed on and sends
   * to (betaNodes in hoodi-beta-server.ts), never a URL. Packets wait in
   * that node's mempool, so its listeners read there too. Old links lack
   * it; Patio then reads the first node that works. Only networks with
   * a node list set it (Hoodi today). */
  node?: string;
}

/** A node label as links carry it: a short lowercase word. */
export const isNodeLabel = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9]{0,15}$/.test(value);

/** A Nostr public key as links carry it: x-only, 64 lowercase hex. */
export const isMediaHintAuthor = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export interface TxpoolTransaction {
  hash: Hex;
  input: Hex;
  nonce: Hex;
  from: Address;
}

export interface RpcReceipt {
  transactionHash: Hex;
  blockNumber: Hex;
  blockHash?: Hex;
  status: Hex;
  gasUsed?: Hex;
  effectiveGasPrice?: Hex;
}

/** Metadata-only transaction lookup used by the read-only wallet operation history. */
export interface RpcTransaction {
  hash: Hex;
  /** Null while it waits in the pool. */
  blockHash?: Hex | null;
  blockNumber?: Hex | null;
  from: Address;
  to: Address | null;
  nonce: Hex;
  type?: Hex;
  value: Hex;
  gas?: Hex;
  gasPrice?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
  input?: Hex;
  data?: Hex;
  accessList?: readonly {
    address: Address;
    storageKeys: readonly Hex[];
  }[];
  /** EIP-7702 authorization fields only. Signature material is intentionally not modeled. */
  authorizationList?: readonly {
    chainId?: Hex;
    address?: Address;
    nonce?: Hex;
    /** Some RPCs may supply this recovered field; it is never inferred here. */
    authority?: Address;
  }[];
}

export interface RpcLog {
  address: Address;
  blockNumber: Hex;
  data: Hex;
  logIndex: Hex;
  removed?: boolean;
  topics: Hex[];
  transactionHash: Hex;
}

interface RpcEnvelope<T> {
  result?: T;
  error?: { code?: number; message?: string; category?: string };
}

/** A read the provider throttled even after retries. Nothing was sent, so
 * a caller that polls (receipts, balances) may simply poll again. */
/** Patio's route refuses a listener read of a banned broadcast with this. */
export const BROADCAST_REMOVED = "This broadcast was removed by Patio.";

export class TransientRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientRpcError";
  }
}

type Fetcher = typeof fetch;

/** The attested private listener already owns its observer; no legacy URL is required. */
export function createLegacyObserverRpc(
  config: DirectRpcConfig,
  privateRetirement: boolean,
): BrowserEthereumRpc | null {
  return privateRetirement ? null : new BrowserEthereumRpc(config);
}

export const DIRECT_SESSION_STORAGE_KEY = "patio.direct.session.v2";
export const DIRECT_OBSERVER_POLL_INTERVAL_MS = 1_000;
export const DIRECT_BROADCAST_OBSERVER_POLL_INTERVAL_MS = 250;
export const DIRECT_VIDEO_PACKET_DWELL_MS =
  DIRECT_OBSERVER_POLL_INTERVAL_MS + 250;
/** Advisory reads (pool observations) give up after 30 s. */
const ADVISORY_READ_TIMEOUT_MS = 30_000;
/** A listener's advisory read (patio_listen, its txpool fallback) gives up
 * after 5 s: a packet is readable for about one 6 s replacement, and on
 * 11 Nov 2026 one hung read held polling for 30 s and lost ~5 packets
 * instead of ~1. The next poll is the retry. Sends, the broadcaster's
 * observations and every close read keep their own deadlines. */
export const LISTENER_READ_TIMEOUT_MS = 5_000;

/** A read abandoned at its deadline (not cancelled, not refused). */
export function isReadDeadline(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "TimeoutError";
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isRateLimited(status: number, message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    status === 429 ||
    normalized.includes("rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("free plan")
  );
}

export type ServerTiming = {
  totalMs: number;
  upstreamMs: number;
  upstreamCalls: number;
};

/** Parses the beta route's duration-only Server-Timing header. */
export function parseServerTiming(value: string | null): ServerTiming | null {
  if (!value) return null;
  const upstream = /upstream;dur=([\d.]+);desc="(\d+)"/.exec(value);
  const total = /total;dur=([\d.]+)/.exec(value);
  if (!upstream || !total) return null;
  return {
    totalMs: Number(total[1]),
    upstreamMs: Number(upstream[1]),
    upstreamCalls: Number(upstream[2]),
  };
}

export class BrowserEthereumRpc {
  private requestId = 0;
  /** Last Server-Timing per method, for diagnostics only. */
  public readonly serverTiming = new Map<string, ServerTiming>();

  public constructor(
    private readonly config: DirectRpcConfig,
    private readonly fetcher: Fetcher = fetch,
    private readonly retryDelayMs = 500,
  ) {
    if (!config.url) throw new Error("Direct network RPC is not configured.");
    if (Boolean(config.authHeader) !== Boolean(config.authToken)) {
      throw new Error(
        "Direct RPC header and token must be configured together.",
      );
    }
  }
  /** The configured endpoint, e.g. Patio's own route (no credentials). */
  public get endpoint(): string {
    return this.config.url;
  }

  public async request<T>(
    method: string,
    params: unknown[] = [],
    purpose?: "classic-seal",
  ): Promise<T> {
    return this.requestInternal<T>(method, params, undefined, purpose);
  }

  private async requestInternal<T>(
    method: string,
    params: unknown[],
    mediaObservationSignal?: AbortSignal,
    purpose?: "classic-seal",
  ): Promise<T> {
    mediaObservationSignal?.throwIfAborted();
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.config.authHeader && this.config.authToken) {
      headers[this.config.authHeader] = this.config.authToken;
    }
    if (mediaObservationSignal) headers["X-Patio-Media-Observation"] = "1";
    if (this.config.listenerReads) headers["X-Patio-Listener-Read"] = "1";
    // Only the final Amoy barrier selects the bounded account read. Existing
    // listener/media reads and external/Hoodi RPC requests retain their policy.
    if (
      purpose === "classic-seal" &&
      method === "txpool_contentFrom" &&
      this.config.url === AMOY_BETA_RPC &&
      this.config.betaContext?.descriptor?.chainId === 80002
    )
      headers["X-Patio-Seal-Observation"] = "1";
    const requestId = ++this.requestId;
    const fetcher = this.fetcher;
    const send = method === "eth_sendRawTransaction";
    // A send turned away by Patio's own capacity guard was never forwarded,
    // so waiting it out is safe; a close must not fail on a busy minute.
    const attempts = send ? 6 : 4;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      mediaObservationSignal?.throwIfAborted();
      const ownedRead = mediaObservationSignal
        ? advisoryReadAbort(
            this.config.listenerReads
              ? LISTENER_READ_TIMEOUT_MS
              : ADVISORY_READ_TIMEOUT_MS,
            mediaObservationSignal,
          )
        : null;
      try {
        const response = await fetcher(this.config.url, {
          method: "POST",
          signal: ownedRead?.signal ?? AbortSignal.timeout(30_000),
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId,
            method,
            params,
            ...(this.config.betaContext
              ? { session: this.config.betaContext }
              : {}),
          }),
        });
        const timing = parseServerTiming(response.headers.get("server-timing"));
        if (timing) this.serverTiming.set(method, timing);
        const body = (await response
          .json()
          .catch(() => ({}))) as RpcEnvelope<T>;
        ownedRead?.signal.throwIfAborted();
        const message =
          body.error?.message ??
          `Direct RPC ${method} returned HTTP ${response.status}`;
        // The beta route reports a provider rate limit on a read as a 400
        // with category "rate-limit" ("… is busy"): retry it like a 429
        // (27 Oct 2026). Sends still get exactly one attempt.
        if (
          isRateLimited(response.status, message) ||
          body.error?.category === "rate-limit"
        ) {
          // A send is retried only when Patio's own route turned it away
          // before forwarding it (capacity guard); never after a provider saw
          // it (the server already retried those identical bytes).
          if (
            attempt + 1 < attempts &&
            (!send ||
              (response.status === 429 && message === "Beta capacity reached"))
          ) {
            if (mediaObservationSignal)
              await advisoryReadDelay(
                Math.min(this.retryDelayMs * 2 ** attempt, 8_000),
                ownedRead!.signal,
              );
            else await wait(Math.min(this.retryDelayMs * 2 ** attempt, 8_000));
            continue;
          }
          const busy =
            "The network RPC free quota is busy. Wait a minute and retry.";
          throw method === "eth_sendRawTransaction"
            ? new Error(busy)
            : new TransientRpcError(busy);
        }
        if (!response.ok || body.error || body.result === undefined) {
          throw new Error(message);
        }
        return body.result;
      } finally {
        ownedRead?.dispose();
      }
    }
    throw new Error(`Direct RPC ${method} failed after retries.`);
  }

  public async chainId(): Promise<number> {
    return Number(BigInt(await this.request<Hex>("eth_chainId")));
  }

  public async latestBaseFee(): Promise<bigint> {
    const block = await this.request<{ baseFeePerGas?: Hex }>(
      "eth_getBlockByNumber",
      ["latest", false],
    );
    if (!block.baseFeePerGas) throw new Error("Network block has no base fee.");
    return BigInt(block.baseFeePerGas);
  }

  public async priorityFee(): Promise<bigint> {
    return BigInt(await this.request<Hex>("eth_maxPriorityFeePerGas"));
  }

  public async transactionCount(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getTransactionCount", [address, "pending"]),
    );
  }

  public async latestTransactionCount(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getTransactionCount", [address, "latest"]),
    );
  }

  public async blockNumber(): Promise<bigint> {
    return BigInt(await this.request<Hex>("eth_blockNumber"));
  }

  public async logs(
    address: Address,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<RpcLog[]> {
    return this.request<RpcLog[]>("eth_getLogs", [
      {
        address,
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: `0x${toBlock.toString(16)}`,
      },
    ]);
  }

  public async balance(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getBalance", [address, "latest"]),
    );
  }

  /** Canonical account code. Callers must classify it; non-empty code is not
   * automatically an EIP-7702 delegation. */
  public async code(address: Address): Promise<Hex> {
    return this.request<Hex>("eth_getCode", [address, "latest"]);
  }

  /**
   * Read-only transfer simulation. The optional state override is used only
   * to model a freshly funded Patio session before it exists on-chain.
   */
  public async estimateGas(input: {
    from: Address;
    to: Address;
    value: bigint;
    data?: Hex;
    stateOverride?: Record<string, { balance?: Hex }>;
  }): Promise<bigint> {
    const transaction = {
      from: input.from,
      to: input.to,
      value: `0x${input.value.toString(16)}`,
      data: input.data ?? "0x",
    };
    const params: unknown[] = [transaction, "latest"];
    if (input.stateOverride) params.push(input.stateOverride);
    return BigInt(await this.request<Hex>("eth_estimateGas", params));
  }

  public async sendRawTransaction(rawTransaction: Hex): Promise<Hex> {
    return this.request<Hex>("eth_sendRawTransaction", [rawTransaction]);
  }

  public async receipt(hash: Hex): Promise<RpcReceipt | null> {
    return this.request<RpcReceipt | null>("eth_getTransactionReceipt", [hash]);
  }

  public async transaction(hash: Hex): Promise<RpcTransaction | null> {
    return this.request<RpcTransaction | null>("eth_getTransactionByHash", [
      hash,
    ]);
  }

  /** One request per listener poll on Patio's routes: the account's pool and
   * the hint metadata. Both are advisory; every packet is validated. */
  public listenerRead(
    address: Address,
    signal: AbortSignal,
  ): Promise<{ pool: unknown; hints: unknown }> {
    return this.requestInternal("patio_listen", [address], signal);
  }

  public async txpoolContentFrom(
    address: Address,
    mediaObservationSignal?: AbortSignal,
  ): Promise<unknown> {
    if (mediaObservationSignal)
      return this.requestInternal(
        "txpool_contentFrom",
        [address],
        mediaObservationSignal,
      );
    return this.request("txpool_contentFrom", [address]);
  }
}

export async function assertRpcChain(
  rpc: Pick<BrowserEthereumRpc, "chainId">,
  expectedChainId: number,
  label = "RPC",
): Promise<void> {
  const actualChainId = await rpc.chainId();
  if (actualChainId !== expectedChainId) {
    throw new Error(
      `${label} network mismatch: expected chain ${expectedChainId}, received ${actualChainId}.`,
    );
  }
}

function isTxpoolTransaction(value: unknown): value is TxpoolTransaction {
  if (!value || typeof value !== "object") return false;
  const transaction = value as Partial<TxpoolTransaction>;
  return (
    isHex(transaction.hash ?? "", { strict: true }) &&
    isHex(transaction.input ?? "", { strict: true }) &&
    isHex(transaction.nonce ?? "", { strict: true }) &&
    isAddress(transaction.from ?? "")
  );
}

export function flattenTxpoolTransactions(value: unknown): TxpoolTransaction[] {
  if (isTxpoolTransaction(value)) return [value];
  if (Array.isArray(value)) return value.flatMap(flattenTxpoolTransactions);
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(flattenTxpoolTransactions);
  }
  return [];
}

export function directSessionUrl(
  origin: string,
  descriptor: DirectSessionDescriptor,
): string {
  const url = new URL("/listen", origin);
  url.searchParams.set("station", descriptor.sessionAddress);
  url.searchParams.set("stream", descriptor.streamId);
  url.searchParams.set("operator", descriptor.operator);
  url.searchParams.set("nonce", descriptor.nonceStart);
  url.searchParams.set("chain", String(descriptor.chainId));
  if (descriptor.funding) url.searchParams.set("fund", descriptor.funding);
  if (isMediaHintAuthor(descriptor.mediaHintAuthor))
    url.searchParams.set("nh", descriptor.mediaHintAuthor);
  if (isNodeLabel(descriptor.node))
    url.searchParams.set("node", descriptor.node);
  if (descriptor.transportMode === "classic-v2" && descriptor.classicEnd) {
    url.searchParams.set("transport", "classic-v2");
    url.searchParams.set("mediaEnd", descriptor.classicEnd.mediaNonceEnd);
    url.searchParams.set("release", descriptor.classicEnd.releaseHash);
    if (
      patioNetworkByChainId(descriptor.chainId)?.transport.closure?.mode ===
        "return-at-gap" &&
      descriptor.classicEnd.returnHash
    )
      url.searchParams.set("return", descriptor.classicEnd.returnHash);
  }
  return url.toString();
}

export function parseDirectSession(
  input: string | URLSearchParams,
): DirectSessionDescriptor | null {
  const params = typeof input === "string" ? new URLSearchParams(input) : input;
  const station = params.get("station");
  const streamId = params.get("stream");
  const operator = params.get("operator");
  const nonceStart = params.get("nonce");
  const chain = params.get("chain");
  if (!station || !streamId || !operator || !nonceStart || !chain) return null;
  if (!isAddress(station) || !isAddress(operator)) return null;
  if (
    !isHex(streamId, { strict: true }) ||
    streamId.length !== 34 ||
    !/^\d+$/.test(nonceStart) ||
    !/^\d+$/.test(chain)
  ) {
    return null;
  }
  const chainId = Number(chain);
  if (!Number.isSafeInteger(chainId) || !patioNetworkByChainId(chainId)) {
    return null;
  }
  const terminalMode = params.get("transport");
  let classicEnd: DirectSessionDescriptor["classicEnd"];
  if (terminalMode === "classic-v2") {
    const end = params.get("mediaEnd"),
      releaseHash = params.get("release");
    if (
      !end ||
      !/^\d+$/.test(end) ||
      !releaseHash ||
      !isHex(releaseHash) ||
      releaseHash.length !== 66 ||
      BigInt(end) <= BigInt(nonceStart) ||
      BigInt(end) - BigInt(nonceStart) >
        BigInt(patioNetworkByChainId(chainId)!.transport.maxWindowsPerEpoch)
    )
      return null;
    const returnHash = params.get("return");
    if (
      returnHash !== null &&
      (patioNetworkByChainId(chainId)?.transport.closure?.mode !==
        "return-at-gap" ||
        nonceStart !== "0" ||
        !/^0x[0-9a-f]{64}$/i.test(returnHash))
    )
      return null;
    classicEnd = {
      mediaNonceEnd: end,
      releaseHash,
      ...(returnHash ? { returnHash: returnHash as Hex } : {}),
    };
  } else if (terminalMode) return null; // public links never opt into retirement
  const funding = params.get("fund");
  // Strict: a link that names a hint author must name a well-formed one,
  // or its listeners would silently drop every relay hint.
  const mediaHintAuthor = params.get("nh");
  if (mediaHintAuthor !== null && !isMediaHintAuthor(mediaHintAuthor))
    return null;
  // Strict too: a link that names its node must name it well, or its
  // listeners would read some other node and hear nothing.
  const node = params.get("node");
  if (node !== null && !isNodeLabel(node)) return null;
  return {
    version: 1,
    chainId,
    operator: getAddress(operator),
    sessionAddress: getAddress(station),
    streamId,
    nonceStart,
    ...(classicEnd ? { transportMode: "classic-v2" as const, classicEnd } : {}),
    ...(isFundingHash(funding) ? { funding } : {}),
    ...(mediaHintAuthor !== null ? { mediaHintAuthor } : {}),
    ...(node !== null ? { node } : {}),
  };
}
