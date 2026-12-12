// A phone's figures on a review: never less than what leaves. Short only where that keeps every digit,
// or for an estimate whose exact figure is one tap away; a limit always exact.

import { describe, expect, it } from "vitest";
import { phoneFigure } from "./ReviewSummary";
import type { PhoneAmount } from "./phoneAmount";

const short: PhoneAmount = (d) => {
  const text = (Math.floor(d / 10_000) / 10_000).toFixed(4);
  return { text: `${text} tDASH`, exact: Math.floor(d / 10_000) * 10_000 === d };
};
const exact = (d: number) => `${(d / 1e8).toFixed(8)} tDASH`;
const approx = (amount: string) => `≈ ${amount}`;

describe("phoneFigure", () => {
  it("says a figure short when that drops nothing, with ≈ before an estimate", () => {
    expect(phoneFigure(50_000_000, "exact", short, exact, approx)).toBe("0.5000 tDASH");
    expect(phoneFigure(50_000_000, "about", short, exact, approx)).toBe("≈ 0.5000 tDASH");
  });

  it("says an exact figure exactly where the short one would say less", () => {
    expect(phoneFigure(50_012_345, "exact", short, exact, approx)).toBe("0.50012345 tDASH");
    expect(phoneFigure(50_012_345, "exact", short, exact, approx, true)).toBe("0.50012345 tDASH");
  });

  it("shortens an estimate only where its exact parts are a tap away, and always says it is one", () => {
    expect(phoneFigure(275_191, "about", short, exact, approx, true)).toBe("≈ 0.0027 tDASH");
    expect(phoneFigure(275_191, "about", short, exact, approx)).toBe("≈ 0.00275191 tDASH");
  });

  it("says a limit exactly", () => {
    expect(phoneFigure(400_000, "atMost", short, exact, approx, true)).toBe("0.00400000 tDASH");
  });
});
