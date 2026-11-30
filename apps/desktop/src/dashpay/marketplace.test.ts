// After a trade: a write patches its row into the name lists without reading every page again;
// the name's history and the identity's balance read again; a refusal reads the lists again.

import { InfiniteQueryObserver, QueryClient, QueryObserver, type InfiniteData } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { MarketplaceName } from "../api/generated/MarketplaceName";
import { keys } from "../api/queries";
import { marketplaceKeys, settleTrade } from "./marketplace";

const W = "wallet-a";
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

/** A client with the For sale list read three pages deep and a search for "co", both on screen,
 * and the shown name's history and the identity list on screen. Counts the reads of each. */
async function world() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const reads = { list: 0, search: 0, history: 0, identities: 0 };
  const list = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(client, {
    queryKey: marketplaceKeys.search(W, ""),
    queryFn: ({ pageParam }) => (reads.list++, PAGES[pageParam]),
    initialPageParam: 0,
    getNextPageParam: (_last, all) => (all.length < PAGES.length ? all.length : undefined),
  });
  const search = new InfiniteQueryObserver<MarketplaceName[], Error, InfiniteData<MarketplaceName[]>, readonly unknown[], number>(client, {
    queryKey: marketplaceKeys.search(W, "co"),
    queryFn: () => (reads.search++, [name("coffee", "2000")]),
    initialPageParam: 0,
    getNextPageParam: () => undefined,
  });
  const history = new QueryObserver(client, { queryKey: marketplaceKeys.history(W, "coffee"), queryFn: () => (reads.history++, []) });
  const identities = new QueryObserver(client, { queryKey: keys.identities(W), queryFn: () => (reads.identities++, []) });
  const off = [list, search, history, identities].map((o) => o.subscribe(() => {}));
  await until(() => list.getCurrentResult().isSuccess);
  await list.fetchNextPage();
  await list.fetchNextPage();
  await until(() => reads.list === 3 && reads.search === 1 && reads.history === 1 && reads.identities === 1);
  const before = { ...reads };
  const rows = (prefix: string) => client.getQueryData<InfiniteData<MarketplaceName[]>>(marketplaceKeys.search(W, prefix))!.pages.flat();
  return { client, reads, before, rows, close: () => off.forEach((f) => f()) };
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
    settleTrade(w.client, W, written);
    await settle();
    expect(w.reads.list).toBe(w.before.list);
    expect(w.reads.search).toBe(w.before.search);
    expect(w.rows("").find((n) => n.documentId === written.documentId)).toEqual(written);
    expect(w.rows("").length).toBe(6);
    if (written.label === "coffee") expect(w.rows("co")).toEqual([written]);
    // The lists are stale, so a later visit reads them again; the identity's balance reads now.
    expect(w.client.getQueryState(marketplaceKeys.search(W, ""))!.isInvalidated).toBe(true);
    await until(() => w.reads.identities > w.before.identities);
    w.close();
  });

  it("reads the traded name's history again", async () => {
    const w = await world();
    settleTrade(w.client, W, name("coffee", null, ME));
    await until(() => w.reads.history > w.before.history);
    w.close();
  });

  it("after a refusal, reads the lists again to show what Platform holds", async () => {
    const w = await world();
    settleTrade(w.client, W, null);
    await until(() => w.reads.list >= w.before.list + 3 && w.reads.search > w.before.search);
    w.close();
  });
});
