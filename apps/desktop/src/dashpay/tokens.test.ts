// The token view model (tokens.ts): amounts placed by the token's decimals as text, never floats;
// which token ids the add sheet takes before asking Platform; and what each state says.

import { describe, expect, it } from "vitest";
import type { TokenBalance } from "../api/generated/TokenBalance";
import type { TokenInfo } from "../api/generated/TokenInfo";
import { addErrorText, addProblem, balanceText, formatTokenAmount, isTokenId, MAX_ADDED_TOKENS, rowName, tokenName } from "./tokens";

const ID = "GEMtokenFixture1111111111111111111111111111";
const info = (over: Partial<TokenInfo> = {}): TokenInfo => ({
  tokenId: ID,
  contractId: "C" + ID.slice(1),
  position: 0,
  name: "Gem",
  pluralName: "Gems",
  decimals: 8,
  keepsTransferHistory: true,
  source: "default",
  ...over,
});
const row = (balance: string | null, over: Partial<TokenInfo> = {}): TokenBalance => {
  const token = info(over);
  return { tokenId: token.tokenId, source: token.source, token, unreadable: null, balance };
};
const unreadable = (source: TokenInfo["source"] = "added"): TokenBalance => ({ tokenId: ID, source, token: null, unreadable: "notFound", balance: null });

describe("formatTokenAmount", () => {
  it("places the point by the decimals and drops trailing fractional zeros", () => {
    expect(formatTokenAmount("1250000000000", 8, "en-US")).toBe("12,500");
    expect(formatTokenAmount("4250", 2, "en-US")).toBe("42.5");
    expect(formatTokenAmount("5", 8, "en-US")).toBe("0.00000005");
    expect(formatTokenAmount("0", 8, "en-US")).toBe("0");
    expect(formatTokenAmount("1000", 0, "en-US")).toBe("1,000");
  });

  it("keeps every digit of a u64 and of 18 decimals, which a float would round", () => {
    expect(formatTokenAmount("18446744073709551615", 0, "en-US")).toBe("18,446,744,073,709,551,615");
    expect(formatTokenAmount("18446744073709551615", 18, "en-US")).toBe("18.446744073709551615");
    expect(formatTokenAmount("9007199254740993", 2, "en-US")).toBe("90,071,992,547,409.93");
  });

  it("uses the locale's separators and strips leading zeros", () => {
    expect(formatTokenAmount("00123456789", 3, "de-DE")).toBe("123.456,789");
  });

  it("returns text that is not a whole number unchanged", () => {
    expect(formatTokenAmount("1.5", 2, "en-US")).toBe("1.5");
    expect(formatTokenAmount("-3", 0, "en-US")).toBe("-3");
  });
});

describe("token ids and names", () => {
  it("takes base58 of an identifier's length, trimmed", () => {
    expect(isTokenId(` ${ID} `)).toBe(true);
    expect(isTokenId("0OIl" + ID.slice(4))).toBe(false);
    expect(isTokenId("short")).toBe(false);
  });

  it("names a token without a name generically", () => {
    expect(tokenName(info())).toBe("Gem");
    expect(tokenName(info({ name: "  " }))).toBe("Unnamed token");
  });
});

describe("balanceText", () => {
  it("masks in Discreet Mode and says when Platform gave no proved answer", () => {
    expect(balanceText(row("4250", { decimals: 2 }), false, "•••")).toMatch(/^42[.,]5$/);
    expect(balanceText(row("4250"), true, "•••")).toBe("•••");
    expect(balanceText(row(null), false, "•••")).toBe("Not checked");
  });

  it("names an unreadable token and says it can't be read, in Discreet Mode too", () => {
    expect(rowName(unreadable())).toBe("Unknown token");
    expect(balanceText(unreadable(), false, "•••")).toBe("Can't read");
    expect(balanceText(unreadable(), true, "•••")).toBe("Can't read");
  });
});

describe("the add sheet", () => {
  const OTHER = "LoYALtyTokenFixture1111111111111111111111111";
  it("refuses what is not a token id, a listed token and one past the cap, before asking", () => {
    expect(addProblem("", [])).toBeNull();
    expect(addProblem("not a token", [])).toBe("This isn't a token ID.");
    expect(addProblem(ID, [row("0")])).toBe("This token is already on the list.");
    const full = Array.from({ length: MAX_ADDED_TOKENS }, (_, i) => row("0", { tokenId: `T${i}`, source: "added" }));
    expect(addProblem(OTHER, full)).toBe(`You can add up to ${MAX_ADDED_TOKENS} tokens.`);
    expect(addProblem(OTHER, [row("0")])).toBeNull();
  });

  it("says Platform has no such token for the engine's invalid_argument, else to try again", () => {
    expect(addErrorText({ code: "invalid_argument", message: "Platform has no token with this id", data: null })).toBe("Dash Platform has no token with this ID.");
    expect(addErrorText({ code: "invalid_argument", message: "at most 50 tokens may be added", data: null })).toBe(`You can add up to ${MAX_ADDED_TOKENS} tokens.`);
    expect(addErrorText({ code: "platform.unavailable", message: "x", data: null })).toMatch(/Try again/);
  });
});
