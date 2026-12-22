/** The emergency listener's reception: the session's pool and the relays'
 * hints, read straight from the node and relays the person chose, with
 * every packet validated exactly as the app validates it. No Patio route,
 * no keys, no sends. Everything a node or relay says is untrusted. */
import { packetFromHex, type DecodedPatioPacketV1 } from "@patio/protocol";
import type { Hex } from "viem";
import {
  flattenTxpoolTransactions,
  type DirectSessionDescriptor,
  type RpcReceipt,
  type RpcTransaction,
  type TxpoolTransaction,
} from "./direct-hoodi";
import { readClassicEnd } from "./classic-listener-end";
import type { DirectNodeReads } from "./direct-node-reads";
import {
  packetInSession,
  pooledTransactionSigned,
  type MediaHint,
} from "./media-hints";
import { MediaHintReceiver, type HintMetric } from "./media-hint-receiver";
import {
  subscribeNostrMediaHints,
  type NostrHintRelayPool,
  type NostrHintSubscription,
} from "./nostr-media-hints";
import { operatorFundedSession } from "./operator-proof";

/** The node reads this listener makes (DirectNodeReads; tests fake it). */
export type NodeReads = Pick<
  DirectNodeReads,
  "endpoint" | "chainId" | "pool" | "transaction" | "canonical"
>;

export type PacketSource = "pool" | "nostr";

export interface ReceivedPacket {
  packet: DecodedPatioPacketV1;
  transaction: TxpoolTransaction;
  source: PacketSource;
}

/** The node answers for this broadcast's chain, or why not. */
export async function checkNode(
  node: Pick<NodeReads, "chainId">,
  chainId: number,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const actual = await node.chainId(signal);
    return actual === chainId
      ? { ok: true }
      : {
          ok: false,
          reason: `This node is on chain ${actual}, but the broadcast is on chain ${chainId}.`,
        };
  } catch {
    return {
      ok: false,
      reason:
        "The node did not answer. Check the URL, or that it allows browser requests (CORS).",
    };
  }
}

export type OperatorProof = "verified" | "unverified" | "no-proof";

/** Whether the link's operator really funded this session: the funding
 * transaction the link names, fetched from the node and checked by its
 * signature (operator-proof.ts). Without `fund` the operator is a claim. */
export async function verifyOperator(
  node: Pick<NodeReads, "transaction">,
  session: DirectSessionDescriptor,
  signal?: AbortSignal,
): Promise<OperatorProof> {
  if (!session.funding) return "no-proof";
  try {
    const transaction = await node.transaction(session.funding, signal);
    return (await operatorFundedSession({
      transaction,
      fundingHash: session.funding,
      chainId: session.chainId,
      operator: session.operator,
      session: session.sessionAddress,
    }))
      ? "verified"
      : "unverified";
  } catch {
    return "unverified";
  }
}

export interface EndEvidence {
  ended: boolean;
  /** The session's mined nonce at the node's latest block. */
  nonce: bigint;
  /** The link's `return` transaction was checked and is the canonical
   * return of this session (classic-listener-end.ts). */
  returnConfirmed: boolean;
}

const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i;

/** The broadcast's end, from the chain alone: the session's nonce at the
 * latest block has moved past `nonceStart`, so the return (or release) at
 * the gap nonce is mined and nothing behind it can play. Never from an
 * empty pool. With the link's `return`, that transaction is checked too. */
export async function readEnd(
  node: Pick<NodeReads, "canonical" | "transaction">,
  session: DirectSessionDescriptor,
  signal?: AbortSignal,
): Promise<EndEvidence> {
  const count = await node.canonical(
    "eth_getTransactionCount",
    [session.sessionAddress, "latest"],
    signal,
  );
  if (typeof count !== "string" || !QUANTITY.test(count))
    throw Error("Invalid transaction count");
  const nonce = BigInt(count);
  if (nonce <= BigInt(session.nonceStart))
    return { ended: false, nonce, returnConfirmed: false };
  let returnConfirmed = false;
  if (session.classicEnd?.returnHash) {
    // The same canonical checks the app runs; there is no Patio route to
    // ask for a return hint, so only the link's own hash is used.
    const rpc = {
      receipt: (hash: Hex) =>
        node.canonical(
          "eth_getTransactionReceipt",
          [hash],
          signal,
        ) as Promise<RpcReceipt | null>,
      transaction: (hash: Hex) =>
        node.transaction(hash, signal) as Promise<RpcTransaction | null>,
      request: <T>(method: string, params: unknown[] = []) =>
        (method === "patio_getReturnHint"
          ? Promise.resolve(null)
          : node.canonical(
              method as Parameters<NodeReads["canonical"]>[0],
              params,
              signal,
            )) as Promise<T>,
    };
    try {
      const evidence = await readClassicEnd(rpc, session);
      returnConfirmed =
        evidence.ended &&
        evidence.reason ===
          "classic-funds-returned-not-seal-release-completion";
    } catch {
      returnConfirmed = false;
    }
  }
  return { ended: true, nonce, returnConfirmed };
}

/** Missing sequences between the lowest and highest received, as the app
 * counts them. */
export function packetGapCount(sequences: Iterable<number>): number {
  const ordered = [...sequences].toSorted((left, right) => left - right);
  let gaps = 0;
  for (let index = 1; index < ordered.length; index += 1)
    gaps += Math.max(0, ordered[index]! - ordered[index - 1]! - 1);
  return gaps;
}

/** The session's own media packets in a pool answer, each checked as the
 * app checks pool packets (sent by the session, its signature recovered to
 * the session) plus the bounds a hinted packet must meet (stream, window,
 * nonce, sequence, codec): ordered by sequence. Hashes in `seen` are
 * skipped and new ones are added. */
export async function validPoolPackets(
  content: unknown,
  session: DirectSessionDescriptor,
  seen: Set<string>,
): Promise<{ packets: ReceivedPacket[]; invalid: number }> {
  const packets: ReceivedPacket[] = [];
  let invalid = 0;
  for (const transaction of flattenTxpoolTransactions(content)) {
    if (transaction.from.toLowerCase() !== session.sessionAddress.toLowerCase())
      continue;
    const key = transaction.hash.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // The session's own release or return at the gap: not media.
    if (transaction.input === "0x") continue;
    try {
      const packet = packetFromHex(transaction.input);
      if (
        !packetInSession(packet, BigInt(transaction.nonce), session) ||
        !(await pooledTransactionSigned(
          transaction,
          session.chainId,
          session.sessionAddress,
        ))
      ) {
        invalid++;
        continue;
      }
      packets.push({
        packet,
        transaction: {
          hash: transaction.hash,
          from: session.sessionAddress,
          nonce: transaction.nonce,
          input: transaction.input,
        },
        source: "pool",
      });
    } catch {
      invalid++;
    }
  }
  packets.sort((left, right) => left.packet.sequence - right.packet.sequence);
  return { packets, invalid };
}

export type ListenerState =
  "connecting" | "waiting" | "live" | "ended" | "error";

export interface ListenerStats {
  packets: number;
  gaps: number;
  fromPool: number;
  fromNostr: number;
  invalid: number;
  hintsReceived: number;
  hintsRefused: number;
  polls: number;
  pollErrors: number;
  /** performance.now() of the newest packet, or null. */
  lastPacketAt: number | null;
}

/** Hint lookups that found the lane busy wait here, a few at a time. */
const MAX_WAITING_HINTS = 32;
const HINT_RETRY_MS = 250;
export const END_CHECK_MS = 6_000;

export interface EmergencyListenerOptions {
  session: DirectSessionDescriptor;
  node: NodeReads;
  relays: readonly string[];
  /** Each new, validated packet, once per sequence. */
  deliver: (received: ReceivedPacket) => void;
  /** State or numbers changed (for the page). */
  changed?: () => void;
  /** The end evidence, once. */
  ended?: (evidence: EndEvidence) => void;
  pollMs?: number;
  endCheckMs?: number;
  /** Tests: a relay pool instead of real sockets. */
  relayPool?: NostrHintRelayPool;
  /** Diagnostics only. */
  metric?: (value: HintMetric) => void;
}

/** One broadcast's reception. start() checks the node's chain first and
 * reads nothing else from a node on the wrong chain. */
export class EmergencyListener {
  public state: ListenerState = "connecting";
  public error: string | null = null;
  public readonly stats: ListenerStats = {
    packets: 0,
    gaps: 0,
    fromPool: 0,
    fromNostr: 0,
    invalid: 0,
    hintsReceived: 0,
    hintsRefused: 0,
    polls: 0,
    pollErrors: 0,
    lastPacketAt: null,
  };
  public endEvidence: EndEvidence | null = null;
  private readonly abort = new AbortController();
  private readonly seenHashes = new Set<string>();
  private readonly sequences = new Set<number>();
  private readonly waitingHints: MediaHint[] = [];
  private receiver: MediaHintReceiver | null = null;
  private hints: NostrHintSubscription | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private hintTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  public constructor(private readonly options: EmergencyListenerOptions) {}

  private get session() {
    return this.options.session;
  }

  private changed() {
    try {
      this.options.changed?.();
    } catch {
      /* The page never interrupts reception. */
    }
  }

  public async start(): Promise<void> {
    const check = await checkNode(
      this.options.node,
      this.session.chainId,
      this.abort.signal,
    );
    if (this.stopped) return;
    if (!check.ok) {
      this.state = "error";
      this.error = check.reason;
      this.changed();
      return;
    }
    this.state = "waiting";
    this.changed();
    const node = this.options.node;
    this.receiver = new MediaHintReceiver(
      this.session,
      {
        // No Patio route: hints come only from the relays, via offer().
        hints: () => Promise.resolve([]),
        transaction: (hash, signal) => node.transaction(hash, signal),
      },
      (packets) => {
        for (const { packet, transaction } of packets) {
          const key = transaction.hash.toLowerCase();
          if (this.seenHashes.has(key)) continue;
          this.seenHashes.add(key);
          this.accept({ packet, transaction, source: "nostr" });
        }
      },
      this.options.metric,
    );
    if (this.options.relays.length)
      this.hints = subscribeNostrMediaHints({
        session: this.session,
        author: this.session.mediaHintAuthor,
        relays: this.options.relays,
        ...(this.options.relayPool ? { pool: this.options.relayPool } : {}),
        onHint: (hint) => this.offer(hint),
        refused: () => {
          this.stats.hintsRefused++;
        },
      });
    this.schedulePoll(0);
    this.scheduleEndCheck(0);
  }

  private offer(hint: MediaHint) {
    if (this.stopped || !this.receiver) return;
    this.stats.hintsReceived++;
    if (
      this.seenHashes.has(hint.transactionHash.toLowerCase()) ||
      this.sequences.has(hint.sequence)
    )
      return;
    const result = this.receiver.offer(hint, "nostr");
    // Two lookups at a time: a third waits its turn rather than being lost
    // (its identity is already spent in the relay gate).
    if (result === "busy" && this.waitingHints.length < MAX_WAITING_HINTS) {
      this.waitingHints.push(hint);
      this.hintTimer ??= setTimeout(() => this.retryHints(), HINT_RETRY_MS);
    }
  }

  private retryHints() {
    this.hintTimer = undefined;
    const waiting = this.waitingHints.splice(0);
    for (const hint of waiting) this.offer(hint);
  }

  private accept(received: ReceivedPacket) {
    if (this.stopped || this.state === "ended") return;
    const { sequence } = received.packet;
    if (this.sequences.has(sequence)) return;
    this.sequences.add(sequence);
    this.stats.packets = this.sequences.size;
    this.stats.gaps = packetGapCount(this.sequences);
    this.stats.lastPacketAt = performance.now();
    if (received.source === "pool") this.stats.fromPool++;
    else this.stats.fromNostr++;
    this.state = "live";
    try {
      this.options.deliver(received);
    } catch {
      /* A playback failure never stops reception. */
    }
    this.changed();
  }

  private schedulePoll(delay: number) {
    if (this.stopped) return;
    this.pollTimer = setTimeout(() => void this.poll(), delay);
  }

  private async poll() {
    if (this.stopped) return;
    const startedAt = performance.now();
    try {
      const content = await this.options.node.pool(
        this.session.sessionAddress,
        this.abort.signal,
      );
      if (this.stopped) return;
      this.stats.polls++;
      const { packets, invalid } = await validPoolPackets(
        content,
        this.session,
        this.seenHashes,
      );
      this.stats.invalid += invalid;
      for (const packet of packets) this.accept(packet);
    } catch {
      if (this.stopped) return;
      this.stats.pollErrors++;
    }
    this.changed();
    const every = this.options.pollMs ?? 750;
    this.schedulePoll(Math.max(0, every - (performance.now() - startedAt)));
  }

  private scheduleEndCheck(delay: number) {
    if (this.stopped) return;
    this.endTimer = setTimeout(() => void this.checkEnd(), delay);
  }

  private async checkEnd() {
    if (this.stopped) return;
    let evidence: EndEvidence | null = null;
    try {
      evidence = await readEnd(
        this.options.node,
        this.session,
        this.abort.signal,
      );
    } catch {
      evidence = null; // No evidence either way; asked again later.
    }
    if (this.stopped) return;
    if (!evidence?.ended) {
      this.scheduleEndCheck(this.options.endCheckMs ?? END_CHECK_MS);
      return;
    }
    // Ended on chain: finish the lookups already started, then stop.
    clearTimeout(this.pollTimer);
    this.hints?.close();
    this.hints = null;
    await this.receiver?.drain();
    this.receiver?.stop();
    this.endEvidence = evidence;
    this.state = "ended";
    this.halt();
    try {
      this.options.ended?.(evidence);
    } catch {
      /* Presentation only. */
    }
    this.changed();
  }

  private halt() {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    clearTimeout(this.endTimer);
    clearTimeout(this.hintTimer);
    this.hints?.close();
    this.hints = null;
    this.receiver?.stop();
    this.abort.abort();
  }

  public stop() {
    if (this.stopped) return;
    this.halt();
  }
}
