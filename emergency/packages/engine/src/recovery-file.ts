/** The recovery file: what a broadcast needs to return its deposit after
 * this page is gone, when the page cannot keep it in storage (the sandboxed
 * copy on patio.fm, Safari with a local file). Public fields in clear, the
 * session key encrypted under a passphrase the person types: scrypt, then
 * AES-GCM. The public fields are bound to the ciphertext (AES-GCM
 * additional data), so editing the return address in the file makes it
 * unreadable instead of redirecting the funds. The key in it can only ever
 * sign one thing in this file: the bounded return at the gap nonce. */
import { scryptAsync } from "@noble/hashes/scrypt";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import type { RecoverableSession } from "./session-recovery";

export const RECOVERY_FILE_FORMAT = "patio-emergency-recovery";
export const RECOVERY_FILE_VERSION = 1;
/** 2^16 × 128 × 8 bytes = 64 MiB of memory and about a second in a
 * browser: costly to guess, light enough for a phone. */
export const RECOVERY_SCRYPT = { N: 2 ** 16, r: 8, p: 1, dkLen: 32 } as const;
/** What a file may ask for: within these bounds, nothing heavier. */
const MAX_N = 2 ** 18;
const MIN_N = 2 ** 14;
export const MIN_PASSPHRASE_CHARACTERS = 10;
const MAX_FILE_CHARACTERS = 64_000;

export type RecoveryRecord = Omit<RecoverableSession, "encryptedKey">;

export interface RecoveryFile {
  format: typeof RECOVERY_FILE_FORMAT;
  version: typeof RECOVERY_FILE_VERSION;
  /** Read me: plain words for whoever finds the file. */
  note: string;
  record: RecoveryRecord;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "AES-GCM"; iv: string; data: string };
}

const toBase64 = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

/** A stable text of any JSON value: object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}

/** What the ciphertext is bound to: the file's format, its scrypt settings
 * and every public field of the record. */
function additionalData(file: Omit<RecoveryFile, "cipher" | "note">) {
  return new TextEncoder().encode(
    canonicalJson({
      format: file.format,
      version: file.version,
      kdf: file.kdf,
      record: file.record,
    }),
  );
}

async function aesKey(
  passphrase: string,
  salt: Uint8Array,
  kdf: Pick<RecoveryFile["kdf"], "N" | "r" | "p">,
): Promise<CryptoKey> {
  const bytes = await scryptAsync(
    new TextEncoder().encode(passphrase.normalize("NFKC")),
    salt,
    { N: kdf.N, r: kdf.r, p: kdf.p, dkLen: 32 },
  );
  return crypto.subtle.importKey(
    "raw",
    new Uint8Array(bytes),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

export function passphraseProblem(
  passphrase: string,
  confirmation: string,
): string | null {
  if (passphrase.length < MIN_PASSPHRASE_CHARACTERS)
    return `Use at least ${MIN_PASSPHRASE_CHARACTERS} characters.`;
  if (passphrase !== confirmation) return "The two passphrases differ.";
  return null;
}

/** The file's text. `scrypt` is for tests only (a lighter cost). */
export async function encryptRecoveryFile(
  record: RecoveryRecord,
  privateKey: Hex,
  passphrase: string,
  scrypt: { N: number; r: number; p: number } = RECOVERY_SCRYPT,
): Promise<string> {
  if (
    privateKeyToAccount(privateKey).address.toLowerCase() !==
    record.sessionAddress.toLowerCase()
  )
    throw Error("The key does not belong to this session.");
  if (passphrase.length < MIN_PASSPHRASE_CHARACTERS)
    throw Error("Passphrase too short.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body: Omit<RecoveryFile, "cipher" | "note"> = {
    format: RECOVERY_FILE_FORMAT,
    version: RECOVERY_FILE_VERSION,
    record,
    kdf: { name: "scrypt", ...scrypt, salt: toBase64(salt) },
  };
  const data = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: additionalData(body) },
      await aesKey(passphrase, salt, scrypt),
      new TextEncoder().encode(privateKey),
    ),
  );
  const file: RecoveryFile = {
    ...body,
    note: "Patio emergency broadcast recovery. Open the Patio emergency file, choose Recover, load this file and type its passphrase: the deposit goes back to the return address in the record. Keep it private until the broadcast is closed.",
    cipher: { name: "AES-GCM", iv: toBase64(iv), data: toBase64(data) },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The file's record without its passphrase: shown before decrypting. */
export function parseRecoveryFile(text: string): RecoveryFile {
  if (text.length > MAX_FILE_CHARACTERS) throw Error("Not a recovery file.");
  let file: RecoveryFile;
  try {
    file = JSON.parse(text) as RecoveryFile;
  } catch {
    throw Error("Not a recovery file.");
  }
  const kdf = file?.kdf;
  const record = file?.record;
  if (
    file?.format !== RECOVERY_FILE_FORMAT ||
    file.version !== RECOVERY_FILE_VERSION ||
    kdf?.name !== "scrypt" ||
    !Number.isInteger(kdf.N) ||
    kdf.N < MIN_N ||
    kdf.N > MAX_N ||
    (kdf.N & (kdf.N - 1)) !== 0 ||
    kdf.r !== 8 ||
    kdf.p !== 1 ||
    typeof kdf.salt !== "string" ||
    file.cipher?.name !== "AES-GCM" ||
    typeof file.cipher.iv !== "string" ||
    typeof file.cipher.data !== "string" ||
    !record ||
    typeof record !== "object" ||
    record.version !== 1 ||
    typeof record.id !== "string" ||
    !Number.isSafeInteger(record.chainId) ||
    !/^0x[0-9a-fA-F]{40}$/.test(record.sessionAddress) ||
    !/^0x[0-9a-fA-F]{40}$/.test(record.operator) ||
    record.g !== "0" ||
    ![
      record.sealMaxFeePerGasWei,
      record.sealPriorityFeePerGasWei,
      record.firstMediaFeePerGasWei,
      record.mediaGas,
      record.fundingAmountWei,
    ].every((value) => typeof value === "string" && /^\d{1,30}$/.test(value))
  )
    throw Error("Not a recovery file.");
  return file;
}

/** The key, if the passphrase is right and nothing in the file changed. */
export async function decryptRecoveryFile(
  file: RecoveryFile,
  passphrase: string,
): Promise<Hex> {
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64(file.cipher.iv),
        additionalData: additionalData(file),
      },
      await aesKey(passphrase, fromBase64(file.kdf.salt), file.kdf),
      fromBase64(file.cipher.data),
    );
  } catch {
    throw Error(
      "Wrong passphrase, or the file was changed. Nothing was signed.",
    );
  }
  const key = new TextDecoder().decode(plain);
  if (
    !/^0x[0-9a-fA-F]{64}$/.test(key) ||
    privateKeyToAccount(key as Hex).address.toLowerCase() !==
      file.record.sessionAddress.toLowerCase()
  )
    throw Error("The file's key does not match its session.");
  return key as Hex;
}

export function recoveryFileName(record: RecoveryRecord): string {
  return `patio-recovery-${record.sessionAddress.slice(2, 10).toLowerCase()}.json`;
}
