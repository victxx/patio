import { describe, expect, it } from "vitest";
import {
  assertEmergencyBroadcastAllowed,
  assertEmergencyReturnAllowed,
  EMERGENCY_BUILD,
  originKind,
  type EmergencyGateInput,
  type PageOrigin,
} from "./gate";

const page = (url: string, origin = new URL(url).origin): PageOrigin => {
  const parsed = new URL(url);
  return {
    origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    pathname: parsed.pathname,
  };
};
const NODE = "https://polygon-amoy-bor-rpc.publicnode.com";
const allowed: EmergencyGateInput = {
  build: true,
  chainId: 80002,
  senderUrl: NODE,
  observerUrl: NODE,
  nodeChainId: 80002,
  poolAnswered: true,
  session: {
    fundedByTransfer: true,
    closesByReturnOnly: true,
    input: { chainId: 80002, g: 0n },
  },
  origin: page("file:///Users/me/patio-emergency.html", "null"),
};

describe("where the file runs", () => {
  it("one file per origin: opaque, file: or a subdomain gateway", () => {
    expect(
      originKind(page("file:///tmp/patio-emergency.html", "file://")),
    ).toBe("file");
    expect(
      originKind(
        page("https://patio.fm/emergency/patio-emergency.html", "null"),
      ),
    ).toBe("opaque");
    expect(
      originKind(
        page(
          "https://bafybeigfrhy6egpbqi7hq5ngl35uilrdwtc2i7sgsmhikrift5i2ssnc4u.ipfs.dweb.link/",
        ),
      ),
    ).toBe("subdomain-gateway");
    expect(originKind(page("https://patio-emergency.eth.limo/"))).toBe(
      "subdomain-gateway",
    );
  });

  it("never a path gateway or an ordinary site, whose origin other pages share", () => {
    for (const url of [
      "https://ipfs.io/ipfs/bafybeigfrhy6egpbqi7hq5ngl35uilrdwtc2i7sgsmhikrift5i2ssnc4u",
      "https://bafybeigfrhy6egpbqi7hq5ngl35uilrdwtc2i7sgsmhikrift5i2ssnc4u.ipfs.dweb.link/ipfs/other",
      "https://patio.fm/emergency/patio-emergency.html",
      "http://bafybeigfrhy6egpbqi7hq5ngl35uilrdwtc2i7sgsmhikrift5i2ssnc4u.ipfs.localhost:8080/",
      "https://localhost/patio-emergency.html",
    ])
      expect(originKind(page(url)), url).toBe("shared");
  });
});

describe("the emergency broadcast gate", () => {
  it("is closed outside the emergency build (tests run outside it)", () => {
    expect(EMERGENCY_BUILD).toBe(false);
    expect(() =>
      assertEmergencyBroadcastAllowed({ ...allowed, build: EMERGENCY_BUILD }),
    ).toThrow("only works in Patio's emergency file");
  });

  it("opens for a fresh return-only transfer session on Amoy or Chiado", () => {
    expect(() => assertEmergencyBroadcastAllowed(allowed)).not.toThrow();
    const chiado = "https://gnosis-chiado-rpc.publicnode.com";
    expect(() =>
      assertEmergencyBroadcastAllowed({
        ...allowed,
        chainId: 10200,
        nodeChainId: 10200,
        senderUrl: chiado,
        observerUrl: chiado,
        session: { ...allowed.session, input: { chainId: 10200, g: 0n } },
      }),
    ).not.toThrow();
  });

  it("refuses everything else", () => {
    const refusals: [string, Partial<EmergencyGateInput>][] = [
      ["Hoodi", { chainId: 560048, nodeChainId: 560048 }],
      ["mainnet Gnosis", { chainId: 100, nodeChainId: 100 }],
      ["two nodes", { observerUrl: "https://other.example" }],
      [
        "plain http",
        {
          senderUrl: "http://node.example",
          observerUrl: "http://node.example",
        },
      ],
      [
        "credentials in the URL",
        {
          senderUrl: "https://user:pass@node.example",
          observerUrl: "https://user:pass@node.example",
        },
      ],
      ["a node on another chain", { nodeChainId: 10200 }],
      ["a node that did not answer", { nodeChainId: null }],
      ["no txpool answer", { poolAnswered: false }],
      [
        "a wallet-funded session",
        { session: { ...allowed.session, fundedByTransfer: false } },
      ],
      [
        "a session that may send seals",
        { session: { ...allowed.session, closesByReturnOnly: false } },
      ],
      [
        "a used gap",
        { session: { ...allowed.session, input: { chainId: 80002, g: 1n } } },
      ],
      ["a path gateway", { origin: page("https://ipfs.io/ipfs/bafy/x.html") }],
      [
        "patio.fm unsandboxed",
        { origin: page("https://patio.fm/emergency/x.html") },
      ],
    ];
    for (const [name, change] of refusals)
      expect(
        () => assertEmergencyBroadcastAllowed({ ...allowed, ...change }),
        name,
      ).toThrow();
  });

  it("a recovery return needs the same node and page rules, no session", () => {
    expect(() =>
      assertEmergencyReturnAllowed({
        build: true,
        chainId: 80002,
        nodeUrl: NODE,
        nodeChainId: 80002,
        origin: allowed.origin,
      }),
    ).not.toThrow();
    expect(() =>
      assertEmergencyReturnAllowed({
        build: true,
        chainId: 80002,
        nodeUrl: NODE,
        nodeChainId: 80002,
        origin: page("https://ipfs.io/ipfs/bafy/x.html"),
      }),
    ).toThrow();
  });
});
