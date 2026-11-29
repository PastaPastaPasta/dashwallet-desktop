import { describe, expect, it } from "vitest";
import { isDefaultWalletName, walletAvatarLetter, walletDisplayName } from "./walletName";

describe("walletDisplayName", () => {
  it("prefers a user-set wallet name over a DPNS username", () => {
    expect(walletDisplayName("Savings", "alice")).toBe("Savings");
    expect(walletDisplayName("Main", "alice")).toBe("Main");
    expect(walletDisplayName("  Everyday  ", "bob")).toBe("Everyday");
    expect(walletDisplayName("Wallet 01", "alice")).toBe("Wallet 01");
  });

  it("falls back to the DPNS main username when the stored name is the engine default", () => {
    expect(walletDisplayName("Wallet 1", "alice")).toBe("@alice");
    expect(walletDisplayName("Wallet 2", "@bob")).toBe("@bob");
    expect(walletDisplayName("Wallet 12", "carol")).toBe("@carol");
    expect(walletDisplayName("Wallet", "dave")).toBe("@dave");
    expect(walletDisplayName("Wallet a1b2c3d4", "erin")).toBe("@erin");
    expect(walletDisplayName("", "frank")).toBe("@frank");
    expect(walletDisplayName("   ", "grace")).toBe("@grace");
  });

  it("falls back to the stored default when there is no DPNS username", () => {
    expect(walletDisplayName("Wallet 1", null)).toBe("Wallet 1");
    expect(walletDisplayName("Wallet 2", undefined)).toBe("Wallet 2");
    expect(walletDisplayName("Wallet 3", "   ")).toBe("Wallet 3");
    expect(walletDisplayName("Wallet a1b2c3d4", null)).toBe("Wallet a1b2c3d4");
  });

  it("identifies default wallet names accurately", () => {
    expect(isDefaultWalletName("Wallet 1")).toBe(true);
    expect(isDefaultWalletName("Wallet 42")).toBe(true);
    expect(isDefaultWalletName("Wallet")).toBe(true);
    expect(isDefaultWalletName("Wallet deadbeef")).toBe(true);
    expect(isDefaultWalletName("")).toBe(true);
    expect(isDefaultWalletName(null)).toBe(true);
    expect(isDefaultWalletName("Main")).toBe(false);
    expect(isDefaultWalletName("Savings")).toBe(false);
    expect(isDefaultWalletName("Wallet 0")).toBe(false);
    expect(isDefaultWalletName("Wallet personal")).toBe(false);
  });

  it("derives the single-character fallback avatar letter", () => {
    expect(walletAvatarLetter("@alice")).toBe("A");
    expect(walletAvatarLetter("Savings")).toBe("S");
    expect(walletAvatarLetter("Wallet 3")).toBe("W");
    expect(walletAvatarLetter("")).toBe("?");
  });
});
