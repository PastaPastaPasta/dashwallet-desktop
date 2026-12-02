import { describe, expect, it } from "vitest";
import { dashStringToDuffs, normalizeDecimalInput } from "./amount";

describe("dex amount parsing", () => {
  it("accepts leading-decimal and standard DASH inputs", () => {
    expect(dashStringToDuffs(".1")).toBe(10_000_000);
    expect(dashStringToDuffs(" .00000001 ")).toBe(1);
    expect(dashStringToDuffs("0.1")).toBe(10_000_000);
    expect(dashStringToDuffs("1.")).toBe(100_000_000);
    expect(dashStringToDuffs("1.5")).toBe(150_000_000);
  });

  it("rejects zero, negative, malformed, and over-precision DASH inputs", () => {
    for (const bad of ["", ".", "0", "0.0", ".0", "-.1", "-1", ".123456789", "1.2.3", "1e3"]) {
      expect(dashStringToDuffs(bad), bad).toBeNull();
    }
  });

  it("normalizes positive external asset amounts", () => {
    expect(normalizeDecimalInput(".1")).toBe("0.1");
    expect(normalizeDecimalInput(" .005 ")).toBe("0.005");
    expect(normalizeDecimalInput("25.")).toBe("25");
    expect(normalizeDecimalInput("0.01")).toBe("0.01");
    for (const bad of ["", ".", "0", ".0", "0.00", "-0.5", "1e2", "abc"]) {
      expect(normalizeDecimalInput(bad), bad).toBeNull();
    }
  });
});
