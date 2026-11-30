// Username marketplace: browse, name details and trade history queries.

import { useEffect, useMemo, useRef } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import type { MarketplaceName } from "../api/generated/MarketplaceName";
import { keys, useBackend } from "../api/queries";
import { useDebounced } from "../app/useDebounced";
import { GrantModel } from "../tools/grant";
import { PAGE_SIZE } from "./marketplaceList";
import { MarketplaceTrade } from "./marketplaceTrade";

export const marketplaceKeys = {
  all: ["marketplace"] as const,
  search: (walletId: string, prefix: string) =>
    ["marketplace", "search", walletId, prefix] as const,
  nameState: (walletId: string, name: string) =>
    ["marketplace", "name", walletId, name] as const,
  history: (walletId: string, name: string) =>
    ["marketplace", "history", walletId, name] as const,
};

const STALE_MS = 20_000;

/** Names in label order that start with `prefix`, read a page at a time, and the settled prefix they are for. */
export function useMarketplaceSearch(walletId: string, prefix: string) {
  const b = useBackend();
  const settled = useDebounced(prefix.trim(), 300);
  const read = useInfiniteQuery({
    queryKey: marketplaceKeys.search(walletId, settled),
    queryFn: ({ pageParam }) =>
      b.searchMarketplaceNames(walletId, settled, PAGE_SIZE, pageParam ?? null),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: MarketplaceName[]) =>
      lastPage.length >= PAGE_SIZE
        ? lastPage[lastPage.length - 1].documentId
        : undefined,
    staleTime: STALE_MS,
  });
  return { read, query: settled };
}

export function useMarketplaceNameState(
  walletId: string,
  name: string,
  enabled = true,
) {
  const b = useBackend();
  return useQuery({
    queryKey: marketplaceKeys.nameState(walletId, name),
    queryFn: () => b.marketplaceNameState(walletId, name),
    enabled: enabled && name.length > 0,
    staleTime: STALE_MS,
  });
}

export function useMarketplaceHistory(
  walletId: string,
  name: string,
  enabled = true,
) {
  const b = useBackend();
  return useQuery({
    queryKey: marketplaceKeys.history(walletId, name),
    queryFn: () => b.marketplaceNameHistory(walletId, name),
    enabled: enabled && name.length > 0,
    staleTime: STALE_MS,
  });
}

/** The caches after a trade. A write patches its row into every list read so far and marks the
 * lists stale without reading them again (thousands of names, a page at a time); the name's own
 * state and history read again. A refusal (`null`) has no row to patch, so the lists read again to
 * show what Platform holds now. The identity's balance reads again either way. */
export function settleTrade(client: QueryClient, walletId: string, name: MarketplaceName | null) {
  const lists = { queryKey: ["marketplace", "search", walletId] };
  if (name) {
    client.setQueriesData<InfiniteData<MarketplaceName[]>>(lists, (data) =>
      data && { ...data, pages: data.pages.map((page) => page.map((n) => (n.documentId === name.documentId ? name : n))) },
    );
    void client.invalidateQueries({ ...lists, refetchType: "none" });
    void client.invalidateQueries({ queryKey: marketplaceKeys.all, predicate: (q) => q.queryKey[1] !== "search" });
  } else {
    void client.invalidateQueries({ queryKey: marketplaceKeys.all });
  }
  void client.invalidateQueries({ queryKey: keys.identities(walletId) });
}

/** One trade model and grant prompt per wallet and identity, cancelled when the page goes. After a
 * write the name's new state goes to `onDone`; the caches settle as `settleTrade` says. */
export function useMarketplaceTrade(walletId: string, identity: string | null, onDone: (name: MarketplaceName) => void): MarketplaceTrade | null {
  const b = useBackend();
  const client = useQueryClient();
  const done = useRef(onDone);
  done.current = onDone;
  const trade = useMemo(
    () =>
      identity === null
        ? null
        : new MarketplaceTrade(b, new GrantModel(b), walletId, identity, (name) => {
            settleTrade(client, walletId, name);
            if (name) done.current(name);
          }),
    [b, client, walletId, identity],
  );
  useEffect(() => () => trade?.cancel(), [trade]);
  return trade;
}
