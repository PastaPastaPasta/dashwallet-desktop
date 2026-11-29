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
