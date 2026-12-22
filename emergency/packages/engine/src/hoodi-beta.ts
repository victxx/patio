import { PATIO_CHAIN_IDS } from "@patio/config";
import type { DirectSessionDescriptor } from "./direct-hoodi";

export const AMOY_BETA_RPC = "/api/amoy-beta";
export const HOODI_BETA_RPC = "/api/hoodi-beta";
export const CHIADO_BETA_RPC = "/api/chiado-beta";

/** Networks served through Patio's own same-origin classic route. */
export type BetaNetworkId = "hoodi" | "amoy" | "chiado";
export const BETA_RPC: Readonly<Record<BetaNetworkId, string>> = {
  hoodi: HOODI_BETA_RPC,
  amoy: AMOY_BETA_RPC,
  chiado: CHIADO_BETA_RPC,
};
const BETA_CHAIN_IDS: Readonly<Record<number, BetaNetworkId>> = {
  [PATIO_CHAIN_IDS.hoodi]: "hoodi",
  [PATIO_CHAIN_IDS.amoy]: "amoy",
  [PATIO_CHAIN_IDS.chiado]: "chiado",
};
export const BETA_RPC_URLS: readonly string[] = Object.values(BETA_RPC);
export const isBetaRpcUrl = (url: string) => BETA_RPC_URLS.includes(url);
export const betaNetworkForChainId = (
  chainId: number,
): BetaNetworkId | undefined => BETA_CHAIN_IDS[chainId];
/** The beta route for a chain; Hoodi's for an unknown one, as before. */
export function betaRpcForChainId(chainId: number) {
  return BETA_RPC[betaNetworkForChainId(chainId) ?? "hoodi"];
}
export interface HoodiBetaContext {
  descriptor?: DirectSessionDescriptor;
  address?: string;
  /** Hashes of locally signed, plan-checked empty seals; no raw bytes. */
  sealHashes?: `0x${string}`[];
  plan?: {
    duration: number;
    base: string;
    tip: string;
    funding: string;
    mediaMode?: "audio" | "video";
  };
}
