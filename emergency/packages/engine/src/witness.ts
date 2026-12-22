/** A second opinion before money moves (docs/emergency-broadcaster.md,
 * "A dishonest or broken node"). The return, the cancellation and Recover
 * are reviewed against the one node the person chose. Before any of them is
 * signed, another public node is asked what the session holds: if it
 * answers differently, nothing is signed and the page waits. A witness only
 * reads (it has no send policy, so NodeRpc refuses to send through it).
 *
 * Silence is not agreement. A witness that disagreed once must agree before
 * anything is signed (rehearsal 6, 13 Nov 2026: the lie was caught, then a
 * witness timed out on the next try and the old "silence: go on" rule let
 * the wrong return through). Only when no witness has answered at all for
 * two minutes, and none ever disagreed, does the chosen node decide alone
 * (the person may be cut off from every other node): a lying node cannot
 * redirect funds (the key signs to the return address only), it can only
 * make the return invalid or too small, and holding forever would strand
 * them. */
import type { Address, Hex } from "viem";
import { DEFAULT_NODES } from "./link";
import type { NodeRpc } from "./node-rpc";

/** Nodes asked for a second opinion, in order: each chain's public
 * endpoints from @patio/config that answer a browser (CORS) and read a
 * the latest block, checked 13 Nov 2026. rpc-amoy.polygon.technology no
 * longer resolves (13 Dec 2026), so Amoy has drpc alone besides the node. */
const WITNESSES: Readonly<Record<number, readonly string[]>> = {
  80002: [DEFAULT_NODES[80002]!, "https://polygon-amoy.drpc.org"],
  10200: [
    DEFAULT_NODES[10200]!,
    "https://rpc.chiadochain.net",
    "https://rpc.chiado.gnosis.gateway.fm",
  ],
};
const MAX_WITNESSES = 2;

const host = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
};

/** Up to two witnesses on this chain whose host is not the chosen node's. */
export function witnessUrls(chainId: number, chosen: string): string[] {
  const own = host(chosen);
  return (WITNESSES[chainId] ?? [])
    .filter((url) => url.startsWith("https://") && host(url) !== own)
    .slice(0, MAX_WITNESSES);
}

export class WitnessDisagreement extends Error {
  constructor(readonly witness: string) {
    super(
      `another node (${witness}) reports a different balance for this broadcast. Nothing was signed`,
    );
    this.name = "WitnessDisagreement";
  }
}

export interface WitnessCheck {
  /** The witness host that agreed, or null when none answered. */
  agreed: string | null;
}

/** How long a witness a block or two behind is waited for. */
const CATCH_UP_TRIES = 4;
const CATCH_UP_MS = 2_000;

/** The first witness that answers decides. It is read at its latest
 * block once that has reached the reviewed one (a witness still behind is
 * waited for briefly, then skipped: an older block could predate the
 * deposit). Latest, not the reviewed block number: free public endpoints
 * often refuse state at a numbered block (polygon-amoy.drpc.org answers
 * "no available upstreams", rehearsal 6, 13 Nov 2026), and such a refusal
 * would silently skip the check. The session's balance does not move after
 * the deposit (its packets wait behind the gap); a late top-up between the
 * two reads shows as a disagreement and is simply read again.
 * Disagreement throws; silence returns null. */
export async function crossCheckSession(
  witnesses: readonly NodeRpc[],
  input: {
    address: Address;
    balance: bigint;
    nonce: bigint;
    /** The reviewed block (hex number); omitted: each witness's head. */
    block?: Hex;
  },
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<WitnessCheck> {
  for (const witness of witnesses) {
    let balance: bigint;
    let nonce: bigint;
    try {
      let head = await witness.blockNumber();
      const reviewed = input.block ? BigInt(input.block) : head;
      for (let tries = 1; head < reviewed && tries < CATCH_UP_TRIES; tries++) {
        await wait(CATCH_UP_MS);
        head = await witness.blockNumber();
      }
      if (head < reviewed) continue; // Too far behind to say.
      const [rawBalance, rawNonce] = await Promise.all([
        witness.request<Hex>("eth_getBalance", [input.address, "latest"]),
        witness.request<Hex>("eth_getTransactionCount", [
          input.address,
          "latest",
        ]),
      ]);
      balance = BigInt(rawBalance);
      nonce = BigInt(rawNonce);
    } catch {
      continue; // Silent or refused: ask the next one.
    }
    if (balance !== input.balance || nonce !== input.nonce)
      throw new WitnessDisagreement(host(witness.endpoint));
    return { agreed: host(witness.endpoint) };
  }
  return { agreed: null };
}

/** After this long with no witness answering (and none disagreeing), the
 * chosen node decides alone. */
export const SILENCE_GRACE_MS = 120_000;

export class WitnessSilence extends Error {
  constructor() {
    super("no other node has confirmed the balance yet. Nothing was signed");
    this.name = "WitnessSilence";
  }
}

/** The rule above, kept across tries for one session: `check` resolves
 * with the witness host that agreed, or "none" when the chosen node may
 * decide alone; it throws while the page must wait. */
export class SecondOpinion {
  private disagreed = false;
  private silentSince: number | null = null;

  public constructor(
    private readonly witnesses: () => readonly NodeRpc[],
    private readonly now: () => number = () => Date.now(),
    private readonly wait?: (ms: number) => Promise<void>,
    private readonly graceMs = SILENCE_GRACE_MS,
  ) {}

  public async check(input: Parameters<typeof crossCheckSession>[1]) {
    const witnesses = this.witnesses();
    if (!witnesses.length) return "none"; // No second opinion exists here.
    let agreed: string | null;
    try {
      ({ agreed } = await crossCheckSession(witnesses, input, this.wait));
    } catch (cause) {
      if (cause instanceof WitnessDisagreement) this.disagreed = true;
      throw cause;
    }
    if (agreed) {
      this.disagreed = false;
      this.silentSince = null;
      return agreed;
    }
    this.silentSince ??= this.now();
    if (this.disagreed || this.now() - this.silentSince < this.graceMs)
      throw new WitnessSilence();
    return "none";
  }
}
