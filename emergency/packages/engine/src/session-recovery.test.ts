import { describe, expect, it } from "vitest";
import { parseTransaction, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mediaTransactionGas } from "@patio/ethereum";
import {
  DEPOSIT_WATCH_MS,
  RECOVERY_VERSION,
  keepWatchingForDeposit,
  recoverySessionRecord,
  reviewRecoverableSession,
  signRecoveryReturn,
  type RecoverableSession,
  type RecoveryReads,
} from "./session-recovery";

// Deterministic fixture key; controlled read doubles, no network.
const account = privateKeyToAccount(`0x${"42".repeat(32)}`);
const operator = "0x1111111111111111111111111111111111111111" as Address;
const fee = 60_000_000_000n,
  tip = 30_000_000_000n;
const session: RecoverableSession = {
  version: RECOVERY_VERSION,
  id: "patio-classic-fixture",
  createdAtMs: 0,
  chainId: 80002,
  operator,
  sessionAddress: account.address,
  g: "0",
  sealMaxFeePerGasWei: fee.toString(),
  sealPriorityFeePerGasWei: tip.toString(),
  firstMediaFeePerGasWei: "40000000000",
  mediaGas: mediaTransactionGas(16 * 1024).toString(),
  fundingAmountWei: "100000000000000000",
  betaContext: {},
  encryptedKey: { iv: "", data: "" },
};
function reads(overrides: Partial<Record<keyof RecoveryReads, unknown>> = {}) {
  const value = (key: keyof RecoveryReads, fallback: unknown) => () =>
    Promise.resolve(key in overrides ? overrides[key] : fallback);
  return {
    chainId: value("chainId", 80002),
    balance: value("balance", 100_000_000_000_000_000n),
    latestTransactionCount: value("latestTransactionCount", 0n),
    pendingTransactionCount: value("pendingTransactionCount", 0n),
    code: value("code", "0x"),
    baseFee: value("baseFee", 1_000n),
  } as RecoveryReads;
}

describe("recovery of a broadcast whose tab closed", () => {
  it("returns everything but the gas cap, and the residual cannot pay any signed packet", async () => {
    const status = await reviewRecoverableSession(session, reads());
    expect(status.kind).toBe("returnable");
    if (status.kind !== "returnable") return;
    expect(status.value).toBe(100_000_000_000_000_000n - 21_000n * fee);
    expect(status.maximumResidual).toBe(21_000n * (fee - tip));
    expect(status.maximumResidual).toBeLessThan(status.minimumCandidateCost);
    const { raw } = await signRecoveryReturn(session, account, status.value);
    const tx = parseTransaction(raw);
    expect(tx).toMatchObject({
      chainId: 80002,
      nonce: 0,
      to: operator,
      value: status.value,
      gas: 21_000n,
      maxFeePerGas: fee,
      maxPriorityFeePerGas: tip,
    });
    expect(tx.data ?? "0x").toBe("0x");
  });
  it("refuses once the gap nonce was used, on wrong code, chain or fees", async () => {
    expect(
      (
        await reviewRecoverableSession(
          session,
          reads({ latestTransactionCount: 1n }),
        )
      ).kind,
    ).toBe("needs-reconciliation");
    expect(
      (await reviewRecoverableSession(session, reads({ code: "0x60" }))).kind,
    ).toBe("needs-reconciliation");
    expect(
      (await reviewRecoverableSession(session, reads({ chainId: 1 }))).kind,
    ).toBe("needs-reconciliation");
    expect(
      (await reviewRecoverableSession(session, reads({ baseFee: fee }))).kind,
    ).toBe("needs-reconciliation");
  });
  it("forgets sessions with nothing left and never signs with another key", async () => {
    expect(
      (await reviewRecoverableSession(session, reads({ balance: 0n }))).kind,
    ).toBe("nothing-to-return");
    expect(
      (
        await reviewRecoverableSession(
          session,
          reads({ latestTransactionCount: 1n, balance: 10n }),
        )
      ).kind,
    ).toBe("nothing-to-return");
    await expect(
      signRecoveryReturn(
        session,
        privateKeyToAccount(`0x${"43".repeat(32)}`),
        1n,
      ),
    ).rejects.toThrow("does not match");
  });
});

describe("recovery of a fund-by-transfer session", () => {
  const returnAddress = "0x5555555555555555555555555555555555555555" as Address;
  const input = {
    id: "patio-classic-transfer",
    createdAtMs: 1_000,
    chainId: 80002,
    operator: returnAddress,
    sessionAddress: account.address,
    g: 0n,
    plan: {
      sealMaxFeePerGasWei: fee,
      sealPriorityFeePerGasWei: tip,
      mediaFeeLadderWei: [40_000_000_000n, 41_000_000_000n],
      mediaGas: mediaTransactionGas(16 * 1024),
    },
    fundingAmountWei: 100_000_000_000_000_000n,
    betaContext: { address: account.address },
    listenerUrl: "https://patio.fm/listen?stream=0x01",
    encryptedKey: { iv: "iv", data: "data" },
  };
  const record = recoverySessionRecord({ ...input, fundingMode: "transfer" });
  it("stores the return address as the only recipient, and the funding mode", () => {
    expect(record).toEqual({
      version: RECOVERY_VERSION,
      id: "patio-classic-transfer",
      createdAtMs: 1_000,
      chainId: 80002,
      operator: returnAddress,
      sessionAddress: account.address,
      g: "0",
      sealMaxFeePerGasWei: fee.toString(),
      sealPriorityFeePerGasWei: tip.toString(),
      firstMediaFeePerGasWei: "40000000000",
      mediaGas: mediaTransactionGas(16 * 1024).toString(),
      fundingAmountWei: "100000000000000000",
      betaContext: { address: account.address },
      listenerUrl: "https://patio.fm/listen?stream=0x01",
      encryptedKey: { iv: "iv", data: "data" },
      fundingMode: "transfer",
    });
    // A wallet-funded copy carries no mode.
    expect("fundingMode" in recoverySessionRecord(input)).toBe(false);
  });
  it("returns a deposit that arrived after the tab closed, overpayment included, to the return address", async () => {
    const status = await reviewRecoverableSession(
      record,
      reads({ balance: 250_000_000_000_000_000n }),
    );
    expect(status.kind).toBe("returnable");
    if (status.kind !== "returnable") return;
    expect(status.value).toBe(250_000_000_000_000_000n - 21_000n * fee);
    const { raw } = await signRecoveryReturn(record, account, status.value);
    expect(parseTransaction(raw)).toMatchObject({
      nonce: 0,
      to: returnAddress,
      value: status.value,
      gas: 21_000n,
    });
  });
  it("keeps watching an empty copy for a transfer still on its way, then lets it go", async () => {
    const empty = await reviewRecoverableSession(
      record,
      reads({ balance: 0n }),
    );
    expect(empty).toEqual({
      kind: "nothing-to-return",
      balance: 0n,
      gapUsed: false,
    });
    expect(keepWatchingForDeposit(record, empty, 2_000)).toBe(true);
    expect(
      keepWatchingForDeposit(record, empty, 1_000 + DEPOSIT_WATCH_MS),
    ).toBe(false);
    // Dust below the fee: still watched (a top-up may follow).
    const dust = await reviewRecoverableSession(
      record,
      reads({ balance: 10n }),
    );
    expect(keepWatchingForDeposit(record, dust, 2_000)).toBe(true);
    // Returned already: its gap is used, nothing more can come back here.
    const used = await reviewRecoverableSession(
      record,
      reads({ latestTransactionCount: 1n, balance: 10n }),
    );
    expect(used).toMatchObject({ kind: "nothing-to-return", gapUsed: true });
    expect(keepWatchingForDeposit(record, used, 2_000)).toBe(false);
  });
  it("keeps a wallet-funded copy when the tab closed before its deposit was mined", async () => {
    // Approved in the wallet, tab closed, Patio opened again: still empty.
    const wallet = recoverySessionRecord(input);
    const empty = await reviewRecoverableSession(
      wallet,
      reads({ balance: 0n }),
    );
    expect(keepWatchingForDeposit(wallet, empty, 2_000)).toBe(true);
    // The deposit lands: the kept copy can return it.
    expect((await reviewRecoverableSession(wallet, reads())).kind).toBe(
      "returnable",
    );
    // Closed already, or a week later: let go.
    const used = await reviewRecoverableSession(
      wallet,
      reads({ latestTransactionCount: 1n, balance: 0n }),
    );
    expect(keepWatchingForDeposit(wallet, used, 2_000)).toBe(false);
    expect(
      keepWatchingForDeposit(wallet, empty, 1_000 + DEPOSIT_WATCH_MS),
    ).toBe(false);
  });
});
