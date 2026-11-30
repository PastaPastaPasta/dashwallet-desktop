// Username marketplace: browse, name details and trade history queries.

import { useEffect, useMemo, useRef } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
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

/** One trade model and grant prompt per wallet and identity, cancelled when the page goes. After a
 * write the name's new state goes to `onDone`; after a write or a refusal the lists and the
 * identity's balance read again. */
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
            // The written row at once, so the list and the open name agree before the re-read.
            if (name)
              client.setQueriesData<InfiniteData<MarketplaceName[]>>({ queryKey: ["marketplace", "search", walletId] }, (data) =>
                data && { ...data, pages: data.pages.map((page) => page.map((n) => (n.documentId === name.documentId ? name : n))) },
              );
            void client.invalidateQueries({ queryKey: marketplaceKeys.all });
            void client.invalidateQueries({ queryKey: keys.identities(walletId) });
            if (name) done.current(name);
          }),
    [b, client, walletId, identity],
  );
  useEffect(() => () => trade?.cancel(), [trade]);
  return trade;
}
