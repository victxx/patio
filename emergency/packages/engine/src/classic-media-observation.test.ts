import { describe, expect, it, vi } from "vitest";
import {
  dwellClassicMedia,
  observeClassicMedia,
  pacedAudioHoldMs,
} from "./classic-media-observation";
import type { Address, Hex } from "viem";

const address: Address = `0x${"11".repeat(20)}`;
const hash: Hex = `0x${"22".repeat(32)}`;
describe("advisory media observation (RPC doubles, no public sends)", () => {
  it("discards a result after the deadline even if the timer callback has not run yet", async () => {
    let time = 0;
    const onPoll = vi.fn();
    const onRead = vi.fn();
    await dwellClassicMedia(
      () => {
        time = 6001;
        return Promise.resolve("observed");
      },
      {
        pollMs: 750,
        minimumVisibleMs: 1500,
        fallbackMs: 6000,
        now: () => time,
        onPoll,
        onRead,
      },
    );
    expect(onPoll).toHaveBeenCalledExactlyOnceWith("cancelled", 1, 6001, 6001);
    expect(onRead).toHaveBeenCalledWith({ phase: "late-result-discarded" });
  });
  it("aborts a hung read at the original deadline and discards a late success", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (status: "observed") => void;
      let signal!: AbortSignal;
      const onRead = vi.fn();
      const onPoll = vi.fn();
      const pending = dwellClassicMedia(
        (readSignal) => {
          signal = readSignal;
          return new Promise((done) => {
            resolve = done;
          });
        },
        {
          pollMs: 750,
          minimumVisibleMs: 1500,
          fallbackMs: 6000,
          now: () => Date.now(),
          onRead,
          onPoll,
        },
      );
      await vi.advanceTimersByTimeAsync(6000);
      await pending;
      expect(signal.aborted).toBe(true);
      expect(onRead).toHaveBeenCalledWith({
        phase: "cancel-requested",
        reason: "deadline",
      });
      expect(onPoll).toHaveBeenCalledExactlyOnceWith(
        "cancelled",
        1,
        6000,
        6000,
      );
      resolve("observed");
      await vi.advanceTimersByTimeAsync(0);
      expect(onRead).toHaveBeenCalledWith({ phase: "late-result-discarded" });
      expect(onRead).toHaveBeenCalledWith({ phase: "settled" });
      expect(onPoll).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels disposed session reads without shortening fallback or publishing stale observations", async () => {
    vi.useFakeTimers();
    try {
      const owner = new AbortController();
      let signal!: AbortSignal;
      const observe = vi.fn((readSignal: AbortSignal) => {
        signal = readSignal;
        return new Promise<"observed">(() => {});
      });
      const onPoll = vi.fn();
      let finished = false;
      const pending = dwellClassicMedia(observe, {
        pollMs: 750,
        minimumVisibleMs: 1500,
        fallbackMs: 6000,
        signal: owner.signal,
        now: () => Date.now(),
        onPoll,
      }).then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      owner.abort();
      await vi.advanceTimersByTimeAsync(4999);
      expect(signal.aborted).toBe(true);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(observe).toHaveBeenCalledTimes(1);
      expect(onPoll).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the full visibility cushion near the deadline and tolerates diagnostic failures", async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      let signal!: AbortSignal;
      const pending = dwellClassicMedia(
        (readSignal) => {
          signal = readSignal;
          return new Promise<"observed">((resolve) =>
            setTimeout(() => resolve("observed"), 5500),
          );
        },
        {
          pollMs: 750,
          minimumVisibleMs: 1500,
          fallbackMs: 6000,
          now: () => Date.now(),
          onRead: () => {
            throw Error("diagnostics");
          },
          onPoll: () => {
            throw Error("diagnostics");
          },
        },
      ).then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(6000);
      expect(finished).toBe(false);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await pending;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not dispatch for an already disposed session, and consumes late read rejection", async () => {
    vi.useFakeTimers();
    try {
      const owner = new AbortController();
      owner.abort();
      const observe = vi.fn();
      const options = {
        pollMs: 750,
        minimumVisibleMs: 1500,
        fallbackMs: 6000,
        now: () => Date.now(),
      };
      const skipped = dwellClassicMedia(observe, {
        ...options,
        signal: owner.signal,
      });
      await vi.advanceTimersByTimeAsync(6000);
      await skipped;
      expect(observe).not.toHaveBeenCalled();
      let reject!: (cause: Error) => void;
      const onRead = vi.fn();
      const late = dwellClassicMedia(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
        { ...options, onRead },
      );
      await vi.advanceTimersByTimeAsync(6000);
      await late;
      reject(Error("late RPC failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(onRead).toHaveBeenCalledWith({ phase: "settled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not stall capture on an RPC read that never resolves", async () => {
    vi.useFakeTimers();
    try {
      const observe = vi.fn(() => new Promise<"observed">(() => {}));
      const pending = dwellClassicMedia(observe, {
        pollMs: 750,
        minimumVisibleMs: 1500,
        fallbackMs: 6000,
        now: () => Date.now(),
      });
      await vi.advanceTimersByTimeAsync(6000);
      await pending;
      expect(observe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("holds a visible candidate for a listener cushion instead of always waiting six seconds", async () => {
    let time = 0;
    const observe = vi
      .fn()
      .mockResolvedValueOnce("not-observed")
      .mockResolvedValueOnce("not-observed")
      .mockResolvedValue("observed");
    await dwellClassicMedia(observe, {
      pollMs: 750,
      minimumVisibleMs: 1500,
      fallbackMs: 6000,
      now: () => time,
      wait: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    });
    expect(time).toBe(3000);
    expect(observe).toHaveBeenCalledTimes(3);
  });
  it("keeps the fallback dwell and bounds reads when no candidate becomes visible", async () => {
    let time = 0;
    const observe = vi.fn().mockResolvedValue("read-failed");
    await dwellClassicMedia(observe, {
      pollMs: 750,
      minimumVisibleMs: 1500,
      fallbackMs: 6000,
      now: () => time,
      wait: (ms) => {
        time += ms;
        return Promise.resolve();
      },
    });
    expect(time).toBe(6000);
    expect(observe).toHaveBeenCalledTimes(8);
  });
  it("records only a matching transaction as observed", async () => {
    const rpc = {
      txpoolContentFrom: vi.fn(() =>
        Promise.resolve({
          queued: {
            "1": {
              hash,
              from: address,
              nonce: "0x1",
              input: "0xab",
            },
          },
          pending: {},
        }),
      ),
    };
    expect(await observeClassicMedia(rpc, address, hash)).toBe("observed");
    expect(rpc.txpoolContentFrom).toHaveBeenCalledWith(address);
  });
  it("does not poll 40 times or invent receipt on an empty snapshot", async () => {
    const rpc = {
      txpoolContentFrom: vi.fn(() =>
        Promise.resolve({ pending: {}, queued: {} }),
      ),
    };
    expect(await observeClassicMedia(rpc, address, hash)).toBe("not-observed");
    expect(rpc.txpoolContentFrom).toHaveBeenCalledTimes(1);
  });
  it("returns a distinct read failure without retrying submission", async () => {
    const rpc = {
      txpoolContentFrom: vi.fn(() => Promise.reject(new Error("rate limited"))),
    };
    expect(await observeClassicMedia(rpc, address, hash)).toBe("read-failed");
    expect(rpc.txpoolContentFrom).toHaveBeenCalledTimes(1);
  });
});

describe("paced audio hold", () => {
  const base = { cycleTargetMs: 4_500, minimumHoldMs: 1_000, backlog: false };
  it("keeps a fixed send-to-send cycle: fast sends hold longer, slow ones shorter", () => {
    expect(
      pacedAudioHoldMs({ ...base, sendStartedAt: 0, acknowledgedAt: 600 }),
    ).toBe(3_900);
    expect(
      pacedAudioHoldMs({ ...base, sendStartedAt: 0, acknowledgedAt: 3_000 }),
    ).toBe(1_500);
  });
  it("never holds less than the minimum, and drains a backlog at the minimum", () => {
    expect(
      pacedAudioHoldMs({ ...base, sendStartedAt: 0, acknowledgedAt: 8_000 }),
    ).toBe(1_000);
    expect(
      pacedAudioHoldMs({
        ...base,
        backlog: true,
        sendStartedAt: 0,
        acknowledgedAt: 600,
      }),
    ).toBe(1_000);
  });
});
