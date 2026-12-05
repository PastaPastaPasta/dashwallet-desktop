import type { Balances } from "../api/generated/Balances";
import type { ListDisplay, ListSource } from "../components/emptyStates";
import type { PoolReading } from "../format/homeBalance";

const STORAGE_KEY = "dashwallet.bip39-restores";

function read(): string[] {
  try {
    const value = typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = value ? JSON.parse(value) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function write(ids: string[]) {
  try {
    if (ids.length > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // A store that rejects writes only loses the empty-wallet hint.
  }
}

/** Notes that `walletId` was restored from its recovery phrase with a non-empty BIP39 passphrase. */
export function noteBip39Restore(walletId: string) {
  const ids = read();
  if (!ids.includes(walletId)) write([...ids, walletId]);
}

export function forgetBip39Restore(walletId: string) {
  const ids = read();
  if (ids.includes(walletId)) write(ids.filter((id) => id !== walletId));
}

export function restoredWithBip39(walletId: string): boolean {
  return read().includes(walletId);
}

/** What Home has read of the wallet: its history list, Core's balance, the pools, and the optional
 * history sources (`null`: not on this network). */
export interface EmptyWalletReading {
  history: ListDisplay;
  core: Balances | null | undefined;
  pools: PoolReading[];
  extras: (ListSource | null)[];
}

const nothingIn = (s: ListSource | null) => s === null || (s.hasSnapshot && !s.failed && !s.refreshing && s.rowCount === 0);

/** A wrong BIP39 passphrase restores a different, empty wallet: say so only once the scan has caught
 * up and every source has answered with nothing in it. */
export function showsBip39EmptyHint(restoredWithPassphrase: boolean, r: EmptyWalletReading): boolean {
  return (
    restoredWithPassphrase &&
    r.history.kind === "empty" &&
    !!r.core &&
    !r.core.catchingUp &&
    r.core.total === 0 &&
    r.pools.every((p) => p === "absent" || p === 0) &&
    r.extras.every(nothingIn)
  );
}
