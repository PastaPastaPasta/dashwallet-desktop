import { describe, expect, it } from "vitest";
import { birthHeightFor } from "../onboarding/birthHeight";
import { dateForHeight, heightForDate } from "./repair";

const DAY = 24 * 3600;
// Mainnet's 2,400,000 checkpoint, as the tip.
const TIP = { height: 2_400_000, time: 1_767_528_049 };

describe("a rescan date as a block height", () => {
  it("starts at or before the checkpoint onboarding would pick", () => {
    const date = new Date((TIP.time - 365 * DAY) * 1000);
    const height = heightForDate(date, "mainnet", TIP);
    expect(height).toBeLessThanOrEqual(birthHeightFor(date, "mainnet"));
    expect(height).toBe(2_150_000);
  });

  it("never starts after the tip's own clock puts a week before the date", () => {
    // The fixture's testnet: its tip lags its checkpoints' dates by months.
    const tip = { height: 1_214_880, time: 1_791_291_600 };
    const date = new Date((tip.time - 30 * DAY) * 1000);
    expect(heightForDate(date, "testnet", tip)).toBe(tip.height - Math.ceil((37 * DAY) / 150));
  });

  it("falls back to the checkpoint without a tip, and to 0 before the first block", () => {
    const date = new Date((TIP.time - 30 * DAY) * 1000);
    expect(heightForDate(date, "mainnet", { height: null, time: null })).toBe(birthHeightFor(date, "mainnet"));
    expect(heightForDate(new Date(0), "mainnet", TIP)).toBe(0);
  });
});

describe("a block height as a date", () => {
  it("counts back from the tip at 2.5 minutes a block", () => {
    expect(dateForHeight(TIP.height - 576, TIP)?.getTime()).toBe((TIP.time - DAY) * 1000);
  });

  it("has none without a tip, or past it", () => {
    expect(dateForHeight(1, { height: null, time: null })).toBeNull();
    expect(dateForHeight(TIP.height + 1, TIP)).toBeNull();
  });
});
