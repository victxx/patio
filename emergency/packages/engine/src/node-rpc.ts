/** The broadcaster's one connection: plain JSON-RPC to the node the person
 * chose, with no Patio route in between. Reads are bounded and retried a
 * little; a raw transaction can only leave through `sendRawTransaction`,
 * which first runs the shared send policy (classic-send-policy.ts) and
 * refuses to send at all without one. A node's own error text never
 * reaches the page: only a fixed category does. */
import type { Address, Hex } from "viem";
import type { RpcReceipt, RpcTransaction } from "./direct-hoodi";

type Fetcher = typeof fetch;

/** Reads the page makes, and nothing else. */
const READS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_maxPriorityFeePerGas",
  "eth_getBlockByNumber",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getCode",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_estimateGas",
  "txpool_contentFrom",
]);

/** One session's pool: at most 40 windows of the largest packet. */
const MAX_POOL_CHARACTERS = 4_000_000;
const MAX_CHARACTERS = 1_000_000;
const READ_ATTEMPTS = 3;
/** As Patio's route: a send refused by a rate limit is tried again with the
 * identical bytes (same hash, so never a second transaction). */
const SEND_RATE_LIMIT_RETRIES = 2;

export type NodeErrorCategory =
  | "already-known"
  | "nonce-too-low"
  | "replacement-underpriced"
  | "insufficient-funds"
  | "fee-below-base"
  | "rate-limit"
  | "timeout"
  | "network"
  | "http"
  | "malformed"
  | "refused";

/** Messages chosen so submitKnownTransaction recognises the two that
 * matter ("already known", "nonce too low"). */
const MESSAGES: Record<NodeErrorCategory, string> = {
  "already-known": "The node says: already known.",
  "nonce-too-low": "The node says: nonce too low.",
  "replacement-underpriced": "The node refused the replacement fee.",
  "insufficient-funds": "The node reports insufficient funds.",
  "fee-below-base": "Network fees are above this broadcast's limit.",
  "rate-limit": "The node is busy (rate limit).",
  timeout: "The node did not answer in time.",
  network: "The node could not be reached.",
  http: "The node answered with an HTTP error.",
  malformed: "The node's answer was not valid.",
  refused: "The node refused the request.",
};

export class NodeRpcError extends Error {
  constructor(
    readonly category: NodeErrorCategory,
    readonly method: string,
  ) {
    super(MESSAGES[category]);
    this.name =
      category === "rate-limit" ? "TransientRpcError" : "NodeRpcError";
  }
}

export function classifyNodeError(message: unknown): NodeErrorCategory {
  const text = typeof message === "string" ? message.toLowerCase() : "";
  if (/(?:^|\W)(?:already known|known transaction)(?:$|\W)/.test(text))
    return "already-known";
  if (/nonce too low/.test(text)) return "nonce-too-low";
  if (/replacement.*underpriced|fee too low to replace/.test(text))
    return "replacement-underpriced";
  if (/insufficient funds/.test(text)) return "insufficient-funds";
  if (/max fee.*base fee|fee cap.*base fee|^transaction underpriced/.test(text))
    return "fee-below-base";
  if (/rate limit|too many requests|quota/.test(text)) return "rate-limit";
  return "refused";
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface NodeRpcOptions {
  /** Runs before every raw transaction; throws to refuse it. */
  policy?: (raw: Hex) => Promise<void>;
  fetcher?: Fetcher;
  timeoutMs?: number;
  retryDelayMs?: number;
}

export class NodeRpc {
  private requestId = 0;
  private knownChain: string | null = null;
  private readonly fetcher: Fetcher;

  public constructor(
    public readonly endpoint: string,
    private readonly options: NodeRpcOptions = {},
  ) {
    this.fetcher = options.fetcher ?? ((...args) => fetch(...args));
  }

  /** A copy that sends only through `policy`. */
  public withPolicy(policy: (raw: Hex) => Promise<void>): NodeRpc {
    return new NodeRpc(this.endpoint, { ...this.options, policy });
  }

  private async call(
    method: string,
    params: unknown[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 15_000);
    const limit =
      method === "txpool_contentFrom" ? MAX_POOL_CHARACTERS : MAX_CHARACTERS;
    let response: Response;
    try {
      response = await this.fetcher(this.endpoint, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++this.requestId,
          method,
          params,
        }),
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new NodeRpcError(deadline.aborted ? "timeout" : "network", method);
    }
    if (response.status === 429) throw new NodeRpcError("rate-limit", method);
    let text = "";
    try {
      const reader = response.body?.getReader();
      if (!reader) throw new NodeRpcError("malformed", method);
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
          if (text.length > limit) throw new NodeRpcError("malformed", method);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } catch (cause) {
      if (cause instanceof NodeRpcError) throw cause;
      if (signal?.aborted) throw cause;
      throw new NodeRpcError(deadline.aborted ? "timeout" : "network", method);
    }
    let envelope: { result?: unknown; error?: { message?: unknown } };
    try {
      envelope = JSON.parse(text) as typeof envelope;
    } catch {
      throw new NodeRpcError(response.ok ? "malformed" : "http", method);
    }
    if (envelope?.error)
      throw new NodeRpcError(classifyNodeError(envelope.error.message), method);
    if (!response.ok) throw new NodeRpcError("http", method);
    if (!envelope || envelope.result === undefined)
      throw new NodeRpcError("malformed", method);
    return envelope.result;
  }

  /** A read. A rate limit, a timeout or a dropped connection is tried
   * again a couple of times; nothing else is. */
  public async request<T>(
    method: string,
    params: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    if (!READS.has(method)) throw new NodeRpcError("refused", method);
    if (method === "eth_chainId" && this.knownChain)
      return this.knownChain as T;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.call(method, params, signal);
        if (method === "eth_chainId" && typeof result === "string")
          this.knownChain = result;
        return result as T;
      } catch (cause) {
        if (
          attempt + 1 >= READ_ATTEMPTS ||
          signal?.aborted ||
          !(cause instanceof NodeRpcError) ||
          !["rate-limit", "timeout", "network"].includes(cause.category)
        )
          throw cause;
        await wait((this.options.retryDelayMs ?? 400) * 2 ** attempt);
      }
    }
  }

  /** The only way out for a signed transaction: the policy first, then one
   * send (repeated with the same bytes only after a rate limit). */
  public async sendRawTransaction(raw: Hex): Promise<Hex> {
    const policy = this.options.policy;
    if (!policy) throw new NodeRpcError("refused", "eth_sendRawTransaction");
    await policy(raw);
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.call("eth_sendRawTransaction", [raw])) as Hex;
      } catch (cause) {
        if (
          attempt >= SEND_RATE_LIMIT_RETRIES ||
          !(cause instanceof NodeRpcError) ||
          cause.category !== "rate-limit"
        )
          throw cause;
        await wait((this.options.retryDelayMs ?? 400) * 2 ** attempt);
      }
    }
  }

  public async chainId(): Promise<number> {
    return Number(BigInt(await this.request<Hex>("eth_chainId")));
  }

  public async latestBaseFee(): Promise<bigint> {
    const block = await this.request<{ baseFeePerGas?: Hex }>(
      "eth_getBlockByNumber",
      ["latest", false],
    );
    if (!block?.baseFeePerGas) throw new NodeRpcError("malformed", "block");
    return BigInt(block.baseFeePerGas);
  }

  public async priorityFee(): Promise<bigint> {
    return BigInt(await this.request<Hex>("eth_maxPriorityFeePerGas"));
  }

  public async blockNumber(): Promise<bigint> {
    return BigInt(await this.request<Hex>("eth_blockNumber"));
  }

  public async latestTransactionCount(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getTransactionCount", [address, "latest"]),
    );
  }

  public async pendingTransactionCount(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getTransactionCount", [address, "pending"]),
    );
  }

  public async balance(address: Address): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_getBalance", [address, "latest"]),
    );
  }

  public async code(address: Address): Promise<Hex> {
    return this.request<Hex>("eth_getCode", [address, "latest"]);
  }

  public async estimateGas(input: {
    from: Address;
    to: Address;
    value: bigint;
    data?: Hex;
  }): Promise<bigint> {
    return BigInt(
      await this.request<Hex>("eth_estimateGas", [
        {
          from: input.from,
          to: input.to,
          value: `0x${input.value.toString(16)}`,
          data: input.data ?? "0x",
        },
        "latest",
      ]),
    );
  }

  public receipt(hash: Hex): Promise<RpcReceipt | null> {
    return this.request<RpcReceipt | null>("eth_getTransactionReceipt", [hash]);
  }

  public transaction(hash: Hex): Promise<RpcTransaction | null> {
    return this.request<RpcTransaction | null>("eth_getTransactionByHash", [
      hash,
    ]);
  }

  public txpoolContentFrom(
    address: Address,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.request("txpool_contentFrom", [address], signal);
  }
}
