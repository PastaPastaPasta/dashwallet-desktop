// Wallets made on a phone whose recovery phrase was not yet written down and checked (the create
// flow's "Later"). The engine keeps no such fact (no `WalletSummary` field), so it is kept here per
// wallet, beside the other per-wallet local state, until the phrase is verified or the wallet goes.
// A flag is only ever set at creation and only cleared by a verified phrase or a removed wallet.

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "dashwallet.phrase-not-backed-up";

const listeners = new Set<() => void>();
/** This page's copy: what the store holds, or what was set when the store refused a write. */
let cache: ReadonlySet<string> | null = null;

function read(): ReadonlySet<string> {
  if (cache) return cache;
  try {
    const value = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = value ? JSON.parse(value) : [];
    cache = new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
  } catch {
    cache = new Set();
  }
  return cache;
}

function write(next: ReadonlySet<string>) {
  cache = next;
  try {
    if (next.size > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // A store that refuses writes: this page still reminds until it closes.
  }
  for (const l of listeners) l();
}

/** The new wallet's phrase was not backed up: Home and Security ask until it is verified. */
export function notePhraseNotBackedUp(walletId: string) {
  const current = read();
  if (current.has(walletId)) return;
  write(new Set([...current, walletId]));
}

/** The phrase was written down and checked (or typed in full to recover the wallet). */
export function notePhraseBackedUp(walletId: string) {
  const current = read();
  if (!current.has(walletId)) return;
  const next = new Set(current);
  next.delete(walletId);
  write(next);
}

/** The wallet was removed or wiped. */
export const forgetPhraseBackup = notePhraseBackedUp;

export function phraseNotBackedUp(walletId: string | null | undefined): boolean {
  return !!walletId && read().has(walletId);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    cache = null;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether `walletId`'s phrase still waits to be backed up, kept current. */
export function usePhraseNotBackedUp(walletId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => phraseNotBackedUp(walletId), () => false);
}

/** Tests: drop this page's copy. */
export function resetPhraseBackupCache() {
  cache = null;
}
