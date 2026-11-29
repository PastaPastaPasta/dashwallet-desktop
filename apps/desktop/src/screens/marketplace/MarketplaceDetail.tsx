import { useState } from "react";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { MarketplaceName } from "../../api/generated/MarketplaceName";
import type { MarketplaceHistoryEvent } from "../../api/generated/MarketplaceHistoryEvent";
import { creditsToDuffs } from "../../api/pending";
import { DashButton } from "../../components/basics";
import { LoadingState } from "../../components/history";
import { useBackend } from "../../api/queries";
import { useMarketplaceHistory } from "../../dashpay/marketplace";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";

function HistoryRow({ event, network }: { event: MarketplaceHistoryEvent; network: NetworkInfo }) {
  const fmt = useDisplay(network);
  const t = useT();
  const date = new Date(event.atMs).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const labels: Record<string, string> = {
    registered: t("marketplace.history.registered"),
    priceSet: t("marketplace.history.priceSet"),
    purchased: t("marketplace.history.purchased"),
    transferred: t("marketplace.history.transferred"),
  };
  return (
    <li className="marketplace-history-row" data-testid={`history-${event.kind}`}>
      <span className="marketplace-history-kind">{labels[event.kind] ?? event.kind}</span>
      <span className="marketplace-history-date">{date}</span>
      {event.price != null && (
        <span className="marketplace-history-price">
          {fmt.compact(creditsToDuffs(event.price))} {fmt.name}
        </span>
      )}
    </li>
  );
}

export function MarketplaceDetail({
  walletId,
  network,
  name,
  identity,
  onAction,
}: {
  walletId: string;
  network: NetworkInfo;
  name: MarketplaceName;
  identity: string | null;
  onAction?: () => void;
}) {
  const t = useT();
  const fmt = useDisplay(network);
  const history = useMarketplaceHistory(walletId, name.label);
  const isOwner = identity != null && name.ownerId === identity;
  const canBuy = identity != null && !isOwner && name.price != null;

  return (
    <aside className="marketplace-detail" data-testid="marketplace-detail">
      <h2 className="marketplace-detail-label">{name.label}</h2>
      <dl className="marketplace-detail-fields">
        <dt>{t("marketplace.detail.owner")}</dt>
        <dd className="mono">{name.ownerId}</dd>
        {name.price != null && (
          <>
            <dt>{t("marketplace.detail.price")}</dt>
            <dd>{fmt.compact(creditsToDuffs(name.price))} {fmt.name}</dd>
          </>
        )}
        {name.createdAtMs != null && (
          <>
            <dt>{t("marketplace.detail.registered")}</dt>
            <dd>
              {new Date(name.createdAtMs).toLocaleDateString(undefined, {
                year: "numeric",
                month: "short",
                day: "numeric",
              })}
            </dd>
          </>
        )}
      </dl>
      {canBuy && (
        <div className="marketplace-actions" data-testid="marketplace-actions">
          <DashButton variant="primary" size="medium" data-testid="marketplace-buy">
            {t("marketplace.action.buy", { price: `${fmt.compact(creditsToDuffs(name.price!))} ${fmt.name}` })}
          </DashButton>
        </div>
      )}
      <h3 className="marketplace-detail-history-title">{t("marketplace.detail.history")}</h3>
      {history.isLoading ? (
        <LoadingState text={t("marketplace.loading")} testId="history-loading" />
      ) : history.isError ? (
        <p className="placeholder" data-testid="history-error">{t("marketplace.detail.historyError")}</p>
      ) : (history.data?.length ?? 0) === 0 ? (
        <p className="placeholder">{t("marketplace.detail.noHistory")}</p>
      ) : (
        <ul className="marketplace-history" data-testid="marketplace-history">
          {history.data!.map((event, i) => (
            <HistoryRow key={i} event={event} network={network} />
          ))}
        </ul>
      )}
    </aside>
  );
}
