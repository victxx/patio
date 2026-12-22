import type { Address, Hex } from "viem";
import { advisoryReadAbort } from "./advisory-read-abort";
import {
  flattenTxpoolTransactions,
  type BrowserEthereumRpc,
} from "./direct-hoodi";

/** Advisory snapshot AFTER an acknowledged media submission. Not a delivery
 * receipt, not a resend policy, and never sufficient to release the gap nonce.
 * Missing/failed observation must not stall the recording queue for 40 polls.
 * Seal observation before release keeps its separate, mandatory check. */
export async function observeClassicMedia(
  rpc: Pick<BrowserEthereumRpc, "txpoolContentFrom">,
  account: Address,
  hash: Hex,
  signal?: AbortSignal,
): Promise<"observed" | "not-observed" | "read-failed" | "cancelled"> {
  try {
    signal?.throwIfAborted();
    const content = await (signal
      ? rpc.txpoolContentFrom(account, signal)
      : rpc.txpoolContentFrom(account));
    signal?.throwIfAborted();
    return flattenTxpoolTransactions(content).some(
      (tx) => tx.hash.toLowerCase() === hash.toLowerCase(),
    )
      ? "observed"
      : "not-observed";
  } catch {
    return signal?.aborted ? "cancelled" : "read-failed";
  }
}

/** Paced audio hold: aim each packet at a fixed send-to-send cycle so slow
 * sends shorten the hold instead of stretching every cycle, and fast sends
 * leave the packet visible longer. Never below the minimum after the
 * acknowledgement; with a backlog, only the minimum until the queue drains. */
export function pacedAudioHoldMs(input: {
  sendStartedAt: number;
  acknowledgedAt: number;
  cycleTargetMs: number;
  minimumHoldMs: number;
  backlog: boolean;
}): number {
  if (input.backlog) return input.minimumHoldMs;
  return Math.max(
    input.minimumHoldMs,
    input.sendStartedAt + input.cycleTargetMs - input.acknowledgedAt,
  );
}

/** Reuse the queued candidate's dwell for bounded read-only observation.
 * By default, visibility starts a listener cushion and missing visibility
 * keeps the fallback. An explicit accepted hold decouples dwell from the
 * broadcaster's pool view. Neither policy authorizes a release. */
export interface AdvisoryMediaReadMetric {
  phase: "started" | "settled" | "cancel-requested" | "late-result-discarded";
  reason?: "deadline" | "session-disposed";
}

export async function dwellClassicMedia(
  observe: (signal: AbortSignal) => ReturnType<typeof observeClassicMedia>,
  options: {
    pollMs: number;
    minimumVisibleMs: number;
    fallbackMs: number;
    /** Hold from acknowledged send, even if observed early or never observed.
     * No extra cushion after visibility; only for the opted-in audio profile. */
    acceptedHoldMs?: number;
    /** Session ownership; a normal Stop retains queued media's dwell. */
    signal?: AbortSignal;
    onRead?: (metric: AdvisoryMediaReadMetric) => void;
    onPoll?: (
      status: Awaited<ReturnType<typeof observeClassicMedia>>,
      attempt: number,
      elapsedMs: number,
      pollDurationMs: number,
    ) => void;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  const deadline = started + (options.acceptedHoldMs ?? options.fallbackMs);
  const metric = (value: AdvisoryMediaReadMetric) => {
    try {
      options.onRead?.(value);
    } catch {
      /* Advisory only. */
    }
  };
  let attempt = 0;
  while (now() < deadline) {
    if (options.signal?.aborted) {
      // Losing optional read ownership must not shorten the original hold or
      // let an unmount bypass queued media before the normal cleanup path.
      await wait(Math.max(0, deadline - now()));
      return;
    }
    const pollStarted = now();
    const read = advisoryReadAbort(
      Math.max(1, deadline - now()),
      options.signal,
    );
    let cancel!: () => void;
    const cancelled = new Promise<"cancelled">((resolve) => {
      cancel = () => {
        metric({
          phase: "cancel-requested",
          reason: options.signal?.aborted ? "session-disposed" : "deadline",
        });
        resolve("cancelled");
      };
      read.signal.addEventListener("abort", cancel, { once: true });
    });
    metric({ phase: "started" });
    // Consume late rejection too. Even a non-cooperative read cannot report a
    // stale observation, reject unhandled, or trigger a send/release here.
    const pending = Promise.resolve()
      .then(() => {
        if (read.signal.aborted) return "cancelled" as const;
        return observe(read.signal);
      })
      .then(
        (result) => {
          const expired = read.signal.aborted || now() >= deadline;
          if (expired && result !== "cancelled")
            metric({ phase: "late-result-discarded" });
          return expired ? ("cancelled" as const) : result;
        },
        () =>
          read.signal.aborted
            ? ("cancelled" as const)
            : ("read-failed" as const),
      )
      .finally(() => metric({ phase: "settled" }));
    let result: Awaited<ReturnType<typeof observeClassicMedia>>;
    try {
      result = await Promise.race([pending, cancelled]);
    } finally {
      read.signal.removeEventListener("abort", cancel);
      read.dispose();
    }
    if (!options.signal?.aborted) {
      try {
        options.onPoll?.(
          result,
          ++attempt,
          now() - started,
          now() - pollStarted,
        );
      } catch {
        /* Advisory only. */
      }
    }
    if (result === "observed" && now() < deadline) {
      await wait(
        options.acceptedHoldMs === undefined
          ? options.minimumVisibleMs
          : Math.max(0, deadline - now()),
      );
      return;
    }
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(options.pollMs, remaining));
  }
}
