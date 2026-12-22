/** The classic beta's send policy, in one pure module (12 Nov 2026,
 * docs/emergency-broadcaster.md). Patio's server route (HoodiBetaAdapter)
 * runs it as a second, independent check of the app's sends; the emergency
 * file (apps/emergency), which has no server, runs the same code on every
 * raw transaction before it reaches the node. One set of rules, so the two
 * can never drift:
 *
 * - the reviewed plan, recomputed from base fee, tip, duration and media gas;
 * - a fresh session before funding (review);
 * - every media packet against the plan;
 * - the return at the gap (or the classic sweep) against the node's state;
 * - nothing else.
 *
 * No keys, no network of its own: reads go through the caller's `upstream`.
 * Error messages are part of the contract (the route maps them to static
 * categories), so they stay exactly as they were in hoodi-beta-server.ts. */
import {
  isAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { mediaPacketPolicy, mediaTransactionGas } from "@patio/ethereum";
import {
  PATIO_DEFAULTS,
  PATIO_NETWORK_PROFILES,
  type PatioNetworkProfile,
} from "@patio/config";
import {
  packetFromHex,
  PATIO_PACKET_OVERHEAD_BYTES,
  PatioCodec,
  PatioPacketType,
} from "@patio/protocol";
import { createRequiredDirectPlan, type DirectFeePlan } from "./direct-plan";
import type { DirectSessionDescriptor } from "./direct-hoodi";
import type { HoodiBetaContext } from "./hoodi-beta";
import type { MediaHint } from "./media-hints";

/** A node read, as the caller makes it (the route's provider call, or the
 * emergency file's own node). */
export type ClassicPolicyUpstream = <T>(
  method: string,
  params: unknown[],
) => Promise<T>;

/** Hex of the largest media transaction: payload, envelope and RLP/signature. */
export const MAX_RAW_TRANSACTION_CHARACTERS =
  2 +
  2 *
    (PATIO_DEFAULTS.maxProtocolPayloadBytes +
      PATIO_PACKET_OVERHEAD_BYTES +
      512);

const same = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.toLowerCase() === b.toLowerCase();

/** The reviewed session in a request's context, or why not. */
export function classicSessionDescriptor(
  c: HoodiBetaContext,
  profile: PatioNetworkProfile = PATIO_NETWORK_PROFILES.hoodi,
): DirectSessionDescriptor {
  const d = c.descriptor;
  if (
    !d ||
    d.chainId !== profile.chainId ||
    !isAddress(d.sessionAddress) ||
    !isAddress(d.operator) ||
    same(d.sessionAddress, d.operator) ||
    d.nonceStart !== "0" ||
    !/^0x[0-9a-fA-F]{32}$/.test(d.streamId) ||
    d.transportMode === "single-nonce-retirement-v1"
  )
    throw Error("Invalid classic session");
  return d;
}

/** What a packet's gas was in earlier versions, on every network: 16 KiB audio
 * until 13 Nov 2026, 20 KiB since, and 40 gas per byte on Hoodi until 17 Dec
 * 2026. Copies of those broadcasts may still hold funds. When a network's
 * gasCosts, audioPacket or videoPacket change, add the old value here: the
 * frozen copies in classic-send-policy.test.ts fail until it is. */
const EARLIER_MEDIA_GAS = {
  audio: [mediaTransactionGas(16 * 1024), mediaTransactionGas(20 * 1024)],
  video: [mediaTransactionGas(24 * 1024)],
};

/** The plan, recomputed from the context's base fee, tip, duration and the
 * network's media gas, never trusted from the caller: its funding must be
 * exactly the reviewed funding. `earlier` also takes a plan reviewed under
 * the costs of an earlier version; only a return may use one. */
export function classicReviewedPlan(
  c: HoodiBetaContext,
  profile: PatioNetworkProfile = PATIO_NETWORK_PROFILES.hoodi,
  earlier = false,
): DirectFeePlan {
  classicSessionDescriptor(c, profile);
  const p = c.plan;
  if (
    !p ||
    !Number.isInteger(p.duration) ||
    p.duration < 1 ||
    p.duration > (profile.transport.timing?.maximumCaptureSeconds ?? 3600) ||
    (p.mediaMode !== undefined && !["audio", "video"].includes(p.mediaMode)) ||
    ![p.base, p.tip, p.funding].every(
      (x) => typeof x === "string" && /^\d{1,20}$/.test(x),
    )
  )
    throw Error("Invalid reviewed plan");
  const mode = p.mediaMode === "video" ? "video" : "audio";
  const media = mediaPacketPolicy(profile, mode);
  for (const gas of [media.gas, ...(earlier ? EARLIER_MEDIA_GAS[mode] : [])]) {
    const value = createRequiredDirectPlan(
      BigInt(p.base),
      BigInt(p.tip),
      p.duration,
      undefined,
      media.durationMs,
      profile,
      "classic-per-nonce-v2",
      gas,
    );
    if (value && value.requiredFundingWei === BigInt(p.funding)) return value;
  }
  throw Error("Plan outside beta budget");
}

/** Stricter than the route needs: the plan a browser is about to fund is,
 * field for field, the one the policy recomputes. A broadcaster without a
 * server (the emergency file) checks this before showing a deposit address,
 * so no raised cap or longer ladder can slip in. */
export function assertClassicPlanMatches(
  c: HoodiBetaContext,
  profile: PatioNetworkProfile,
  plan: DirectFeePlan,
): void {
  const expected = classicReviewedPlan(c, profile);
  const a = expected.feePlan;
  const b = plan.feePlan;
  const list = (values: readonly bigint[]) => values.join(",");
  if (
    expected.requiredFundingWei !== plan.requiredFundingWei ||
    expected.replacementsPerWindow !== plan.replacementsPerWindow ||
    a.windows !== b.windows ||
    a.mediaGas !== b.mediaGas ||
    a.baseFeePerGasWei !== b.baseFeePerGasWei ||
    a.sealMaxFeePerGasWei !== b.sealMaxFeePerGasWei ||
    a.sealPriorityFeePerGasWei !== b.sealPriorityFeePerGasWei ||
    list(a.mediaFeeLadderWei) !== list(b.mediaFeeLadderWei) ||
    list(a.mediaPriorityFeeLadderWei) !== list(b.mediaPriorityFeeLadderWei) ||
    !("exposurePolicy" in b) ||
    b.exposurePolicy !== "classic-per-nonce-v2"
  )
    throw Error("Plan outside beta budget");
}

/** Before funding: the session is brand new (no balance, nonce 0 latest and
 * pending, no code), the return account is a plain account, and fees are
 * still inside the funding cap (twice the planned base fee plus the tip). */
export async function reviewClassicSession(
  c: HoodiBetaContext,
  profile: PatioNetworkProfile,
  upstream: ClassicPolicyUpstream,
  videoEnabled = true,
): Promise<{ fundingMaxFee: string; fundingTip: string }> {
  const d = classicSessionDescriptor(c, profile),
    p = classicReviewedPlan(c, profile);
  if (c.plan?.mediaMode === "video" && !videoEnabled)
    throw Error("Video beta is not enabled");
  const [chain, balance, nonce, pending, code, operatorCode, block] =
    await Promise.all([
      upstream<Hex>("eth_chainId", []),
      upstream<Hex>("eth_getBalance", [d.sessionAddress, "latest"]),
      upstream<Hex>("eth_getTransactionCount", [d.sessionAddress, "latest"]),
      upstream<Hex>("eth_getTransactionCount", [d.sessionAddress, "pending"]),
      upstream<Hex>("eth_getCode", [d.sessionAddress, "latest"]),
      upstream<Hex>("eth_getCode", [d.operator, "latest"]),
      upstream<{ baseFeePerGas: Hex }>("eth_getBlockByNumber", [
        "latest",
        false,
      ]),
    ]);
  if (
    BigInt(chain) !== BigInt(profile.chainId) ||
    BigInt(balance) !== 0n ||
    BigInt(nonce) !== 0n ||
    BigInt(pending) !== 0n ||
    code !== "0x" ||
    operatorCode !== "0x"
  )
    throw Error("Fresh session and plain EOA operator required");
  const fundingMaxFee = 2n * p.feePlan.baseFeePerGasWei + BigInt(c.plan!.tip);
  if (BigInt(block.baseFeePerGas) + BigInt(c.plan!.tip) > fundingMaxFee)
    throw Error("Fees changed beyond reviewed funding cap");
  return { fundingMaxFee: fundingMaxFee.toString(), fundingTip: c.plan!.tip };
}

export interface ClassicSendOptions {
  profile: PatioNetworkProfile;
  upstream: ClassicPolicyUpstream;
  videoEnabled?: boolean;
  /** The emergency file: only media and the return at the gap nonce may
   * leave. Seals, the release and the classic sweep are refused. */
  closeByReturnOnly?: boolean;
}

export interface CheckedClassicSend {
  raw: Hex;
  hash: Hex;
  kind: "media" | "seal-or-release" | "return";
  /** Media: the hint a listener needs once the node accepts it. */
  mediaHint?: MediaHint;
  /** The return at the gap nonce of a return-close network. */
  returnAtGap: boolean;
}

/** Every rule a session's raw transaction must meet before it may reach
 * the node: chain, type, signer (recovered from the bytes), then media
 * against the plan, or the return against the node's current state. The
 * only reads are the chain id and, for a return, the session's nonce and
 * balance and the return account's code. Throws on anything else. */
export async function checkClassicSend(
  params: unknown[],
  c: HoodiBetaContext,
  options: ClassicSendOptions,
): Promise<CheckedClassicSend> {
  const { profile, upstream } = options;
  const videoEnabled = options.videoEnabled ?? true;
  const d = classicSessionDescriptor(c, profile),
    p = classicReviewedPlan(c, profile, true),
    f = p.feePlan;
  const returnClose = profile.transport.closure?.mode === "return-at-gap";
  if (
    params.length !== 1 ||
    typeof params[0] !== "string" ||
    !/^0x[0-9a-fA-F]+$/.test(params[0]) ||
    params[0].length > MAX_RAW_TRANSACTION_CHARACTERS
  )
    throw Error("Invalid or oversized transaction");
  const raw = params[0] as TransactionSerialized,
    tx = parseTransaction(raw);
  if (
    tx.type !== "eip1559" ||
    tx.nonce === undefined ||
    tx.chainId !== profile.chainId ||
    tx.accessList?.length ||
    !same(
      await recoverTransactionAddress({ serializedTransaction: raw }),
      d.sessionAddress,
    )
  )
    throw Error("Wrong transaction chain, type or signer");
  if (
    BigInt(await upstream<Hex>("eth_chainId", [])) !== BigInt(profile.chainId)
  )
    throw Error("Wrong upstream chain");
  const hash = keccak256(raw);
  // Costs change between versions, and funds must come back under any of
  // them. Everything else needs the plan of today's costs.
  if (
    f.mediaGas !==
      mediaPacketPolicy(
        profile,
        c.plan!.mediaMode === "video" ? "video" : "audio",
      ).gas &&
    !(
      returnClose &&
      tx.nonce === 0 &&
      (!tx.data || tx.data === "0x") &&
      same(tx.to, d.operator)
    )
  )
    throw Error("Plan outside beta budget");
  if (tx.data && tx.data !== "0x") {
    const packet = packetFromHex(tx.data),
      index = packet.sequence % p.replacementsPerWindow;
    const video = c.plan!.mediaMode === "video";
    if (video && !videoEnabled) throw Error("Video beta is not enabled");
    // Voice + image track video travels as audio packets with frames.
    const webmVideo = video && !profile.transport.videoPacket;
    if (
      !(webmVideo
        ? [PatioCodec.WEBM_VP8_OPUS, PatioCodec.WEBM_VP9_OPUS].includes(
            packet.codec,
          )
        : packet.codec ===
          (video ? PatioCodec.OPUS_WEBM_IMAGES : PatioCodec.OPUS_WEBM)) ||
      ![
        PatioPacketType.START,
        webmVideo ? PatioPacketType.VIDEO : PatioPacketType.AUDIO,
      ].includes(packet.type) ||
      packet.streamId !== d.streamId ||
      packet.windowIndex >= f.windows ||
      packet.windowIndex !==
        Math.floor(packet.sequence / p.replacementsPerWindow) ||
      tx.nonce !== 1 + packet.windowIndex ||
      !same(tx.to, d.sessionAddress) ||
      (tx.value ?? 0n) !== 0n ||
      tx.gas !== f.mediaGas ||
      tx.maxFeePerGas !== f.mediaFeeLadderWei[index] ||
      tx.maxPriorityFeePerGas !== f.mediaPriorityFeeLadderWei[index]
    )
      throw Error("Media outside reviewed plan");
    return {
      raw,
      hash,
      kind: "media",
      returnAtGap: false,
      mediaHint: {
        version: 1,
        chainId: d.chainId,
        sessionAddress: d.sessionAddress,
        streamId: d.streamId,
        sequence: packet.sequence,
        transactionHash: hash,
      },
    };
  }
  if (
    tx.gas !== 21000n ||
    tx.maxFeePerGas !== f.sealMaxFeePerGasWei ||
    tx.maxPriorityFeePerGas !== f.sealPriorityFeePerGasWei
  )
    throw Error("Cleanup outside reviewed fees");
  if (
    same(tx.to, d.sessionAddress) &&
    (tx.value ?? 0n) === 0n &&
    tx.nonce >= 0 &&
    tx.nonce <= f.windows
  ) {
    if (options.closeByReturnOnly)
      throw Error("Seals and release are never sent from this session");
    if (tx.nonce === 0) {
      if (
        c.sealHashes !== undefined &&
        (!Array.isArray(c.sealHashes) ||
          c.sealHashes.length !== f.windows ||
          !c.sealHashes.every(
            (x) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x),
          ))
      )
        throw Error("Invalid seal hash inventory");
      // Classic cleanup owns the network-profile seal barrier (Hoodi/Amoy:
      // repeated current pool snapshots of the complete set before send).
      // This stateless check bounds the signed release to the reviewed
      // account/nonce/value/gas/fees; it does not attest pool observation.
      // Neither local evidence nor replacement revokes older media globally.
    }
    return { raw, hash, kind: "seal-or-release", returnAtGap: false };
  }
  if (
    same(tx.to, d.operator) &&
    (tx.nonce === 0 ||
      (tx.nonce === f.windows + 1 && !options.closeByReturnOnly)) &&
    (!options.closeByReturnOnly || returnClose)
  ) {
    const [nonce, balance, code] = await Promise.all([
      upstream<Hex>("eth_getTransactionCount", [d.sessionAddress, "latest"]),
      upstream<Hex>("eth_getBalance", [d.sessionAddress, "latest"]),
      upstream<Hex>("eth_getCode", [d.operator, "latest"]),
    ]);
    if (
      BigInt(nonce) !== BigInt(tx.nonce) ||
      code !== "0x" ||
      !tx.value ||
      tx.value <= 0n ||
      tx.value !== BigInt(balance) - 21000n * f.sealMaxFeePerGasWei
    )
      throw Error("Return differs from reconciled state");
    return {
      raw,
      hash,
      kind: "return",
      returnAtGap: returnClose && tx.nonce === 0,
    };
  }
  throw Error("Unpermitted destination, value or nonce");
}
