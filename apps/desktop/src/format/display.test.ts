// The display settings applied to amounts (U-04 D4): QT-139/QT-152's unit everywhere at once,
// QT-020/QT-036's decimal digits on the hero and breakdown.

import { describe, expect, it } from "vitest";
import type { NetworkInfo } from "../api/generated/types";
import { THIN_SP as T } from "./amount";
import { display } from "./display";

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const MAINNET: NetworkInfo = { kind: "mainnet", dirName: "mainnet", unitName: "DASH" };
const AMOUNT = 125_000_000;

describe("display unit", () => {
  it("QT139_QT152_everyAmountIsInTheDisplayUnit", () => {
    const shown = (unit: "dash" | "milliDash" | "microDash" | "duffs") => display({ unit, decimalDigits: 2 }, TESTNET);
    expect([shown("dash").full(AMOUNT), shown("milliDash").full(AMOUNT), shown("microDash").full(AMOUNT), shown("duffs").full(AMOUNT)]).toEqual([
      "1.25000000",
      "1250.00000",
      `1${T}250${T}000.00`,
      `125${T}000${T}000`,
    ]);
    expect(shown("milliDash").compact(-AMOUNT, true)).toBe("-1250.00");
    expect(["dash", "milliDash", "microDash", "duffs"].map((u) => shown(u as "dash").name)).toEqual(["tDASH", "mtDASH", "μtDASH", "tduffs"]);
    expect(display({ unit: "milliDash", decimalDigits: 2 }, MAINNET).withUnit(AMOUNT)).toBe("1250.00000 mDASH");
  });

  it("DEC1058_balancesNeverTruncate", () => {
    // Home's hero, rows and cards use `compact`: the exact amount, trailing zeros trimmed to two decimals.
    const d = display({ unit: "dash", decimalDigits: 2 }, MAINNET);
    expect([999_819, 1_000_000, 100_000_000, 1_234_567_890, 0].map((n) => d.compact(n))).toEqual(["0.00999819", "0.01", "1.00", "12.3456789", "0.00"]);
    expect(d.compact(129_999_999)).toBe("1.29999999");
    expect(display({ unit: "milliDash", decimalDigits: 2 }, MAINNET).compact(999_819)).toBe("9.99819");
    // The digits preference has no setting any more: a saved one does not lengthen the mask.
    expect(display({ unit: "dash", decimalDigits: 4 }, TESTNET).masked()).toBe("#.##");
    expect(display({ unit: "duffs", decimalDigits: 2 }, TESTNET).masked()).toBe("#");
  });

  it("amount fields name the unit they parse", () => {
    expect(display({ unit: "dash", decimalDigits: 2 }, TESTNET)).toMatchObject({ placeholder: "0.00", invalidAmount: "Enter an amount in DASH, for example 0.25." });
    expect(display({ unit: "duffs", decimalDigits: 2 }, TESTNET)).toMatchObject({ placeholder: "0", invalidAmount: "Enter an amount in duffs, for example 25000." });
  });

  it("QT036_decimalPlacesOnlyPad: every setting, every unit, shows every non-zero digit", () => {
    const samples = [999_819, 1, 100_000_000, 1_234_567_890, 0, 129_999_999];
    const units = ["dash", "milliDash", "microDash", "duffs"] as const;
    const decimals = { dash: 8, milliDash: 5, microDash: 2, duffs: 0 };
    for (const unit of units) {
      const exact = display({ unit, decimalDigits: 2 }, MAINNET);
      for (const places of [2, 3, 4, 5, 6, 7, 8]) {
        const d = display({ unit, decimalDigits: places }, MAINNET);
        for (const duffs of samples) {
          const shown = d.compact(duffs);
          const full = d.full(duffs);
          // The same number: padding only, never a digit dropped or rounded.
          expect(Number(shown.replace(/\s/g, "")), `${unit} ${places} ${duffs}`).toBe(Number(full.replace(/\s/g, "")));
          expect(full.startsWith(shown), `${unit} ${places} ${duffs}`).toBe(true);
          const dot = shown.indexOf(".");
          const shownDecimals = dot < 0 ? 0 : shown.length - dot - 1;
          expect(shownDecimals).toBeGreaterThanOrEqual(Math.min(places, decimals[unit]));
          expect(shown.length).toBeGreaterThanOrEqual(exact.compact(duffs).length);
        }
      }
    }
    const eight = display({ unit: "dash", decimalDigits: 8 }, MAINNET);
    expect([100_000_000, 999_819, 1].map((n) => eight.compact(n))).toEqual(["1.00000000", "0.00999819", "0.00000001"]);
    const four = display({ unit: "dash", decimalDigits: 4 }, MAINNET);
    expect([100_000_000, 999_819, 1].map((n) => four.compact(n))).toEqual(["1.0000", "0.00999819", "0.00000001"]);
    expect(display({ unit: "milliDash", decimalDigits: 8 }, MAINNET).compact(100_000_000)).toMatch(/\.00000$/);
  });
});


describe("a phone's shortened amounts (W4)", () => {
  const phone = (decimalDigits = 2) => display({ unit: "dash", decimalDigits }, TESTNET, true);
  const desk = display({ unit: "dash", decimalDigits: 2 }, TESTNET, false);

  it("a window shows every amount exactly, as before", () => {
    expect(desk.brief(3_219_698_287)).toBe("32.19698287");
    expect(desk.exact(25_000_000)).toBe("0.25000000");
    expect(desk.shortens).toBe(false);
  });

  it("a phone shortens balances and keeps payments exact, trimmed", () => {
    expect(phone().brief(3_219_698_287)).toBe("32.19");
    expect(phone().brief(-12_345_678, true)).toBe("-0.1234");
    expect(phone().exact(25_000_000)).toBe("0.25");
    expect(phone().exact(25_000_226)).toBe("0.25000226");
    expect(phone().exact(226)).toBe("0.00000226");
    expect(phone().shortens).toBe(true);
  });

  it("a chosen precision is kept; 8 shows every duff and nothing is shortened", () => {
    expect(phone(5).brief(3_219_698_287)).toBe("32.19698");
    expect(phone(8).brief(3_219_698_287)).toBe("32.19698287");
    expect(phone(8).shortens).toBe(false);
  });
});

describe("a phone's hidden amount", () => {
  it("is dots, whatever the unit; a window keeps dash-qt's #.##", () => {
    expect(display({ unit: "dash", decimalDigits: 2 }, TESTNET, true).masked()).toBe("••••");
    expect(display({ unit: "duffs", decimalDigits: 2 }, TESTNET, true).masked()).toBe("••••");
    expect(display({ unit: "dash", decimalDigits: 2 }, TESTNET, false).masked()).toBe("#.##");
  });
});
