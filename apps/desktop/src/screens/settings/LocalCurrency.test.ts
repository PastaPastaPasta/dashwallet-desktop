// The phone currency picker's flags.

import { describe, expect, it } from "vitest";
import { currencyFlag } from "./LocalCurrency";

describe("currencyFlag", () => {
  it("draws a country's flag from its currency code, and the euro's EU flag", () => {
    expect(currencyFlag("USD", "ios")).toBe("🇺🇸");
    expect(currencyFlag("GBP", "android")).toBe("🇬🇧");
    expect(currencyFlag("EUR", "macos")).toBe("🇪🇺");
  });

  it("draws none for codes that name no flag, and none on Windows", () => {
    expect(currencyFlag("XAU", "ios")).toBeNull();
    expect(currencyFlag("ANG", "ios")).toBeNull();
    expect(currencyFlag("usd", "ios")).toBeNull();
    expect(currencyFlag("USD", "windows")).toBeNull();
  });
});
