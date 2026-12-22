/** What the emergency listener accepts from the person using it: a Patio
 * share link, a node URL and relay URLs. Every one is untrusted text. */
import { patioNetworkByChainId } from "@patio/config";
import {
  parseDirectSession,
  type DirectSessionDescriptor,
} from "./direct-hoodi";

/** Public nodes that answer `txpool_contentFrom` and by-hash reads to a
 * browser (checked 11 Nov 2026). Hoodi has none that is consistent. */
export const DEFAULT_NODES: Readonly<Record<number, string>> = {
  80002: "https://polygon-amoy-bor-rpc.publicnode.com",
  10200: "https://gnosis-chiado-rpc.publicnode.com",
};

/** Relays that carry Patio's kind 20049 media hints (11 Nov 2026). */
export const DEFAULT_RELAYS: readonly string[] = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
];

export const MAX_RELAYS = 6;

export interface NetworkSupport {
  name: string;
  /** Prefilled node, or "" when the person must bring one. */
  defaultNode: string;
  supported: boolean;
  note: string;
}

export function networkSupport(chainId: number): NetworkSupport {
  const name = patioNetworkByChainId(chainId)?.name ?? `Chain ${chainId}`;
  const defaultNode = DEFAULT_NODES[chainId] ?? "";
  if (chainId === 560048)
    return {
      name,
      defaultNode,
      supported: false,
      note: "Ethereum works here only through the broadcaster's own node: its public nodes are several machines that do not share pending packets.",
    };
  if (!defaultNode)
    return {
      name,
      defaultNode,
      supported: false,
      note: "No public node is known for this network. Use the node the broadcaster sends to.",
    };
  return {
    name,
    defaultNode,
    supported: true,
    note:
      chainId === 10200
        ? "A public node. Chiado's nodes pass packets on to each other within seconds, so most nodes hear a broadcast."
        : "A public node. It is several machines, and Amoy's nodes keep a packet to themselves: if the broadcaster reached another machine, you hear nothing.",
  };
}

/** A share link in any of its forms: a full URL on any host
 * (`https://patio.fm/listen?…`, `/dev/listen?…`), a URL without its scheme,
 * or just the query string. Parsed by the app's own rules. */
export function parseShareLink(input: string): DirectSessionDescriptor | null {
  const text = input.trim();
  if (!text || text.length > 4_096) return null;
  let query: string;
  const mark = text.indexOf("?");
  if (mark >= 0) query = text.slice(mark + 1);
  else if (text.includes("=")) query = text;
  else return null;
  const hash = query.indexOf("#");
  if (hash >= 0) query = query.slice(0, hash);
  return parseDirectSession(new URLSearchParams(query));
}

/** A node URL this page may read: https, no username or password in it.
 * A path or query may hold the person's own provider key; it stays here. */
export function parseNodeUrl(input: string): string | null {
  const text = input.trim();
  if (!text || text.length > 2_048) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A node address a broadcaster may put in its listener link: https, and
 * nothing that could be a provider key (no username, password, path, query
 * or hash). Its origin, or null. */
export function shareableNode(input: string): string | null {
  const url = parseNodeUrl(input);
  if (!url) return null;
  const parsed = new URL(url);
  return parsed.pathname === "/" && !parsed.search ? parsed.origin : null;
}

/** How a broadcast's listener link names its node: `rpc=` when the
 * broadcaster sends to a node of its own ("named"); nothing when it sends
 * to the network's public default ("default") or to a node whose address
 * may hold a key ("private": the broadcaster tells listeners itself). */
export type LinkNode = "named" | "default" | "private";

export function linkNodeFor(
  chainId: number,
  nodeUrl: string,
): { kind: LinkNode; node: string | null } {
  const shared = shareableNode(nodeUrl);
  const standard = shareableNode(DEFAULT_NODES[chainId] ?? "");
  if (shared && shared === standard) return { kind: "default", node: null };
  return shared
    ? { kind: "named", node: shared }
    : { kind: "private", node: null };
}

function linkParam(input: string, name: string): string | null {
  const text = input.trim();
  const mark = text.indexOf("?");
  if (mark < 0 || text.length > 4_096) return null;
  return new URLSearchParams(text.slice(mark + 1).split("#")[0]).get(name);
}

/** The node address a share link names (`rpc=`), held to the same rule as
 * a broadcaster's, or null. */
export function linkNode(input: string): string | null {
  const node = linkParam(input, "rpc");
  return node ? shareableNode(node) : null;
}

/** patio.fm's `node=`: a short label of the node its broadcast is pinned to
 * (e.g. "publicnode", "sentio"), never an address. Shown, not followed. */
export function linkNodeLabel(input: string): string | null {
  const label = linkParam(input, "node");
  return label && /^[a-z0-9-]{1,32}$/.test(label) ? label : null;
}

/** Relay URLs, one per line or separated by commas or spaces: wss only,
 * deduplicated, at most MAX_RELAYS. Anything else is reported as refused. */
export function parseRelays(input: string): {
  relays: string[];
  refused: string[];
} {
  const relays: string[] = [];
  const refused: string[] = [];
  for (const part of input.split(/[\s,]+/).filter(Boolean)) {
    try {
      const url = new URL(part);
      if (url.protocol !== "wss:" || url.username || url.password || url.hash) {
        refused.push(part);
        continue;
      }
      // nostr-tools normalises a bare host to a trailing slash.
      const relay = url.href.replace(/\/$/, "");
      if (!relays.includes(relay) && relays.length < MAX_RELAYS)
        relays.push(relay);
      else if (!relays.includes(relay)) refused.push(part);
    } catch {
      refused.push(part);
    }
  }
  return { relays, refused };
}
