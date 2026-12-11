import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { brief, compact, floorWithUnit, format, formatAmount, formatWithUnit, masked, THIN_SP, trimDecimals, type Unit } from "./amount";

// The dash-qt oracle vectors rust/crates/dw-units is tested against.
const vectors = JSON.parse(readFileSync(resolve(__dirname, "../../../../testdata/amount_format.json"), "utf8"));
const unit = (u: string) => u as Unit;

describe("dash-qt golden vectors (testdata/amount_format.json)", () => {
  it("format", () => {
    for (const v of vectors.format) {
      expect(format(unit(v.unit), v.amount, v.plus, v.separators, v.justify), JSON.stringify(v)).toBe(v.out);
    }
    expect(vectors.format.length).toBe(1440);
  });

  it("format_with_unit", () => {
    for (const v of vectors.format_with_unit) {
      expect(formatWithUnit(unit(v.unit), v.amount, v.plus, v.separators, v.network), JSON.stringify(v)).toBe(v.out);
    }
  });

  it("floor_with_unit", () => {
    for (const v of vectors.floor_with_unit) {
      expect(floorWithUnit(unit(v.unit), v.amount, v.plus, v.separators, v.digits, v.network), JSON.stringify(v)).toBe(v.out);
    }
  });

  it("format_amount", () => {
    for (const v of vectors.format_amount) {
      expect(formatAmount(unit(v.unit), v.amount, v.signed, v.truncate, v.network), JSON.stringify(v)).toBe(v.out);
    }
  });
});

describe("UX-SPEC §5.2 styles", () => {
  it("compact keeps every significant duff and at least two decimals", () => {
    expect(compact(20_000_000, false)).toBe("0.20");
    expect(compact(3_039_698_287, false)).toBe("30.39698287");
    expect(compact(-50_000_226, true)).toBe("-0.50000226");
    expect(compact(125_000_000, true)).toBe("+1.25");
    expect(compact(0, true)).toBe("0.00");
    expect(compact(1_234_567_800_000_000, false)).toBe("12 345 678.00");
  });

  it("trims only after the decimal mark", () => {
    expect(trimDecimals("100")).toBe("100");
    expect(trimDecimals("1.10000000")).toBe("1.10");
  });

  it("brief: two decimals from one coin, four below, floored and trimmed", () => {
    expect(brief(3_219_698_287, false)).toBe("32.19");
    expect(brief(3_219_998_287, false)).toBe("32.19");
    expect(brief(125_000_000, true)).toBe("+1.25");
    expect(brief(100_000_000, false)).toBe("1.00");
    expect(brief(25_000_000, false)).toBe("0.25");
    expect(brief(25_000_226, false)).toBe("0.25");
    expect(brief(12_345_678, false)).toBe("0.1234");
    expect(brief(-20_000_000, true)).toBe("-0.20");
    expect(brief(0, false)).toBe("0.00");
    expect(brief(1_234_567_800_000_000, false)).toBe(`12${THIN_SP}345${THIN_SP}678.00`);
  });

  it("brief never shows a non-zero amount as zero", () => {
    expect(brief(226, false)).toBe("0.00000226");
    expect(brief(1, false)).toBe("0.00000001");
    expect(brief(25_026, false)).toBe("0.0002");
    expect(brief(9_999, false)).toBe("0.00009999");
    expect(brief(-226, true)).toBe("-0.00000226");
  });

  it("brief takes a chosen precision, and a unit's own decimals", () => {
    expect(brief(3_219_698_287, false, "DASH", 5)).toBe("32.19698");
    expect(brief(3_219_698_287, false, "DASH", 8)).toBe("32.19698287");
    expect(brief(3_200_000_000, false, "DASH", 8)).toBe("32.00");
    expect(brief(3_219_698_287, false, "duffs")).toBe(`3${THIN_SP}219${THIN_SP}698${THIN_SP}287`);
    expect(brief(3_219_698_287, false, "uDASH")).toBe(`32${THIN_SP}196${THIN_SP}982.87`);
    expect(brief(3_219_698_287, false, "mDASH")).toBe(`32${THIN_SP}196.98`);
  });

  it("masks with the floored width", () => {
    expect(masked()).toBe("#.##");
  });
});
