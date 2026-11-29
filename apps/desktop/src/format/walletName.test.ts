import { describe, expect, it } from "vitest";
import { walletAvatarLetter, walletDisplayName } from "./walletName";

describe("walletDisplayName", () => {
  it("prefers a user-set name even when it looks like a default", () => {
    expect(walletDisplayName({ name: "Wallet 1", customName: "Wallet 1", dpnsUsername: "alice" })).toBe("Wallet 1");
    expect(walletDisplayName({ name: "Savings", customName: "  Savings  ", dpnsUsername: "alice" })).toBe("Savings");
  });

  it("falls back to the verified DPNS label", () => {
    expect(walletDisplayName({ name: "Wallet 1", customName: null, dpnsUsername: "alice" })).toBe("alice.dash");
    expect(walletDisplayName({ name: "Wallet 1", customName: " ", dpnsUsername: " @alice.DASH " })).toBe("alice.dash");
  });

  it("keeps the default when there is no custom name or DPNS label", () => {
    expect(walletDisplayName({ name: "Wallet 1", customName: null, dpnsUsername: null })).toBe("Wallet 1");
  });

  it("derives the single-character fallback avatar letter", () => {
    expect(walletAvatarLetter("alice.dash")).toBe("A");
    expect(walletAvatarLetter("Savings")).toBe("S");
    expect(walletAvatarLetter("Wallet 3")).toBe("W");
    expect(walletAvatarLetter("")).toBe("?");
  });
});
