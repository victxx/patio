import { betaRpcForChainId } from "./hoodi-beta";
import {
  MAX_TRANSACTION_RESPONSE_CHARACTERS,
  MEDIA_HINT_SLOTS,
  mediaHintPolicy,
  parseMediaHint,
  validateHintTransaction,
  type MediaHint,
  type HintSession,
} from "./media-hints";
import {
  BROADCAST_REMOVED,
  type DirectSessionDescriptor,
} from "./direct-hoodi";
import { startObserverPolling } from "./observer-polling";

type Recovered = Awaited<ReturnType<typeof validateHintTransaction>>;
/** Where a hint came from: Patio's route, or the Nostr relays
 * (nostr-media-hints.ts). */
export type HintSource = "route" | "nostr";
/** Hints offered by the relays that are being looked up at one time. */
export const OFFERED_HINT_LOOKUPS_IN_FLIGHT = 2;
export type HintOfferResult =
  "started" | "duplicate" | "busy" | "spent" | "invalid";
export interface HintReads {
  hints(signal: AbortSignal): Promise<unknown>;
  transaction(
    hash: MediaHint["transactionHash"],
    signal: AbortSignal,
  ): Promise<unknown>;
}
export interface HintMetric {
  sequence: number;
  hash: string;
  attempts: number;
  nulls: number;
  /** Per-attempt read timeouts; counted like nulls and retried within the bound. */
  timeouts?: number;
  durationMs: number;
  status: string;
  phase?: "read" | "validation";
  errorClass?: string;
  signatureNormalized?: boolean;
  /** Absent in reports from before hints also came over Nostr: the route. */
  source?: HintSource;
}

const validationFailureClasses: Readonly<Record<string, string>> = {
  "Invalid transaction response": "transaction-response",
  "Invalid transaction quantity": "transaction-quantity",
  "Transaction identity mismatch": "transaction-identity",
  "Invalid transaction signature scalar": "signature-scalar",
  "Packet identity mismatch": "packet-identity",
  "Invalid signature parity": "signature-parity",
  "Transaction hash/signature mismatch": "signature-mismatch",
  "Unknown transaction inclusion state": "inclusion-state",
};

/** Per-attempt RPC read budget. 900 ms timed out on every Amoy lookup observed
 * on 21 Oct (fef7d7a4); proxied hash reads need more headroom. A lookup that
 * runs out of time gets twice the budget on its next attempt (1.5, 3, 6 s):
 * on a weak line (18 Nov 2026: 2 s round trips, 400 kbps, a ~40 KB packet)
 * no lookup ever finished inside 1.5 s, so no hinted packet ever arrived. */
export const HINT_LOOKUP_ATTEMPT_TIMEOUT_MS = 1500;

/** Read-only receiver. No sender, wallet, financial or cleanup capability.
 * One hint read + at most two concurrent lookups, three attempts/hash (a
 * timed-out read counts as an attempt and is retried; other errors stop), bounded
 * identities/session. No payload cache. A null/expired hint is not a packet.
 *
 * Hints from a second, untrusted source (the Nostr relays) enter through
 * offer(): the same lookup and validation, in a lane of their own (two at a
 * time, so a flood there never holds up the route's lookups), and deduped
 * against the route: a packet one source delivered is not looked up again
 * for the other.
 */
export class MediaHintReceiver {
  private readonly abort = new AbortController();
  private readonly seen = new Set<string>();
  /** (sequence, hash) pairs already offered; each is looked up once. */
  private readonly offered = new Set<string>();
  /** Hashes of offered hints being looked up now. */
  private readonly offeredInFlight = new Set<string>();
  private readonly offers = new Set<Promise<void>>();
  private polls = 0;
  private current: Promise<boolean> | undefined;
  constructor(
    private readonly session: HintSession,
    private readonly reads: HintReads,
    private readonly deliver: (
      packets: Recovered[],
      source: HintSource,
    ) => void,
    private readonly metric: (value: HintMetric) => void = () => {},
    /** Patio's route refused this stream's hints: it was removed (banned).
     * With pool reads going to the node itself, this is where a ban lands. */
    private readonly removed: () => void = () => {},
  ) {}
  /** No hint poll will reach Patio's route any more (stopped, or the
   * session's bounded poll budget is spent). */
  get spent(): boolean {
    const policy = mediaHintPolicy(this.session);
    return (
      this.abort.signal.aborted || !policy || this.polls >= policy.maximumPolls
    );
  }
  poll(): Promise<boolean> {
    if (this.abort.signal.aborted) return Promise.resolve(true);
    if (this.current) return this.current;
    const policy = mediaHintPolicy(this.session);
    if (!policy || this.polls++ >= policy.maximumPolls)
      return Promise.resolve(true);
    this.current = this.run().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }
  /** A hint from the relays. Untrusted: anyone can publish one. It is
   * looked up only if its sequence has not been handled (by the route, or by
   * an earlier offer that validated) and this exact (sequence, hash) was not
   * offered before; a lookup that finds nothing, or a transaction that is
   * not the session's, leaves the sequence open, so a fake hint cannot make
   * the listener skip the real one. Bounded: two lookups at a time, and over
   * the session no more than the route's own polls could ever start (two per
   * poll). The caller bounds how many are offered per second. */
  offer(value: unknown, source: HintSource = "nostr"): HintOfferResult {
    const policy = mediaHintPolicy(this.session);
    if (this.spent || !policy) return "spent";
    let hint: MediaHint;
    try {
      hint = parseMediaHint(value, this.session);
    } catch {
      return "invalid";
    }
    const sequence = String(hint.sequence);
    const hash = hint.transactionHash.toLowerCase();
    const key = `${sequence}:${hash}`;
    if (this.seen.has(sequence) || this.offered.has(key)) return "duplicate";
    if (this.offered.size >= policy.maximumPolls * 2) return "spent";
    if (this.offeredInFlight.size >= OFFERED_HINT_LOOKUPS_IN_FLIGHT)
      return "busy";
    this.offered.add(key);
    this.offeredInFlight.add(hash);
    const work: Promise<void> = this.lookup(hint, source)
      .then((packet) => {
        if (!packet || this.abort.signal.aborted || this.seen.has(sequence))
          return;
        // Validated: the route need not look this sequence up again.
        this.seen.add(sequence);
        this.deliver([packet], source);
      })
      .catch(() => undefined)
      .finally(() => {
        this.offeredInFlight.delete(hash);
        this.offers.delete(work);
      });
    this.offers.add(work);
    return "started";
  }
  /** Canonical end waits only for already-started bounded reads, then drains. */
  async drain() {
    await Promise.all([this.current, ...this.offers]);
  }
  stop() {
    this.abort.abort();
  }
  private async run() {
    try {
      const values = await this.reads.hints(
        AbortSignal.any([this.abort.signal, AbortSignal.timeout(1000)]),
      );
      if (this.abort.signal.aborted) return true;
      if (!Array.isArray(values) || values.length > MEDIA_HINT_SLOTS)
        throw Error("Invalid hint list");
      const hints = new Map<number, MediaHint>();
      for (const value of values) {
        try {
          const h = parseMediaHint(value, this.session);
          // A relay hint for this very transaction is being looked up now:
          // leave it for the next poll, when that lookup has delivered it
          // (then it is skipped) or found nothing (then the route tries).
          if (
            !this.seen.has(String(h.sequence)) &&
            !this.offeredInFlight.has(h.transactionHash.toLowerCase())
          )
            hints.set(h.sequence, h);
        } catch {
          /* Invalid hints cannot spend RPC lookup budget. */
        }
      }
      // Late listeners prefer recent live data, not a stalled replay queue.
      const ordered = [...hints.values()].sort(
        (a, b) => a.sequence - b.sequence,
      );
      const selected = ordered.slice(-2);
      for (const old of ordered.slice(0, -2))
        this.seen.add(String(old.sequence));
      const packets = await Promise.all(
        selected.map(async (hint) => {
          const key = String(hint.sequence);
          if (
            this.seen.has(key) ||
            this.seen.size >= mediaHintPolicy(this.session)!.capacity
          )
            return null;
          this.seen.add(key);
          return this.lookup(hint, "route");
        }),
      );
      if (!this.abort.signal.aborted)
        this.deliver(
          packets
            .filter((p): p is Recovered => p !== null)
            .sort((a, b) => a.packet.sequence - b.packet.sequence),
          "route",
        );
      return true;
    } catch (cause) {
      if (
        cause instanceof Error &&
        cause.message === BROADCAST_REMOVED &&
        !this.abort.signal.aborted
      ) {
        // Stop asking, and tell the player: the stream ends for this listener.
        this.abort.abort();
        this.removed();
        return true;
      }
      return false;
    } // Existing poller backs off; never switch provider.
  }
  private async lookup(
    hint: MediaHint,
    source: HintSource,
  ): Promise<Recovered | null> {
    const start = performance.now();
    const metric: HintMetric = {
      sequence: hint.sequence,
      hash: hint.transactionHash,
      attempts: 0,
      nulls: 0,
      durationMs: 0,
      status: "not-found",
      source,
    };
    try {
      let attemptTimeoutMs = HINT_LOOKUP_ATTEMPT_TIMEOUT_MS;
      for (let i = 0; i < 3 && !this.abort.signal.aborted; i++) {
        metric.attempts++;
        metric.phase = "read";
        let value: unknown;
        try {
          value = await this.reads.transaction(
            hint.transactionHash,
            AbortSignal.any([
              this.abort.signal,
              AbortSignal.timeout(attemptTimeoutMs),
            ]),
          );
        } catch (cause) {
          // A slow read is not a refusal: the next attempt may reach a backend
          // that holds the queued candidate. Other errors (429, invalid) still
          // stop this hash at once, so there is no retry storm.
          if (
            this.abort.signal.aborted ||
            !(cause instanceof Error && cause.name === "TimeoutError") ||
            i === 2
          )
            throw cause;
          metric.timeouts = (metric.timeouts ?? 0) + 1;
          attemptTimeoutMs *= 2;
          value = undefined;
        }
        if (this.abort.signal.aborted) {
          metric.status = "stopped";
          return null;
        }
        if (value !== null && value !== undefined) {
          metric.phase = "validation";
          const validated = await validateHintTransaction(
            value,
            hint,
            this.session,
          );
          metric.status = validated.status;
          metric.signatureNormalized = validated.signatureNormalized;
          return validated;
        }
        if (value === null) metric.nulls++;
        if (i < 2)
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              this.abort.signal.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, 150);
            this.abort.signal.addEventListener("abort", done, { once: true });
          });
      }
    } catch (cause) {
      metric.status = this.abort.signal.aborted
        ? "stopped"
        : "invalid-or-read-failed";
      metric.errorClass = this.abort.signal.aborted
        ? "session-stopped"
        : metric.phase === "validation"
          ? (validationFailureClasses[
              cause instanceof Error ? cause.message : ""
            ] ?? "transaction-validation")
          : cause instanceof Error && cause.name === "TimeoutError"
            ? "read-timeout"
            : "read-failed";
    } finally {
      metric.durationMs = performance.now() - start;
      this.metric(metric);
    }
    return null;
  }
}

/** Same-origin, same pinned service. No URL/method parameter from an announcement. */
export function betaHintReads(descriptor: DirectSessionDescriptor): HintReads {
  if (!mediaHintPolicy(descriptor)) throw Error("Unsupported hint session");
  const endpoint = betaRpcForChainId(descriptor.chainId);
  const request = async (body: object, signal: AbortSignal) => {
    const response = await fetch(endpoint, {
      method: "POST",
      cache: "no-store",
      signal,
      headers: {
        "content-type": "application/json",
        // Lets the route share identical advisory lookups across listeners.
        "x-patio-listener-read": "1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        session: { descriptor },
        ...body,
      }),
    });
    // A banned stream: Patio's route answers its listeners 451.
    if (response.status === 451) throw Error(BROADCAST_REMOVED);
    if (!response.ok) throw Error("Hash read unavailable");
    // Do not allow an unexpected response to retain an unbounded RPC dump.
    const reader = response.body?.getReader();
    if (!reader) throw Error("Missing hash response");
    let text = "";
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (text.length > MAX_TRANSACTION_RESPONSE_CHARACTERS)
          throw Error("Oversized hash response");
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const envelope = JSON.parse(text) as { result?: unknown; error?: unknown };
    if (envelope.error || envelope.result === undefined)
      throw Error("Hash read failed");
    return envelope.result;
  };
  return {
    hints: (signal) => request({ action: "media-hints" }, signal),
    transaction: (hash, signal) =>
      request({ method: "eth_getTransactionByHash", params: [hash] }, signal),
  };
}

/** Hints delivered by the listener's combined read (patio_listen). While
 * inbox() returns undefined, hints are read from the network as before. */
export function inboxHintReads(
  network: HintReads,
  inbox: () => unknown,
): HintReads {
  return {
    hints: (signal) => {
      const value = inbox();
      return value === undefined
        ? network.hints(signal)
        : Promise.resolve(value);
    },
    transaction: (hash, signal) => network.transaction(hash, signal),
  };
}

export function startMediaHints(receiver: MediaHintReceiver, intervalMs = 500) {
  const stopPolling = startObserverPolling(() => receiver.poll(), intervalMs);
  return {
    pause: stopPolling,
    stop: () => {
      stopPolling();
      receiver.stop();
    },
  };
}
