/** Discovery metadata only. Media is recovered and authenticated from RPC. */
import {
  PATIO_DEFAULTS,
  PATIO_NETWORK_PROFILES,
  patioNetworkByChainId,
} from "@patio/config";
import {
  MEDIA_TRANSACTION_GAS,
  mediaPacketPolicy,
  mediaTransactionGas,
} from "@patio/ethereum";
import {
  packetFromHex,
  PatioCodec,
  PatioPacketType,
  PATIO_PACKET_OVERHEAD_BYTES,
} from "@patio/protocol";
import {
  isAddress,
  keccak256,
  recoverTransactionAddress,
  serializeTransaction,
  type Address,
  type Hex,
} from "viem";
import type {
  DirectSessionDescriptor,
  TxpoolTransaction,
} from "./direct-hoodi";

export const MEDIA_HINT_SLOTS = 4;
export const MEDIA_HINT_TTL_SECONDS = 12;
export const MEDIA_HINT_CAPACITY =
  PATIO_DEFAULTS.maxWindowsPerEpoch * PATIO_DEFAULTS.maxReplacementsPerWindow;
export interface MediaHint {
  version: 1;
  chainId: number;
  sessionAddress: Address;
  streamId: Hex;
  sequence: number;
  transactionHash: Hex;
}
export type HintSession = Pick<
  DirectSessionDescriptor,
  "chainId" | "sessionAddress" | "streamId" | "nonceStart" | "classicEnd"
>;
/** Finite per-network discovery budget. A return-close session (Amoy, and
 * Hoodi since 26 Oct 2026) is bounded by the classic nonce range its link
 * carries, or by the network's epoch when the link has none. */
export function mediaHintPolicy(session: HintSession) {
  const profile = patioNetworkByChainId(session.chainId);
  const end = session.classicEnd?.mediaNonceEnd;
  if (
    profile?.transport.closure?.mode === "return-at-gap" &&
    session.nonceStart === "0" &&
    end !== undefined
  ) {
    if (!/^\d{1,3}$/.test(end)) return null;
    const windows = Number(end);
    if (windows < 1 || windows > profile.transport.maxWindowsPerEpoch)
      return null;
    return {
      capacity: windows * profile.transport.maxReplacementsPerWindow,
      windows,
      // Capture ceiling plus a bounded preparation/closing allowance, at 500 ms.
      maximumPolls:
        ((profile.transport.timing?.maximumCaptureSeconds ?? 600) + 180) * 2,
    };
  }
  // Directory and channel links carry no nonce range. Allow the network's
  // whole epoch: without hints a listener misses every packet replaced
  // between two pool reads (Amoy had none at all; Hoodi lost windows 8+).
  if (
    profile?.transport.closure?.mode === "return-at-gap" &&
    session.nonceStart === "0"
  ) {
    const windows = profile.transport.maxWindowsPerEpoch;
    return {
      capacity: windows * profile.transport.maxReplacementsPerWindow,
      windows,
      maximumPolls:
        ((profile.transport.timing?.maximumCaptureSeconds ?? 600) + 180) * 2,
    };
  }
  if (session.chainId === 560048)
    return {
      capacity: MEDIA_HINT_CAPACITY,
      windows: PATIO_DEFAULTS.maxWindowsPerEpoch,
      maximumPolls: 1200,
    };
  return null;
}
const hashPattern = /^0x[\da-f]{64}$/i;
const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

function signatureScalar(value: unknown): Hex {
  // Geth serializes r/s as hex quantities, which can omit leading zeros and
  // contain an odd number of digits. Also retain support for padded RPC data.
  if (
    typeof value !== "string" ||
    !/^0x[\da-f]{1,64}$/i.test(value) ||
    BigInt(value) === 0n
  )
    throw Error("Invalid transaction signature scalar");
  return `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
}

export function parseMediaHint(
  value: unknown,
  session: HintSession,
): MediaHint {
  if (!value || typeof value !== "object") throw Error("Invalid media hint");
  const policy = mediaHintPolicy(session);
  const h = value as MediaHint;
  if (
    !policy ||
    Object.keys(h).sort().join() !==
      "chainId,sequence,sessionAddress,streamId,transactionHash,version" ||
    h.version !== 1 ||
    h.chainId !== session.chainId ||
    !isAddress(h.sessionAddress) ||
    !same(h.sessionAddress, session.sessionAddress) ||
    !same(h.streamId, session.streamId) ||
    !/^0x[\da-f]{32}$/i.test(h.streamId) ||
    !Number.isInteger(h.sequence) ||
    h.sequence < 0 ||
    h.sequence >= policy.capacity ||
    typeof h.transactionHash !== "string" ||
    !hashPattern.test(h.transactionHash)
  )
    throw Error("Invalid media hint identity");
  return {
    version: 1,
    chainId: h.chainId,
    sessionAddress: h.sessionAddress,
    streamId: h.streamId,
    sequence: h.sequence,
    transactionHash: h.transactionHash,
  };
}

const MAX_MEDIA_INPUT_CHARACTERS =
  2 +
  2 * (PATIO_DEFAULTS.maxProtocolPayloadBytes + PATIO_PACKET_OVERHEAD_BYTES);
/** A transaction object around the largest media input, with headroom. */
export const MAX_TRANSACTION_RESPONSE_CHARACTERS =
  MAX_MEDIA_INPUT_CHARACTERS + 8_000;

/** The R1 hash/signature validation, extended to classic windows and video.
 * A hint is never evidence of receipt or exclusion. Included results remain
 * classified as included; they do not change the broadcaster's audit. */
/** Whether a pool transaction really is signed by the session: rebuilt
 * from its fields, its hash must match and its signer must be the session
 * (10 Nov 2026 audit: pool packets were trusted on their "from" field, so a
 * compromised server or node could inject media). Never throws. */
export async function pooledTransactionSigned(
  value: unknown,
  chainId: number,
  sessionAddress: Address,
): Promise<boolean> {
  try {
    if (!value || typeof value !== "object") return false;
    const t = value as Record<string, unknown>;
    const quantity = (key: string) => {
      const v = t[key];
      if (
        typeof v !== "string" ||
        !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(v) ||
        v.length > 66
      )
        throw Error("Invalid transaction quantity");
      return BigInt(v);
    };
    if (
      quantity("type") !== 2n ||
      quantity("chainId") !== BigInt(chainId) ||
      !isAddress(t.to as string) ||
      typeof t.input !== "string" ||
      !/^0x(?:[0-9a-f]{2})*$/i.test(t.input) ||
      typeof t.hash !== "string" ||
      !hashPattern.test(t.hash) ||
      (Array.isArray(t.accessList) && t.accessList.length !== 0)
    )
      return false;
    const parity =
      t.yParity === undefined ? quantity("v") : quantity("yParity");
    if (parity > 1n) return false;
    const raw = serializeTransaction(
      {
        type: "eip1559",
        chainId,
        nonce: Number(quantity("nonce")),
        to: t.to as Address,
        value: quantity("value"),
        data: t.input as Hex,
        gas: quantity("gas"),
        maxFeePerGas: quantity("maxFeePerGas"),
        maxPriorityFeePerGas: quantity("maxPriorityFeePerGas"),
        accessList: [],
      },
      {
        r: signatureScalar(t.r),
        s: signatureScalar(t.s),
        yParity: Number(parity),
      },
    );
    return (
      same(keccak256(raw), t.hash) &&
      same(
        await recoverTransactionAddress({ serializedTransaction: raw }),
        sessionAddress,
      )
    );
  } catch {
    return false;
  }
}

/** Whether a decoded packet belongs where this session's transaction puts
 * it: the session's stream, a window inside its policy at exactly the nonce
 * that window uses, a sequence inside its capacity, and a media codec with
 * a matching packet type. The bounds a hinted packet must meet, for pool
 * packets too (the emergency listener checks both). Never throws. */
export function packetInSession(
  packet: Pick<
    ReturnType<typeof packetFromHex>,
    "streamId" | "sequence" | "windowIndex" | "codec" | "type"
  >,
  nonce: bigint,
  session: HintSession,
): boolean {
  const policy = mediaHintPolicy(session);
  if (!policy) return false;
  // Voice + image track packets are audio packets with frames appended.
  const audio =
    packet.codec === PatioCodec.OPUS_WEBM ||
    packet.codec === PatioCodec.OPUS_WEBM_IMAGES;
  const video = [PatioCodec.WEBM_VP8_OPUS, PatioCodec.WEBM_VP9_OPUS].includes(
    packet.codec,
  );
  return (
    same(packet.streamId, session.streamId) &&
    Number.isInteger(packet.sequence) &&
    packet.sequence >= 0 &&
    packet.sequence < policy.capacity &&
    packet.windowIndex < policy.windows &&
    nonce === BigInt(session.nonceStart) + 1n + BigInt(packet.windowIndex) &&
    (audio || video) &&
    [
      PatioPacketType.START,
      audio ? PatioPacketType.AUDIO : PatioPacketType.VIDEO,
    ].includes(packet.type)
  );
}

export async function validateHintTransaction(
  value: unknown,
  hint: MediaHint,
  session: HintSession,
) {
  parseMediaHint(hint, session);
  if (
    !value ||
    typeof value !== "object" ||
    JSON.stringify(value).length > MAX_TRANSACTION_RESPONSE_CHARACTERS
  )
    throw Error("Invalid transaction response");
  const profile = Object.values(PATIO_NETWORK_PROFILES).find(
    (p) => p.chainId === session.chainId,
  );
  // Default media gas, or this network's audio/video packet gas (Amoy). Also
  // the gas those packets carried before a network raised its costs: a
  // broadcaster on an older Patio (the published emergency page) sends that.
  const mediaGas = new Set([
    MEDIA_TRANSACTION_GAS,
    ...(profile
      ? (["audio", "video"] as const).flatMap((mode) => {
          const { gas, maxPayloadBytes } = mediaPacketPolicy(profile, mode);
          return [gas, mediaTransactionGas(maxPayloadBytes)];
        })
      : []),
  ]);
  const t = value as Record<string, unknown>;
  const quantity = (key: string) => {
    const v = t[key];
    if (
      typeof v !== "string" ||
      !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(v) ||
      v.length > 66
    )
      throw Error("Invalid transaction quantity");
    return BigInt(v);
  };
  if (
    !same(t.hash, hint.transactionHash) ||
    quantity("type") !== 2n ||
    quantity("chainId") !== BigInt(session.chainId) ||
    quantity("value") !== 0n ||
    !mediaGas.has(quantity("gas")) ||
    !same(t.from, session.sessionAddress) ||
    !same(t.to, session.sessionAddress) ||
    !Array.isArray(t.accessList) ||
    t.accessList.length !== 0 ||
    typeof t.input !== "string" ||
    !/^0x(?:[0-9a-f]{2})+$/i.test(t.input) ||
    t.input.length > MAX_MEDIA_INPUT_CHARACTERS
  )
    throw Error("Transaction identity mismatch");
  const r = signatureScalar(t.r);
  const s = signatureScalar(t.s);
  const signatureNormalized =
    (t.r as string).length !== 66 || (t.s as string).length !== 66;
  const packet = packetFromHex(t.input as Hex);
  const nonce = quantity("nonce");
  if (
    packet.sequence !== hint.sequence ||
    !packetInSession(packet, nonce, session)
  )
    throw Error("Packet identity mismatch");
  const parity = t.yParity === undefined ? quantity("v") : quantity("yParity");
  if (parity > 1n) throw Error("Invalid signature parity");
  const raw = serializeTransaction(
    {
      type: "eip1559",
      chainId: session.chainId,
      nonce: Number(nonce),
      to: session.sessionAddress,
      value: 0n,
      data: t.input as Hex,
      gas: quantity("gas"),
      maxFeePerGas: quantity("maxFeePerGas"),
      maxPriorityFeePerGas: quantity("maxPriorityFeePerGas"),
      accessList: [],
    },
    { r, s, yParity: Number(parity) },
  );
  if (
    !same(keccak256(raw), hint.transactionHash) ||
    !same(
      await recoverTransactionAddress({ serializedTransaction: raw }),
      session.sessionAddress,
    )
  )
    throw Error("Transaction hash/signature mismatch");
  const pending =
    t.blockHash === null &&
    t.blockNumber === null &&
    t.transactionIndex === null;
  if (
    !pending &&
    (typeof t.blockHash !== "string" || !hashPattern.test(t.blockHash))
  )
    throw Error("Unknown transaction inclusion state");
  if (!pending) {
    quantity("blockNumber");
    quantity("transactionIndex");
  }
  return {
    packet,
    signatureNormalized,
    transaction: {
      hash: hint.transactionHash,
      from: session.sessionAddress,
      nonce: t.nonce as Hex,
      input: t.input as Hex,
    } satisfies TxpoolTransaction,
    status: pending ? "validated-pending" : "validated-included",
  };
}
