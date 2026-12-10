const PREFIX = "dashpay.tx-note.";

function key(walletId: string, txid: string): string {
  return `${PREFIX}${walletId}.${txid}`;
}

export function readTxNote(walletId: string, txid: string): string {
  try {
    return localStorage.getItem(key(walletId, txid)) ?? "";
  } catch {
    return "";
  }
}

export function writeTxNote(walletId: string, txid: string, note: string): void {
  try {
    const trimmed = note.trim();
    if (trimmed) localStorage.setItem(key(walletId, txid), trimmed);
    else localStorage.removeItem(key(walletId, txid));
  } catch {
    // Private browsing contexts can reject local storage. The editor remains usable for this view.
  }
}

function storageKeys(): string[] {
  if (typeof localStorage === "undefined") return [];
  if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
    const out: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null) out.push(k);
    }
    return out;
  }
  return Object.keys(localStorage);
}

/** Removes every saved transaction note belonging to `walletId`. */
export function clearWalletTxNotes(walletId: string): void {
  try {
    const prefix = `${PREFIX}${walletId}.`;
    for (const k of storageKeys()) {
      if (k.startsWith(prefix)) localStorage.removeItem(k);
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}
