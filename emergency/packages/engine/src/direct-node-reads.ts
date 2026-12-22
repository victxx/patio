/** A listener's own reads of the network's public node: its session's pool
 * and hinted transactions by hash, without crossing Patio's route. On
 * 11 Nov 2026 the path to patio.fm stalled 20–45 s at a time while the node
 * answered in ~20 ms; and every listener's pool read ran a Vercel function.
 * Read-only and advisory: every packet is still validated in the browser
 * (signature recovered to the session), exactly as on the server path.
 * Patio's route stays the fallback and the source of bans, the directory,
 * end-of-stream evidence and hints (which the broadcaster also publishes to
 * the Nostr relays: nostr-media-hints.ts). */
import type { Address, Hex } from "viem";
import type { HintReads } from "./media-hint-receiver";
import { MAX_TRANSACTION_RESPONSE_CHARACTERS } from "./media-hints";

export type ListenerReadPath = "direct" | "server";

/** One direct read gives up after 4 s; the next poll is the retry. */
export const DIRECT_READ_TIMEOUT_MS = 4_000;
/** Direct pool reads that fail this many polls in a row move the session to
 * Patio's route. */
export const DIRECT_READ_FAILURE_LIMIT = 3;
/** After this long on Patio's route, one direct read is tried again. */
export const DIRECT_READ_RETRY_AFTER_MS = 30_000;
const DIRECT_READ_OFFER_TIMEOUT_MS = 3_000;
/** One session's account: at most 40 windows of the largest packet (~50 KB
 * of hex each), as on the server (MAX_ACCOUNT_POOL_BYTES). */
const MAX_POOL_RESPONSE_CHARACTERS = 4_000_000;

type Fetcher = typeof fetch;

/** Why a direct read failed; a static class, never a node's own message. */
export type DirectReadFailure =
  "timeout" | "network" | "http" | "rate-limit" | "malformed" | "rpc-error";

export class DirectReadError extends Error {
  constructor(readonly failure: DirectReadFailure) {
    super(`Direct read failed: ${failure}`);
    this.name = "DirectReadError";
  }
}

const isDeadline = (cause: unknown) =>
  cause instanceof Error && cause.name === "TimeoutError";

export function directReadFailure(cause: unknown): DirectReadFailure {
  return cause instanceof DirectReadError
    ? cause.failure
    : isDeadline(cause)
      ? "timeout"
      : "network";
}

/** A node URL this browser may read: https, no credential anywhere (no
 * userinfo, path token, port, query or fragment). The server already only
 * offers such a URL; this keeps a wrong answer from ever being fetched. */
export function parseDirectReadEndpoint(value: unknown): string | null {
  const url =
    value && typeof value === "object"
      ? (value as { url?: unknown }).url
      : undefined;
  if (typeof url !== "string" || url.length > 200) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" &&
      parsed.pathname === "/" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      !parsed.search &&
      !parsed.hash
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

/** Asks Patio's route, once, which node (if any) it reads and a browser may
 * read too. No session travels with the question. Anything but a clean
 * answer is null: the listener then reads through Patio, as before. */
export async function askDirectReadEndpoint(
  route: string,
  signal?: AbortSignal,
  fetcher: Fetcher = fetch,
): Promise<string | null> {
  try {
    const response = await fetcher(route, {
      method: "POST",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([
            signal,
            AbortSignal.timeout(DIRECT_READ_OFFER_TIMEOUT_MS),
          ])
        : AbortSignal.timeout(DIRECT_READ_OFFER_TIMEOUT_MS),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "patio_directRead",
        params: [],
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { result?: unknown };
    return parseDirectReadEndpoint(body.result);
  } catch {
    return null;
  }
}

/** Plain JSON-RPC to a public node: `content-type` is the only header the
 * node's CORS policy allows, so there are no Patio headers, no session in
 * the body and no credentials. One attempt per call, never a retry. */
export class DirectNodeReads {
  private requestId = 0;

  public constructor(
    public readonly endpoint: string,
    private readonly fetcher: Fetcher = fetch,
    private readonly timeoutMs = DIRECT_READ_TIMEOUT_MS,
  ) {}

  private async request(
    method: string,
    params: unknown[],
    limit: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const fetcher = this.fetcher;
    let text = "";
    try {
      const response = await fetcher(this.endpoint, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++this.requestId,
          method,
          params,
        }),
      });
      if (!response.ok)
        throw new DirectReadError(
          response.status === 429 ? "rate-limit" : "http",
        );
      // An unexpected answer must not hold an unbounded RPC dump.
      const reader = response.body?.getReader();
      if (!reader) throw new DirectReadError("malformed");
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
          if (text.length > limit) throw new DirectReadError("malformed");
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } catch (cause) {
      if (cause instanceof DirectReadError) throw cause;
      // The caller's own cancellation (a closed session) is not a failure
      // of the node: pass it through untouched.
      if (signal?.aborted) throw cause;
      throw new DirectReadError(deadline.aborted ? "timeout" : "network");
    }
    let envelope: { result?: unknown; error?: unknown };
    try {
      envelope = JSON.parse(text) as typeof envelope;
    } catch {
      throw new DirectReadError("malformed");
    }
    if (!envelope || typeof envelope !== "object")
      throw new DirectReadError("malformed");
    if (envelope.error) {
      const error = envelope.error as { code?: unknown; message?: unknown };
      throw new DirectReadError(
        error.code === 429 ||
          (typeof error.message === "string" &&
            /rate limit|too many requests|quota/i.test(error.message))
          ? "rate-limit"
          : "rpc-error",
      );
    }
    if (envelope.result === undefined) throw new DirectReadError("malformed");
    return envelope.result;
  }

  /** The node's chain; checked once before any of its reads is trusted. */
  public async chainId(signal?: AbortSignal): Promise<number> {
    const value = await this.request("eth_chainId", [], 1_000, signal);
    if (typeof value !== "string" || !/^0x[0-9a-f]{1,16}$/i.test(value))
      throw new DirectReadError("malformed");
    return Number(BigInt(value));
  }

  /** The session account's own pending and queued transactions. */
  public async pool(address: Address, signal?: AbortSignal): Promise<unknown> {
    const value = await this.request(
      "txpool_contentFrom",
      [address],
      MAX_POOL_RESPONSE_CHARACTERS,
      signal,
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new DirectReadError("malformed");
    return value;
  }

  /** A hinted transaction by hash; null while the node does not hold it. */
  public transaction(hash: Hex, signal?: AbortSignal): Promise<unknown> {
    return this.request(
      "eth_getTransactionByHash",
      [hash],
      MAX_TRANSACTION_RESPONSE_CHARACTERS,
      signal,
    );
  }

  /** Small canonical reads for end-of-stream evidence (emergency listener):
   * read-only methods only, and answers no larger than a block header. */
  public canonical(
    method: (typeof CANONICAL_READ_METHODS)[number],
    params: unknown[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!CANONICAL_READ_METHODS.includes(method))
      return Promise.reject(new DirectReadError("rpc-error"));
    return this.request(
      method,
      params,
      MAX_CANONICAL_RESPONSE_CHARACTERS,
      signal,
    );
  }
}

/** What canonical() may ask a node; never a send. */
export const CANONICAL_READ_METHODS = [
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
] as const;
/** A block with only its transaction hashes: thousands of them fit. */
const MAX_CANONICAL_RESPONSE_CHARACTERS = 512_000;

export type ReadPathChange = "fallback" | "recovered" | "retry-failed";

/** Empty direct pools in a row before the route is asked once whether the
 * node is blind; doubled after each check that finds the route empty too. */
export const EMPTY_DIRECT_POOL_CHECK_AFTER = 3;
const EMPTY_DIRECT_POOL_CHECK_MAX = 48;

/** Which path one session's pool reads take. Starts direct; a run of failed
 * polls moves it to Patio's route; after a while there, one direct read is
 * tried again and, if it answers, the session goes back. */
export class ListenerReadPathState {
  private mode: ListenerReadPath = "direct";
  private failures = 0;
  private serverSince = 0;

  public constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly failureLimit = DIRECT_READ_FAILURE_LIMIT,
    private readonly retryAfterMs = DIRECT_READ_RETRY_AFTER_MS,
  ) {}

  /** The path this session is on (a pending retry does not change it). */
  public get path(): ListenerReadPath {
    return this.mode;
  }

  /** Whether the next pool read should go to the node itself. */
  public tryDirect(): boolean {
    return (
      this.mode === "direct" ||
      this.now() - this.serverSince >= this.retryAfterMs
    );
  }

  public succeeded(): ReadPathChange | null {
    this.failures = 0;
    if (this.mode === "direct") return null;
    this.mode = "direct";
    return "recovered";
  }

  public failed(): ReadPathChange | null {
    if (this.mode === "server") {
      // The one retry failed: stay, and wait the whole interval again.
      this.serverSince = this.now();
      return "retry-failed";
    }
    if (++this.failures < this.failureLimit) return null;
    this.failures = 0;
    this.mode = "server";
    this.serverSince = this.now();
    return "fallback";
  }
}

/** One session's pool reads, one at a time (the caller's poll guard): from
 * the node itself while the session is on the direct path, or due its one
 * retry; otherwise, and whenever that read fails, through Patio's route
 * within the same poll, so a failed direct read never costs the poll. */
export function createListenerPoolReads(options: {
  /** The verified node, or null while direct reads are not available. */
  node: () => DirectNodeReads | null;
  /** Today's read through Patio's route (patio_listen). */
  server: () => Promise<unknown>;
  address: Address;
  /** The session's own cancellation; never counted as a node failure. */
  signal: AbortSignal;
  state?: ListenerReadPathState;
  /** Diagnostics only: a failed direct read or a change of path. */
  note?: (event: {
    readPath: ListenerReadPath;
    reason: ReadPathChange | "read-failed";
    errorClass?: DirectReadFailure;
  }) => void;
  /** The session's path changed (hint polling follows it). */
  changed?: () => void;
  /** A direct pool read answered: the node is healthy for lookups too. */
  answered?: () => void;
  /** Whether a pool holds none of this session's packets. With `blind`,
   * a run of empty direct pools is checked against the route. */
  isEmpty?: (content: unknown) => boolean;
  /** The node's pool stayed empty while the route held packets: the node
   * is blind to this broadcast (the caller stops reading it). */
  blind?: () => void;
}) {
  const state = options.state ?? new ListenerReadPathState();
  // A public node is many machines, and gapped packets stay on one of them
  // (13 Nov 2026). Its pool then answers, quickly and empty, for the whole
  // broadcast. On a fast line a hinted lookup's null shows that; on a weak
  // one every lookup times out first (18 Nov: 2 s round trips, 1.5 s lookup
  // budget), so the pool itself is checked: after a run of empty direct
  // pools, the route is asked once in the same poll. An empty pool is also
  // normal (Chiado drops packets from the pool at each block): every check
  // that finds the route empty too doubles the run before the next one.
  let emptyRun = 0;
  let emptyCheckAfter = EMPTY_DIRECT_POOL_CHECK_AFTER;
  return {
    state,
    async read(): Promise<{ content: unknown; path: ListenerReadPath }> {
      const node = options.node();
      if (node && state.tryDirect()) {
        try {
          const content = await node.pool(options.address, options.signal);
          options.answered?.();
          if (state.succeeded()) {
            options.note?.({ readPath: "direct", reason: "recovered" });
            options.changed?.();
          }
          if (options.isEmpty && options.blind) {
            if (!options.isEmpty(content)) emptyRun = 0;
            else if (++emptyRun >= emptyCheckAfter) {
              emptyRun = 0;
              // The route's failure is not the node's: keep the direct answer.
              const routed = await options.server().catch(() => null);
              if (routed !== null && !options.isEmpty(routed)) {
                options.blind();
                return { content: routed, path: "server" };
              }
              emptyCheckAfter = Math.min(
                emptyCheckAfter * 2,
                EMPTY_DIRECT_POOL_CHECK_MAX,
              );
            }
          }
          return { content, path: "direct" };
        } catch (cause) {
          if (options.signal.aborted) throw cause;
          const change = state.failed();
          options.note?.({
            readPath: change ? "server" : "direct",
            reason: change ?? "read-failed",
            errorClass: directReadFailure(cause),
          });
          if (change === "fallback") options.changed?.();
        }
      }
      return { content: await options.server(), path: "server" };
    },
  };
}

/** Hinted transactions by hash from the node while the session reads
 * direct; hints themselves always come from Patio's route (`server`), which
 * is also where a ban is enforced. A direct lookup that fails is answered by
 * the route instead, and so are the next ones until `direct()` says the node
 * is healthy again.
 *
 * A direct lookup that finds nothing is asked of the route too, once. A
 * hint only exists because the route saw the packet, and a public node is
 * many machines: queued (gapped) packets are not passed between them, so the
 * one a browser reaches can miss every packet the route's own machine holds
 * (13 Nov 2026: a desktop listener in Spain got null for 42 of 42 hinted
 * packets and heard nothing for 60 s, while patio.fm's route had them all).
 * When the route finds what the node did not, `missed` is told: the node is
 * blind to this broadcast. */
export function directHintReads(
  server: HintReads,
  node: () => DirectNodeReads | null,
  options: {
    /** Told when a direct lookup fails, so later ones can use the route. */
    failed?: (failure: DirectReadFailure) => void;
    /** Which path answered each lookup, for diagnostics only. */
    answered?: (hash: Hex, path: ListenerReadPath) => void;
    /** Told when the node had nothing for a hash the route then found. */
    missed?: (hash: Hex) => void;
  } = {},
): HintReads {
  return {
    hints: (signal) => server.hints(signal),
    transaction: async (hash, signal) => {
      const direct = node();
      if (direct) {
        let value: unknown;
        let answered = false;
        try {
          value = await direct.transaction(hash, signal);
          answered = true;
        } catch (cause) {
          // A stopped session is not a failure of the node.
          if (signal.aborted && !isDeadline(cause)) throw cause;
          options.failed?.(directReadFailure(cause));
          // Out of time for this attempt: the receiver's own retry follows,
          // and goes to the route.
          if (signal.aborted) throw cause;
        }
        if (answered && value !== null) {
          options.answered?.(hash, "direct");
          return value;
        }
        if (answered) {
          // Nothing on the node: the route, once (a failure here is the
          // route's, never counted against the node).
          const routed = await server.transaction(hash, signal);
          options.answered?.(hash, routed === null ? "direct" : "server");
          if (routed !== null) options.missed?.(hash);
          return routed;
        }
      }
      const value = await server.transaction(hash, signal);
      options.answered?.(hash, "server");
      return value;
    },
  };
}
