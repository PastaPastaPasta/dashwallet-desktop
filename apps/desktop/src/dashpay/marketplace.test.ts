// After a trade: a write patches its row into every wallet's name lists without reading every page
// again, even with a page read in flight; the name's history and the identity's balance read again;
// a refusal reads the lists again.

import { InfiniteQueryObserver, QueryClient, QueryObserver, type InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { MarketplaceName } from "../api/generated/MarketplaceName";
import { keys } from "../api/queries";
import { marketplaceKeys, settleTrade } from "./marketplace";

const W = "wallet-a";
const W2 = "wallet-b";
const ME = "owner-me";
const BOB = "owner-bob";

const name = (label: string, price: string | null, ownerId = BOB): MarketplaceName => ({
  documentId: `Doc-${label}`,
  label,
  normalizedLabel: label,
  ownerId,
  price,
  createdAtMs: 0,
  updatedAtMs: 0,
  transferredAtMs: null,
});

const PAGES = [
  [name("000", null), name("bob-shop", "500")],
  [name("coffee", "2000"), name("moon", "250")],
  [name("pizza", "3000", ME), name("vault", null, ME)],
];

/** A client with the For sale list read three pages deep (or `pagesRead`) and a search for "co",
 * both on screen, a second wallet's For sale list, and the shown name's history and the identity
 * list on screen. Counts the reads of each; `hold(page)` keeps the next read of that page waiting. */
async function world(pagesRead = PAGES.length) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const reads = { list: 0, firstPage: 0, search: 0, other: 0, history: 0, identities: 0 };
  const held = new Map<number, Promise<void>>();
  const list = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(client, {
    queryKey: marketplaceKeys.search(W, ""),
    queryFn: async ({ pageParam }) => {
      reads.list++;
      if (pageParam === 0) reads.firstPage++;
      await held.get(pageParam);
      return PAGES[pageParam];
    },
    initialPageParam: 0,
    getNextPageParam: (_last, all) => (all.length < PAGES.length ? all.length : undefined),
  });
  const search = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(client, {
    queryKey: marketplaceKeys.search(W, "co"),
    queryFn: () => (reads.search++, [name("coffee", "2000")]),
    initialPageParam: 0,
    getNextPageParam: () => undefined,
  });
  const other = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(client, {
    queryKey: marketplaceKeys.search(W2, ""),
    queryFn: () => (reads.other++, PAGES[1]),
    initialPageParam: 0,
    getNextPageParam: () => undefined,
  });
  const history = new QueryObserver(client, { queryKey: marketplaceKeys.history(W, "coffee"), queryFn: () => (reads.history++, []) });
  const identities = new QueryObserver(client, { queryKey: keys.identities(W), queryFn: () => (reads.identities++, []) });
  const off = [list, search, other, history, identities].map((o) => o.subscribe(() => {}));
  await until(() => list.getCurrentResult().isSuccess);
  for (let page = 1; page < pagesRead; page++) await list.fetchNextPage();
  await until(() => reads.list === pagesRead && reads.search === 1 && reads.other === 1 && reads.history === 1 && reads.identities === 1);
  const before = { ...reads };
  const rows = (prefix: string, wallet = W) => client.getQueryData<InfiniteData<MarketplaceName[]>>(marketplaceKeys.search(wallet, prefix))!.pages.flat();
  const hold = (page: number) => {
    let release = () => {};
    held.set(page, new Promise<void>((r) => (release = r)));
    return () => {
      held.delete(page);
      release();
    };
  };
  return { client, list, reads, before, rows, hold, close: () => off.forEach((f) => f()) };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(cond()).toBe(true);
}
const settle = () => new Promise((r) => setTimeout(r, 10));

describe("settleTrade", () => {
  it.each([
    ["buy", name("coffee", null, ME)],
    ["list", name("vault", "900", ME)],
    ["change the price", name("pizza", "4000", ME)],
    ["delist", name("pizza", null, ME)],
    ["transfer", name("pizza", null, BOB)],
  ])("after a %s, patches the row in every list and reads no page again", async (_kind, written) => {
    const w = await world();
    await settleTrade(w.client, W, written);
    await settle();
    expect(w.reads.list).toBe(w.before.list);
    expect(w.reads.search).toBe(w.before.search);
    expect(w.reads.other).toBe(w.before.other);
    expect(w.rows("").find((n) => n.documentId === written.documentId)).toEqual(written);
    expect(w.rows("").length).toBe(6);
    if (written.label === "coffee") expect(w.rows("co")).toEqual([written]);
    // The lists are stale, so a later visit reads them again; the identity's balance reads now.
    expect(w.client.getQueryState(marketplaceKeys.search(W, ""))!.isInvalidated).toBe(true);
    expect(w.client.getQueryState(marketplaceKeys.search(W2, ""))!.isInvalidated).toBe(true);
    await until(() => w.reads.identities > w.before.identities);
    w.close();
  });

  it("reads the traded name's history again", async () => {
    const w = await world();
    await settleTrade(w.client, W, name("coffee", null, ME));
    await until(() => w.reads.history > w.before.history);
    w.close();
  });

  it("after a refusal, reads the lists again to show what Platform holds", async () => {
    const w = await world();
    await settleTrade(w.client, W, null);
    await until(() => w.reads.list >= w.before.list + 3 && w.reads.search > w.before.search);
    w.close();
  });

  it("keeps the patch when a page read was in flight during the trade", async () => {
    const w = await world(2);
    const release = w.hold(2);
    void w.list.fetchNextPage();
    await until(() => w.reads.list === 3);
    const bought = name("coffee", null, ME);
    await settleTrade(w.client, W, bought);
    // The read that started before the trade lands now; it must not bring back the old row.
    release();
    await settle();
    expect(w.rows("").find((n) => n.documentId === bought.documentId)).toEqual(bought);
    expect(w.client.getQueryState(marketplaceKeys.search(W, ""))!.isInvalidated).toBe(true);
    // The page reads on from the patched pages.
    await w.list.fetchNextPage();
    expect(w.rows("").map((n) => n.label)).toEqual(PAGES.flat().map((n) => n.label));
    expect(w.rows("").find((n) => n.documentId === bought.documentId)).toEqual(bought);
    w.close();
  });

  it("reads a list again whose first read was in flight during the trade, so it does not stay loading", async () => {
    const w = await world();
    let reads = 0;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const fresh = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(w.client, {
      queryKey: marketplaceKeys.search(W, "pi"),
      queryFn: async () => {
        if (++reads === 1) await held;
        return [name("pizza", "4000", ME)];
      },
      initialPageParam: 0,
      getNextPageParam: () => undefined,
    });
    const off = fresh.subscribe(() => {});
    await until(() => reads === 1);
    await settleTrade(w.client, W, name("pizza", "4000", ME));
    release();
    await until(() => fresh.getCurrentResult().isSuccess);
    expect(reads).toBe(2);
    expect(w.rows("pi")).toEqual([name("pizza", "4000", ME)]);
    expect(w.reads.list).toBe(w.before.list);
    off();
    w.close();
  });

  it("reads every page again when a full re-read was in flight during the trade", async () => {
    const w = await world();
    const release = w.hold(0);
    void w.list.refetch();
    await until(() => w.reads.list === w.before.list + 1);
    await settleTrade(w.client, W, name("coffee", null, ME));
    release();
    // The cancelled read was dropped; the list starts its re-read over rather than keep its old pages.
    await until(() => w.reads.firstPage === w.before.firstPage + 2 && !w.list.getCurrentResult().isFetching);
    expect(w.list.getCurrentResult().isSuccess).toBe(true);
    expect(w.rows("").length).toBe(6);
    w.close();
  });

  it("patches another wallet's list of the same name, so its owner and price are current there too", async () => {
    const w = await world();
    const transferred = name("coffee", null, ME);
    await settleTrade(w.client, W, transferred);
    expect(w.rows("", W2).find((n) => n.documentId === transferred.documentId)).toEqual(transferred);
    expect(w.reads.other).toBe(w.before.other);
    w.close();
  });
});
