// Wallets made on a phone whose recovery phrase was not yet written down and checked (the create
// flow's "Later"). The engine keeps no such fact (no `WalletSummary` field), so it is kept here per
// wallet, beside the other per-wallet local state, until the phrase is verified or the wallet goes.
// Home shows one quiet row the user may dismiss; Security keeps the entry until the phrase is checked.

import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

/** One set of wallet ids in local storage, with this page's copy (kept when the store refuses a write). */
function idSet(key: string) {
  let cache: ReadonlySet<string> | null = null;
  const read = (): ReadonlySet<string> => {
    if (cache) return cache;
    try {
      const value = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
      const parsed: unknown = value ? JSON.parse(value) : [];
      cache = new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    } catch {
      cache = new Set();
    }
    return cache;
  };
  const write = (next: ReadonlySet<string>) => {
    cache = next;
    try {
      if (next.size > 0) localStorage.setItem(key, JSON.stringify([...next]));
      else localStorage.removeItem(key);
    } catch {
      // A store that refuses writes: this page still remembers until it closes.
    }
    for (const l of listeners) l();
  };
  return {
    key,
    has: (id: string | null | undefined) => !!id && read().has(id),
    add: (id: string) => {
      if (!read().has(id)) write(new Set([...read(), id]));
    },
    remove: (id: string) => {
      if (!read().has(id)) return;
      const next = new Set(read());
      next.delete(id);
      write(next);
    },
    reset: () => void (cache = null),
  };
}

const notBackedUp = idSet("dashwallet.phrase-not-backed-up");
const rowDismissed = idSet("dashwallet.phrase-backup-row-dismissed");

/** The new wallet's phrase was not backed up: Home and Security offer the backup. */
export function notePhraseNotBackedUp(walletId: string) {
  notBackedUp.add(walletId);
}

/** The phrase was written down and checked (or typed in full to recover the wallet). */
export function notePhraseBackedUp(walletId: string) {
  notBackedUp.remove(walletId);
  rowDismissed.remove(walletId);
}

/** The wallet was removed or wiped. */
export const forgetPhraseBackup = notePhraseBackedUp;

/** Home's row was dismissed: Security still offers the backup. */
export function dismissPhraseBackupRow(walletId: string) {
  rowDismissed.add(walletId);
}

export function phraseNotBackedUp(walletId: string | null | undefined): boolean {
  return notBackedUp.has(walletId);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== notBackedUp.key && e.key !== rowDismissed.key) return;
    notBackedUp.reset();
    rowDismissed.reset();
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether `walletId`'s phrase still waits to be backed up (Security's entry), kept current. */
export function usePhraseNotBackedUp(walletId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => notBackedUp.has(walletId), () => false);
}

/** Whether Home shows its backup row: not backed up, and the row not dismissed. */
export function usePhraseBackupRow(walletId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => notBackedUp.has(walletId) && !rowDismissed.has(walletId), () => false);
}

/** Tests: drop this page's copies. */
export function resetPhraseBackupCache() {
  notBackedUp.reset();
  rowDismissed.reset();
}
