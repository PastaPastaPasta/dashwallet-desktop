import { clearWalletTxNotes } from "../history/notes";
import { forgetBackupReminder } from "./backupReminder";
import { forgetBip39Restore } from "./bip39Restore";
import { forgetJoinRow } from "./homeJoinRow";
import { forgetPhraseBackup } from "./phraseBackup";

const LAST_WALLET_PREFIX = "dashpay.last-wallet:";
const COINJOIN_EXPLAINER_PREFIX = "dashpay.coinjoin.explainer.seen:";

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

/** Clears per-wallet metadata kept in browser local storage once `walletId` has been removed or
 * wiped, without touching other wallets or global UI preferences. */
export function forgetWalletLocalState(walletId: string): void {
  clearWalletTxNotes(walletId);
  forgetBackupReminder(walletId);
  forgetBip39Restore(walletId);
  forgetJoinRow(walletId);
  forgetPhraseBackup(walletId);
  try {
    localStorage.removeItem(`${COINJOIN_EXPLAINER_PREFIX}${walletId}`);
    for (const k of storageKeys()) {
      if (k.startsWith(LAST_WALLET_PREFIX) && localStorage.getItem(k) === walletId) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore restricted storage contexts.
  }
}
