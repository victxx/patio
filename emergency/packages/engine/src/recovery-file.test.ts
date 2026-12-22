import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  canonicalJson,
  decryptRecoveryFile,
  encryptRecoveryFile,
  parseRecoveryFile,
  passphraseProblem,
  RECOVERY_SCRYPT,
  type RecoveryRecord,
} from "./recovery-file";

const key = `0x${"7c".repeat(32)}` as const;
const session = privateKeyToAccount(key).address;
const record: RecoveryRecord = {
  version: 1,
  id: "patio-emergency-test",
  createdAtMs: 1_800_000_000_000,
  chainId: 80002,
  operator: "0x1111111111111111111111111111111111111111",
  sessionAddress: session,
  g: "0",
  sealMaxFeePerGasWei: "200000000000",
  sealPriorityFeePerGasWei: "50000000000",
  firstMediaFeePerGasWei: "120000000000",
  mediaGas: "500000",
  fundingAmountWei: "90000000000000000",
  betaContext: {},
  listenerUrl: "https://patio.fm/listen?station=x",
  fundingMode: "transfer",
};
/** A lighter cost for tests; the file uses RECOVERY_SCRYPT. */
const LIGHT = { N: 2 ** 14, r: 8, p: 1 };
const PASS = "a long passphrase";

describe("the recovery file", () => {
  it("round-trips the key under the passphrase", async () => {
    const text = await encryptRecoveryFile(record, key, PASS, LIGHT);
    const file = parseRecoveryFile(text);
    expect(file.record).toEqual(record);
    expect(text).not.toContain(key.slice(2));
    expect(await decryptRecoveryFile(file, PASS)).toBe(key);
  });

  it("uses a real scrypt cost by default", async () => {
    expect(RECOVERY_SCRYPT.N).toBeGreaterThanOrEqual(2 ** 16);
    const file = parseRecoveryFile(
      await encryptRecoveryFile(record, key, PASS),
    );
    expect(file.kdf).toMatchObject({
      name: "scrypt",
      N: RECOVERY_SCRYPT.N,
      r: 8,
      p: 1,
    });
    expect(await decryptRecoveryFile(file, PASS)).toBe(key);
  });

  it("refuses a wrong passphrase", async () => {
    const file = parseRecoveryFile(
      await encryptRecoveryFile(record, key, PASS, LIGHT),
    );
    await expect(
      decryptRecoveryFile(file, "another passphrase"),
    ).rejects.toThrow("Wrong passphrase");
  });

  it("cannot be redirected: an edited return address makes it unreadable", async () => {
    const text = await encryptRecoveryFile(record, key, PASS, LIGHT);
    const edited = text.replace(
      record.operator,
      "0x2222222222222222222222222222222222222222",
    );
    expect(edited).not.toBe(text);
    await expect(
      decryptRecoveryFile(parseRecoveryFile(edited), PASS),
    ).rejects.toThrow("Wrong passphrase, or the file was changed");
  });

  it("refuses a key for another session and short passphrases", async () => {
    await expect(
      encryptRecoveryFile(record, `0x${"7d".repeat(32)}` as const, PASS, LIGHT),
    ).rejects.toThrow("does not belong");
    expect(passphraseProblem("short", "short")).toMatch(/at least/);
    expect(passphraseProblem(PASS, `${PASS}!`)).toMatch(/differ/);
    expect(passphraseProblem(PASS, PASS)).toBeNull();
  });

  it("refuses files that are not recovery files or ask for too much work", async () => {
    const file = JSON.parse(
      await encryptRecoveryFile(record, key, PASS, LIGHT),
    ) as { kdf: { N: number } };
    for (const text of [
      "not json",
      "{}",
      JSON.stringify({ ...file, kdf: { ...file.kdf, N: 2 ** 22 } }),
      JSON.stringify({ ...file, kdf: { ...file.kdf, N: 3000 } }),
    ])
      expect(() => parseRecoveryFile(text)).toThrow("Not a recovery file");
  });

  it("binds the public fields in a stable order", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[2,{"e":0,"f":1}]},"b":1}',
    );
  });
});
