/** The emergency file's own broadcast gate (docs/emergency-broadcaster.md).
 *
 * The web app keeps `assertNewDirectBroadcastAllowed`
 * (apps/web/lib/direct-transport-safety.ts), which refuses every send that
 * does not go through Patio's route. This is a third, separate function that
 * only the emergency file includes (apps/web never imports
 * @patio/engine/emergency/*, and a test there checks it). It allows a broadcast straight to a node only when every
 * condition below holds. */
import { patioNetworkByChainId, PATIO_CHAIN_IDS } from "@patio/config";

declare const __PATIO_EMERGENCY_BROADCASTER__: boolean | undefined;

/** True only inside the bundle apps/emergency/build.mjs makes: the build
 * defines the constant. Tests and any other bundle see false. */
export const EMERGENCY_BUILD: boolean =
  typeof __PATIO_EMERGENCY_BROADCASTER__ !== "undefined" &&
  __PATIO_EMERGENCY_BROADCASTER__ === true;

/** Where this page runs, as the browser reports it. */
export interface PageOrigin {
  /** self.origin: "null" when the page's origin is opaque (sandboxed). */
  origin: string;
  protocol: string;
  hostname: string;
  pathname: string;
}

export type OriginKind = "opaque" | "file" | "subdomain-gateway" | "shared";

/** Whether other pages could share this page's origin, and so its storage
 * and in-memory key. Opaque (the sandboxed copy on patio.fm), `file:` and a
 * subdomain gateway (`<cid>.ipfs.<gateway>`, an ENS name on eth.limo) are
 * one file each. A path gateway (`gateway/ipfs/<cid>`) or any ordinary site
 * serves many pages on one origin. */
export function originKind(page: PageOrigin): OriginKind {
  if (page.protocol === "file:") return "file";
  if (page.origin === "null") return "opaque";
  if (page.protocol !== "https:" || /^\/ip[fn]s\//i.test(page.pathname))
    return "shared";
  const host = page.hostname.toLowerCase();
  if (/^[a-z0-9]{20,}\.ip[fn]s\.[a-z0-9.-]+$/.test(host))
    return "subdomain-gateway";
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.eth\.(?:limo|link)$/.test(host))
    return "subdomain-gateway";
  return "shared";
}

export function currentPageOrigin(): PageOrigin {
  return {
    origin: typeof self === "undefined" ? "null" : String(self.origin),
    protocol: location.protocol,
    hostname: location.hostname,
    pathname: location.pathname,
  };
}

/** A node URL the gate accepts: https, no username or password. */
function httpsNode(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

export interface EmergencyGateInput {
  /** EMERGENCY_BUILD, or a test's explicit value. */
  build: boolean;
  chainId: number;
  senderUrl: string;
  observerUrl: string;
  /** What the node answered to eth_chainId (null: no answer). */
  nodeChainId: number | null;
  /** The node answered txpool_contentFrom for this session. */
  poolAnswered: boolean;
  session: {
    fundedByTransfer: boolean;
    closesByReturnOnly: boolean;
    input: { chainId: number; g: bigint };
  };
  origin: PageOrigin;
}

export class EmergencyGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmergencyGateError";
  }
}

const RETURN_CLOSE_CHAINS: readonly number[] = [
  PATIO_CHAIN_IDS.amoy,
  PATIO_CHAIN_IDS.chiado,
];

/** The checks shared by a broadcast and a recovery return. */
function assertNodeAndPage(input: {
  build: boolean;
  chainId: number;
  senderUrl: string;
  observerUrl: string;
  nodeChainId: number | null;
  origin: PageOrigin;
}): void {
  if (!input.build)
    throw new EmergencyGateError(
      "Broadcasting straight to a node only works in Patio's emergency file.",
    );
  if (
    !RETURN_CLOSE_CHAINS.includes(input.chainId) ||
    patioNetworkByChainId(input.chainId)?.transport.closure?.mode !==
      "return-at-gap"
  )
    throw new EmergencyGateError(
      "Emergency broadcasts run on Polygon Amoy or Gnosis Chiado only.",
    );
  if (input.senderUrl !== input.observerUrl || !httpsNode(input.senderUrl))
    throw new EmergencyGateError("Send and listen through one https:// node.");
  if (input.nodeChainId !== input.chainId)
    throw new EmergencyGateError(
      "The node did not confirm it is on this network.",
    );
  if (originKind(input.origin) === "shared")
    throw new EmergencyGateError(
      "This copy is served where other pages share its origin (a path gateway or an ordinary site). Open the file from your disk or from a subdomain gateway.",
    );
}

/** Throws unless a new broadcast may go straight to this node. */
export function assertEmergencyBroadcastAllowed(
  input: EmergencyGateInput,
): void {
  assertNodeAndPage(input);
  if (!input.poolAnswered)
    throw new EmergencyGateError(
      "The node must answer txpool_contentFrom, so you and your listeners can see the broadcast.",
    );
  if (
    !input.session.fundedByTransfer ||
    !input.session.closesByReturnOnly ||
    input.session.input.chainId !== input.chainId ||
    input.session.input.g !== 0n
  )
    throw new EmergencyGateError(
      "Only a fresh, return-only session funded by transfer can broadcast from this file.",
    );
}

/** Throws unless a saved session's return may go straight to this node. */
export function assertEmergencyReturnAllowed(input: {
  build: boolean;
  chainId: number;
  nodeUrl: string;
  nodeChainId: number | null;
  origin: PageOrigin;
}): void {
  assertNodeAndPage({
    ...input,
    senderUrl: input.nodeUrl,
    observerUrl: input.nodeUrl,
  });
}
