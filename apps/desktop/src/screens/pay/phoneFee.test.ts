import { describe, expect, it } from "vitest";
import type { NetworkInfo } from "../../api/generated/types";
import { amountSize } from "../../components/AmountInput";
import { display } from "../../format/display";
import { phoneFee } from "./form";

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const phone = display({ unit: "dash", decimalDigits: 2 }, TESTNET, true);

describe("a fee as a phone says it", () => {
  it("in money when there is a price", () => {
    expect(phoneFee(226, phone, () => "< $0.01")).toBe("< $0.01");
  });

  it("dust with no price: under 0.0001, never eight decimals", () => {
    expect(phoneFee(226, phone, null)).toBe("under 0.0001 tDASH");
    expect(phoneFee(226, phone, () => null)).toBe("under 0.0001 tDASH");
  });

  it("shortened with no price, and says so when digits went", () => {
    expect(phoneFee(45_678, phone, null)).toBe("about 0.0004 tDASH");
    expect(phoneFee(110_000, phone, null)).toBe("0.0011 tDASH");
  });
});

describe("a phone's amount size", () => {
  it("steps down as the amount grows, so ten characters still fit beside Max", () => {
    expect(amountSize(4)).toBe("l");
    expect(amountSize(7)).toBe("m");
    expect(amountSize(10)).toBe("s");
  });
});
