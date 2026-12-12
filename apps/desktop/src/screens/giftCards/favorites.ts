import { findMerchantForOrder, type UnifiedMerchant, type UnifiedOrder } from "./model";

export function merchantSections(
  merchants: UnifiedMerchant[],
  orders: readonly Pick<UnifiedOrder, "merchantName" | "statusHint" | "currency">[],
  favorites: ReadonlySet<string>,
) {
  const pinned = merchants.filter((merchant) => favorites.has(merchant.key));
  const hasFavorites = pinned.length > 0;
  const pinnedKeys = new Set(pinned.map((merchant) => merchant.key));
  if (!hasFavorites) {
    for (const order of orders) {
      if (order.statusHint !== "complete" && order.statusHint !== "processing" && order.statusHint !== "paymentSubmitted") continue;
      const merchant = findMerchantForOrder(order.merchantName, merchants);
      if (!merchant || merchant.currency !== order.currency || pinnedKeys.has(merchant.key)) continue;
      pinned.push(merchant);
      pinnedKeys.add(merchant.key);
      if (pinned.length === 6) break;
    }
  }
  const rest = merchants.filter((merchant) => !pinnedKeys.has(merchant.key));
  return { pinned, hasFavorites, rest };
}
