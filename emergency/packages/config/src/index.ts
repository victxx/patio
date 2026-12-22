export const PATIO_DEFAULTS = {
  audioBitsPerSecond: 16_000,
  chunkDurationMs: 3_000,
  jitterBufferMs: 6_000,
  maxPacketPayloadBytes: 8 * 1024,
  /** Decoder ceiling across networks; each network's media gas sets its own cap. */
  maxProtocolPayloadBytes: 24 * 1024,
  maxReplacementsPerWindow: 20,
  maxSessionExposureWei: 5_000_000_000_000_000n,
  maxWindowsPerEpoch: 8,
  minSafeDurationSeconds: 60,
  minPropagationTipWei: 1_000_000_000n,
  observerPollIntervalMs: 200,
  replacementBumpBps: 1_250,
  stationFrequency: "104.2",
  stationName: "Patio",
  videoBetaAudioBitsPerSecond: 6_000,
  videoBetaHeight: 90,
  videoBetaWidth: 160,
  videoAudioBitsPerSecond: 8_000,
  videoBitsPerSecond: 12_000,
  videoFrameRate: 2,
  videoHeight: 90,
  videoTimesliceMs: 1_500,
  videoWidth: 160,
  /** Image track (voice + frames video): longest side, frames per second. */
  imageTrackLongSide: 192,
  imageTrackFrameRate: 8,
} as const;

export const PATIO_CHAIN_IDS = {
  hoodi: 560_048,
  amoy: 80_002,
  chiado: 10_200,
  gnosis: 100,
  mainnet: 1,
} as const;

export type PatioNetworkId = "hoodi" | "amoy" | "chiado" | "gnosis";
export type PatioNetworkStatus = "tested" | "experimental" | "disabled";

/**
 * Evidence-aware capability states. In particular, `unverified` is not a
 * negative result: it means Patio has not run the experiment needed to decide.
 */
export type CapabilityStatus =
  "verified" | "documented" | "unverified" | "unsupported" | "unknown";

export interface CapabilityEvidence {
  status: CapabilityStatus;
  evidence: string;
}

/** How ordinary canonical transactions enter a chain. */
export type CanonicalSubmissionModel =
  | "public-mempool"
  | "private-mempool"
  | "encrypted-mempool"
  | "sequencer"
  | "unknown";

/**
 * Chain-level facts Patio needs for its future-nonce replacement transport.
 * These are deliberately distinct from the capabilities of a particular RPC.
 */
export interface PatioTransportCapabilities {
  publicMempool: CapabilityEvidence;
  futureNonceAcceptance: CapabilityEvidence;
  futureNonceGossip: CapabilityEvidence;
  sameNonceReplacement: CapabilityEvidence;
  replacementPropagation: CapabilityEvidence;
  txpoolInspection: CapabilityEvidence;
  independentObservation: CapabilityEvidence;
}

/** Descriptive account-path metadata. No alternate account path is used yet. */
export interface AccountExecutionCapabilities {
  eoa: CapabilityEvidence;
  eip7702: CapabilityEvidence;
  erc4337: CapabilityEvidence;
  paymaster: CapabilityEvidence;
  walletCallApi5792: CapabilityEvidence;
}

export interface PatioNetworkProfile {
  id: PatioNetworkId;
  chainId: number;
  name: string;
  family: "ethereum" | "gnosis" | "polygon";
  status: PatioNetworkStatus;
  canonicalSubmissionModel: CanonicalSubmissionModel;
  transportCapabilities: PatioTransportCapabilities;
  accountExecutionCapabilities: AccountExecutionCapabilities;
  nativeCurrency: {
    name: string;
    symbol: "ETH" | "xDAI" | "POL";
    decimals: 18;
  };
  explorerBaseUrl: string;
  publicRpcUrls: readonly string[];
  faucetUrl?: string;
  playback?: {
    /** Listener-only hold when a later audio packet precedes a missing one. */
    audioReorderWaitMs: number;
    /** Start deadline only once playable data exists, not while waiting for Start. */
    audioStartup?: { targetSeconds: number; maximumWaitMs: number };
  };
  transport: {
    minimumPropagationTipWei: bigint;
    replacementBumpBps: number;
    maxReplacementsPerWindow: number;
    maxWindowsPerEpoch: number;
    /** Local pool evidence only; replacements do not revoke old signatures. */
    sealObservation?: {
      /** Omitted: also require queued-only evidence at each window boundary. */
      scope?: "release-only";
      pollMs: number;
      timeoutMs: number;
      releaseStableMs: number;
    };
    /** Normal end. Omitted: Classic empty seals + release + sweep. "return-at-gap":
     * Stop, wait for listeners, then an operator-approved return at nonce g that
     * leaves too little for any signed candidate. Seals/release are never sent. */
    closure?: { mode: "return-at-gap"; listenerMarginMs: number };
    /** Audio packets for this network. Omitted: 3 s / 8 KiB defaults. Fewer,
     * larger packets leave room for send latency plus the listener hold. */
    audioPacket?: { durationMs: number; maxPayloadBytes: number };
    /** Video as voice + image track: the audio packets above, unchanged, with
     * compressed camera frames in the bytes the voice leaves free. Omitted:
     * the multiplexed WebM video path (VP8/VP9 + Opus fragments). */
    videoPacket?: { durationMs: number; maxPayloadBytes: number };
    timing?: {
      listenerPollMs: number;
      broadcasterPollMs: number;
      replacementDwellMs: number;
      minimumReplacementDwellMs?: number;
      /** Audio-only hold from acknowledged send, independent of pool visibility. */
      audioAcceptedHoldMs?: number;
      /** With audioAcceptedHoldMs: pace audio at this send-to-send cycle,
       * holding at least audioMinimumHoldMs after each acknowledgement. */
      audioCycleTargetMs?: number;
      audioMinimumHoldMs?: number;
      maximumCaptureSeconds?: number;
      sealObservationTimeoutMs: number;
      confirmationPollMs: number;
      confirmationAttempts: number;
      expectedBlockMs: number;
    };
    useSuggestedPropagationTip?: boolean;
    /** What this network charges where it differs from Ethereum's long-standing
     * costs (21,000 for any transfer, 40 gas per calldata byte). Omitted:
     * those. A wrong figure here means deposits that fail or packets that no
     * node accepts, so check it at every network upgrade. */
    gasCosts?: {
      /** A transfer that creates its recipient: every session's deposit. */
      newAccountTransfer: bigint;
      /** The least a transaction pays for each byte of calldata. */
      calldataFloorPerByte: bigint;
    };
  };
  safety: {
    defaultSessionBudgetWei: bigint;
    maximumSessionExposureWei: bigint;
    mainnet: boolean;
    enabled: boolean;
  };
}

const DEFAULT_SESSION_BUDGET_WEI = 500_000_000_000_000n;

const CONSERVATIVE_TRANSPORT_POLICY = {
  minimumPropagationTipWei: PATIO_DEFAULTS.minPropagationTipWei,
  replacementBumpBps: PATIO_DEFAULTS.replacementBumpBps,
  maxReplacementsPerWindow: PATIO_DEFAULTS.maxReplacementsPerWindow,
  maxWindowsPerEpoch: PATIO_DEFAULTS.maxWindowsPerEpoch,
} as const;

const HOODI_MANAGED_PROOF = "hoodi-managed-rpc-proof-2026-08-21";
const CHIADO_ACTIVE_PROBE_DEFERRED = "chiado-active-probe-deferred";
const CHIADO_PUBLICNODE_PROBE = "chiado-publicnode-probe-2026-11-09";
const GNOSIS_MAINNET_CANARY_PENDING = "gnosis-mainnet-canary-pending";
const EOA_DIRECT_FLOW = "patio-browser-local-eoa-flow";

function capability(
  status: CapabilityStatus,
  evidence: string,
): CapabilityEvidence {
  return { status, evidence };
}

const UNIMPLEMENTED_ACCOUNT_CAPABILITIES: AccountExecutionCapabilities = {
  eoa: capability("verified", EOA_DIRECT_FLOW),
  // Patio can parse this read-only, which does not verify support on any chain.
  eip7702: capability(
    "unknown",
    "read-only-parser-does-not-verify-chain-support",
  ),
  // A local client adapter does not prove chain, EntryPoint, account or
  // bundler interoperability for any configured Patio network.
  erc4337: capability(
    "unknown",
    "isolated-client-adapter-does-not-verify-network-support",
  ),
  paymaster: capability("unknown", "not-modeled-by-patio-yet"),
  walletCallApi5792: capability("unknown", "not-modeled-by-patio-yet"),
};

const HOODI_TRANSPORT_CAPABILITIES: PatioTransportCapabilities = {
  publicMempool: capability("verified", HOODI_MANAGED_PROOF),
  futureNonceAcceptance: capability("verified", HOODI_MANAGED_PROOF),
  futureNonceGossip: capability("verified", HOODI_MANAGED_PROOF),
  sameNonceReplacement: capability("verified", HOODI_MANAGED_PROOF),
  replacementPropagation: capability("verified", HOODI_MANAGED_PROOF),
  txpoolInspection: capability("verified", HOODI_MANAGED_PROOF),
  independentObservation: capability("verified", HOODI_MANAGED_PROOF),
};

function unverifiedGnosisTransport(
  evidence: string,
): PatioTransportCapabilities {
  return {
    publicMempool: capability("documented", "gnosis-network-documentation"),
    futureNonceAcceptance: capability("unverified", evidence),
    futureNonceGossip: capability("unverified", evidence),
    sameNonceReplacement: capability("unverified", evidence),
    replacementPropagation: capability("unverified", evidence),
    txpoolInspection: capability("unverified", evidence),
    independentObservation: capability("unverified", evidence),
  };
}

export const PATIO_NETWORK_PROFILES = {
  hoodi: {
    id: "hoodi",
    chainId: PATIO_CHAIN_IDS.hoodi,
    name: "Ethereum Hoodi",
    family: "ethereum",
    status: "tested",
    canonicalSubmissionModel: "public-mempool",
    transportCapabilities: HOODI_TRANSPORT_CAPABILITIES,
    accountExecutionCapabilities: UNIMPLEMENTED_ACCOUNT_CAPABILITIES,
    nativeCurrency: { name: "Hoodi Ether", symbol: "ETH", decimals: 18 },
    explorerBaseUrl: "https://hoodi.etherscan.io",
    publicRpcUrls: [
      "https://ethereum-hoodi-rpc.publicnode.com",
      "https://rpc.hoodi.ethpandaops.io",
    ],
    faucetUrl: "https://faucet.chainplatform.co/faucets/ethereum-hoodi/",
    transport: {
      ...CONSERVATIVE_TRANSPORT_POLICY,
      maxWindowsPerEpoch: 40,
      sealObservation: {
        pollMs: 1_000,
        timeoutMs: 60_000,
        releaseStableMs: 12_000,
      },
      // Same as Amoy (26 Oct 2026): the classic close held on Hoodi because
      // the provider's pool views never agreed on the complete seal set. The
      // return at nonce g needs no pool agreement, only a canonical receipt.
      closure: { mode: "return-at-gap", listenerMarginMs: 6_000 },
      // Glamsterdam (live on Hoodi since 15 Dec 2026, 19:12 UTC). Creating
      // an account adds 183,600 to a transfer, and calldata went from 40 to 64
      // gas per byte. The old figures failed every deposit and left no room
      // for video or Safari's audio. Returns to an existing wallet still
      // cost 21,000. Measured on two nodes on 16 Dec 2026.
      gasCosts: { newAccountTransfer: 204_600n, calldataFloorPerByte: 64n },
      // 20 KiB for Safari's ~16.8 KB packets (see Amoy).
      audioPacket: { durationMs: 6_000, maxPayloadBytes: 20 * 1024 },
      videoPacket: { durationMs: 6_000, maxPayloadBytes: 24 * 1024 },
      timing: {
        listenerPollMs: 750,
        broadcasterPollMs: 750,
        replacementDwellMs: 6_000,
        minimumReplacementDwellMs: 1_500,
        audioAcceptedHoldMs: 2_250,
        audioCycleTargetMs: 4_500,
        audioMinimumHoldMs: 1_000,
        maximumCaptureSeconds: 600,
        sealObservationTimeoutMs: 60_000,
        // 12 s blocks: funding and the return take one to a few blocks.
        confirmationPollMs: 2_000,
        confirmationAttempts: 90,
        expectedBlockMs: 12_000,
      },
    },
    playback: {
      audioReorderWaitMs: 3_000,
      // Same as Amoy (26 Oct 2026): start with two 6 s packets buffered, so a
      // packet that lands a second late never stalls the voice. Without it
      // Hoodi played ~0.2 s from the live edge and stalled briefly.
      audioStartup: { targetSeconds: 12, maximumWaitMs: 20_000 },
    },
    safety: {
      defaultSessionBudgetWei: DEFAULT_SESSION_BUDGET_WEI,
      // Ten minutes of 6 s packets (24 KiB for video) at Hoodi's ~1 gwei.
      // A quote funds only its calculated plan, never this whole allowance.
      maximumSessionExposureWei: 250_000_000_000_000_000n,
      mainnet: false,
      enabled: true,
    },
  },
  amoy: {
    id: "amoy",
    chainId: PATIO_CHAIN_IDS.amoy,
    name: "Polygon Amoy",
    family: "polygon",
    status: "experimental",
    canonicalSubmissionModel: "public-mempool",
    transportCapabilities: {
      publicMempool: capability("verified", "amoy-classic-cleanup-2026-09-29"),
      futureNonceAcceptance: capability(
        "verified",
        "amoy-classic-cleanup-2026-09-29",
      ),
      futureNonceGossip: capability("unknown", "same-service-probe-only"),
      sameNonceReplacement: capability(
        "verified",
        "amoy-classic-cleanup-2026-09-29",
      ),
      replacementPropagation: capability(
        "verified",
        "amoy-classic-cleanup-2026-09-29",
      ),
      txpoolInspection: capability(
        "verified",
        "amoy-classic-cleanup-2026-09-29",
      ),
      independentObservation: capability(
        "unverified",
        "same-service-quicknode-beta",
      ),
    },
    accountExecutionCapabilities: UNIMPLEMENTED_ACCOUNT_CAPABILITIES,
    nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
    explorerBaseUrl: "https://amoy.polygonscan.com",
    // rpc-amoy.polygon.technology no longer resolves (checked 13 Dec 2026).
    // publicnode first: the node Patio sends to and listeners read.
    publicRpcUrls: [
      "https://polygon-amoy-bor-rpc.publicnode.com",
      "https://polygon-amoy.drpc.org",
    ],
    faucetUrl: "https://faucet.polygon.technology/",
    playback: {
      audioReorderWaitMs: 3_000,
      audioStartup: { targetSeconds: 12, maximumWaitMs: 20_000 },
    },
    transport: {
      ...CONSERVATIVE_TRANSPORT_POLICY,
      minimumPropagationTipWei: 25_000_000_000n,
      useSuggestedPropagationTip: true,
      maxWindowsPerEpoch: 40,
      sealObservation: {
        // Preserve window/media pacing; strengthen only the final release gate.
        // Six seconds of repeated local views is a beta policy, not finality.
        scope: "release-only",
        pollMs: 750,
        timeoutMs: 60_000,
        releaseStableMs: 6_000,
      },
      // QuickNode serves at least three txpools that never share queued
      // candidates; seal/release cannot be closed safely here (22 Oct 2026).
      // Margin: accepted hold + about two observed listener polls (2.2 s).
      closure: { mode: "return-at-gap", listenerMarginMs: 6_000 },
      // 3 s packets cost ~5 s each to send and hold (86fa28bf), so the queue
      // never kept up. 6 s at 16 kbps is ~12 KiB; exposure per second is
      // unchanged (half the transactions, twice the gas limit each).
      // 20 KiB, not 16 (13 Nov 2026): Safari's MediaRecorder will not encode
      // Opus below ~22 kbps whatever it is asked, so its 6 s packets are
      // ~16.8 KB. Fees are paid on the bytes sent; the cap only raises the
      // refundable reserve.
      audioPacket: { durationMs: 6_000, maxPayloadBytes: 20 * 1024 },
      // Same 6 s voice packets plus ~11 KiB of frames: one transaction per
      // packet as in audio, 1.5x its gas limit. The image never delays voice.
      videoPacket: { durationMs: 6_000, maxPayloadBytes: 24 * 1024 },
      timing: {
        listenerPollMs: 750,
        broadcasterPollMs: 750,
        replacementDwellMs: 6_000,
        minimumReplacementDwellMs: 1_500,
        // Three nominal listener poll intervals; leaves room for send latency
        // within a 3 s audio timeslice. Advisory only, never a seal barrier.
        audioAcceptedHoldMs: 2_250,
        // 6 s packets: 75 % of the packet as the cycle leaves room for slow
        // sends; one second after acknowledgement is the floor.
        audioCycleTargetMs: 4_500,
        audioMinimumHoldMs: 1_000,
        maximumCaptureSeconds: 600,
        sealObservationTimeoutMs: 60_000,
        confirmationPollMs: 1_000,
        confirmationAttempts: 90,
        expectedBlockMs: 1_000,
      },
    },
    safety: {
      defaultSessionBudgetWei: 100_000_000_000_000_000n,
      maximumSessionExposureWei: 10_000_000_000_000_000_000n,
      mainnet: false,
      enabled: true,
    },
  },
  chiado: {
    id: "chiado",
    chainId: PATIO_CHAIN_IDS.chiado,
    name: "Gnosis Chiado",
    family: "gnosis",
    status: "experimental",
    canonicalSubmissionModel: "public-mempool",
    // One-endpoint probes on publicnode's Nethermind (9 Nov 2026): 24 KiB
    // packets queue behind a gap of up to 40 nonces, replace and seal, and
    // none was mined. The txpool view drops a gapped packet at the next
    // block, while eth_getTransactionByHash keeps returning it: listeners
    // read Chiado through media hints, not the pool.
    transportCapabilities: {
      ...unverifiedGnosisTransport(CHIADO_ACTIVE_PROBE_DEFERRED),
      futureNonceAcceptance: capability("verified", CHIADO_PUBLICNODE_PROBE),
      sameNonceReplacement: capability("verified", CHIADO_PUBLICNODE_PROBE),
      txpoolInspection: capability(
        "unverified",
        "nethermind-txpool-view-drops-gapped-at-next-block",
      ),
      independentObservation: capability("unverified", "same-service-beta"),
    },
    accountExecutionCapabilities: UNIMPLEMENTED_ACCOUNT_CAPABILITIES,
    nativeCurrency: {
      name: "Chiado xDAI",
      symbol: "xDAI",
      decimals: 18,
    },
    explorerBaseUrl: "https://gnosis-chiado.blockscout.com",
    publicRpcUrls: [
      "https://gnosis-chiado-rpc.publicnode.com",
      "https://rpc.chiadochain.net",
      "https://rpc.chiado.gnosis.gateway.fm",
    ],
    faucetUrl: "https://faucet.gnosischain.com/?chain=chiado",
    playback: {
      audioReorderWaitMs: 3_000,
      audioStartup: { targetSeconds: 12, maximumWaitMs: 20_000 },
    },
    transport: {
      ...CONSERVATIVE_TRANSPORT_POLICY,
      maxWindowsPerEpoch: 40,
      // The pool view loses gapped packets every block, so no window-boundary
      // pool evidence; the return close needs none (only a canonical receipt).
      sealObservation: {
        scope: "release-only",
        pollMs: 1_000,
        timeoutMs: 60_000,
        releaseStableMs: 6_000,
      },
      closure: { mode: "return-at-gap", listenerMarginMs: 6_000 },
      // 20 KiB for Safari's ~16.8 KB packets (see Amoy).
      audioPacket: { durationMs: 6_000, maxPayloadBytes: 20 * 1024 },
      videoPacket: { durationMs: 6_000, maxPayloadBytes: 24 * 1024 },
      timing: {
        listenerPollMs: 750,
        broadcasterPollMs: 750,
        replacementDwellMs: 6_000,
        minimumReplacementDwellMs: 1_500,
        audioAcceptedHoldMs: 2_250,
        audioCycleTargetMs: 4_500,
        audioMinimumHoldMs: 1_000,
        maximumCaptureSeconds: 600,
        sealObservationTimeoutMs: 60_000,
        // 5 s blocks: funding and the return take one or two blocks.
        confirmationPollMs: 1_000,
        confirmationAttempts: 90,
        expectedBlockMs: 5_000,
      },
    },
    safety: {
      defaultSessionBudgetWei: DEFAULT_SESSION_BUDGET_WEI,
      // As Hoodi: ten minutes of 6 s packets at ~1 gwei. A quote funds only
      // its calculated plan, never this whole allowance.
      maximumSessionExposureWei: 250_000_000_000_000_000n,
      mainnet: false,
      enabled: true,
    },
  },
  gnosis: {
    id: "gnosis",
    chainId: PATIO_CHAIN_IDS.gnosis,
    name: "Gnosis",
    family: "gnosis",
    status: "disabled",
    canonicalSubmissionModel: "public-mempool",
    transportCapabilities: unverifiedGnosisTransport(
      GNOSIS_MAINNET_CANARY_PENDING,
    ),
    accountExecutionCapabilities: UNIMPLEMENTED_ACCOUNT_CAPABILITIES,
    nativeCurrency: { name: "xDAI", symbol: "xDAI", decimals: 18 },
    explorerBaseUrl: "https://gnosisscan.io",
    publicRpcUrls: [
      "https://rpc.gnosischain.com",
      "https://rpc.gnosis.gateway.fm",
    ],
    transport: CONSERVATIVE_TRANSPORT_POLICY,
    safety: {
      defaultSessionBudgetWei: DEFAULT_SESSION_BUDGET_WEI,
      maximumSessionExposureWei: PATIO_DEFAULTS.maxSessionExposureWei,
      mainnet: true,
      enabled: false,
    },
  },
} as const satisfies Record<PatioNetworkId, PatioNetworkProfile>;

export const DEFAULT_PATIO_NETWORK_ID: PatioNetworkId = "hoodi";

export function patioNetworkById(id: string): PatioNetworkProfile | undefined {
  return PATIO_NETWORK_PROFILES[id as PatioNetworkId];
}

export function patioNetworkByChainId(
  chainId: number,
): PatioNetworkProfile | undefined {
  return Object.values(PATIO_NETWORK_PROFILES).find(
    (profile) => profile.chainId === chainId,
  );
}

export function requirePatioNetworkByChainId(
  chainId: number,
): PatioNetworkProfile {
  const profile = patioNetworkByChainId(chainId);
  if (!profile) throw new Error(`Unsupported Patio chain ID: ${chainId}`);
  return profile;
}

export function isCapabilityVerified(
  capabilityValue: CapabilityEvidence | CapabilityStatus,
): boolean {
  const status =
    typeof capabilityValue === "string"
      ? capabilityValue
      : capabilityValue.status;
  return status === "verified";
}

export function isCapabilityUnsupported(
  capabilityValue: CapabilityEvidence | CapabilityStatus,
): boolean {
  const status =
    typeof capabilityValue === "string"
      ? capabilityValue
      : capabilityValue.status;
  return status === "unsupported";
}

type SubmissionModelProfile = Pick<
  PatioNetworkProfile,
  "canonicalSubmissionModel"
>;

/** True only for a chain whose ordinary transactions use a public mempool. */
export function supportsGenericPublicMempool(
  profile: SubmissionModelProfile,
): boolean {
  return profile.canonicalSubmissionModel === "public-mempool";
}

export function canonicalSubmissionModelFor(
  profile: SubmissionModelProfile,
): CanonicalSubmissionModel {
  return profile.canonicalSubmissionModel;
}

/**
 * Ready for a future caller to gate a Patio broadcast. It intentionally is not
 * wired into product availability in this metadata-only change.
 */
export function isPatioBroadcastEligible(
  profile: PatioNetworkProfile,
): boolean {
  const capabilities = profile.transportCapabilities;
  return (
    profile.safety.enabled &&
    supportsGenericPublicMempool(profile) &&
    Object.values(capabilities).every(isCapabilityVerified)
  );
}

export const PATIO_MEDIA_TYPE = "audio/webm;codecs=opus";
export const PATIO_VIDEO_MEDIA_TYPES = [
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9,opus",
] as const;

export function parseHttpOrigins(
  value: string | undefined,
  fallback = "http://localhost:3000",
): readonly string[] {
  const candidates = (value ?? fallback)
    .split(",")
    .map((candidate) => candidate.trim())
    .filter(Boolean);

  if (candidates.length === 0) {
    throw new Error("At least one web origin is required");
  }

  const origins = candidates.map((candidate) => {
    const url = new URL(candidate);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      throw new Error(`Invalid web origin: ${candidate}`);
    }
    return url.origin;
  });

  return [...new Set(origins)];
}
