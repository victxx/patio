import {
  keccak256,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import type { HoodiBetaContext } from "./hoodi-beta";

/** Recovery of a broadcast whose tab closed, crashed or reloaded before its
 * return. The session key is kept encrypted in this browser's IndexedDB with a
 * non-extractable AES-GCM key, from just before funding until a confirmed
 * close. Only one action is possible: the bounded return at the gap nonce g,
 * the same arithmetic as the Amoy return close. Same browser only. */

export const RECOVERY_VERSION = 1;

export interface RecoverableSession {
  version: typeof RECOVERY_VERSION;
  id: string;
  createdAtMs: number;
  chainId: number;
  /** Where the return goes. With fund by transfer it is the return address
   * the person gave, not a connected wallet. */
  operator: Address;
  sessionAddress: Address;
  /** Gap nonce; nothing below or at it was ever sent by this session. */
  g: string;
  sealMaxFeePerGasWei: string;
  sealPriorityFeePerGasWei: string;
  /** Cheapest media the plan can sign (first ladder step) and its gas. */
  firstMediaFeePerGasWei: string;
  mediaGas: string;
  fundingAmountWei: string;
  fundingHash?: Hex;
  /** Protected beta route context; the server checks the return against it. */
  betaContext: HoodiBetaContext;
  listenerUrl?: string;
  encryptedKey: { iv: string; data: string; keyEpoch?: string };
  returnHash?: Hex;
  /** Returns signed before `returnHash`, if the amount changed in between;
   * all share the gap nonce, so at most one is ever included. */
  earlierReturnHashes?: Hex[];
  returnSignedAtMs?: number;
  /** "Returned" was shown; the copy waits, silently, for a deeper block. */
  returnSeenAtMs?: number | undefined;
  /** Still empty after its watch window: no longer checked on every page,
   * only when the person opens Recover funds. Never deleted for its age: an
   * address that was shown can be paid at any time, and its key is here. */
  archivedAtMs?: number | undefined;
  /** Fund by transfer: the deposit was asked for by address, so it may
   * still arrive after the tab closed (an exchange can take hours). */
  fundingMode?: "transfer";
  /** The person cancelled before any deposit arrived. */
  cancelledAtMs?: number;
}

/** How long an empty copy is checked on every page, so a deposit still on its
 * way is offered back by itself. */
export const DEPOSIT_WATCH_MS = 7 * 24 * 60 * 60 * 1_000;

export interface RecoveryReads {
  chainId(): Promise<number>;
  balance(address: Address): Promise<bigint>;
  latestTransactionCount(address: Address): Promise<bigint>;
  pendingTransactionCount(address: Address): Promise<bigint>;
  code(address: Address): Promise<Hex>;
  baseFee(): Promise<bigint>;
}

export type RecoveryStatus =
  /** `gapUsed`: the session already sent at its gap nonce (its return). */
  | { kind: "nothing-to-return"; balance: bigint; gapUsed: boolean }
  | {
      kind: "returnable";
      balance: bigint;
      value: bigint;
      maximumGasCost: bigint;
      maximumResidual: bigint;
      minimumCandidateCost: bigint;
    }
  | { kind: "needs-reconciliation"; reason: string };

const GAS = 21_000n;

/** Read-only. Mirrors reviewHeldRecovery, with the plan's cheapest possible
 * signed candidate instead of the in-memory inventory (a lower bound, so the
 * residual check is at least as strict). */
export async function reviewRecoverableSession(
  session: RecoverableSession,
  reads: RecoveryReads,
): Promise<RecoveryStatus> {
  const g = BigInt(session.g);
  const fee = BigInt(session.sealMaxFeePerGasWei);
  const tip = BigInt(session.sealPriorityFeePerGasWei);
  const [chain, balance, nonce, pending, code, operatorCode, baseFee] =
    await Promise.all([
      reads.chainId(),
      reads.balance(session.sessionAddress),
      reads.latestTransactionCount(session.sessionAddress),
      reads.pendingTransactionCount(session.sessionAddress),
      reads.code(session.sessionAddress),
      reads.code(session.operator),
      reads.baseFee(),
    ]);
  if (chain !== session.chainId)
    return { kind: "needs-reconciliation", reason: "Wrong network." };
  const maximumGasCost = GAS * fee;
  if (nonce > g || pending > g)
    return balance <= maximumGasCost
      ? { kind: "nothing-to-return", balance, gapUsed: true }
      : {
          kind: "needs-reconciliation",
          reason:
            "This session already used its gap nonce; it cannot be returned from here.",
        };
  if (code !== "0x" || operatorCode !== "0x")
    return {
      kind: "needs-reconciliation",
      reason: "Unexpected contract code on the session or return address.",
    };
  if (balance <= maximumGasCost)
    return { kind: "nothing-to-return", balance, gapUsed: false };
  const maximumResidual = maximumGasCost - GAS * (tip < fee ? tip : fee);
  const sealCost = GAS * fee;
  const mediaCost =
    BigInt(session.mediaGas) * BigInt(session.firstMediaFeePerGasWei);
  const minimumCandidateCost = sealCost < mediaCost ? sealCost : mediaCost;
  if (maximumResidual >= minimumCandidateCost)
    return {
      kind: "needs-reconciliation",
      reason: "The return could leave enough for a signed packet.",
    };
  if (baseFee + tip > fee)
    return {
      kind: "needs-reconciliation",
      reason: "Network fees are above this session’s approved cap. Try later.",
    };
  return {
    kind: "returnable",
    balance,
    value: balance - maximumGasCost,
    maximumGasCost,
    maximumResidual,
    minimumCandidateCost,
  };
}

/** The encrypted copy saved just before funding is asked for (by a wallet
 * request, or by showing the deposit address). `operator` is where the only
 * possible action, the return at g, sends the funds. */
export function recoverySessionRecord(input: {
  id: string;
  createdAtMs: number;
  chainId: number;
  operator: Address;
  sessionAddress: Address;
  g: bigint;
  plan: {
    sealMaxFeePerGasWei: bigint;
    sealPriorityFeePerGasWei: bigint;
    mediaFeeLadderWei: readonly bigint[];
    mediaGas: bigint;
  };
  fundingAmountWei: bigint;
  betaContext: HoodiBetaContext;
  listenerUrl: string;
  encryptedKey: RecoverableSession["encryptedKey"];
  fundingMode?: "transfer";
}): RecoverableSession {
  const firstMedia = input.plan.mediaFeeLadderWei[0];
  if (firstMedia === undefined) throw Error("Plan without media fees");
  return {
    version: RECOVERY_VERSION,
    id: input.id,
    createdAtMs: input.createdAtMs,
    chainId: input.chainId,
    operator: input.operator,
    sessionAddress: input.sessionAddress,
    g: input.g.toString(),
    sealMaxFeePerGasWei: input.plan.sealMaxFeePerGasWei.toString(),
    sealPriorityFeePerGasWei: input.plan.sealPriorityFeePerGasWei.toString(),
    firstMediaFeePerGasWei: firstMedia.toString(),
    mediaGas: input.plan.mediaGas.toString(),
    fundingAmountWei: input.fundingAmountWei.toString(),
    betaContext: input.betaContext,
    listenerUrl: input.listenerUrl,
    encryptedKey: input.encryptedKey,
    ...(input.fundingMode ? { fundingMode: input.fundingMode } : {}),
  };
}

/** Whether an empty copy must still be kept: a session whose gap is unused,
 * inside its watch window. Forgetting it earlier would strand a deposit that
 * arrives later (its key lives only in this copy). Wallet funding too: the
 * tab can close between the approval and the block, and an empty balance
 * then says nothing about what is on its way. */
export function keepWatchingForDeposit(
  session: Pick<RecoverableSession, "createdAtMs">,
  status: RecoveryStatus,
  now = Date.now(),
): boolean {
  return (
    status.kind === "nothing-to-return" &&
    !status.gapUsed &&
    now - session.createdAtMs < DEPOSIT_WATCH_MS
  );
}

/** Signs the single bounded return at nonce g. Never anything else. */
export async function signRecoveryReturn(
  session: RecoverableSession,
  account: PrivateKeyAccount,
  value: bigint,
): Promise<{ raw: Hex; hash: Hex }> {
  if (account.address.toLowerCase() !== session.sessionAddress.toLowerCase())
    throw Error("Recovered key does not match this session.");
  if (value <= 0n) throw Error("Nothing to return.");
  const raw = await account.signTransaction({
    type: "eip1559",
    chainId: session.chainId,
    nonce: Number(session.g),
    to: session.operator,
    value,
    data: "0x",
    gas: GAS,
    maxFeePerGas: BigInt(session.sealMaxFeePerGasWei),
    maxPriorityFeePerGas: BigInt(session.sealPriorityFeePerGasWei),
  });
  return { raw, hash: keccak256(raw) };
}

/* ---------- Browser storage (IndexedDB + WebCrypto) ---------- */

const DATABASE = "patio-session-recovery";
const SESSIONS = "sessions";
const KEYS = "keys";
const DEVICE_KEY = "device-aes-gcm";
// A pre-182 tab can still overwrite DEVICE_KEY on a concurrent first use.
// Pin the chosen, non-extractable handle in a slot those tabs never update.
const PINNED_KEY = "device-aes-gcm-pinned";
type Pin = { key: CryptoKey; epoch: string };

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error ?? Error("IndexedDB error"));
  });
}

function open(): Promise<IDBDatabase> {
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore(SESSIONS, { keyPath: "id" });
    opening.result.createObjectStore(KEYS);
  };
  return request(opening);
}

async function read<T>(
  name: string,
  work: (objects: IDBObjectStore) => IDBRequest,
): Promise<T> {
  const database = await open();
  try {
    return (await request(
      work(database.transaction(name, "readonly").objectStore(name)),
    )) as T;
  } finally {
    database.close();
  }
}

/** One write, resolved only once it is committed. A request can succeed and
 * its transaction still be rolled back (a full disk, for one), and a deposit
 * or a return must never go ahead on a copy that is not there. "strict" asks
 * the browser to reach the disk first, not only its cache. */
async function write<T>(
  name: string,
  work: (objects: IDBObjectStore) => Promise<T>,
  includeKeys = false,
): Promise<T> {
  const database = await open();
  try {
    const transaction = database.transaction(
      includeKeys ? [name, KEYS] : name,
      "readwrite",
      {
        durability: "strict",
      },
    );
    const committed = new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () =>
        reject(
          transaction.error ?? Error("This browser did not save the copy."),
        ),
      );
    });
    const [value] = await Promise.all([
      work(transaction.objectStore(name)),
      committed,
    ]);
    return value;
  } finally {
    database.close();
  }
}

/** Non-extractable: page script can use it, but never read its bytes. */
async function deviceKey(): Promise<Pin> {
  const existing = await read<Pin | undefined>(KEYS, (keys) =>
    keys.get(PINNED_KEY),
  );
  if (existing) return existing;
  const candidate = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const epoch = crypto.randomUUID();
  return write(KEYS, async (keys) => {
    const winner = (await request(keys.get(PINNED_KEY))) as Pin | undefined;
    if (winner) return winner;
    const legacy = (await request(keys.get(DEVICE_KEY))) as
      CryptoKey | undefined;
    if (!legacy) await request(keys.add(candidate, DEVICE_KEY));
    const pin = { key: legacy ?? candidate, epoch };
    await request(keys.add(pin, PINNED_KEY));
    return pin;
  });
}

// Decryption must never create a new key after storage loss.
async function keyForRead(epoch: string | undefined): Promise<CryptoKey> {
  if (epoch === undefined) {
    const legacy = await read<CryptoKey | undefined>(KEYS, (keys) =>
      keys.get(DEVICE_KEY),
    );
    if (legacy) return legacy;
  } else {
    const pin = await read<Pin | undefined>(KEYS, (keys) =>
      keys.get(PINNED_KEY),
    );
    if (pin && pin.epoch === epoch) return pin.key;
  }
  throw Error("The browser key for this broadcast is missing.");
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export async function encryptSessionKey(
  privateKey: Hex,
): Promise<RecoverableSession["encryptedKey"]> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pin = await deviceKey();
  const data = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      pin.key,
      new TextEncoder().encode(privateKey),
    ),
  );
  return { iv: toBase64(iv), data: toBase64(data), keyEpoch: pin.epoch };
}

export async function decryptSessionKey(
  encrypted: RecoverableSession["encryptedKey"],
): Promise<Hex> {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(encrypted.iv) },
    await keyForRead(encrypted.keyEpoch),
    fromBase64(encrypted.data),
  );
  const key = new TextDecoder().decode(plain);
  if (!/^0x[0-9a-f]{64}$/i.test(key)) throw Error("Corrupt recovery key");
  return key as Hex;
}

export async function saveRecoverableSession(session: RecoverableSession) {
  // In the same transaction, guard against clearing/reinitializing storage
  // between encryption and this insert. Only new sessions use this API.
  const epoch = session.encryptedKey.keyEpoch;
  await write(
    SESSIONS,
    async (sessions) => {
      const keys = sessions.transaction.objectStore(KEYS);
      const pin = (await request(keys.get(PINNED_KEY))) as Pin | undefined;
      if (!pin || !epoch || pin.epoch !== epoch)
        throw Error(
          "Storage changed. Prepare the broadcast again before funding.",
        );
      await request(sessions.put(session));
    },
    true,
  );
}

/** The stored copy is still the one a decision was read from. The network
 * takes seconds to answer, and without Web Locks another tab can record a
 * return meanwhile. Both sides come from the same store, so equal copies have
 * equal text. */
const unchanged = (current: RecoverableSession, read?: RecoverableSession) =>
  !read || JSON.stringify(current) === JSON.stringify(read);

/** Given `read`, writes only if the copy is still that one. Returns whether
 * it was written. */
export async function updateRecoverableSession(
  id: string,
  patch: Partial<RecoverableSession>,
  read?: RecoverableSession,
): Promise<boolean> {
  return write(SESSIONS, async (sessions) => {
    const current = (await request(sessions.get(id))) as
      RecoverableSession | undefined;
    if (!current) {
      // A return is recorded before it is sent: without a copy, do not send.
      if (patch.returnHash)
        throw Error("The saved copy of this broadcast is gone.");
      return false;
    }
    if (!unchanged(current, read)) return false;
    const next: RecoverableSession = { ...current, ...patch, id };
    if (patch.returnHash) {
      // The patch may come from a reading older than another tab's return
      // (no Web Locks): every return signed so far stays on record.
      const earlier = new Set<Hex>([
        ...(current.returnHash ? [current.returnHash] : []),
        ...(current.earlierReturnHashes ?? []),
        ...(patch.earlierReturnHashes ?? []),
      ]);
      earlier.delete(patch.returnHash);
      if (earlier.size) next.earlierReturnHashes = [...earlier];
    }
    await request(sessions.put(next));
    return true;
  });
}

export async function listRecoverableSessions(): Promise<RecoverableSession[]> {
  if (typeof indexedDB === "undefined") return [];
  const all = await read<RecoverableSession[]>(SESSIONS, (sessions) =>
    sessions.getAll(),
  );
  return all
    .filter((session) => session.version === RECOVERY_VERSION)
    .toSorted((a, b) => b.createdAtMs - a.createdAtMs);
}

/** Given `read`, deletes only if the copy is still that one. Returns whether
 * the copy is gone. */
export async function forgetRecoverableSession(
  id: string,
  read?: RecoverableSession,
): Promise<boolean> {
  if (typeof indexedDB === "undefined") return true;
  return write(SESSIONS, async (sessions) => {
    const current = (await request(sessions.get(id))) as
      RecoverableSession | undefined;
    if (current && !unchanged(current, read)) return false;
    await request(sessions.delete(id));
    return true;
  });
}

/** Held by the tab that owns a live session; recovery is offered only when
 * no tab holds it, so two tabs can never both act on one session. */
export function sessionLockName(id: string) {
  return `patio-session-${id}`;
}

export function holdSessionLock(id: string): () => void {
  if (typeof navigator === "undefined" || !navigator.locks) return () => {};
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  void navigator.locks.request(sessionLockName(id), () => held);
  return release;
}

export async function withSessionLock<T>(
  id: string,
  run: () => Promise<T>,
): Promise<T | "in-use"> {
  if (typeof navigator === "undefined" || !navigator.locks) return run();
  return navigator.locks.request(
    sessionLockName(id),
    { ifAvailable: true },
    async (lock) => (lock ? run() : ("in-use" as const)),
  );
}
