// Username marketplace: browse, name details and trade history queries.

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { MarketplaceName } from "../api/generated/MarketplaceName";
import { useBackend } from "../api/queries";
import { useDebounced } from "../app/useDebounced";

const PAGE_SIZE = 25;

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

export function useMarketplaceSearch(walletId: string, prefix: string) {
  const b = useBackend();
  const settled = useDebounced(prefix, 300);
  return useInfiniteQuery({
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
