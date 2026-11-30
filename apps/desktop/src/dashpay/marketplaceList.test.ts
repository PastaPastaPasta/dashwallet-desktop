// The Marketplace list model: names with a price lead, cheapest first; names without one show only in
// a search or the "All names" view; the reads go on by themselves up to a step; each empty state.

import { describe, expect, it } from "vitest";
import type { MarketplaceName } from "../api/generated/MarketplaceName";
import { budgetOf, byPrice, CHECK_STEP, checkMore, checkState, marketplaceList, readsOn } from "./marketplaceList";

const DASH = 100_000_000_000n;

const name = (label: string, price: bigint | null): MarketplaceName => ({
  documentId: `Doc-${label}`,
  label,
  normalizedLabel: label.toLowerCase(),
  ownerId: "owner",
  price: price === null ? null : price.toString(),
  createdAtMs: 0,
  updatedAtMs: 0,
  transferredAtMs: null,
});

const labels = (names: MarketplaceName[]) => names.map((n) => n.label);

// Two reads in label order, as the facade returns them: junk first, a few names with a price.
const pages = [
  [name("000", null), name("0000", null), name("alice", null), name("Alice-Art", DASH), name("bob-shop", DASH / 2n)],
  [name("coffee", 2n * DASH), name("dash-fan", null), name("moon", DASH / 2n), name("satoshi", 25n * DASH)],
];

describe("marketplace list", () => {
  it("leads with names for sale, cheapest first, the same price in label order", () => {
    const list = marketplaceList(pages, "", "forSale");
    expect(labels(list.forSale)).toEqual(["bob-shop", "moon", "Alice-Art", "coffee", "satoshi"]);
    expect(list.notForSale).toEqual([]);
    expect(list.empty).toBeNull();
    expect(list.checked).toBe(9);
    expect(list.reached).toBe("satoshi");
  });

  it("compares prices as whole numbers, not as text", () => {
    const sorted = [name("ten", 10n * DASH), name("nine", 9n * DASH), name("big", 10n ** 20n)].sort(byPrice);
    expect(labels(sorted)).toEqual(["nine", "ten", "big"]);
  });

  it("shows names without a price in the All names view and in a search, after those for sale", () => {
    const all = marketplaceList(pages, "", "all");
    expect(labels(all.forSale)).toEqual(["bob-shop", "moon", "Alice-Art", "coffee", "satoshi"]);
    expect(labels(all.notForSale)).toEqual(["000", "0000", "alice", "dash-fan"]);

    // A search lists every match whichever view was chosen; the reads are already the prefix's.
    const search = marketplaceList([[name("alice", null), name("Alice-Art", DASH)]], "al", "forSale");
    expect(labels(search.forSale)).toEqual(["Alice-Art"]);
    expect(labels(search.notForSale)).toEqual(["alice"]);
    expect(search.empty).toBeNull();
  });

  it("lists a name once when two reads overlap, and counts every row read", () => {
    const list = marketplaceList([[name("moon", DASH)], [name("moon", DASH), name("vault", 2n * DASH)]], "", "forSale");
    expect(labels(list.forSale)).toEqual(["moon", "vault"]);
    // A read that brought nothing new still counts toward the step, so the reads stop.
    expect(list.checked).toBe(3);
  });

  it("says why there is nothing to list", () => {
    const unpriced = [[name("000", null), name("alice", null)]];
    expect(marketplaceList(unpriced, "", "forSale").empty).toBe("noneForSale");
    expect(marketplaceList(unpriced, "", "all").empty).toBeNull();
    expect(marketplaceList(unpriced, "zz", "forSale").empty).toBeNull();
    expect(marketplaceList([[]], "zz", "forSale").empty).toBe("noMatch");
    expect(marketplaceList([], "  ", "forSale").empty).toBe("noNames");
    expect(marketplaceList([[]], "", "all").empty).toBe("noNames");
  });

  it("reads on by itself up to the step, then waits to be asked", () => {
    expect(readsOn(100, CHECK_STEP, true, false)).toBe(true);
    expect(readsOn(100, CHECK_STEP, true, true)).toBe(false);
    expect(readsOn(100, CHECK_STEP, false, false)).toBe(false);
    expect(readsOn(CHECK_STEP, CHECK_STEP, true, false)).toBe(false);
    expect(readsOn(CHECK_STEP, 2 * CHECK_STEP, true, false)).toBe(true);

    expect(checkState(100, CHECK_STEP, true)).toBe("checking");
    expect(checkState(CHECK_STEP, CHECK_STEP, true)).toBe("paused");
    expect(checkState(CHECK_STEP, CHECK_STEP, false)).toBe("done");
    expect(checkState(3, CHECK_STEP, false)).toBe("done");
  });

  it("Check more names reads on at once, even past a step kept from an earlier visit", () => {
    // The page comes back with 2,000 names still read from before; its target starts at the first step.
    const fresh = { query: "", names: CHECK_STEP };
    expect(checkState(2 * CHECK_STEP, budgetOf(fresh, ""), true)).toBe("paused");
    const asked = checkMore(fresh, "", 2 * CHECK_STEP);
    expect(budgetOf(asked, "")).toBe(3 * CHECK_STEP);
    expect(readsOn(2 * CHECK_STEP, budgetOf(asked, ""), true, false)).toBe(true);
    // From a pause at the step, one more step; a new search starts from the first step.
    expect(budgetOf(checkMore(fresh, "", CHECK_STEP), "")).toBe(2 * CHECK_STEP);
    expect(budgetOf(asked, "al")).toBe(CHECK_STEP);
    expect(budgetOf(checkMore(asked, "al", 300), "al")).toBe(2 * CHECK_STEP);
  });
});
