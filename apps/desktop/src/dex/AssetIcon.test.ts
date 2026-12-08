import { describe, expect, it } from "vitest";
import { resolveAssetBadge, resolveChainBadge } from "./AssetIcon";

describe("dex AssetIcon lookup", () => {
  it("resolves official vector icons for top assets and wrapped aliases", () => {
    for (const sym of ["BTC", "WBTC", "ETH", "WETH", "SOL", "USDC", "USDC.e", "USDT", "DAI", "DASH", "LTC", "DOGE", "BCH", "ZEC", "XRP", "ADA", "NEAR", "RUNE", "CACAO", "ARB", "OP", "POL", "MATIC", "AVAX", "BNB", "TRX", "TON", "SUI"]) {
      expect(resolveAssetBadge(sym), sym).not.toBeNull();
    }
  });

  it("resolves official vector badges for supported networks", () => {
    for (const chain of ["BTC", "ETH", "SOL", "ARB", "BASE", "OP", "POL", "AVAX", "BSC", "TRON", "TON", "SUI", "NEAR", "LTC", "DOGE", "BCH", "ZEC", "XRP", "ADA", "THOR", "MAYA", "GNO", "STRK", "BERA", "MONAD", "KUJI", "XLM", "XLAYER", "DASH"]) {
      expect(resolveChainBadge(chain), chain).not.toBeNull();
    }
  });

  it("returns null gracefully for exotic long-tail tokens so deterministic fallback renders", () => {
    expect(resolveAssetBadge("GTUSDCP")).toBeNull();
    expect(resolveAssetBadge("LAUSDC")).toBeNull();
  });

  it("refuses Unicode lookalike symbols and chains that fold to ASCII under toUpperCase", () => {
    expect("U\u017fDC".toUpperCase()).toBe("USDC");
    expect("\u017fOL".toUpperCase()).toBe("SOL");
    expect(resolveAssetBadge("U\u017fDC")).toBeNull();
    expect(resolveChainBadge("\u017fOL")).toBeNull();
  });
});
