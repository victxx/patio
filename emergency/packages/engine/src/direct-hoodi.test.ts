import { describe, expect, it, vi } from "vitest";
import { parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  assertRpcChain,
  BrowserEthereumRpc,
  createLegacyObserverRpc,
  DIRECT_BROADCAST_OBSERVER_POLL_INTERVAL_MS,
  DIRECT_OBSERVER_POLL_INTERVAL_MS,
  DIRECT_VIDEO_PACKET_DWELL_MS,
  directSessionUrl,
  flattenTxpoolTransactions,
  isReadDeadline,
  LISTENER_READ_TIMEOUT_MS,
  parseDirectSession,
  parseServerTiming,
  type DirectSessionDescriptor,
} from "./direct-hoodi";
import { startObserverPolling } from "./observer-polling";

const descriptor: DirectSessionDescriptor = {
  version: 1,
  chainId: 560_048,
  operator: "0xe8acf143AFbF8B1371A20ea934D334180190Eac1",
  sessionAddress: "0x1111111111111111111111111111111111111111",
  streamId: "0x11111111111111111111111111111111",
  nonceStart: "7",
};

describe("direct Hoodi browser transport", () => {
  it("retries a read the route reports as rate-limited, never a send", async () => {
    const busy = () =>
      Response.json(
        {
          error: {
            code: 429,
            category: "rate-limit",
            message: "Polygon Amoy is busy.",
          },
        },
        { status: 400 },
      );
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(Response.json({ result: "0x10" }));
    const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher, 0);
    await expect(rpc.request("eth_blockNumber")).resolves.toBe("0x10");
    expect(fetcher).toHaveBeenCalledTimes(2);

    const sendFetcher = vi.fn<typeof fetch>().mockResolvedValue(busy());
    const sender = new BrowserEthereumRpc(
      { url: "/api/amoy-beta" },
      sendFetcher,
      0,
    );
    await expect(
      sender.request("eth_sendRawTransaction", ["0x00"]),
    ).rejects.not.toHaveProperty("name", "TransientRpcError");
    expect(sendFetcher).toHaveBeenCalledTimes(1);

    const readFetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(busy()));
    const reader = new BrowserEthereumRpc(
      { url: "/api/amoy-beta" },
      readFetcher,
      0,
    );
    await expect(reader.request("eth_blockNumber")).rejects.toHaveProperty(
      "name",
      "TransientRpcError",
    );
  });

  it("cancels only the optional pool fetch and leaves concurrent mandatory reads independent", async () => {
    const owner = new AbortController();
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init!.signal as AbortSignal);
        if (new Headers(init?.headers).has("X-Patio-Media-Observation")) {
          return new Promise<Response>((_, reject) =>
            init!.signal!.addEventListener(
              "abort",
              () => reject(new DOMException("Read cancelled", "AbortError")),
              { once: true },
            ),
          );
        }
        return Response.json({ result: { pending: {}, queued: {} } });
      },
    );
    const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher);
    const optional = rpc.txpoolContentFrom(
      descriptor.sessionAddress,
      owner.signal,
    );
    const rejected = expect(optional).rejects.toThrow();
    await expect(
      rpc.txpoolContentFrom(descriptor.sessionAddress),
    ).resolves.toEqual({ pending: {}, queued: {} });
    owner.abort();
    await rejected;
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not retry a cancelled optional read during quota backoff", async () => {
    vi.useFakeTimers();
    try {
      const owner = new AbortController();
      const fetcher = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(
            Response.json(
              { error: { message: "rate limit" } },
              { status: 429 },
            ),
          ),
        );
      const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher);
      const pending = rpc.txpoolContentFrom(
        descriptor.sessionAddress,
        owner.signal,
      );
      const rejected = expect(pending).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1);
      owner.abort();
      await rejected;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("listener read deadline (11 Nov 2026)", () => {
    /** Like fetch: never answers, rejects with the signal's reason. */
    const hung = (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener(
          "abort",
          () => reject(init!.signal!.reason as Error),
          { once: true },
        ),
      );

    it("ends a hung listener read at 5 s, once, and the next poll starts promptly", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      try {
        expect(LISTENER_READ_TIMEOUT_MS).toBe(5_000);
        const signals: AbortSignal[] = [];
        const fetcher = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
          signals.push(init!.signal!);
          return signals.length === 1
            ? hung(url, init)
            : Promise.resolve(
                Response.json({ result: { pool: {}, hints: [] } }),
              );
        });
        const rpc = new BrowserEthereumRpc(
          { url: "/api/amoy-beta", listenerReads: true },
          fetcher,
        );
        const owner = new AbortController();
        const outcomes: string[] = [];
        // The tune console's policy: a deadline costs this poll, no backoff.
        const stop = startObserverPolling(async () => {
          try {
            await rpc.listenerRead(descriptor.sessionAddress, owner.signal);
            outcomes.push("ok");
            return true;
          } catch (cause) {
            outcomes.push(isReadDeadline(cause) ? "deadline" : "error");
            return isReadDeadline(cause) ? undefined : false;
          }
        }, 750);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(signals[0]!.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signals[0]!.aborted).toBe(true);
        expect(outcomes).toEqual(["deadline"]);
        // Not retried inside the request: the next poll is the retry.
        expect(fetcher).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(25);
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(outcomes).toEqual(["deadline", "ok"]);
        stop();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps 30 s for the broadcaster's advisory reads", async () => {
      vi.useFakeTimers();
      try {
        const fetcher = vi.fn(hung);
        const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher);
        const pending = rpc.txpoolContentFrom(
          descriptor.sessionAddress,
          new AbortController().signal,
        );
        const rejected = expect(pending).rejects.toHaveProperty(
          "name",
          "TimeoutError",
        );
        await vi.advanceTimersByTimeAsync(29_999);
        expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await rejected;
        expect(fetcher).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never gives a listener RPC's sends or canonical reads the listener deadline", async () => {
      vi.useFakeTimers();
      const timeout = vi.spyOn(AbortSignal, "timeout");
      try {
        const fetcher = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
          const { method } = JSON.parse(init!.body as string) as {
            method: string;
          };
          return method === "eth_sendRawTransaction"
            ? hung(url, init)
            : Promise.resolve(Response.json({ result: null }));
        });
        const rpc = new BrowserEthereumRpc(
          { url: "/api/amoy-beta", listenerReads: true },
          fetcher,
        );
        void rpc.sendRawTransaction("0x00").catch(() => undefined);
        await expect(rpc.receipt(`0x${"1".repeat(64)}`)).resolves.toBeNull();
        expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
        await vi.advanceTimersByTimeAsync(LISTENER_READ_TIMEOUT_MS + 1_000);
        const sendInit = fetcher.mock.calls[0]![1]!;
        expect(sendInit.signal!.aborted).toBe(false);
        expect(
          new Headers(sendInit.headers).has("X-Patio-Media-Observation"),
        ).toBe(false);
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  it("rejects already-cancelled optional reads before dispatch", async () => {
    const owner = new AbortController();
    owner.abort();
    const fetcher = vi.fn();
    const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher);
    await expect(
      rpc.txpoolContentFrom(descriptor.sessionAddress, owner.signal),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("H2.6 private listener does not instantiate the unconfigured legacy RPC", () => {
    expect(createLegacyObserverRpc({ url: "" }, true)).toBeNull();
    expect(() => createLegacyObserverRpc({ url: "" }, false)).toThrow(
      "Direct network RPC is not configured",
    );
    expect(
      createLegacyObserverRpc({ url: "https://observer.example" }, false),
    ).toBeInstanceOf(BrowserEthereumRpc);
  });
  it("keeps each video replacement visible longer than a listener poll", () => {
    expect(DIRECT_BROADCAST_OBSERVER_POLL_INTERVAL_MS).toBeLessThan(
      DIRECT_OBSERVER_POLL_INTERVAL_MS,
    );
    expect(DIRECT_VIDEO_PACKET_DWELL_MS).toBeGreaterThan(
      DIRECT_OBSERVER_POLL_INTERVAL_MS,
    );
  });

  it("round-trips a listener URL", () => {
    const url = directSessionUrl("https://patiostation.vercel.app", descriptor);
    expect(new URL(url).pathname).toBe("/listen");
    expect(parseDirectSession(new URL(url).searchParams)).toEqual(descriptor);
  });

  it("rejects incomplete and malformed listener links", () => {
    expect(parseDirectSession("?station=0x1234")).toBeNull();
    expect(
      parseDirectSession(
        "?station=0x1111111111111111111111111111111111111111&stream=0x12&operator=0x1111111111111111111111111111111111111111&nonce=0&chain=560048",
      ),
    ).toBeNull();
  });

  it("retains chain identity and rejects unknown networks", () => {
    const url = new URL(
      directSessionUrl("https://patiostation.vercel.app", {
        ...descriptor,
        chainId: 10_200,
      }),
    );
    expect(parseDirectSession(url.searchParams)?.chainId).toBe(10_200);
    url.searchParams.set("chain", "999999");
    expect(parseDirectSession(url.searchParams)).toBeNull();
  });

  it("flattens competing txpool entries", () => {
    const transaction = {
      hash: `0x${"1".repeat(64)}`,
      input: "0x504154494f",
      nonce: "0x1",
      from: descriptor.sessionAddress,
    } as const;
    expect(
      flattenTxpoolTransactions({
        queued: { [descriptor.sessionAddress]: { 1: transaction } },
      }),
    ).toEqual([transaction]);
  });

  it("sends browser-visible authentication without leaking it into the body", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Promise.resolve(
          new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x88bb0" }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
    );
    const fetcher = fetchMock as typeof fetch;
    const rpc = new BrowserEthereumRpc(
      {
        url: "https://rpc.example",
        authHeader: "Provider-Key",
        authToken: "hoodi-test-token",
      },
      fetcher,
    );

    await expect(rpc.chainId()).resolves.toBe(560_048);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get("Provider-Key")).toBe(
      "hoodi-test-token",
    );
    expect(typeof init?.body).toBe("string");
    if (typeof init?.body !== "string") {
      throw new Error("Expected a JSON string request body");
    }
    expect(init.body).not.toContain("hoodi-test-token");
  });

  it("backs off and retries a temporary free-tier rate limit", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { message: "You reached free plan rate limit" },
          }),
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x88bb0" }),
          { status: 200 },
        ),
      );
    const rpc = new BrowserEthereumRpc(
      { url: "https://rpc.example" },
      fetchMock as typeof fetch,
      0,
    );

    await expect(rpc.chainId()).resolves.toBe(560_048);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects an observer connected to the wrong network", async () => {
    await expect(
      assertRpcChain(
        { chainId: () => Promise.resolve(560_048) },
        10_200,
        "Observer",
      ),
    ).rejects.toThrow(
      "Observer network mismatch: expected chain 10200, received 560048",
    );
  });

  it("never automatically retries a raw send after a rate-limit response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "rate limit" } }), {
        status: 429,
      }),
    );
    const rpc = new BrowserEthereumRpc(
      { url: "http://fixture.invalid" },
      fetchMock as typeof fetch,
      0,
    );
    await expect(rpc.sendRawTransaction("0x1234")).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Chiado", 10_200],
    ["Gnosis", 100],
  ])(
    "signs %s transactions with the selected chain identity",
    async (_, chainId) => {
      const account = privateKeyToAccount(
        "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      );
      const raw = await account.signTransaction({
        chainId,
        type: "eip1559",
        to: account.address,
        nonce: 1,
        gas: 21_000n,
        value: 0n,
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        data: "0x504154494f",
      });
      expect(parseTransaction(raw).chainId).toBe(chainId);
      expect(parseTransaction(raw).data).toBe("0x504154494f");
    },
  );
});

describe("duration-only Server-Timing from the beta route", () => {
  it("parses upstream and total durations and ignores anything else", () => {
    expect(
      parseServerTiming('upstream;dur=412.5;desc="2", total;dur=455.1'),
    ).toEqual({ totalMs: 455.1, upstreamMs: 412.5, upstreamCalls: 2 });
    expect(parseServerTiming(null)).toBeNull();
    expect(parseServerTiming("cdn-cache;desc=HIT")).toBeNull();
  });
  it("records the last timing per method without changing the result", async () => {
    const fetcher = vi.fn(async () =>
      Promise.resolve(
        Response.json(
          { jsonrpc: "2.0", id: 1, result: "0x13882" },
          {
            headers: {
              "Server-Timing": 'upstream;dur=8.0;desc="1", total;dur=9.5',
            },
          },
        ),
      ),
    );
    const rpc = new BrowserEthereumRpc({ url: "/api/amoy-beta" }, fetcher);
    await expect(rpc.chainId()).resolves.toBe(80002);
    expect(rpc.serverTiming.get("eth_chainId")).toEqual({
      totalMs: 9.5,
      upstreamMs: 8,
      upstreamCalls: 1,
    });
  });
});
