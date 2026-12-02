import { describe, expect, it } from "vitest";
import type { DexOrder } from "../api/generated/DexOrder";
import { dexOrderRowTitle, dexOrdersByTxid, dexOrderSummary, normalizeDexTxid } from "./link";

const ORDER: DexOrder = {
  id: "ord-1",
  direction: "buy",
  provider: "near",
  assetId: "USDC.ARB",
  symbol: "USDC",
  chain: "ARB",
  fromAmount: "25",
  expectedToAmount: "0.81451535",
  actualToAmount: "0.81451535",
  toAddress: "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T",
  refundAddress: "0xabc",
  depositAddress: "0xdep",
  depositMemo: null,
  dashTxid: "AA11BB22",
  outboundTxHash: null,
  explorerUrl: null,
  refundReason: null,
  status: "completed",
  createdAt: 1000,
  expiresAt: 2800,
  updatedAt: 1020,
};

describe("dex history linking", () => {
  it("normalizes txids and indexes both Buy dashTxid and Buy outboundTxHash", () => {
    expect(normalizeDexTxid(" 0xAA11 ")).toBe("aa11");
    const buyNearOnly: DexOrder = { ...ORDER, id: "ord-2", dashTxid: null, outboundTxHash: "0xCC33DD44" };
    const sellOrder: DexOrder = { ...ORDER, id: "ord-3", direction: "sell", symbol: "BTC", chain: "BTC", fromAmount: "1.5", expectedToAmount: "0.0005", actualToAmount: "0.00051", dashTxid: "ee55ff66", outboundTxHash: "btc-hash" };
    const map = dexOrdersByTxid([ORDER, buyNearOnly, sellOrder]);
    expect(map.get("aa11bb22")?.id).toBe("ord-1");
    expect(map.get("cc33dd44")?.id).toBe("ord-2");
    expect(map.get("ee55ff66")?.id).toBe("ord-3");
    // Sell outboundTxHash is on the external chain, never a Dash txid.
    expect(map.get("btc-hash")).toBeUndefined();
  });

  it("formats Swap row titles and summaries for Buy and Sell orders", () => {
    expect(dexOrderRowTitle(ORDER)).toBe("Swapped 25 USDC → DASH");
    expect(dexOrderSummary(ORDER)).toBe("25 USDC → 0.81451535 DASH");
    const sell: DexOrder = { ...ORDER, direction: "sell", symbol: "BTC", fromAmount: "1.5", actualToAmount: "0.00051" };
    expect(dexOrderRowTitle(sell)).toBe("Swapped DASH → 0.00051 BTC");
    expect(dexOrderRowTitle({ ...sell, status: "swapping" })).toBe("Swapping DASH → 0.00051 BTC");
    expect(dexOrderRowTitle({ ...sell, status: "refunded" })).toBe("Swap DASH → 0.00051 BTC");
    expect(dexOrderSummary(sell)).toBe("1.5 DASH → 0.00051 BTC");
  });
});
