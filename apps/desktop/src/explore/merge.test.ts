import { describe, expect, it } from "vitest";
import type { MerchantSummary } from "../api/generated/types";
import type { UnifiedMerchant } from "../screens/giftCards/model";
import { mergeStoreRows, rowDiscount, type MergeQuery } from "./merge";

const dir = (name: string, extra: Partial<MerchantSummary> = {}): MerchantSummary => ({
  merchantId: name.toLowerCase(),
  rowId: 1,
  name,
  kind: "online",
  payment: "giftCard",
  discountBps: 0,
  locations: 0,
  nearest: null,
  hasLogo: false,
  ...extra,
});

const gift = (key: string, name: string, bestDiscountBps = 0): UnifiedMerchant => ({
  key,
  name,
  currency: "USD",
  bestDiscountBps,
  minCents: null,
  maxCents: null,
  hasFixed: false,
  hasRange: true,
  ctx: null,
  ctxOffers: [],
  piggy: null,
  bitrefill: null,
  cardsrelayOffers: [],
});

const q = (over: Partial<MergeQuery> = {}): MergeQuery => ({ text: "", scope: "online", payment: "any", sort: "name", located: false, territory: null, ...over });
const names = (rows: { name: string }[]) => rows.map((r) => r.name);

describe("mergeStoreRows", () => {
  it("gives a directory merchant its provider offer, matched across a country suffix", () => {
    const { rows, count } = mergeStoreRows([dir("Hudson Market")], true, [gift("hudson market", "Hudson Market USA", 500)], q());
    expect(rows).toHaveLength(1);
    expect(rows[0].gift?.bestDiscountBps).toBe(500);
    expect(rowDiscount(rows[0])).toBe(500);
    expect(count).toBe(0);
  });

  it("never gives a provider's card to a merchant the directory lists as paid in Dash: the same name twice instead", () => {
    const { rows, count } = mergeStoreRows([dir("Corner Roast", { payment: "dash" })], true, [gift("corner roast", "Corner Roast", 650)], q());
    expect(rows.map((r) => r.key)).toEqual(["d:corner roast", "g:corner roast"]);
    expect(rows[0].gift).toBeNull();
    expect(count).toBe(1);
  });

  it("matches a name that is the whole-word start of exactly one provider's name, and nothing looser", () => {
    const one = mergeStoreRows([dir("Starlight")], true, [gift("starlight cinemas", "Starlight Cinemas")], q());
    expect(one.rows.map((r) => r.key)).toEqual(["d:starlight"]);
    expect(one.rows[0].gift?.name).toBe("Starlight Cinemas");
    // Two candidates: no guess.
    const two = mergeStoreRows([dir("Starlight")], true, [gift("starlight cinemas", "Starlight Cinemas"), gift("starlight bowling", "Starlight Bowling")], q());
    expect(two.rows.find((r) => r.directory)?.gift).toBeNull();
    // Part of a word does not match.
    expect(mergeStoreRows([dir("Star")], true, [gift("starbucks", "Starbucks")], q()).rows.find((r) => r.directory)?.gift).toBeNull();
    // Nor a longer directory name: "Target Optical" is not Target.
    expect(mergeStoreRows([dir("Target Optical")], true, [gift("target", "Target")], q()).rows.find((r) => r.directory)?.gift).toBeNull();
  });

  it("sorted by saving, a directory row shows the directory's figure, the one it is sorted by", () => {
    const { rows } = mergeStoreRows([dir("Hudson Market", { discountBps: 300 })], true, [gift("hudson market", "Hudson Market", 900)], q({ sort: "discount" }));
    expect(rowDiscount(rows[0], "discount")).toBe(300);
    expect(rowDiscount(rows[0], "name")).toBe(900);
  });

  it("places provider-only merchants in name order, and holds the later ones until the last page", () => {
    const catalog = [gift("acme", "Acme"), gift("zebra", "Zebra")];
    const partial = mergeStoreRows([dir("Bean"), dir("Moon")], false, catalog, q());
    expect(names(partial.rows)).toEqual(["Acme", "Bean", "Moon"]);
    // Without the directory's gift card names only what is shown counts: Zebra may yet be a
    // directory merchant on a later page.
    expect(partial.count).toBe(1);
    expect(names(mergeStoreRows([dir("Bean"), dir("Moon")], true, catalog, q()).rows)).toEqual(["Acme", "Bean", "Moon", "Zebra"]);
  });

  it("counts exactly from the first page once the directory's gift card names are known", () => {
    const catalog = [gift("acme", "Acme"), gift("zebra", "Zebra"), gift("yak", "Yak")];
    // Zebra is a directory merchant on a page not loaded yet: it is not a row of its own.
    const first = mergeStoreRows([dir("Bean"), dir("Moon")], false, catalog, q(), ["Zebra"]);
    expect(first.count).toBe(2);
    const last = mergeStoreRows([dir("Bean"), dir("Moon"), dir("Zebra")], true, catalog, q(), ["Zebra"]);
    expect(names(last.rows)).toEqual(["Acme", "Bean", "Moon", "Yak", "Zebra"]);
    expect(last.count).toBe(2);
  });

  it("shows provider-only merchants as online: not Nearby, not with Pay with Dash or a region", () => {
    const catalog = [gift("acme", "Acme")];
    for (const over of [{ scope: "nearby" as const }, { payment: "dash" as const }, { territory: "New York" }])
      expect(mergeStoreRows([], true, catalog, q(over)).rows).toEqual([]);
    expect(names(mergeStoreRows([], true, catalog, q({ scope: "all" })).rows)).toEqual(["Acme"]);
  });

  it("puts them after every place with a distance when sorted by distance", () => {
    const near = dir("Zed Cafe", { kind: "physical", nearest: { id: 1, address: [], city: null, territory: null, coord: { lat: 0, lon: 0 }, distanceKm: 1, phone: null } });
    const { rows } = mergeStoreRows([near, dir("Moon")], true, [gift("acme", "Acme")], q({ scope: "all", sort: "distance", located: true }));
    expect(names(rows)).toEqual(["Zed Cafe", "Acme", "Moon"]);
  });

  it("searches provider-only merchants by name, and keeps a second card under the same name", () => {
    const catalog = [gift("acme", "Acme"), gift("acme#bitrefill:x", "Acme"), gift("other", "Other")];
    expect(names(mergeStoreRows([], true, catalog, q({ text: "ac" })).rows)).toEqual(["Acme", "Acme"]);
    // Matched to the directory, the first offer rides on its row; the second stays its own.
    const { rows } = mergeStoreRows([dir("Acme")], true, catalog, q({ text: "ac" }));
    expect(rows.map((r) => r.key)).toEqual(["d:acme", "g:acme#bitrefill:x"]);
  });

  it("puts a place without coordinates first when sorted by distance, as the directory does", () => {
    const placeless = dir("Zed", { kind: "physical", nearest: { id: 1, address: [], city: null, territory: null, coord: { lat: 0, lon: 0 }, distanceKm: null, phone: null } });
    expect(names(mergeStoreRows([placeless, dir("Moon")], true, [gift("acme", "Acme")], q({ scope: "all", sort: "distance", located: true })).rows)).toEqual(["Zed", "Acme", "Moon"]);
  });

  it("sorts an online-and-in-store merchant without coordinates with the online ones", () => {
    const both = dir("Bo", { kind: "both", nearest: { id: 1, address: [], city: null, territory: null, coord: { lat: 0, lon: 0 }, distanceKm: null, phone: null } });
    const near = dir("Zed Cafe", { kind: "physical", nearest: { id: 2, address: [], city: null, territory: null, coord: { lat: 0, lon: 0 }, distanceKm: 1, phone: null } });
    expect(names(mergeStoreRows([near, both], true, [gift("acme", "Acme")], q({ scope: "all", sort: "distance", located: true })).rows)).toEqual(["Zed Cafe", "Acme", "Bo"]);
  });
});
