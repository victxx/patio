import { describe, expect, it } from "vitest";
import {
  DEFAULT_NODES,
  DEFAULT_RELAYS,
  linkNode,
  linkNodeFor,
  linkNodeLabel,
  MAX_RELAYS,
  networkSupport,
  shareableNode,
  parseNodeUrl,
  parseRelays,
  parseShareLink,
} from "./link";
import { directSessionUrl, parseDirectSession } from "./direct-hoodi";

const descriptor = {
  version: 1 as const,
  chainId: 10_200,
  operator: "0x2222222222222222222222222222222222222222" as const,
  sessionAddress: "0x3333333333333333333333333333333333333333" as const,
  streamId: `0x${"ab".repeat(16)}` as const,
  nonceStart: "0",
  funding: `0x${"cd".repeat(32)}` as const,
  mediaHintAuthor: "e1".repeat(32),
};
const link = directSessionUrl("https://patio.fm", descriptor);
const query = new URL(link).search;

describe("a share link pasted into the emergency listener", () => {
  it("parses every form by the app's own rules", () => {
    const expected = parseDirectSession(query);
    expect(expected).not.toBeNull();
    for (const form of [
      link,
      `  ${link}\n`,
      link.replace("https://patio.fm/listen", "https://patio.fm/dev/listen"),
      link.replace("https://patio.fm", "https://bafy.ipfs.dweb.link"),
      link.replace("https://", ""),
      query,
      query.slice(1),
      `${link}&mode=audio#later`,
    ])
      expect(parseShareLink(form)).toEqual(expected);
    expect(parseShareLink(link)?.mediaHintAuthor).toBe(
      descriptor.mediaHintAuthor,
    );
    expect(parseShareLink(link)?.funding).toBe(descriptor.funding);
  });

  it("refuses what is not a Patio link", () => {
    for (const bad of [
      "",
      "   ",
      "https://patio.fm/listen",
      "hello world",
      query.replace("chain=10200", "chain=1"),
      query.replace(/stream=[^&]+/, "stream=0x12"),
      query.replace(/nh=[^&]+/, "nh=nope"),
      `?${"a=1&".repeat(2_000)}`,
    ])
      expect(parseShareLink(bad)).toBeNull();
  });
});

describe("the node and relays the person chooses", () => {
  it("prefills public nodes where they work and explains Hoodi", () => {
    expect(networkSupport(80_002)).toMatchObject({
      supported: true,
      defaultNode: DEFAULT_NODES[80_002],
    });
    expect(networkSupport(10_200)).toMatchObject({
      supported: true,
      defaultNode: "https://gnosis-chiado-rpc.publicnode.com",
    });
    const hoodi = networkSupport(560_048);
    expect(hoodi.supported).toBe(false);
    expect(hoodi.defaultNode).toBe("");
    expect(hoodi.note).toMatch(/only through the broadcaster's own node/);
  });

  it("puts only a key-free node in a link, and only when it is not the default", () => {
    expect(shareableNode("https://node.example:8545/")).toBe(
      "https://node.example:8545",
    );
    for (const keyed of [
      "https://node.example/v2/secret",
      "https://node.example/?apikey=secret",
      "https://user:secret@node.example",
      "http://node.example",
    ])
      expect(shareableNode(keyed)).toBeNull();
    expect(linkNodeFor(80_002, DEFAULT_NODES[80_002]!)).toEqual({
      kind: "default",
      node: null,
    });
    expect(linkNodeFor(80_002, "https://my-node.example")).toEqual({
      kind: "named",
      node: "https://my-node.example",
    });
    expect(linkNodeFor(80_002, "https://my-node.example/key")).toEqual({
      kind: "private",
      node: null,
    });
    // Hoodi has no default: any key-free node is named.
    expect(linkNodeFor(560_048, "https://hoodi.example").kind).toBe("named");
  });

  it("reads a link's node by the same rule", () => {
    const link = `https://patio.fm/listen?station=0x1&rpc=${encodeURIComponent("https://my-node.example")}#x`;
    expect(linkNode(link)).toBe("https://my-node.example");
    expect(linkNode("https://patio.fm/listen?station=0x1")).toBeNull();
    // patio.fm's node= is a short label, never an address: not a node here.
    expect(linkNode("https://patio.fm/listen?node=sentio")).toBeNull();
    expect(linkNodeLabel("https://patio.fm/listen?node=sentio")).toBe("sentio");
    expect(linkNodeLabel("https://patio.fm/listen?node=%3Cb%3E")).toBeNull();
    expect(
      linkNode(
        `https://patio.fm/listen?rpc=${encodeURIComponent("https://n.example/secret")}`,
      ),
    ).toBeNull();
    expect(
      linkNode("https://patio.fm/listen?rpc=javascript:alert(1)"),
    ).toBeNull();
  });

  it("takes https nodes only, never with a username or password", () => {
    expect(parseNodeUrl(" https://node.example/rpc/key?x=1 ")).toBe(
      "https://node.example/rpc/key?x=1",
    );
    for (const bad of [
      "http://node.example",
      "wss://node.example",
      "https://user:pass@node.example",
      "https://node.example/#x",
      "javascript:alert(1)",
      "node.example",
      "",
    ])
      expect(parseNodeUrl(bad)).toBeNull();
  });

  it("takes wss relays, deduplicated and bounded", () => {
    expect(parseRelays(DEFAULT_RELAYS.join("\n"))).toEqual({
      relays: [...DEFAULT_RELAYS],
      refused: [],
    });
    const many = Array.from(
      { length: MAX_RELAYS + 2 },
      (_, i) => `wss://r${i}.example`,
    );
    const parsed = parseRelays(
      `wss://a.example, wss://a.example/ https://b.example ws://c.example ${many.join(" ")}`,
    );
    expect(parsed.relays).toHaveLength(MAX_RELAYS);
    expect(parsed.relays[0]).toBe("wss://a.example");
    expect(parsed.refused).toContain("https://b.example");
    expect(parsed.refused).toContain("ws://c.example");
  });
});
