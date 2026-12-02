import type { DexAsset } from "../api/generated/DexAsset";
import type { DexOrder } from "../api/generated/DexOrder";
import { t } from "../i18n";

export function resolveCatalogAsset(
  assets: readonly DexAsset[],
  targetId: string,
  fallback?: { chain?: string; symbol?: string },
): DexAsset | null {
  const upper = targetId.toUpperCase();
  const exact = assets.find((a) => a.id.toUpperCase() === upper);
  if (exact) return exact;
  if (fallback?.chain && fallback?.symbol) {
    const chain = fallback.chain.toUpperCase();
    const symbol = fallback.symbol.toUpperCase();
    const targetHasContract = upper.includes("-");
    const matches = assets.filter(
      (a) =>
        a.chain.toUpperCase() === chain
        && a.symbol.toUpperCase() === symbol
        && (!targetHasContract || !a.id.includes("-")),
    );
    if (matches.length === 1) return matches[0];
  }
  return null;
}

export function normalizeDexTxid(raw: string): string {
  return raw.trim().replace(/^0x/i, "").toLowerCase();
}

/** Indexes DEX swap orders by their Dash transaction ID (including Buy orders' destination Dash hash). */
export function dexOrdersByTxid(orders: readonly DexOrder[] | null | undefined): Map<string, DexOrder> {
  const map = new Map<string, DexOrder>();
  if (!orders) return map;
  for (const order of orders) {
    if (order.dashTxid) {
      const key = normalizeDexTxid(order.dashTxid);
      if (key && !map.has(key)) map.set(key, order);
    }
    if (order.direction === "buy" && order.outboundTxHash) {
      const key = normalizeDexTxid(order.outboundTxHash);
      if (key && !map.has(key)) map.set(key, order);
    }
  }
  return map;
}

export function dexOrderRowTitle(order: DexOrder): string {
  if (order.direction === "buy") {
    return t("dex.history.buyTitle", { amount: order.fromAmount, symbol: order.symbol });
  }
  const amount = order.actualToAmount ?? order.expectedToAmount;
  if (order.status === "completed") {
    return t("dex.history.sellTitle", { amount, symbol: order.symbol });
  }
  if (order.status === "awaitingDeposit" || order.status === "pending" || order.status === "swapping") {
    return t("dex.history.sellPendingTitle", { amount, symbol: order.symbol });
  }
  return t("dex.history.sellOtherTitle", { amount, symbol: order.symbol });
}

export function dexOrderSummary(order: DexOrder): string {
  const toAmount = order.actualToAmount ?? order.expectedToAmount;
  return order.direction === "buy"
    ? `${order.fromAmount} ${order.symbol} → ${toAmount} DASH`
    : `${order.fromAmount} DASH → ${toAmount} ${order.symbol}`;
}
