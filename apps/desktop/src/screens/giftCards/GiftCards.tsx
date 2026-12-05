import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { isAppError } from "../../api/backend";
import type { BitrefillOrder } from "../../api/generated/BitrefillOrder";
import type { CtxOrder } from "../../api/generated/CtxOrder";
import type { GiftOrder } from "../../api/generated/GiftOrder";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { useBackend } from "../../api/queries";
import { navigate, useUi } from "../../app/ui";
import { DashButton, Icon } from "../../components/basics";
import { EmptyState, LoadingState } from "../../components/history";
import { Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { Page } from "../Routes";
import { BitrefillAccountPanel, CtxAccountPanel, PiggyAccountPanel, signedOutProviders } from "./AccountForms";
import { MerchantLogo } from "./MerchantLogo";
import { MerchantProviders, ProviderIdentity } from "./ProviderIdentity";
import {
  chipMoney,
  combineOrders,
  findMerchantForOrder,
  forgetSignedOutOrders,
  formatDiscountBps,
  formatMoney,
  matchesMerchantSearch,
  merchantInitials,
  merchantSearchKey,
  mergeMerchants,
  SUPPORTED_COUNTRIES,
  type ProviderId,
  type UnifiedMerchant,
} from "./model";
import { OrderPane } from "./OrderPane";
import { PurchasePane } from "./PurchasePane";
import "./giftCards.css";

type Tab = "shop" | "orders";
type SortBy = "discount" | "name";
type ActiveOrder = {
  provider: ProviderId;
  id: string;
  preview?: { merchantName: string; cents: number | null; currency?: string };
  initialPiggyOrder?: GiftOrder;
  initialCtxOrder?: CtxOrder;
  initialBitrefillOrder?: BitrefillOrder;
};

function openGiftCardSettings() {
  navigate("settings", { settingsTab: "general" });
  requestAnimationFrame(() => document.querySelector('[data-testid="settings-gift-cards"]')?.scrollIntoView({ block: "start" }));
}

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

export function GiftCardsPage({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const piggyEnabled = useUi((s) => s.prefs.giftCardsNetworks.includes(network.dirName));
  const ctxEnabled = useUi((s) => s.prefs.ctxGiftCardsNetworks.includes(network.dirName));
  const bitrefillEnabled = useUi((s) => s.prefs.bitrefillGiftCardsNetworks.includes(network.dirName));
  const piggySupported = piggyEnabled && network.kind === "mainnet";
  const bitrefillSupported = bitrefillEnabled && network.kind === "mainnet";

  if (!piggySupported && !ctxEnabled && !bitrefillSupported) {
    return (
      <Page route="explore">
        <ExploreMarketplaceCard />
        <div className="gift-banner" data-testid="gift-unavailable">
          <p>{t("giftCards.unavailable")}</p>
          <DashButton variant="tintedBlue" size="small" onClick={openGiftCardSettings}>
            {t("giftCards.openSettings")}
          </DashButton>
        </div>
      </Page>
    );
  }

  return (
    <Page route="explore">
      <ExploreMarketplaceCard />
      <UnifiedGiftCards
        key={`${network.dirName}:${wallet.walletId}`}
        wallet={wallet}
        network={network}
        piggySupported={piggySupported}
        ctxEnabled={ctxEnabled}
        bitrefillSupported={bitrefillSupported}
      />
    </Page>
  );
}

function ExploreMarketplaceCard() {
  const t = useT();
  return (
    <section className="explore-marketplace-card card-l1" data-testid="explore-marketplace-card" aria-labelledby="explore-marketplace-title">
      <div>
        <h2 className="card-title" id="explore-marketplace-title">{t("routes.marketplace")}</h2>
        <p className="placeholder-note">{t("marketplace.exploreDescription")}</p>
      </div>
      <div className="card-actions">
        <DashButton variant="filledBlue" data-testid="explore-marketplace-open" onClick={() => navigate("marketplace")}>
          {t("marketplace.exploreAction")}
        </DashButton>
      </div>
    </section>
  );
}

function UnifiedGiftCards({
  wallet,
  network,
  piggySupported,
  ctxEnabled,
  bitrefillSupported,
}: {
  wallet: WalletSummary;
  network: NetworkInfo;
  piggySupported: boolean;
  ctxEnabled: boolean;
  bitrefillSupported: boolean;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { walletId } = wallet;

  const [country, setCountry] = useState("US");

  const piggyAccount = useQuery({
    queryKey: ["giftCards", walletId, "account"],
    queryFn: () => b.giftCardAccount(walletId),
    enabled: piggySupported,
    gcTime: 0,
    retry: false,
  });
  const piggyStored = useQuery({
    queryKey: ["giftCards", walletId, "accounts"],
    queryFn: () => b.giftCardAccounts(walletId),
    enabled: piggySupported,
    gcTime: 0,
    retry: false,
  });
  const ctxAccount = useQuery({
    queryKey: ["ctxGiftCards", walletId, "account"],
    queryFn: () => b.ctxGiftCardAccount(walletId),
    enabled: ctxEnabled,
    gcTime: 0,
    retry: false,
  });
  const bitrefillAccount = useQuery({
    queryKey: ["bitrefillGiftCards", walletId, "account"],
    queryFn: () => b.bitrefillGiftCardAccount(walletId),
    enabled: bitrefillSupported,
    gcTime: 0,
    retry: false,
  });

  const piggySignedIn = piggySupported && piggyAccount.data?.kind === "signedIn";
  const ctxSignedIn = ctxEnabled && ctxAccount.data?.kind === "signedIn";
  const bitrefillSignedIn = bitrefillSupported && bitrefillAccount.data?.kind === "signedIn";
  const piggyEmail = piggySignedIn && piggyAccount.data?.kind === "signedIn" ? piggyAccount.data.email : null;
  const ctxEmail = ctxSignedIn && ctxAccount.data?.kind === "signedIn" ? ctxAccount.data.email : null;

  // Clear open order details and cached vouchers immediately when a provider signs out or switches accounts.
  const prevPiggyEmail = useRef<string | null>(piggyEmail);
  const prevCtxEmail = useRef<string | null>(ctxEmail);
  const prevBitrefillSignedIn = useRef<boolean>(bitrefillSignedIn);
  useEffect(() => {
    if (prevPiggyEmail.current !== piggyEmail) {
      prevPiggyEmail.current = piggyEmail;
      setActiveOrder((cur) => (cur?.provider === "piggy" ? null : cur));
      client.removeQueries({ queryKey: ["giftCards", walletId, "detail"] });
    }
  }, [piggyEmail, walletId, client]);
  useEffect(() => {
    if (prevCtxEmail.current !== ctxEmail) {
      prevCtxEmail.current = ctxEmail;
      setActiveOrder((cur) => (cur?.provider === "ctx" ? null : cur));
      client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "detail"] });
    }
  }, [ctxEmail, walletId, client]);
  useEffect(() => {
    if (prevBitrefillSignedIn.current && !bitrefillSignedIn) {
      setActiveOrder((cur) => (cur?.provider === "bitrefill" ? null : cur));
      client.removeQueries({ queryKey: ["bitrefillGiftCards", walletId, "detail"] });
    }
    prevBitrefillSignedIn.current = bitrefillSignedIn;
  }, [bitrefillSignedIn, walletId, client]);

  const piggyAutoTried = useRef(false);
  const ctxAutoTried = useRef(false);
  const bitrefillAutoTried = useRef(false);
  const [piggyResuming, setPiggyResuming] = useState(false);

  useEffect(() => {
    if (!piggySupported || piggyAccount.data?.kind !== "canSignIn" || !piggyAccount.data.autoResume) return;
    if (piggyAutoTried.current || signedOutProviders.has(`${walletId}:piggy`)) return;
    piggyAutoTried.current = true;
    setPiggyResuming(true);
    void b
      .giftCardSignIn(walletId, null)
      .then((next) => {
        client.setQueryData(["giftCards", walletId, "account"], next);
        void client.invalidateQueries({ queryKey: ["giftCards", walletId] });
      })
      .catch(() => {
        // Leave the saved account in `canSignIn` so the user can retry manually.
      })
      .finally(() => {
        setPiggyResuming(false);
      });
  }, [piggySupported, piggyAccount.data, walletId, b, client]);

  useEffect(() => {
    if (!ctxEnabled || ctxAccount.data?.kind !== "canSignIn") return;
    if (ctxAutoTried.current || signedOutProviders.has(`${walletId}:ctx`)) return;
    ctxAutoTried.current = true;
    void b
      .ctxGiftCardSignIn(walletId)
      .then((next) => {
        client.setQueryData(["ctxGiftCards", walletId, "account"], next);
        void client.invalidateQueries({ queryKey: ["ctxGiftCards", walletId] });
      })
      .catch(() => {
        // Leave the saved account in `canSignIn` so the user can retry or switch accounts.
      });
  }, [ctxEnabled, ctxAccount.data?.kind, walletId, b, client]);

  useEffect(() => {
    if (!bitrefillSupported || bitrefillAccount.data?.kind !== "canSignIn") return;
    if (bitrefillAutoTried.current || signedOutProviders.has(`${walletId}:bitrefill`)) return;
    bitrefillAutoTried.current = true;
    void b
      .bitrefillGiftCardResume(walletId)
      .then((next) => {
        client.setQueryData(["bitrefillGiftCards", walletId, "account"], next);
        void client.invalidateQueries({ queryKey: ["bitrefillGiftCards", walletId] });
      })
      .catch(() => {
        // Leave Bitrefill in guest/canSignIn state.
      });
  }, [bitrefillSupported, bitrefillAccount.data?.kind, walletId, b, client]);

  const isUs = country === "US";

  const ctxMerchants = useQuery({
    queryKey: ["ctxGiftCards", network.dirName, "merchants"],
    queryFn: () => b.ctxGiftCardMerchants(),
    enabled: ctxEnabled && isUs,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const piggyBrands = useQuery({
    queryKey: ["giftCards", walletId, "brands"],
    queryFn: () => b.giftCardBrands(walletId),
    enabled: piggySignedIn && isUs,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const piggyCatalog = useQuery({
    queryKey: ["giftCards", walletId, "catalog"],
    queryFn: () => b.giftCardCatalog(walletId),
    enabled: piggySignedIn && isUs,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const bitrefillMerchants = useQuery({
    queryKey: ["bitrefillGiftCards", network.dirName, walletId, "merchants", country],
    queryFn: () => b.bitrefillGiftCardMerchants(walletId, country),
    enabled: bitrefillSupported,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const piggyOrders = useQuery({
    queryKey: ["giftCards", walletId, "orders"],
    queryFn: () => b.giftCardOrders(walletId),
    enabled: piggySignedIn,
    gcTime: 0,
    retry: false,
  });

  const ctxOrders = useQuery({
    queryKey: ["ctxGiftCards", walletId, "orders"],
    queryFn: () => b.ctxGiftCardOrders(walletId),
    enabled: ctxSignedIn,
    gcTime: 0,
    retry: false,
  });

  const bitrefillOrders = useQuery({
    queryKey: ["bitrefillGiftCards", walletId, "orders"],
    queryFn: () => b.bitrefillGiftCardOrders(walletId),
    enabled: bitrefillSupported,
    gcTime: 0,
    retry: false,
  });

  const [tab, setTab] = useState<Tab>("shop");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortBy>("discount");
  const [showAccounts, setShowAccounts] = useState(false);
  const accountsButton = useRef<HTMLButtonElement>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [activeOrder, setActiveOrder] = useState<ActiveOrder | null>(null);

  useEffect(() => {
    if (piggySupported && !ctxEnabled && !bitrefillSupported && !piggySignedIn) {
      setShowAccounts(false);
      setSelectedKey(null);
      setActiveOrder(null);
    }
  }, [piggySupported, ctxEnabled, bitrefillSupported, piggySignedIn]);

  useEffect(() => {
    const signedIn = { piggy: piggySignedIn, ctx: ctxSignedIn };
    if (forgetSignedOutOrders(client, walletId, signedIn, activeOrder?.provider ?? null)) setActiveOrder(null);
  }, [client, walletId, piggySignedIn, ctxSignedIn, activeOrder?.provider]);

  const piggyCatalogReady = !piggySignedIn || piggyCatalog.isFetched;

  const allMerchants = useMemo(
    () =>
      mergeMerchants(
        ctxEnabled && isUs ? (ctxMerchants.data ?? []) : [],
        piggySignedIn && isUs ? (piggyBrands.data ?? []) : [],
        piggySignedIn && isUs ? (piggyCatalog.data ?? []) : [],
        bitrefillSupported ? (bitrefillMerchants.data ?? []) : [],
      ),
    [
      ctxEnabled,
      isUs,
      ctxMerchants.data,
      piggySignedIn,
      piggyBrands.data,
      piggyCatalog.data,
      bitrefillSupported,
      bitrefillMerchants.data,
    ],
  );

  const searchKeys = useMemo(
    () => new Map(allMerchants.map((m) => [m.key, merchantSearchKey(m.name)])),
    [allMerchants],
  );

  const visibleMerchants = useMemo(() => {
    const query = search.trim();
    const q = merchantSearchKey(query);
    const filtered = !query
      ? allMerchants.slice()
      : q
        ? allMerchants.filter((m) => searchKeys.get(m.key)!.includes(q))
        : allMerchants.filter((m) => matchesMerchantSearch(m.name, query));
    filtered.sort((a, b) => {
      if (q) {
        const aStarts = searchKeys.get(a.key)!.startsWith(q);
        const bStarts = searchKeys.get(b.key)!.startsWith(q);
        if (aStarts !== bStarts) return aStarts ? -1 : 1;
      }
      if (sortBy === "discount" && b.bestDiscountBps !== a.bestDiscountBps) {
        return b.bestDiscountBps - a.bestDiscountBps;
      }
      return a.name.localeCompare(b.name);
    });
    return filtered;
  }, [allMerchants, searchKeys, search, sortBy]);

  const selectedMerchant: UnifiedMerchant | null = useMemo(
    () => (selectedKey ? allMerchants.find((m) => m.key === selectedKey) ?? null : null),
    [allMerchants, selectedKey],
  );

  const allOrders = useMemo(
    () =>
      combineOrders(
        piggySignedIn ? (piggyOrders.data ?? []) : [],
        ctxSignedIn ? (ctxOrders.data ?? []) : [],
        bitrefillSupported ? (bitrefillOrders.data ?? []) : [],
      ),
    [piggySignedIn, piggyOrders.data, ctxSignedIn, ctxOrders.data, bitrefillSupported, bitrefillOrders.data],
  );

  // PiggyCards-only mode before sign-in: show account setup/sign-in directly.
  if (piggySupported && !ctxEnabled && !bitrefillSupported && !piggySignedIn) {
    if (piggyAccount.isPending || piggyResuming) {
      return <LoadingState testId="gift-account-loading" text={t("giftCards.checkingAccount")} />;
    }
    if (!piggyAccount.data) {
      return (
        <section className="card-l1 gift-panel">
          <p className="form-problem" role="alert">{problem(piggyAccount.error, t("giftCards.providerError"))}</p>
          <DashButton variant="tintedBlue" disabled={piggyAccount.isFetching} onClick={() => void piggyAccount.refetch()}>
            {t("giftCards.retry")}
          </DashButton>
        </section>
      );
    }
    return (
      <div className="gift-layout" data-testid="gift-cards">
        <PiggyAccountPanel walletId={walletId} status={piggyAccount.data} stored={piggyStored.data ?? []} />
      </div>
    );
  }

  const catalogLoading =
    allMerchants.length === 0 &&
    ((ctxEnabled && isUs && ctxMerchants.isPending)
      || (piggySignedIn && isUs && piggyBrands.isPending)
      || (bitrefillSupported && bitrefillMerchants.isPending));
  const catalogError =
    allMerchants.length === 0
      ? (ctxEnabled && isUs && ctxMerchants.isError ? problem(ctxMerchants.error, t("giftCards.ctx.providerError")) : null) ??
        (piggySignedIn && isUs && piggyBrands.isError ? problem(piggyBrands.error, t("giftCards.providerError")) : null) ??
        (bitrefillSupported && bitrefillMerchants.isError ? problem(bitrefillMerchants.error, t("giftCards.bitrefill.providerError")) : null)
      : null;

  const visibleOrder =
    activeOrder &&
    ((activeOrder.provider === "piggy" && piggySignedIn) ||
      (activeOrder.provider === "ctx" && ctxSignedIn) ||
      (activeOrder.provider === "bitrefill" && bitrefillSupported))
      ? activeOrder
      : null;

  const hasDetail = visibleOrder !== null || (tab === "shop" && selectedMerchant !== null);
  const anySignedIn = piggySignedIn || ctxSignedIn || bitrefillSignedIn;

  return (
    <div className="gift-layout" data-testid="gift-cards">
      <div className="gift-toolbar">
        <div className="segmented" role="group" aria-label={t("giftCards.title")} data-testid="gift-tabs">
          <button
            type="button"
            className="segment"
            aria-pressed={tab === "shop"}
            data-testid="gift-tab-shop"
            onClick={() => {
              setTab("shop");
              setActiveOrder(null);
            }}
          >
            {t("giftCards.shopTab")}
          </button>
          <button
            type="button"
            className="segment"
            aria-pressed={tab === "orders"}
            data-testid="gift-tab-orders"
            onClick={() => {
              setTab("orders");
              setSelectedKey(null);
            }}
          >
            {allOrders.length > 0
              ? t("giftCards.ordersTabCount", { count: allOrders.length })
              : t("giftCards.ordersTab")}
          </button>
        </div>

        {tab === "shop" && (
          <label className="search-field">
            <Icon id="searchMagnifyingGlass" size={16} className="search-icon" />
            <input
              type="search"
              aria-label={t("giftCards.search")}
              placeholder={t("giftCards.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search !== "") {
                  e.preventDefault();
                  setSearch("");
                }
              }}
              data-testid="gift-search"
            />
          </label>
        )}

        <div className="gift-toolbar-controls">
          {tab === "shop" && bitrefillSupported && (
            <select
              aria-label={t("giftCards.countryLabel")}
              className="gift-country-select"
              value={country}
              data-testid="gift-country-select"
              onChange={(e) => {
                setCountry(e.target.value);
                setSelectedKey(null);
              }}
            >
              {SUPPORTED_COUNTRIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name} ({c.currency})
                </option>
              ))}
            </select>
          )}

          {tab === "shop" && (
            <div className="segmented" role="group" aria-label={t("giftCards.sortBestDiscount")} data-testid="gift-sort">
              <button
                type="button"
                className="segment"
                aria-pressed={sortBy === "discount"}
                data-testid="gift-sort-discount"
                onClick={() => setSortBy("discount")}
              >
                {t("giftCards.sortBestDiscount")}
              </button>
              <button
                type="button"
                className="segment"
                aria-pressed={sortBy === "name"}
                data-testid="gift-sort-name"
                onClick={() => setSortBy("name")}
              >
                {t("giftCards.sortAZ")}
              </button>
            </div>
          )}

          <DashButton
            ref={accountsButton}
            variant={showAccounts ? "tintedBlue" : "tintedGray"}
            size="small"
            className="gift-accounts-btn"
            aria-expanded={showAccounts}
            aria-haspopup="dialog"
            data-testid="gift-accounts-toggle"
            onClick={() => setShowAccounts(true)}
          >
            <span className={`gift-status-dot${anySignedIn ? " is-active" : ""}`} aria-hidden="true" />
            {t("giftCards.accounts")}
          </DashButton>
        </div>
      </div>

      {showAccounts && (
        <Sheet
          title={t("giftCards.accounts")}
          width="medium"
          testId="gift-accounts-drawer"
          returnFocus={() => accountsButton.current}
          onClose={() => setShowAccounts(false)}
        >
          <div className="gift-accounts-sheet">
            {piggySupported && piggyAccount.data && (
              <PiggyAccountPanel walletId={walletId} status={piggyAccount.data} stored={piggyStored.data ?? []} />
            )}
            {piggySupported && piggyAccount.isError && (
              <div className="card-l1 gift-panel">
                <h3>{t("giftCards.piggyName")}</h3>
                <p className="form-problem" role="alert">{problem(piggyAccount.error, t("giftCards.providerError"))}</p>
              </div>
            )}
            {ctxEnabled && ctxAccount.data && (
              <CtxAccountPanel walletId={walletId} status={ctxAccount.data} />
            )}
            {ctxEnabled && ctxAccount.isError && (
              <div className="card-l1 gift-panel">
                <h3>{t("giftCards.ctxName")}</h3>
                <p className="form-problem" role="alert">{problem(ctxAccount.error, t("giftCards.ctx.providerError"))}</p>
              </div>
            )}
            {bitrefillSupported && bitrefillAccount.data && (
              <BitrefillAccountPanel walletId={walletId} status={bitrefillAccount.data} />
            )}
            {bitrefillSupported && bitrefillAccount.isError && (
              <div className="card-l1 gift-panel">
                <h3>{t("giftCards.bitrefillName")}</h3>
                <p className="form-problem" role="alert">{problem(bitrefillAccount.error, t("giftCards.bitrefill.providerError"))}</p>
              </div>
            )}
          </div>
        </Sheet>
      )}

      {piggySupported && (ctxEnabled || bitrefillSupported) && isUs && !piggySignedIn && !piggyResuming && !showAccounts && tab === "shop" && (
        <div className="gift-banner" data-testid="gift-piggy-banner">
          <p>{t("giftCards.piggySignInBanner")}</p>
          <DashButton variant="tintedBlue" size="small" onClick={() => setShowAccounts(true)}>
            {t("giftCards.signInShort")}
          </DashButton>
        </div>
      )}

      <div className={`gift-body${hasDetail ? " has-detail" : ""}`}>
        <div className="gift-list-pane">
          {tab === "shop" ? (
            <>
              {catalogLoading && <LoadingState testId="gift-brands-loading" text={t("giftCards.loadingMerchants")} />}
              {catalogError && (
                <EmptyState
                  title={t("giftCards.merchants")}
                  message={catalogError}
                  testId="gift-catalog-error"
                  action={
                    <DashButton
                      variant="tintedBlue"
                      size="small"
                      onClick={() => {
                        if (ctxEnabled && isUs) void ctxMerchants.refetch();
                        if (piggySignedIn && isUs) void piggyBrands.refetch();
                        if (bitrefillSupported) void bitrefillMerchants.refetch();
                      }}
                    >
                      {t("giftCards.retry")}
                    </DashButton>
                  }
                />
              )}
              {!catalogLoading && !catalogError && visibleMerchants.length === 0 && (
                <EmptyState
                  art="search"
                  title={t("giftCards.noMatches")}
                  testId="gift-no-matches"
                />
              )}
              {visibleMerchants.length > 0 && (
                <>
                  <div className="gift-subbar">
                    <span className="gift-subbar-meta">{t("giftCards.merchantCount", { count: visibleMerchants.length })}</span>
                  </div>
                  <ul className="gift-grid" data-testid="gift-merchant-grid">
                    {visibleMerchants.map((m) => {
                      const selected = selectedMerchant?.key === m.key && activeOrder === null;
                      const rangeLabel =
                        m.minCents !== null && m.maxCents !== null
                          ? m.minCents === m.maxCents
                            ? chipMoney(m.minCents, m.currency)
                            : `${chipMoney(m.minCents, m.currency)}–${chipMoney(m.maxCents, m.currency)}`
                          : m.currency !== "USD"
                            ? m.currency
                            : null;
                      return (
                        <li key={m.key}>
                          <button
                            type="button"
                            className={`gift-merchant-card${selected ? " is-selected" : ""}`}
                            aria-pressed={selected}
                            data-testid={`gift-merchant-${m.key}`}
                            onClick={() => {
                              setSelectedKey(m.key);
                              setActiveOrder(null);
                            }}
                          >
                            <MerchantLogo
                              walletId={walletId}
                              networkDir={network.dirName}
                              merchant={m}
                              piggySignedIn={piggySignedIn}
                              piggyCatalogReady={piggyCatalogReady}
                            />
                            <span className="gift-merchant-info">
                              <span className="gift-merchant-name">{m.name}</span>
                              <MerchantProviders merchant={m} />
                              {(m.bestDiscountBps > 0 || rangeLabel) && (
                                <span className="gift-merchant-meta">
                                  {m.bestDiscountBps > 0 && (
                                    <span className="gift-discount-pill">
                                      {t("giftCards.saveBadge", { percent: formatDiscountBps(m.bestDiscountBps) })}
                                    </span>
                                  )}
                                  {rangeLabel && <span className="gift-merchant-range">{rangeLabel}</span>}
                                </span>
                              )}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </>
          ) : (
            (() => {
              const ordersLoading =
                (piggySignedIn && piggyOrders.isPending)
                || (ctxSignedIn && ctxOrders.isPending)
                || (bitrefillSupported && bitrefillOrders.isPending);
              const ordersError =
                (piggySignedIn && piggyOrders.isError ? problem(piggyOrders.error, t("giftCards.providerError")) : null) ??
                (ctxSignedIn && ctxOrders.isError ? problem(ctxOrders.error, t("giftCards.ctx.providerError")) : null) ??
                (bitrefillSupported && bitrefillOrders.isError ? problem(bitrefillOrders.error, t("giftCards.bitrefill.providerError")) : null);
              return (
                <>
                  {ordersLoading && allOrders.length === 0 && (
                    <LoadingState testId="gift-orders-loading" text={t("giftCards.loadingOrder")} />
                  )}
                  {ordersError && <p className="form-problem" role="alert">{ordersError}</p>}
                  {!ordersLoading && !ordersError && allOrders.length === 0 && (
                    <EmptyState title={t("giftCards.myCards")} message={t("giftCards.noOrders")} testId="gift-orders-empty" />
                  )}
                  {allOrders.length > 0 && (
                    <ul className="gift-orders-list" data-testid="gift-orders-list">
                      {allOrders.map((order) => {
                        const selected = activeOrder?.provider === order.provider && activeOrder.id === order.id;
                        const matched = findMerchantForOrder(order.merchantName, allMerchants);
                        const expired =
                          !order.hasTxid &&
                          !order.paymentUnknown &&
                          (!order.statusHint || order.statusHint === "awaitingPayment") &&
                          (order.expiresAt === 0 || order.expiresAt * 1000 <= Date.now());
                        return (
                          <li key={order.key}>
                            <button
                              type="button"
                              className={`gift-order-row${selected ? " is-selected" : ""}`}
                              aria-pressed={selected}
                              data-testid={`gift-order-${order.id}`}
                              onClick={() =>
                                setActiveOrder({
                                  provider: order.provider,
                                  id: order.id,
                                  preview: { merchantName: order.merchantName, cents: order.cents, currency: order.currency },
                                })
                              }
                            >
                              {matched ? (
                                <MerchantLogo
                                  walletId={walletId}
                                  networkDir={network.dirName}
                                  merchant={matched}
                                  piggySignedIn={piggySignedIn}
                                  piggyCatalogReady={piggyCatalogReady}
                                />
                              ) : (
                                <span className="gift-logo-tile is-fallback" aria-hidden="true">
                                  {merchantInitials(order.merchantName)}
                                </span>
                              )}
                              <span className="gift-order-row-main">
                                <span className="gift-order-row-title">{order.merchantName}</span>
                                <ProviderIdentity provider={order.provider} />
                                <span className="gift-order-row-sub">
                                  {expired
                                    ? `${t("giftCards.expiredStatus")} · `
                                    : order.statusHint
                                      ? `${t(`giftCards.status.${order.statusHint}`)} · `
                                      : ""}
                                  <span className="mono">{order.id}</span>
                                </span>
                              </span>
                              <span className="gift-order-row-end">
                                {order.cents !== null && (
                                  <span className="gift-order-row-amount">
                                    {(() => {
                                      const formatted = formatMoney(order.cents, order.currency);
                                      const showCode = !formatted.toUpperCase().includes(order.currency.toUpperCase());
                                      return (
                                        <>
                                          {formatted}
                                          {showCode && (
                                            <>
                                              {" "}
                                              <span className="gift-order-row-currency">{order.currency}</span>
                                            </>
                                          )}
                                        </>
                                      );
                                    })()}
                                  </span>
                                )}
                                <span className="gift-order-row-chevron" aria-hidden="true">›</span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              );
            })()
          )}
        </div>

        {visibleOrder ? (
          <OrderPane
            key={`${visibleOrder.provider}:${visibleOrder.id}`}
            walletId={walletId}
            provider={visibleOrder.provider}
            orderId={visibleOrder.id}
            preview={visibleOrder.preview}
            initialPiggyOrder={visibleOrder.initialPiggyOrder}
            initialCtxOrder={visibleOrder.initialCtxOrder}
            initialBitrefillOrder={visibleOrder.initialBitrefillOrder}
            network={network}
            merchants={allMerchants}
            piggySignedIn={piggySignedIn}
            piggyCatalogReady={piggyCatalogReady}
            onClose={() => setActiveOrder(null)}
            onBuyAgain={(merchantKey) => {
              setActiveOrder(null);
              setTab("shop");
              setSelectedKey(merchantKey);
            }}
          />
        ) : tab === "shop" && selectedMerchant ? (
          <PurchasePane
            key={selectedMerchant.key}
            merchant={selectedMerchant}
            wallet={wallet}
            networkDir={network.dirName}
            piggyCatalogReady={piggyCatalogReady}
            ctxAccount={ctxAccount.data ?? null}
            piggyAccount={piggyAccount.data ?? null}
            piggyStored={piggyStored.data ?? []}
            bitrefillAccount={bitrefillAccount.data ?? null}
            onClose={() => setSelectedKey(null)}
            onOrderCreated={(created) => {
              setActiveOrder(created);
              const root =
                created.provider === "ctx"
                  ? "ctxGiftCards"
                  : created.provider === "bitrefill"
                    ? "bitrefillGiftCards"
                    : "giftCards";
              void client.invalidateQueries({ queryKey: [root, walletId, "orders"] });
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
