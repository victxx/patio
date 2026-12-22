/** Media hints over Nostr relays: a second path for the hash of each
 * accepted packet, beside Patio's route (11 Nov 2026). On Chiado the pool
 * view drops a gapped packet at the next block while the node keeps
 * answering it by hash, so without hints a listener misses packets; with
 * hints only on Patio's route, an unreachable patio.fm cost the audio even
 * though the node was fine.
 *
 * Discovery metadata only, as on the route: a hint is never media and never
 * evidence. The listener still fetches the transaction by hash and checks
 * that its signature recovers to the session (validateHintTransaction), so
 * a fake hint can never become media. It can still crowd real hints out of
 * the listener's per-second budget, so since 11 Nov 2026 the share link
 * pins the broadcast's Nostr public key (`nh`, made with the link) and a
 * listener with one accepts relay hints signed by that key alone. They are
 * untrusted input all the same: strict shape, sequences inside the
 * session's policy, deduped, and a bounded number acted on per second.
 *
 * No dependency on Patio's server routes: this module is meant to work in a
 * static client too (docs/emergency-mode.md, step 2). */
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
  type EventTemplate,
} from "nostr-tools/pure";
import { SimplePool } from "nostr-tools/pool";
import {
  MEDIA_HINT_TTL_SECONDS,
  parseMediaHint,
  type HintSession,
  type MediaHint,
} from "./media-hints";

/** Ephemeral (20000–29999): relays pass it on and do not store it. Beside
 * reactions (20047) and presence (20048). */
export const MEDIA_HINT_NOSTR_KIND = 20_049;
export const MEDIA_HINT_NOSTR_TAG = "patio-media-hint";
/** `{"v":1,"c":<chain>,"q":<sequence>,"h":"0x<64 hex>"}` is under 100. */
const MAX_CONTENT_CHARACTERS = 128;
const MAX_TAGS = 6;
/** A hint is useful for the route's 12 s; the rest allows for two clocks
 * that disagree. Older or further ahead is ignored without a lookup. */
export const NOSTR_HINT_MAX_AGE_SECONDS = MEDIA_HINT_TTL_SECONDS + 48;
export const NOSTR_HINT_FUTURE_SLACK_SECONDS = 60;
/** What a listener acts on from the relays: at most four new lookups in any
 * second. That is the route's own ceiling (MediaHintReceiver: two new
 * lookups per 500 ms poll), so a flood of fake hints costs the node or
 * Patio's route no more reads than a busy route poll would. The receiver
 * adds its own bounds: two such lookups at a time, three attempts each, and
 * a finite number per session. */
export const NOSTR_HINT_LOOKUPS_PER_SECOND = 4;
/** Identities remembered for deduplication; the oldest leave first. */
export const NOSTR_HINT_DEDUPE_CAPACITY = 4_096;
/** A relay that has not answered a publish by then counts as failed. */
export const NOSTR_HINT_PUBLISH_TIMEOUT_MS = 3_000;
/** Publishes still waiting on relays; beyond it a hint is skipped, so slow
 * relays can never pile work up behind the broadcast. */
export const NOSTR_HINT_PUBLISHES_IN_FLIGHT = 8;
const RESUBSCRIBE_AFTER_MS = 15_000;

export const MEDIA_HINT_RELAYS: readonly string[] = (
  process.env.NEXT_PUBLIC_PATIO_REACTION_RELAYS ??
  "wss://nos.lol,wss://relay.primal.net,wss://relay.snort.social"
)
  .split(",")
  .map((relay) => relay.trim())
  .filter((relay) => relay.startsWith("wss://"));

type HintIdentity = Pick<HintSession, "sessionAddress" | "streamId">;

/** The relay filter key for one broadcast: its session and stream. */
export function mediaHintNostrTopic(session: HintIdentity): string {
  return `${session.sessionAddress.toLowerCase()}:${session.streamId.toLowerCase()}`;
}

/** The unsigned event for one hint. Session and stream travel in the tag
 * relays filter by; the content is the rest, compact. */
export function encodeMediaHintEvent(
  hint: MediaHint,
  createdAtSeconds = Math.floor(Date.now() / 1_000),
): EventTemplate {
  return {
    kind: MEDIA_HINT_NOSTR_KIND,
    created_at: createdAtSeconds,
    tags: [
      ["t", MEDIA_HINT_NOSTR_TAG],
      ["d", mediaHintNostrTopic(hint)],
    ],
    content: JSON.stringify({
      v: 1,
      c: hint.chainId,
      q: hint.sequence,
      h: hint.transactionHash.toLowerCase(),
    }),
  };
}

/** The hint in a relay event for this session, or null. Never throws. With
 * `author` (the link's `nh`), an event by any other key is refused; the
 * relay pool has already checked the event's signature against its pubkey.
 * Without one (older links) any author is accepted. Either way the
 * transaction a hint points to is validated after the lookup. */
export function decodeMediaHintEvent(
  event: unknown,
  session: HintSession,
  nowSeconds = Math.floor(Date.now() / 1_000),
  author?: string,
): MediaHint | null {
  try {
    if (!event || typeof event !== "object") return null;
    const { kind, created_at, tags, content, pubkey } = event as Partial<Event>;
    if (
      (author !== undefined && pubkey !== author) ||
      kind !== MEDIA_HINT_NOSTR_KIND ||
      typeof created_at !== "number" ||
      !Number.isSafeInteger(created_at) ||
      created_at < nowSeconds - NOSTR_HINT_MAX_AGE_SECONDS ||
      created_at > nowSeconds + NOSTR_HINT_FUTURE_SLACK_SECONDS ||
      typeof content !== "string" ||
      content.length > MAX_CONTENT_CHARACTERS ||
      !Array.isArray(tags) ||
      tags.length > MAX_TAGS ||
      !tags.every(
        (tag) =>
          Array.isArray(tag) && tag.every((part) => typeof part === "string"),
      )
    )
      return null;
    const tagged = (name: string) =>
      tags.filter((tag) => tag[0] === name).map((tag) => tag[1]);
    const topics = tagged("d");
    if (
      topics.length !== 1 ||
      topics[0] !== mediaHintNostrTopic(session) ||
      !tagged("t").includes(MEDIA_HINT_NOSTR_TAG)
    )
      return null;
    const body = JSON.parse(content) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const { v, c, q, h } = body as Record<string, unknown>;
    if (
      Object.keys(body).sort().join() !== "c,h,q,v" ||
      v !== 1 ||
      typeof c !== "number" ||
      typeof q !== "number" ||
      typeof h !== "string"
    )
      return null;
    // Chain, sequence bound (the session's policy) and hash shape: exactly
    // the route's rules.
    return parseMediaHint(
      {
        version: 1,
        chainId: c,
        sessionAddress: session.sessionAddress,
        streamId: session.streamId,
        sequence: q,
        transactionHash: h,
      },
      session,
    );
  } catch {
    return null;
  }
}

export type NostrHintRefusal = "invalid" | "duplicate" | "rate-limited";

/** What a listener will act on: each (sequence, hash) once, and at most
 * `perSecond` new ones in any second. Keyed by both, so a fake hint that
 * names a real hash under another sequence cannot shadow the real one. */
export class NostrHintGate {
  private readonly known = new Set<string>();
  private admitted: number[] = [];

  public constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly perSecond = NOSTR_HINT_LOOKUPS_PER_SECOND,
    private readonly capacity = NOSTR_HINT_DEDUPE_CAPACITY,
  ) {}

  public admit(
    hint: Pick<MediaHint, "sequence" | "transactionHash">,
  ): "admitted" | "duplicate" | "rate-limited" {
    const key = `${hint.sequence}:${hint.transactionHash.toLowerCase()}`;
    if (this.known.has(key)) return "duplicate";
    const now = this.now();
    this.admitted = this.admitted.filter((at) => now - at < 1_000);
    // Not remembered: a refused hint may be admitted when it comes again.
    if (this.admitted.length >= this.perSecond) return "rate-limited";
    this.admitted.push(now);
    this.known.add(key);
    if (this.known.size > this.capacity)
      this.known.delete(this.known.values().next().value as string);
    return "admitted";
  }
}

/** The part of nostr-tools' SimplePool this module uses; tests inject one. */
export interface NostrHintRelayPool {
  publish(relays: string[], event: Event): Promise<string>[];
  subscribe(
    relays: string[],
    filter: {
      kinds: number[];
      "#d": string[];
      authors?: string[];
      limit: number;
    },
    params: { onevent(event: Event): void; onclose?(): void },
  ): { close(reason?: string): unknown };
  close(relays: string[]): void;
  ensureRelay?(url: string): Promise<unknown>;
}

export interface NostrHintPublishOutcome {
  sequence: number;
  hash: string;
  /** published: at least one relay took it. skipped: too many publishes
   * were still waiting on relays, so this one was never sent. */
  outcome: "published" | "failed" | "skipped";
  relays: number;
  relaysAccepted: number;
  /** Hostnames only, comma-separated; empty when every relay took it. */
  failedRelays: string;
  /** Until the first relay took it; absent when none did. */
  firstRelayMs?: number;
  /** Until every relay had answered or timed out. */
  durationMs: number;
}

const relayHost = (relay: string) => {
  try {
    return new URL(relay).hostname;
  } catch {
    return "invalid-relay";
  }
};

/** A broadcast's hint key: made when its share link is, before the link is
 * first shown or stored, and kept only in memory beside the session. The
 * link carries `publicKey` (`nh`); `secretKey` signs the hints. */
export function createMediaHintKey(): {
  secretKey: Uint8Array;
  publicKey: string;
} {
  const secretKey = generateSecretKey();
  return { secretKey, publicKey: getPublicKey(secretKey) };
}

export interface NostrHintPublisher {
  /** Fire and forget: returns at once, never throws, never rejects. */
  publish(hint: MediaHint): void;
  /** Lets publishes already on their way finish, then closes the relays. */
  close(): void;
}

/** One broadcast's publisher. The relay connections are opened once, here,
 * and closed by close(). Events are signed with a Nostr key made for this
 * broadcast alone and kept only in memory: never the session's key, never
 * stored. Pass the key whose public half the share link carries (`nh`);
 * without one a throwaway key is made, which listeners of an `nh` link
 * ignore. Relay failures and slowness stay inside: nothing is thrown into
 * the caller, and nothing waits on a relay. */
export function createNostrHintPublisher(
  options: {
    relays?: readonly string[];
    pool?: NostrHintRelayPool;
    secretKey?: Uint8Array;
    /** Diagnostics only. */
    outcome?: (outcome: NostrHintPublishOutcome) => void;
    timeoutMs?: number;
  } = {},
): NostrHintPublisher {
  const relays = [...(options.relays ?? MEDIA_HINT_RELAYS)];
  const timeoutMs = options.timeoutMs ?? NOSTR_HINT_PUBLISH_TIMEOUT_MS;
  const pending = new Set<Promise<void>>();
  let pool: NostrHintRelayPool | null = null;
  let secretKey: Uint8Array | null = null;
  let closed = false;
  const report = (outcome: NostrHintPublishOutcome) => {
    try {
      options.outcome?.(outcome);
    } catch {
      /* Diagnostics never reach the broadcast. */
    }
  };
  try {
    if (relays.length) {
      pool = options.pool ?? new SimplePool();
      secretKey = options.secretKey ?? generateSecretKey();
      // Connect before the first packet: its hint should not wait for a
      // handshake.
      for (const relay of relays)
        void Promise.resolve(pool.ensureRelay?.(relay)).catch(() => undefined);
    }
  } catch {
    pool = null;
  }

  const send = async (hint: MediaHint) => {
    const startedAt = performance.now();
    const base = {
      sequence: hint.sequence,
      hash: hint.transactionHash,
      relays: relays.length,
    };
    if (pending.size >= NOSTR_HINT_PUBLISHES_IN_FLIGHT) {
      report({
        ...base,
        outcome: "skipped",
        relaysAccepted: 0,
        failedRelays: "",
        durationMs: 0,
      });
      return;
    }
    const work = (async () => {
      let results: PromiseSettledResult<unknown>[] = [];
      let firstRelayMs: number | undefined;
      try {
        const event = finalizeEvent(encodeMediaHintEvent(hint), secretKey!);
        results = await Promise.allSettled(
          pool!.publish(relays, event).map((relay) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([
              relay.then((taken) => {
                firstRelayMs ??= performance.now() - startedAt;
                return taken;
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(Error("Relay publish timed out")),
                  timeoutMs,
                );
              }),
            ]).finally(() => clearTimeout(timer));
          }),
        );
      } catch {
        results = [];
      }
      const failed = relays.filter(
        (_, index) => results[index]?.status !== "fulfilled",
      );
      report({
        ...base,
        outcome: failed.length < relays.length ? "published" : "failed",
        relaysAccepted: relays.length - failed.length,
        failedRelays: failed.map(relayHost).join(","),
        ...(firstRelayMs !== undefined && failed.length < relays.length
          ? { firstRelayMs }
          : {}),
        durationMs: performance.now() - startedAt,
      });
    })();
    pending.add(work);
    await work.finally(() => pending.delete(work));
  };

  return {
    publish(hint) {
      if (closed || !pool || !secretKey) return;
      // Off the caller's stack: signing and the relays run after the send
      // path has moved on.
      void Promise.resolve()
        .then(() => send(hint))
        .catch(() => undefined);
    },
    close() {
      if (closed) return;
      closed = true;
      const owned = pool;
      secretKey = null;
      void Promise.resolve()
        .then(() => Promise.allSettled([...pending]))
        .then(() => owned?.close(relays))
        .catch(() => undefined);
    },
  };
}

export interface NostrHintSubscription {
  close(): void;
}

/** Hints for one session from the relays, handed to `onHint` after the
 * shape check and the gate. Unreachable relays change nothing: no hint
 * arrives, and the subscription is tried again later. */
export function subscribeNostrMediaHints(options: {
  session: HintSession;
  /** The link's `nh`: only events by this Nostr public key are acted on. */
  author?: string | undefined;
  onHint: (hint: MediaHint) => void;
  /** Diagnostics only: an event that was not acted on. */
  refused?: (reason: NostrHintRefusal) => void;
  relays?: readonly string[];
  pool?: NostrHintRelayPool;
  gate?: NostrHintGate;
  /** Wall clock in seconds, for the age check. */
  nowSeconds?: () => number;
  resubscribeAfterMs?: number;
}): NostrHintSubscription {
  const relays = [...(options.relays ?? MEDIA_HINT_RELAYS)];
  const gate = options.gate ?? new NostrHintGate();
  const nowSeconds =
    options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let subscription: { close(reason?: string): unknown } | null = null;
  let pool: NostrHintRelayPool | null = null;
  const refuse = (reason: NostrHintRefusal) => {
    try {
      options.refused?.(reason);
    } catch {
      /* Diagnostics never reach reception. */
    }
  };
  const onevent = (event: Event) => {
    if (closed) return;
    try {
      const hint = decodeMediaHintEvent(
        event,
        options.session,
        nowSeconds(),
        options.author,
      );
      if (!hint) return refuse("invalid");
      const verdict = gate.admit(hint);
      if (verdict !== "admitted") return refuse(verdict);
      options.onHint(hint);
    } catch {
      /* A relay event can never interrupt the listener. */
    }
  };
  const subscribe = () => {
    if (closed || !pool) return;
    try {
      subscription = pool.subscribe(
        relays,
        {
          kinds: [MEDIA_HINT_NOSTR_KIND],
          "#d": [mediaHintNostrTopic(options.session)],
          // Relays filter by author too, so fakes need not cross the wire;
          // onevent checks again, since a relay may ignore the filter.
          ...(options.author !== undefined
            ? { authors: [options.author] }
            : {}),
          // Ephemeral events have no history to ask for.
          limit: 0,
        },
        {
          onevent,
          onclose() {
            // Every relay closed it (or none was reachable): try again later.
            if (closed) return;
            clearTimeout(retry);
            retry = setTimeout(
              subscribe,
              options.resubscribeAfterMs ?? RESUBSCRIBE_AFTER_MS,
            );
          },
        },
      );
    } catch {
      subscription = null;
    }
  };
  try {
    if (relays.length) {
      pool =
        options.pool ??
        new SimplePool({ enableReconnect: true, enablePing: true });
      subscribe();
    }
  } catch {
    pool = null;
  }
  return {
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retry);
      try {
        void Promise.resolve(subscription?.close("Left Patio media hints"))
          .catch(() => undefined)
          .then(() => pool?.close(relays))
          .catch(() => undefined);
      } catch {
        /* Already closed. */
      }
    },
  };
}
