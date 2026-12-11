import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { CardsRelayMerchant, CardsRelayOrder } from "../../api/generated/types";
import {
  cardsrelayStatusHint,
  combineOrders,
  forgetSignedOutOrders,
  mergeMerchants,
  pickOffersForAmount,
  providerCatalogs,
  resolveAmountOptions,
} from "./model";

const listing = (over: Partial<CardsRelayMerchant>): CardsRelayMerchant => ({
  id: "cr-1-fixed",
  name: "Mock Dual",
  values: [],
  min: null,
  max: null,
  wholeDollarsOnly: false,
  discountBps: 70,
  hasLogo: false,
  delayed: false,
  range: false,
  ...over,
});

const order = (over: Partial<CardsRelayOrder>): CardsRelayOrder => ({
  id: "o-1",
  merchantId: "cr-1-fixed",
  merchantName: "Mock Dual",
  cents: 2500,
  paymentCents: 2483,
  discountBps: 70,
  status: "unpaid",
  reason: null,
  invoice: null,
  txid: null,
  paymentUnknown: false,
  refundAddress: null,
  createdAt: 10,
  expiresAt: 0,
  ...over,
});

describe("CardsRelay in the merchant list", () => {
  it("joins a card's fixed and range listings into one merchant, and joins another provider's merchant", () => {
    const [dual] = mergeMerchants([], [], [], [], [
      listing({ id: "cr-1-fixed" }),
      listing({ id: "cr-1-range", range: true, discountBps: 50 }),
    ]);
    expect(dual.cardsrelayOffers.map((o) => o.id)).toEqual(["cr-1-fixed", "cr-1-range"]);
    expect(dual.hasFixed && dual.hasRange).toBe(true);
    expect(dual.bestDiscountBps).toBe(70);

    const ctx = { id: "ctx-1", name: "Mock Dual", values: [1000], min: null, max: null, wholeDollarsOnly: false, discountBps: 300, hasLogo: false };
    const [joined] = mergeMerchants([ctx], [], [], [], [listing({})]);
    expect(joined.ctxOffers).toHaveLength(1);
    expect(joined.cardsrelayOffers).toHaveLength(1);
    expect(joined.minCents).toBeNull();
  });

  it("offers the best listing that sells the amount, and ranks a premium card last", () => {
    const fixed = listing({ values: [1000, 2500], discountBps: 70 });
    const premium = listing({ id: "cr-2-fixed", values: [2500], discountBps: -150 });
    const offers = pickOffersForAmount(2500, [], null, null, { ctx: false, piggy: false, cardsrelay: true }, null, [premium, fixed]);
    expect(offers).toEqual([
      { provider: "cardsrelay", merchantId: "cr-1-fixed", discountBps: 70, paymentCents: 2483, instantDelivery: true, signedIn: true },
    ]);
    const only = pickOffersForAmount(2500, [], null, null, { ctx: false, piggy: false }, null, [premium]);
    expect(only[0]).toMatchObject({ discountBps: -150, paymentCents: 2538, signedIn: false });
    expect(pickOffersForAmount(5000, [], null, null, { ctx: false, piggy: false }, null, [fixed])).toEqual([]);
    const bitrefill = {
      id: "b-1", name: "Mock Dual", country: "US", currency: "USD", inStock: true, supportsDash: true,
      packages: [], minMinor: 500, maxMinor: 10_000, stepMinor: 100, instructions: null,
    };
    const ranked = pickOffersForAmount(2500, [], null, null, { ctx: false, piggy: false }, bitrefill, [premium]);
    expect(ranked.map((o) => o.provider)).toEqual(["bitrefill", "cardsrelay"]);
  });

  it("reads the amounts of loaded listings only", () => {
    const loaded = [listing({ values: [1000, 2500] }), listing({ id: "cr-1-range", range: true, min: 500, max: 10_000 })];
    expect(resolveAmountOptions(null, null, null, loaded)).toMatchObject({ fixedValues: [1000, 2500], range: { min: 500, max: 10_000 } });
    expect(providerCatalogs(null, null, null, [listing({})])).toEqual([]);
    expect(providerCatalogs(null, null, null, loaded).map((c) => c.provider)).toEqual(["cardsrelay"]);
    const premium = [listing({ values: [2500], discountBps: -150 })];
    const bitrefill = {
      id: "b-1", name: "Mock Dual", country: "US", currency: "USD", inStock: true, supportsDash: true,
      packages: [], minMinor: 500, maxMinor: 10_000, stepMinor: 100, instructions: null,
    };
    expect(providerCatalogs(null, null, bitrefill, premium).map((c) => c.provider)).toEqual(["bitrefill", "cardsrelay"]);
  });
});

describe("CardsRelay orders", () => {
  it("says what CardsRelay still owes", () => {
    expect(cardsrelayStatusHint(order({}))).toBe("awaitingPayment");
    expect(cardsrelayStatusHint(order({ txid: "ab" }))).toBe("paymentSubmitted");
    expect(cardsrelayStatusHint(order({ status: "paid" }))).toBe("processing");
    expect(cardsrelayStatusHint(order({ status: "fulfilled" }))).toBe("complete");
    expect(cardsrelayStatusHint(order({ status: "rejected", reason: "underpaid" }))).toBe("paymentSubmitted");
    expect(cardsrelayStatusHint(order({ status: "rejected", reason: "quoteExpired", txid: "ab" }))).toBe("paymentSubmitted");
    expect(cardsrelayStatusHint(order({ status: "rejected", reason: "refundPending" }))).toBe("refunding");
    expect(cardsrelayStatusHint(order({ status: "rejected", reason: "refunded" }))).toBe("refunded");
    expect(cardsrelayStatusHint(order({ status: "rejected", reason: "quoteExpired" }))).toBe("cancelled");
  });

  it("lists with the other providers' orders, newest first", () => {
    const listed = combineOrders([], [], [], [order({ id: "old", createdAt: 1 }), order({ id: "new", createdAt: 9 })]);
    expect(listed.map((o) => o.key)).toEqual(["cardsrelay:new", "cardsrelay:old"]);
    expect(listed[0]).toMatchObject({ provider: "cardsrelay", cents: 2500, paymentCents: 2483, currency: "USD" });
  });

  it("drops a signed-out wallet's cached cards", () => {
    const client = new QueryClient();
    client.setQueryData(["cardsrelayGiftCards", "w", "detail", "o-1"], { cards: ["code"] });
    expect(forgetSignedOutOrders(client, "w", { piggy: true, ctx: true, cardsrelay: false }, "cardsrelay")).toBe(true);
    expect(client.getQueryData(["cardsrelayGiftCards", "w", "detail", "o-1"])).toBeUndefined();
  });
});
