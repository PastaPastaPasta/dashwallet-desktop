// Explore's reads and writes over dw-app's `explore_*` commands (api/explore.rs). Every key starts
// with "explore" and the network's folder name: another network reads another directory.

import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as cmd from "../api/generated/commands";
import type { AtmQuery, Coord, ExploreStatus, MerchantQuery } from "../api/generated/types";

const exploreKeys = {
  status: (net: string) => ["explore", net, "status"] as const,
  merchants: (net: string, q: Omit<MerchantQuery, "offset">) => ["explore", net, "merchants", q] as const,
  merchant: (net: string, id: string, at: Coord | null) => ["explore", net, "merchant", id, at] as const,
  giftNames: (net: string, q: Omit<MerchantQuery, "offset" | "limit">) => ["explore", net, "giftNames", q] as const,
  atms: (net: string, q: Omit<AtmQuery, "offset">) => ["explore", net, "atms", q] as const,
  places: (net: string, text: string) => ["explore", net, "places", text] as const,
  territories: (net: string) => ["explore", net, "territories"] as const,
  logo: (net: string, id: string) => ["explore", net, "logo", id] as const,
};

// These are local IPC calls; the sync reports "offline" itself. React Query's default pauses them
// while the browser reports no network, which would leave the screen waiting.
const LOCAL = { networkMode: "always" } as const;

/** Paged lists: the next page starts after the last row read, until `total`. */
const PAGED = {
  ...LOCAL,
  initialPageParam: 0,
  getNextPageParam: (last: { items: unknown[]; total: number; offset: number }) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
  staleTime: 5 * 60_000,
} as const;

export function useExploreStatus(net: string) {
  return useQuery({ queryKey: exploreKeys.status(net), queryFn: () => cmd.exploreStatus(), staleTime: Infinity, ...LOCAL });
}

/** The directory's data changed: every list reads again. */
function directoryChanged(client: QueryClient, net: string, status: ExploreStatus) {
  const before = client.getQueryData<ExploreStatus>(exploreKeys.status(net));
  client.setQueryData(exploreKeys.status(net), status);
  if (before?.installed?.timestamp !== status.installed?.timestamp) {
    void client.invalidateQueries({ predicate: (q) => q.queryKey[0] === "explore" && q.queryKey[2] !== "status" });
  }
}

export function useExploreSync(net: string) {
  const client = useQueryClient();
  return useMutation({
    ...LOCAL,
    mutationKey: ["explore", net, "sync"],
    mutationFn: (force: boolean) => cmd.exploreSync(force),
    onSuccess: (status) => directoryChanged(client, net, status),
  });
}

export function useExploreConsent(net: string) {
  const client = useQueryClient();
  return useMutation({
    ...LOCAL,
    mutationFn: (agreed: boolean) => cmd.exploreConsent(agreed),
    onSuccess: (status) => directoryChanged(client, net, status),
  });
}

export function useMerchants(net: string, q: MerchantQuery, enabled: boolean) {
  const { offset: _offset, ...key } = q;
  return useInfiniteQuery({
    ...PAGED,
    queryKey: exploreKeys.merchants(net, key),
    queryFn: ({ pageParam }) => cmd.exploreMerchants({ ...q, offset: pageParam }),
    enabled,
    placeholderData: (prev) => prev,
  });
}

export function useAtms(net: string, q: AtmQuery, enabled: boolean) {
  const { offset: _offset, ...key } = q;
  return useInfiniteQuery({
    ...PAGED,
    queryKey: exploreKeys.atms(net, key),
    queryFn: ({ pageParam }) => cmd.exploreAtms({ ...q, offset: pageParam }),
    enabled,
    placeholderData: (prev) => prev,
  });
}

/** How many gift card merchants a query may list before the names stop being read up front. */
const GIFT_NAMES_MAX = 1000;
const GIFT_NAMES_PAGE = 50;

/** The names of every merchant sold by gift card that a merchant query finds, all pages, so Stores
 * knows from its first page which provider merchants the directory lists; `null` past
 * `GIFT_NAMES_MAX` (or while reading). */
export function useGiftCardNames(net: string, q: MerchantQuery, enabled: boolean) {
  // Sorted by name the place changes nothing (Nearby, which needs it, lists no provider rows).
  const key: Omit<MerchantQuery, "offset" | "limit"> = { text: q.text, scope: q.scope, payment: "giftCard", at: null, radiusKm: null, territory: q.territory, sort: "name" };
  return useQuery({
    ...LOCAL,
    queryKey: exploreKeys.giftNames(net, key),
    queryFn: async (): Promise<string[] | null> => {
      const names: string[] = [];
      for (let offset = 0; ; offset += GIFT_NAMES_PAGE) {
        const page = await cmd.exploreMerchants({ ...key, offset, limit: GIFT_NAMES_PAGE });
        if (page.total > GIFT_NAMES_MAX) return null;
        names.push(...page.items.map((m) => m.name));
        if (page.items.length === 0 || offset + page.items.length >= page.total) return names;
      }
    },
    enabled,
    staleTime: 5 * 60_000,
    // While a new search reads its names, the last ones stand in: the rows do not blink per key.
    placeholderData: (prev) => prev,
  });
}

export function useMerchant(net: string, id: string | null, at: Coord | null) {
  return useQuery({
    ...LOCAL,
    queryKey: exploreKeys.merchant(net, id ?? "", at),
    queryFn: () => cmd.exploreMerchant(id!, at),
    enabled: id !== null,
    staleTime: 5 * 60_000,
  });
}

export function usePlaces(net: string, text: string, enabled: boolean) {
  return useQuery({
    ...LOCAL,
    queryKey: exploreKeys.places(net, text.trim().toLowerCase()),
    queryFn: () => cmd.explorePlaces(text),
    enabled: enabled && text.trim().length >= 2,
    staleTime: Infinity,
    placeholderData: (prev) => prev,
  });
}

export function useTerritories(net: string, enabled: boolean) {
  return useQuery({ queryKey: exploreKeys.territories(net), queryFn: () => cmd.exploreTerritories(), enabled, staleTime: Infinity, ...LOCAL });
}

export function useMerchantLogo(net: string, id: string, hasLogo: boolean) {
  return useQuery({
    ...LOCAL,
    queryKey: exploreKeys.logo(net, id),
    queryFn: () => cmd.exploreLogo(id),
    enabled: hasLogo,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
  });
}

/** The logos already fetched for these merchants (rows fetch them as they scroll near view); never
 * fetches one itself. */
export function useCachedLogos(net: string, ids: readonly string[]): Map<string, string> {
  const results = useQueries({
    queries: ids.map((id) => ({ ...LOCAL, queryKey: exploreKeys.logo(net, id), queryFn: () => cmd.exploreLogo(id), enabled: false, staleTime: Infinity, gcTime: 30 * 60_000 })),
  });
  const out = new Map<string, string>();
  results.forEach((r, i) => {
    if (typeof r.data === "string") out.set(ids[i], r.data);
  });
  return out;
}
