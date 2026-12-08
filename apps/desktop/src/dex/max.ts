import { isAppError } from "../api/backend";
import { t } from "../i18n";

export function sellMaxError(error: unknown, format: (duffs: number) => string): string {
  const limit = isAppError(error) ? error.data : null;
  if (limit?.kind === "dexSellLimit") {
    return t(limit.minimum ? "dex.sell.maxBelowMinimum" : "dex.sell.maxAboveMaximum", { amount: format(limit.duffs) });
  }
  if (isAppError(error) && (error.code === "send.dust_amount" || error.code === "send.amount_too_small_after_fee")) {
    return t("pay.error.tooSmallAfterFee");
  }
  return t("dex.sell.maxUnavailable");
}
