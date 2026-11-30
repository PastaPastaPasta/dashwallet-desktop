import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { MarketplaceName } from "../../api/generated/MarketplaceName";
import { creditsToDuffs } from "../../api/pending";
import { errorMessage } from "../../api/backend";
import { keys, mainIdentityOf, useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { EmptyState, LoadingState } from "../../components/history";
import { useMarketplaceSearch, useMarketplaceTrade } from "../../dashpay/marketplace";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { Page } from "../Routes";
import { MarketplaceDetail } from "./MarketplaceDetail";

function PriceLabel({ credits, network }: { credits: string; network: NetworkInfo }) {
  const fmt = useDisplay(network);
  return <>{fmt.compact(creditsToDuffs(credits))} {fmt.name}</>;
}

export function MarketplacePage({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const [prefix, setPrefix] = useState("");
  const [selected, setSelected] = useState<MarketplaceName | null>(null);
  const search = useMarketplaceSearch(walletId, prefix);
  const names = search.data?.pages.flat() ?? [];
  const status = useQuery({ queryKey: keys.dashpayStatus(walletId), queryFn: () => b.dashpayStatus(walletId) });
  const identity = mainIdentityOf(status.data);
  const trade = useMarketplaceTrade(walletId, identity, (name) => setSelected((s) => (s?.documentId === name.documentId ? name : s)));
  // The detail follows the list's latest read of the name, which every write and refusal refreshes.
  const shown = (selected && names.find((n) => n.documentId === selected.documentId && (n.updatedAtMs ?? 0) >= (selected.updatedAtMs ?? 0))) ?? selected;

  return (
    <Page route="marketplace">
      <div className="marketplace-layout" data-testid="marketplace">
        <div className="marketplace-list">
          <div className="marketplace-search">
            <input
              type="search"
              className="input marketplace-search-input"
              placeholder={t("marketplace.searchPlaceholder")}
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              data-testid="marketplace-search"
            />
          </div>
          {search.isLoading ? (
            <LoadingState text={t("marketplace.loading")} testId="marketplace-loading" />
          ) : search.isError ? (
            <EmptyState title={t("marketplace.error")} message={errorMessage(search.error)} testId="marketplace-error" action={<DashButton variant="plainBlue" size="small" onClick={() => search.refetch()}>{t("marketplace.retry")}</DashButton>} />
          ) : names.length === 0 ? (
            <EmptyState title={t("marketplace.empty")} testId="marketplace-empty" />
          ) : (
            <ul className="marketplace-names" data-testid="marketplace-names">
              {names.map((name) => (
                <li key={name.documentId}>
                  <button
                    type="button"
                    className={`marketplace-name-row ${selected?.documentId === name.documentId ? "is-selected" : ""}`}
                    data-testid={`marketplace-name-${name.normalizedLabel}`}
                    onClick={() => setSelected(name)}
                  >
                    <span className="marketplace-name-label">{name.label}</span>
                    {name.price != null ? (
                      <span className="marketplace-name-price">
                        <PriceLabel credits={name.price} network={network} />
                      </span>
                    ) : (
                      <span className="marketplace-name-not-for-sale">{t("marketplace.notForSale")}</span>
                    )}
                  </button>
                </li>
              ))}
              {search.hasNextPage && (
                <li>
                  <DashButton
                    variant="plainBlue"
                    size="small"
                    onClick={() => search.fetchNextPage()}
                    disabled={search.isFetchingNextPage}
                    data-testid="marketplace-load-more"
                  >
                    {search.isFetchingNextPage ? t("marketplace.loading") : t("marketplace.loadMore")}
                  </DashButton>
                </li>
              )}
            </ul>
          )}
        </div>
        {shown && (
          <MarketplaceDetail
            walletId={walletId}
            network={network}
            name={shown}
            identity={identity}
            identityPending={status.isPending}
            trade={trade}
          />
        )}
      </div>
    </Page>
  );
}
