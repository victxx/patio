/** Where this page can keep a broadcast's recovery copy. The app's own
 * IndexedDB record (session-recovery.ts: the key under a non-extractable
 * AES-GCM key) when this browser keeps storage for the page; otherwise
 * nothing, and the recovery file becomes mandatory. */
import type { Hex } from "viem";
import {
  decryptSessionKey,
  encryptSessionKey,
  forgetRecoverableSession,
  listRecoverableSessions,
  saveRecoverableSession,
  sessionLockName,
  updateRecoverableSession,
  type RecoverableSession,
} from "./session-recovery";

export interface RecoveryStore {
  save(session: RecoverableSession): Promise<void>;
  update(id: string, patch: Partial<RecoverableSession>): Promise<unknown>;
  list(): Promise<RecoverableSession[]>;
  forget(id: string): Promise<unknown>;
  encrypt(privateKey: Hex): Promise<RecoverableSession["encryptedKey"]>;
  decrypt(encrypted: RecoverableSession["encryptedKey"]): Promise<Hex>;
}

export const indexedDbStore: RecoveryStore = {
  save: saveRecoverableSession,
  update: updateRecoverableSession,
  list: listRecoverableSessions,
  forget: forgetRecoverableSession,
  encrypt: encryptSessionKey,
  decrypt: decryptSessionKey,
};

/** Safari keeps a local file's storage only for the visit; Chrome keeps it. */
function ephemeralLocalFile(): boolean {
  if (location.protocol !== "file:") return false;
  const agent = navigator.userAgent;
  return /Safari\//.test(agent) && !/Chrome\/|Chromium\/|Edg\//.test(agent);
}

/** IndexedDB that really works here: it opens, and a key encrypts and
 * decrypts (the device key is stored on first use). Any failure, including
 * the SecurityError of an opaque origin, means no storage. */
export async function probeRecoveryStore(): Promise<RecoveryStore | null> {
  try {
    if (typeof indexedDB === "undefined" || ephemeralLocalFile()) return null;
    await listRecoverableSessions();
    const probe = `0x${"11".repeat(32)}` as const;
    if ((await decryptSessionKey(await encryptSessionKey(probe))) !== probe)
      return null;
    return indexedDbStore;
  } catch {
    return null;
  }
}

/** Held by the page that owns a live session, so a Recover in another tab
 * never acts on it. Where Web Locks are unavailable (an opaque origin),
 * nothing is held and nothing breaks. */
export function holdLock(id: string): () => void {
  try {
    if (typeof navigator === "undefined" || !navigator.locks) return () => {};
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    void navigator.locks
      .request(sessionLockName(id), () => held)
      .catch(() => undefined);
    return () => release();
  } catch {
    return () => {};
  }
}

/** Runs `run` only if no other page holds the session. */
export async function withLock<T>(
  id: string,
  run: () => Promise<T>,
): Promise<T | "in-use"> {
  let locks: LockManager | undefined;
  try {
    locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    await locks?.query();
  } catch {
    locks = undefined; // An opaque origin: no locks, and no other tab shares it.
  }
  if (!locks) return run();
  return locks.request(
    sessionLockName(id),
    { ifAvailable: true },
    async (lock) => (lock ? run() : ("in-use" as const)),
  );
}
