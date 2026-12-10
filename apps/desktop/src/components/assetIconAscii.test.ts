import { describe, expect, it } from "vitest";
import { resolveAssetBadge, resolveChainBadge } from "../dex/AssetIcon";

describe("dex AssetIcon ASCII-only lookup", () => {
  it("refuses Unicode lookalike symbols and chains that fold to ASCII under toUpperCase", () => {
    expect("U\u017fDC".toUpperCase()).toBe("USDC");
    expect("\u017fOL".toUpperCase()).toBe("SOL");
    expect(resolveAssetBadge("U\u017fDC")).toBeNull();
    expect(resolveChainBadge("\u017fOL")).toBeNull();
    expect(resolveAssetBadge("usdc")).not.toBeNull();
    expect(resolveChainBadge("sol")).not.toBeNull();
  });
});
