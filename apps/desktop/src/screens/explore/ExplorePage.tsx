// Spend & buy (the money sheet's products and More on a phone, the sidebar on a desktop): Stores,
// ATMs and Buy Dash, one page that adapts to the window. Stores is the one list of places to
// spend, gift cards included; the merchant and ATM tabs read the directory Dash Core Group
// publishes, downloaded when the page first opens (ExploreGate). My gift cards opens over Stores.

import { useEffect, useState, type ReactNode } from "react";
import type { NetworkInfo, SyncError, WalletSummary } from "../../api/generated/types";
import { useCompact } from "../../app/layout";
import { useSubPage } from "../../app/navigation";
import { DashButton } from "../../components/basics";
import { InfoTip } from "../../components/InfoTip";
import { ui, useUi, type ExploreTabId } from "../../app/ui";
import { useExploreConsent, useExploreStatus, useExploreSync } from "../../explore/queries";
import { checkedThisRun, exploreRemoved, setExploreRemoved } from "../../explore/removed";
import { useT } from "../../i18n";
import { MyGiftCards } from "../giftCards/GiftCards";
import { Page, Tabs } from "../Routes";
import { AtmsTab } from "./Atms";
import { BuyDashTab } from "./BuyDash";
import { giftCardsOn } from "./giftAutoOn";
import { EXPLORE_ICONS, Glyph20 } from "./parts";
import { SpendTab } from "./Spend";
import "./explore.css";

const TABS: ExploreTabId[] = ["spend", "atms", "buy"];

// The tab lasts while the app runs: Back returns to it, unless a product's link asks for its own.
let lastTab: ExploreTabId | null = null;

export function ExplorePage({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const compact = useCompact();
  const requested = useUi((s) => s.exploreTab);
  const [tab, setTabState] = useState<ExploreTabId>(() => (lastTab = requested ?? lastTab ?? "spend"));
  const [myCards, setMyCards] = useState(false);
  // "Find in Stores" from an order: Stores opens again, searched for the order's merchant.
  const [find, setFind] = useState<{ text: string; run: number } | null>(null);
  const giftOn = useUi((s) => giftCardsOn(s.prefs, network.dirName));
  const setTab = (next: ExploreTabId) => {
    lastTab = next;
    setTabState(next);
  };
  useEffect(() => {
    if (!requested) return;
    setMyCards(false);
    setTab(requested);
    ui.set({ exploreTab: null });
  }, [requested]); // eslint-disable-line react-hooks/exhaustive-deps
  useSubPage(compact && myCards, t("giftCards.myCards"), () => setMyCards(false));
  // The handed-over search is used once: Stores, opened again later, starts empty.
  useEffect(() => {
    if (find?.text && tab === "spend" && !myCards) setFind((f) => f && { ...f, text: "" });
  }, [find?.text, tab, myCards]);
  const net = network.dirName;
  if (myCards)
    return (
      <Page route="explore">
        <DashButton variant="tintedGray" size="small" className="explore-my-cards-back" data-testid="explore-my-cards-back" onClick={() => setMyCards(false)}>
          ← {t("giftCards.backToMerchants")}
        </DashButton>
        <MyGiftCards
          wallet={wallet}
          network={network}
          onFindStore={(text) => {
            setFind((f) => ({ text, run: (f?.run ?? 0) + 1 }));
            setMyCards(false);
            setTab("spend");
          }}
        />
      </Page>
    );
  return (
    <Page route="explore">
      <Tabs label={t("routes.explore")} tabs={TABS.map((id) => ({ id, title: t(`explore.tabs.${id}`) }))} current={tab} onSelect={(next) => next !== tab && setTab(next)} testId="explore-tabs">
        {tab === "spend" && (
          <ExploreGate
            net={net}
            aside={
              giftOn && (
                <DashButton variant="tintedGray" size="small" data-testid="explore-gate-my-cards" onClick={() => setMyCards(true)}>
                  {t("giftCards.myCards")}
                </DashButton>
              )
            }
          >
            <SpendTab key={find?.run ?? 0} net={net} wallet={wallet} network={network} onMyCards={() => setMyCards(true)} initialText={find?.text} />
          </ExploreGate>
        )}
        {tab === "atms" && (
          <ExploreGate net={net}>
            <AtmsTab net={net} />
          </ExploreGate>
        )}
        {tab === "buy" && <BuyDashTab wallet={wallet} network={network} onAtms={() => setTab("atms")} />}
      </Tabs>
    </Page>
  );
}

function syncErrorKey(e: SyncError | null | undefined): `explore.errors.${SyncError | "generic"}` {
  return `explore.errors.${e ?? "generic"}`;
}

// The directory refreshes by itself: checked once per app run when Spend & buy opens (the app
// skips the server for six hours after a successful check).

/** The directory's states before a list can show: downloading (it starts by itself), failed, or
 * deleted in Settings (then a button brings it back); and once it is here, the lists with a footer
 * that says how old it is and, behind its ⓘ, who sees what. */
function ExploreGate({ net, aside, children }: { net: string; aside?: ReactNode; children: ReactNode }) {
  const t = useT();
  // Gift cards bought stay reachable while the directory is away (deleted, failing, downloading).
  const withAside = (screen: ReactNode) => (
    <>
      {screen}
      {aside && <div className="explore-gate-aside">{aside}</div>}
    </>
  );
  const status = useExploreStatus(net);
  const sync = useExploreSync(net);
  const consent = useExploreConsent(net);
  const s = status.data;
  useEffect(() => {
    if (!s?.consented || checkedThisRun.has(net) || sync.isPending) return;
    checkedThisRun.add(net);
    sync.mutate(false);
  }, [s?.consented, net]); // eslint-disable-line react-hooks/exhaustive-deps
  const removed = !!s && !s.consented && exploreRemoved(net);
  const start = () => {
    setExploreRemoved(net, false);
    consent.mutate(true, {
      onSuccess: () => {
        checkedThisRun.add(net);
        sync.mutate(true);
      },
    });
  };
  const starts = !!s && !s.consented && !removed;
  useEffect(() => {
    if (starts && consent.isIdle) start();
  }, [starts, net]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!s && status.isError)
    return withAside(
      <section className="explore-setup card-l1" data-testid="explore-status-failed" role="alert">
        <h2 className="explore-setup-title">{t("explore.setup.unreadableTitle")}</h2>
        <p>{t("explore.errors.generic")}</p>
        <div className="explore-setup-actions">
          <DashButton variant="filledBlue" size="large" fill data-testid="explore-status-retry" disabled={status.isFetching} onClick={() => void status.refetch()}>
            {t("explore.setup.retry")}
          </DashButton>
        </div>
      </section>
    );
  if (!s) return <div className="explore-gate-placeholder" aria-busy="true" />;

  if (!s.consented && !removed && consent.isError)
    return withAside(
      <section className="explore-setup card-l1" data-testid="explore-sync-failed" role="alert">
        <h2 className="explore-setup-title">{t("explore.setup.failedTitle")}</h2>
        <div className="explore-setup-actions">
          <DashButton variant="filledBlue" size="large" fill data-testid="explore-retry" onClick={start}>
            {t("explore.setup.retry")}
          </DashButton>
        </div>
      </section>
    );
  if (!s.consented && removed)
    return withAside(
      <section className="explore-setup card-l1" data-testid="explore-setup" aria-labelledby="explore-setup-title">
        <span className="explore-setup-art" aria-hidden="true">
          <Glyph20 className="explore-setup-glyph">{EXPLORE_ICONS.store}</Glyph20>
        </span>
        <h2 id="explore-setup-title" className="explore-setup-title">
          {t("explore.setup.title")}{" "}
          <InfoTip label={t("common.privacy")} title={t("common.privacy")} testId="explore-setup-privacy">
            <p className="sheet-text">{t("explore.setup.who", { host: s.sourceHost })}</p>
          </InfoTip>
        </h2>
        <div className="explore-setup-actions">
          <DashButton variant="filledBlue" size="large" fill data-testid="explore-agree" disabled={consent.isPending} onClick={start}>
            {t("explore.setup.agree")}
          </DashButton>
        </div>
      </section>
    );

  if (!s.installed) {
    const failed = !sync.isPending && (sync.isError || s.lastError !== null);
    if (failed)
      return withAside(
        <section className="explore-setup card-l1" data-testid="explore-sync-failed" role="alert">
          <h2 className="explore-setup-title">{t("explore.setup.failedTitle")}</h2>
          <p>{t(syncErrorKey(sync.isError ? "offline" : s.lastError))}</p>
          <div className="explore-setup-actions">
            <DashButton variant="filledBlue" size="large" fill data-testid="explore-retry" onClick={() => sync.mutate(true)}>
              {t("explore.setup.retry")}
            </DashButton>
          </div>
        </section>
      );
    return withAside(
      <section className="explore-setup card-l1" data-testid="explore-syncing" role="status">
        <span className="spinner explore-setup-spinner" aria-hidden="true" />
        <h2 className="explore-setup-title">{t("explore.setup.downloading")}</h2>
        <span className="explore-progress" aria-hidden="true" />
      </section>
    );
  }

  return (
    <>
      {children}
      <DirectoryFooter net={net} />
    </>
  );
}

function DirectoryFooter({ net }: { net: string }) {
  const t = useT();
  const status = useExploreStatus(net);
  const s = status.data;
  if (!s?.installed) return null;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(s.installed.timestamp));
  const count = t("explore.footer.places", { count: s.installed.merchants + s.installed.atms });
  return (
    <footer className="explore-footer" data-testid="explore-footer">
      <span>
        {t("explore.footer.updated", { date, count })}{" "}
        <InfoTip label={t("common.privacy")} title={t("common.privacy")} testId="explore-privacy">
          <p className="sheet-text">{t("explore.setup.who", { host: s.sourceHost })}</p>
        </InfoTip>
      </span>
    </footer>
  );
}
