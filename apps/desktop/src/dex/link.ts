import type { DexOrder } from "../api/generated/DexOrder";
import { t } from "../i18n";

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
