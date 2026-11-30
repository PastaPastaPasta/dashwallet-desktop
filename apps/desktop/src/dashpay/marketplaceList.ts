// What the Marketplace lists from the names read so far. Dash Platform cannot query DPNS names by
// price (the domain document indexes only its label and its identity), so the page reads names in
// label order and picks out the ones with a price: those lead, cheapest first. Names without a price
// show only in a search or in the "All names" view.

import type { MarketplaceName } from "../api/generated/MarketplaceName";

/** Names per read: the facade's maximum. */
export const PAGE_SIZE = 100;
/** Names the page reads on its own before it asks to read further. */
export const CHECK_STEP = 1000;

export type MarketplaceView = "forSale" | "all";

/** Why there is nothing to list: nothing has a price, nothing matches the search, no names at all. */
export type ListEmpty = "noneForSale" | "noMatch" | "noNames" | null;

/** How far the reads are: reading on, stopped at the step with more to read, or every name read. */
export type CheckState = "checking" | "paused" | "done";

export interface MarketplaceList {
  forSale: MarketplaceName[];
  notForSale: MarketplaceName[];
  /** Names read so far, with or without a price: every row of every read, so the reads always end. */
  checked: number;
  /** The last label read: how far through the alphabet the reads reached. */
  reached: string | null;
  empty: ListEmpty;
}

const priceOf = (n: MarketplaceName) => BigInt(n.price ?? "0");

/** Cheapest first; the same price in label order. */
export function byPrice(a: MarketplaceName, b: MarketplaceName): number {
  const pa = priceOf(a);
  const pb = priceOf(b);
  if (pa !== pb) return pa < pb ? -1 : 1;
  return a.normalizedLabel < b.normalizedLabel ? -1 : a.normalizedLabel > b.normalizedLabel ? 1 : 0;
}

export const isSearch = (query: string) => query.trim() !== "";

/** The names in `pages` (label order, as read) for the search `query` in `view`. A search lists
 * every match; without one, the "For sale" view lists only names with a price. */
export function marketplaceList(pages: readonly (readonly MarketplaceName[])[], query: string, view: MarketplaceView): MarketplaceList {
  const seen = new Set<string>();
  const names = pages.flat().filter((n) => !seen.has(n.documentId) && seen.add(n.documentId));
  const searching = isSearch(query);
  const withUnpriced = searching || view === "all";
  const forSale = names.filter((n) => n.price !== null).sort(byPrice);
  const notForSale = withUnpriced ? names.filter((n) => n.price === null) : [];
  const empty: ListEmpty = names.length === 0 ? (searching ? "noMatch" : "noNames") : forSale.length + notForSale.length === 0 ? "noneForSale" : null;
  const checked = pages.reduce((n, page) => n + page.length, 0);
  return { forSale, notForSale, checked, reached: names.at(-1)?.label ?? null, empty };
}

/** Whether the page reads the next names by itself: more to read, nothing being read, and fewer
 * read than `budget`. Past the budget the user asks for more. */
export function readsOn(checked: number, budget: number, hasMore: boolean, fetching: boolean): boolean {
  return hasMore && !fetching && checked < budget;
}

export function checkState(checked: number, budget: number, hasMore: boolean): CheckState {
  if (!hasMore) return "done";
  return checked < budget ? "checking" : "paused";
}
