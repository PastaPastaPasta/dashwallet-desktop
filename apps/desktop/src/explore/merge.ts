// One list of places to spend: the directory's merchants (paged by dw-explore) and the gift card
// providers' merchants, one row per merchant. A directory merchant whose name matches a provider's
// merchant carries that offer; a provider's merchant the directory lacks joins as an online one, at
// the place the directory's own order would put it.
//
// Matching is by name only (the providers give no shared id or domain): `merchantMatchKey` folds
// case, accents, punctuation, a country suffix ("… USA", "… Germany") and a few known aliases.

import type { ExploreSort, MerchantScope, MerchantSummary, PaymentFilter } from "../api/generated/types";
import { matchesMerchantSearch, merchantMatchKey, type UnifiedMerchant } from "../screens/giftCards/model";

export interface StoreRow {
  key: string;
  name: string;
  /** The directory's merchant, or `null` for one only a gift card provider lists. */
  directory: MerchantSummary | null;
  /** A provider's live offer for it, when one sells its gift cards. */
  gift: UnifiedMerchant | null;
}

export interface MergeQuery {
  text: string;
  scope: MerchantScope;
  payment: PaymentFilter;
  sort: ExploreSort;
  /** Whether a place is chosen: the directory then sorts by distance. */
  located: boolean;
  territory: string | null;
}

/** A provider row's key without its variant suffix ("name#bitrefill:id"). */
const baseKey = (key: string) => key.split("#")[0];

/** SQLite's NOCASE order: ASCII letters folded, the rest by code point. */
function nocase(a: string, b: string): number {
  const x = a.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const y = b.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Where a row falls in the directory's order (dw-explore's `ORDER BY`), as a comparable tuple. */
function rank(row: StoreRow, q: MergeQuery): [number, number, string] {
  const d = row.directory;
  const name = d?.name ?? row.name;
  if (q.sort === "discount") return [-(d?.discountBps ?? row.gift?.bestDiscountBps ?? 0), 0, name];
  if (q.sort === "distance" && q.located) {
    const far = !d || d.kind === "online" || q.scope === "online" || d.nearest?.distanceKm == null;
    return [far ? 1 : 0, far ? 0 : d!.nearest!.distanceKm!, name];
  }
  return [0, 0, name];
}

function before(a: [number, number, string], b: [number, number, string]): boolean {
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return nocase(a[2], b[2]) < 0;
}

/** The provider merchants a query shows that the directory does not: none for Nearby, for "Pay
 * with Dash" or within a region, since they have no place. */
export function giftOnly(catalog: readonly UnifiedMerchant[], matched: ReadonlySet<string>, q: MergeQuery): UnifiedMerchant[] {
  if (q.scope === "nearby" || q.payment === "dash" || q.territory) return [];
  const text = q.text.trim();
  const seen = new Set<string>();
  return catalog.filter((m) => {
    const k = baseKey(m.key);
    if (matched.has(k) || seen.has(k)) return false;
    seen.add(k);
    return !text || matchesMerchantSearch(m.name, text);
  });
}

/** The directory's loaded rows with their offers, and the provider-only merchants placed among
 * them; those that sort after the last loaded row wait until the directory has no more pages.
 * `extra` counts every provider-only merchant the query shows, for the total. */
export function mergeStoreRows(directory: readonly MerchantSummary[], complete: boolean, catalog: readonly UnifiedMerchant[], q: MergeQuery): { rows: StoreRow[]; extra: number } {
  const byKey = new Map<string, UnifiedMerchant>();
  for (const m of catalog) if (!byKey.has(baseKey(m.key))) byKey.set(baseKey(m.key), m);
  const matched = new Set<string>();
  const dirRows: StoreRow[] = directory.map((d) => {
    const k = merchantMatchKey(d.name);
    const gift = (k && byKey.get(k)) || null;
    if (gift) matched.add(k);
    return { key: `d:${d.merchantId}`, name: d.name, directory: d, gift };
  });
  const only = giftOnly(catalog, matched, q).map((m): StoreRow => ({ key: `g:${m.key}`, name: m.name, directory: null, gift: m }));
  only.sort((a, b) => (before(rank(a, q), rank(b, q)) ? -1 : before(rank(b, q), rank(a, q)) ? 1 : 0));
  const rows: StoreRow[] = [];
  let j = 0;
  for (const row of dirRows) {
    while (j < only.length && before(rank(only[j], q), rank(row, q))) rows.push(only[j++]);
    rows.push(row);
  }
  if (complete) while (j < only.length) rows.push(only[j++]);
  return { rows, extra: only.length };
}

/** The best saving a row offers: the provider's live one when it has one, else the directory's. */
export const rowDiscount = (r: StoreRow): number => Math.max(r.gift?.bestDiscountBps ?? 0, r.directory?.discountBps ?? 0);
