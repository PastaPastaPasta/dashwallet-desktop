// Spend & buy (the money sheet's products and More on a phone, the sidebar on a desktop): Stores,
// Gift cards, ATMs and Buy Dash, one page that adapts to the window. The merchant and ATM tabs read the directory Dash
// Core Group publishes, downloaded when Explore first opens (ExploreGate).

import { useEffect, useState, type ReactNode } from "react";
import type { NetworkInfo, SyncError, WalletSummary } from "../../api/generated/types";
import { DashButton } from "../../components/basics";
import { InfoTip } from "../../components/InfoTip";
import { QuestionSheet } from "../../components/sheet";
import { ui, useUi, type ExploreTabId } from "../../app/ui";
import { useExploreConsent, useExploreStatus, useExploreSync } from "../../explore/queries";
import { exploreRemoved, setExploreRemoved } from "../../explore/removed";
import { useT } from "../../i18n";
import { Page, Tabs } from "../Routes";
import { AtmsTab } from "./Atms";
import { BuyDashTab } from "./BuyDash";
import { giftCardsOn, GiftCardsTab } from "./GiftCardsTab";
import { EXPLORE_ICONS, Glyph20 } from "./parts";
import { SpendTab } from "./Spend";
import "./explore.css";

type ExploreTab = ExploreTabId;
const TABS: ExploreTab[] = ["spend", "giftCards", "atms", "buy"];

// The tab lasts while the app runs: Back returns to it, unless a product's link asks for its own.
// The first time, someone who already turned gift cards on lands on them.
let lastTab: ExploreTab | null = null;

/** Opens Explore's Gift cards tab searching for `name` (a merchant's "Buy a gift card"). */
export type OpenGiftCards = (name: string) => void;

export function ExplorePage({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const giftOn = useUi((s) => giftCardsOn(s.prefs, network.dirName));
  const requested = useUi((s) => s.exploreTab);
  const [tab, setTabState] = useState<ExploreTab>(() => (lastTab = requested ?? lastTab ?? (giftOn ? "giftCards" : "spend")));
  const [giftSearch, setGiftSearch] = useState<{ name: string; n: number } | null>(null);
  const setTab = (next: ExploreTab) => {
    lastTab = next;
    setTabState(next);
  };
  // A merchant's "Buy a gift card" opens the tab searching for it; choosing the tab yourself
  // does not repeat an older search.
  const selectTab = (next: ExploreTab) => {
    if (next === tab) return;
    setGiftSearch((g) => (g ? { name: "", n: g.n + 1 } : g));
    setTab(next);
  };
  const openGiftCards: OpenGiftCards = (name) => {
    setGiftSearch((g) => ({ name, n: (g?.n ?? 0) + 1 }));
    setTab("giftCards");
  };
  useEffect(() => {
    if (!requested) return;
    selectTab(requested);
    ui.set({ exploreTab: null });
  }, [requested]); // eslint-disable-line react-hooks/exhaustive-deps
  const net = network.dirName;
  return (
    <Page route="explore">
      <Tabs label={t("routes.explore")} tabs={TABS.map((id) => ({ id, title: t(`explore.tabs.${id}`) }))} current={tab} onSelect={selectTab} testId="explore-tabs">
        {tab === "spend" && (
          <ExploreGate net={net}>
            <SpendTab net={net} onGiftCards={openGiftCards} />
          </ExploreGate>
        )}
        {tab === "giftCards" && <GiftCardsTab key={giftSearch?.n ?? 0} wallet={wallet} network={network} search={giftSearch?.name || undefined} />}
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

// The directory is checked once per app run when Explore opens (the app skips the server for six
// hours after a successful check).
const checkedThisRun = new Set<string>();

/** The directory's states before a list can show: downloading (it starts by itself), failed, or
 * deleted by the user (then a button brings it back); and once it is here, the lists with a footer
 * that says how old it is. */
function ExploreGate({ net, children }: { net: string; children: ReactNode }) {
  const t = useT();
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
    return (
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
    return (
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
    return (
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
      return (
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
    return (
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
  const sync = useExploreSync(net);
  const consent = useExploreConsent(net);
  const [confirm, setConfirm] = useState(false);
  const [asked, setAsked] = useState(false);
  const s = status.data;
  if (!s?.installed) return null;
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(s.installed.timestamp));
  const count = t("explore.footer.places", { count: s.installed.merchants + s.installed.atms });
  const failed = !sync.isPending && s.lastError !== null;
  return (
    <footer className="explore-footer" data-testid="explore-footer">
      <span>
        {t("explore.footer.updated", { date, count })}{" "}
        <InfoTip label={t("common.privacy")} title={t("common.privacy")} testId="explore-privacy">
          <p className="sheet-text">{t("explore.setup.who", { host: s.sourceHost })}</p>
        </InfoTip>
      </span>
      {failed && <span className="explore-footer-warning">{t("explore.footer.staleFailed")}</span>}
      <span className="explore-footer-actions">
        <DashButton
          variant="tintedBlue"
          size="small"
          data-testid="explore-update"
          disabled={sync.isPending}
          onClick={() => {
            setAsked(true);
            sync.mutate(true);
          }}
        >
          {sync.isPending ? t("explore.footer.checking") : asked && !failed && sync.isSuccess ? t("explore.footer.upToDate") : t("explore.footer.update")}
        </DashButton>
        <DashButton variant="plainRed" size="small" data-testid="explore-remove" disabled={consent.isPending} onClick={() => setConfirm(true)}>
          {t("explore.footer.remove")}
        </DashButton>
      </span>
      {confirm && (
        <QuestionSheet
          title={t("explore.footer.remove")}
          text={t("explore.footer.removeConfirm")}
          confirm={t("explore.footer.remove")}
          testId="explore-remove-sheet"
          confirmTestId="explore-remove-confirm"
          onConfirm={() => {
            checkedThisRun.delete(net);
            setExploreRemoved(net, true);
            consent.mutate(false);
          }}
          onClose={() => setConfirm(false)}
        />
      )}
    </footer>
  );
}
