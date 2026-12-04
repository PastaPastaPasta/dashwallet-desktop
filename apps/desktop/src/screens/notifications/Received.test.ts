import { describe, expect, it } from "vitest";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { display } from "../../format/display";
import type { ReceivedPayment } from "../../payments/received";
import { receivedToast } from "./Received";

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const shown = display({ unit: "dash", decimalDigits: 2 }, TESTNET);
const paid = (walletId: string, duffs: number, n = 0): ReceivedPayment => ({ id: `${"ab".repeat(32)}:${n}`, walletId, txid: "ab".repeat(32), duffs, address: null, at: 0, read: false });
const NAMES = new Map([
  ["a", "alice.dash"],
  ["b", "Savings"],
]);

describe("the Received toast", () => {
  it("says only the amount for the wallet on screen", () => {
    expect(receivedToast([paid("a", 150_000_000), paid("a", 50_000_000, 1)], "a", NAMES, shown)).toEqual({ text: "Received 2.00 tDASH", discreet: "Received a payment" });
  });

  it("names another wallet that received, so a send between your own wallets doesn't read as money back", () => {
    expect(receivedToast([paid("b", 100_000_000)], "a", NAMES, shown)).toEqual({ text: "Received 1.00 tDASH in Savings", discreet: "Received a payment in Savings" });
  });

  it("says only the amount for a wallet it has no name for", () => {
    expect(receivedToast([paid("c", 100_000_000)], "a", NAMES, shown).text).toBe("Received 1.00 tDASH");
  });
});
