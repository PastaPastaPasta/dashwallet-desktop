import { describe, expect, it } from "vitest";
import { quoteLive, swapQuoteRefused } from "./expiry";

const NOW = 1_700_000_000_000;

describe("swap quote expiry", () => {
  it("keeps Confirm on Review only while the quote is live", () => {
    expect(quoteLive(NOW / 1000 + 60, NOW)).toBe(true);
    expect(quoteLive(NOW / 1000, NOW)).toBe(false);
    expect(quoteLive(NOW / 1000 - 1, NOW)).toBe(false);
    expect(quoteLive(null, NOW)).toBe(false);
    expect(quoteLive(undefined, NOW)).toBe(false);
  });

  it("ConfirmSheet refuses a DEX sell with a missing or past expiry", () => {
    expect(swapQuoteRefused({ dexSwap: true, dexExpiresAt: null }, NOW)).toBe(true);
    expect(swapQuoteRefused({ dexSwap: true }, NOW)).toBe(true);
    expect(swapQuoteRefused({ dexSwap: true, dexExpiresAt: NOW / 1000 - 5 }, NOW)).toBe(true);
    expect(swapQuoteRefused({ dexSwap: true, dexExpiresAt: NOW / 1000 + 600 }, NOW)).toBe(false);
    expect(swapQuoteRefused({}, NOW)).toBe(false);
    expect(swapQuoteRefused({ dexSwap: false, dexExpiresAt: null }, NOW)).toBe(false);
  });
});
