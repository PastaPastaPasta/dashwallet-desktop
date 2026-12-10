import type { Balances } from "../api/generated/types";
import { t } from "../i18n";

export function pendingCoreDuffs(balance: Balances | null | undefined): number {
  return balance ? Math.max(0, balance.unconfirmed - Math.max(0, balance.restoreHeld)) : 0;
}

export function pendingShortfall(needed: number, spendable: number, pending: number, format: (duffs: number) => string): string | null {
  return needed > spendable && needed <= spendable + pending
    ? t("common.fundsConfirming", { amount: format(pending) })
    : null;
}
