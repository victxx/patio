import { patioNetworkByChainId } from "@patio/config";
/** Discovery only. A hint never proves inclusion or authorizes a transfer. */
import type { Hex } from "viem";
import type { DirectSessionDescriptor } from "./direct-hoodi";

export const CLASSIC_RETURN_HINT_TTL_SECONDS = 3600;
export interface ClassicReturnHint {
  version: 1;
  chainId: number;
  sessionAddress: string;
  streamId: string;
  transactionHash: Hex;
}
export function parseClassicReturnHint(
  value: unknown,
  session: Pick<
    DirectSessionDescriptor,
    "chainId" | "sessionAddress" | "streamId"
  >,
): ClassicReturnHint {
  const hint = value as Partial<ClassicReturnHint> | null;
  if (
    !hint ||
    hint.version !== 1 ||
    typeof hint.chainId !== "number" ||
    patioNetworkByChainId(hint.chainId)?.transport.closure?.mode !==
      "return-at-gap" ||
    hint.chainId !== session.chainId ||
    typeof hint.sessionAddress !== "string" ||
    hint.sessionAddress.toLowerCase() !==
      session.sessionAddress.toLowerCase() ||
    typeof hint.streamId !== "string" ||
    hint.streamId.toLowerCase() !== session.streamId.toLowerCase() ||
    typeof hint.transactionHash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(hint.transactionHash)
  )
    throw new Error("Invalid classic return hint");
  return hint as ClassicReturnHint;
}
