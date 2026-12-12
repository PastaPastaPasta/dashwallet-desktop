import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { isAppError } from "../../api/backend";
import type { BitrefillOrder, CardsRelayOrder, CtxOrder, GiftOrder, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { navigate, useUi } from "../../app/ui";
import { giftFavoritesKey, readGiftFavorites, writeGiftFavorites } from "../../app/walletLocalState";
import { DashButton, Icon } from "../../components/basics";
import { EmptyState, LoadingState } from "../../components/history";
import { Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { Page } from "../Routes";
import { BitrefillAccountPanel, CardsRelayAccountPanel, CtxAccountPanel, PiggyAccountPanel } from "./AccountForms";
import { merchantSections } from "./favorites";
import { MerchantLogo } from "./MerchantLogo";
import { MerchantProviders, ProviderIdentity } from "./ProviderIdentity";
import {
  CARDSRELAY_NETWORKS,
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
  QUERY_ROOT,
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
  initialCardsRelayOrder?: CardsRelayOrder;
};

function openGiftCardSettings() {
  navigate("settings", { settingsTab: "general" });
  requestAnimationFrame(() => document.querySelector('[data-testid="settings-gift-cards"]')?.scrollIntoView({ block: "start" }));
}

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

function AccountReadError({ name, message, fetching, retry }: {
  name: string;
  message: string;
  fetching: boolean;
  retry: () => void;
}) {
  const t = useT();
  return (
    <div className="card-l1 gift-panel form-stack">
      <h3>{name}</h3>
      <p className="form-problem" role="alert">{message}</p>
      <div className="gift-actions">
        <DashButton variant="tintedBlue" size="small" disabled={fetching} onClick={retry}>
          {t("giftCards.retry")}
        </DashButton>
      </div>
    </div>
  );
}

export function GiftCardsPage({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const piggyEnabled = useUi((s) => s.prefs.giftCardsNetworks.includes(network.dirName));
  const ctxEnabled = useUi((s) => s.prefs.ctxGiftCardsNetworks.includes(network.dirName));
  const bitrefillEnabled = useUi((s) => s.prefs.bitrefillGiftCardsNetworks.includes(network.dirName));
  const piggySupported = piggyEnabled && network.kind === "mainnet";
  const bitrefillSupported = bitrefillEnabled && network.kind === "mainnet";
  const cardsrelayEnabled = useUi((s) => s.prefs.cardsrelayGiftCardsNetworks.includes(network.dirName));
  const cardsrelaySupported = cardsrelayEnabled && CARDSRELAY_NETWORKS.includes(network.kind);

  if (!piggySupported && !ctxEnabled && !bitrefillSupported && !cardsrelaySupported) {
    return (
      <Page route="explore">
        <div className="gift-banner" data-testid="gift-unavailable">
          <p>{t(network.kind === "testnet" ? "giftCards.unavailableCardsRelay" : "giftCards.unavailable")}</p>
          <DashButton variant="tintedBlue" size="small" onClick={openGiftCardSettings}>
            {t("giftCards.openSettings")}
          </DashButton>
        </div>
      </Page>
    );
  }

  return (
    <Page route="explore">
      <UnifiedGiftCards
        key={`${network.dirName}:${wallet.walletId}`}
        wallet={wallet}
        network={network}
        piggySupported={piggySupported}
        ctxEnabled={ctxEnabled}
        bitrefillSupported={bitrefillSupported}
        cardsrelaySupported={cardsrelaySupported}
      />
    </Page>
  );
}

function UnifiedGiftCards({
  wallet,
  network,
  piggySupported,
  ctxEnabled,
  bitrefillSupported,
  cardsrelaySupported,
}: {
  wallet: WalletSummary;
  network: NetworkInfo;
  piggySupported: boolean;
  ctxEnabled: boolean;
  bitrefillSupported: boolean;
  cardsrelaySupported: boolean;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { walletId } = wallet;

  const [country, setCountry] = useState("US");
  const favoritesKey = giftFavoritesKey(walletId, network.dirName, country);
  const [favorites, setFavorites] = useState(() => readGiftFavorites(favoritesKey));
  const focusStar = useRef<string | null>(null);

  function toggleFavorite(key: string) {
    const next = new Set(favorites);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setFavorites(next);
    writeGiftFavorites(favoritesKey, next);
  }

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

  const cardsrelayAccount = useQuery({
    queryKey: ["cardsrelayGiftCards", walletId, "account"],
    queryFn: () => b.cardsrelayGiftCardAccount(walletId),
    enabled: cardsrelaySupported,
    gcTime: 0,
    retry: false,
  });

  const piggySignedIn = piggySupported && piggyAccount.data?.kind === "signedIn";
  const ctxSignedIn = ctxEnabled && ctxAccount.data?.kind === "signedIn";
  const bitrefillSignedIn = bitrefillSupported && bitrefillAccount.data?.kind === "signedIn";
  const piggyEmail = piggySignedIn && piggyAccount.data?.kind === "signedIn" ? piggyAccount.data.email : null;
  const ctxEmail = ctxSignedIn && ctxAccount.data?.kind === "signedIn" ? ctxAccount.data.email : null;
  const cardsrelaySignedIn = cardsrelaySupported && cardsrelayAccount.data?.kind === "signedIn";
  const cardsrelayEmail = cardsrelaySignedIn && cardsrelayAccount.data?.kind === "signedIn" ? cardsrelayAccount.data.email : null;

  // Clear open order details and cached vouchers immediately when a provider signs out or switches accounts.
  const prevPiggyEmail = useRef<string | null>(piggyEmail);
  const prevCtxEmail = useRef<string | null>(ctxEmail);
  const prevBitrefillSignedIn = useRef<boolean>(bitrefillSignedIn);
  const prevCardsrelayEmail = useRef<string | null>(cardsrelayEmail);
  useEffect(() => {
    if (prevCardsrelayEmail.current !== cardsrelayEmail) {
      prevCardsrelayEmail.current = cardsrelayEmail;
      setActiveOrder((cur) => (cur?.provider === "cardsrelay" ? null : cur));
      client.removeQueries({ queryKey: ["cardsrelayGiftCards", walletId, "detail"] });
    }
  }, [cardsrelayEmail, walletId, client]);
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

  const isUs = country === "US";

  const ctxMerchants = useQuery({
    queryKey: ["ctxGiftCards", network.dirName, "merchants"],
    queryFn: () => b.ctxGiftCardMerchants(),
    enabled: ctxEnabled && isUs,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const cardsrelayMerchants = useQuery({
    queryKey: ["cardsrelayGiftCards", network.dirName, "merchants"],
    queryFn: () => b.cardsrelayGiftCardMerchants(),
    enabled: cardsrelaySupported && isUs,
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

  const cardsrelayOrders = useQuery({
    queryKey: ["cardsrelayGiftCards", walletId, "orders"],
    queryFn: () => b.cardsrelayGiftCardOrders(walletId),
    enabled: cardsrelaySignedIn,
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
    if (piggySupported && !ctxEnabled && !bitrefillSupported && !cardsrelaySupported && !piggySignedIn) {
      setShowAccounts(false);
      setSelectedKey(null);
      setActiveOrder(null);
    }
  }, [piggySupported, ctxEnabled, bitrefillSupported, cardsrelaySupported, piggySignedIn]);

  useEffect(() => {
    const signedIn = { piggy: piggySignedIn, ctx: ctxSignedIn, cardsrelay: cardsrelaySignedIn };
    if (forgetSignedOutOrders(client, walletId, signedIn, activeOrder?.provider ?? null)) setActiveOrder(null);
  }, [client, walletId, piggySignedIn, ctxSignedIn, cardsrelaySignedIn, activeOrder?.provider]);

  const piggyCatalogReady = !piggySignedIn || piggyCatalog.isFetched;

  const allMerchants = useMemo(
    () =>
      mergeMerchants(
        ctxEnabled && isUs ? (ctxMerchants.data ?? []) : [],
        piggySignedIn && isUs ? (piggyBrands.data ?? []) : [],
        piggySignedIn && isUs ? (piggyCatalog.data ?? []) : [],
        bitrefillSupported ? (bitrefillMerchants.data ?? []) : [],
        cardsrelaySupported && isUs ? (cardsrelayMerchants.data ?? []) : [],
      ),
    [
      cardsrelaySupported,
      cardsrelayMerchants.data,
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
        cardsrelaySignedIn ? (cardsrelayOrders.data ?? []) : [],
      ),
    [piggySignedIn, piggyOrders.data, ctxSignedIn, ctxOrders.data, bitrefillSupported, bitrefillOrders.data, cardsrelaySignedIn, cardsrelayOrders.data],
  );

  const { pinned, hasFavorites, rest } = useMemo(
    () => search.trim()
      ? { pinned: [], hasFavorites: false, rest: visibleMerchants }
      : merchantSections(visibleMerchants, allOrders, favorites),
    [visibleMerchants, allOrders, favorites, search],
  );

  // PiggyCards-only mode before sign-in: show account setup/sign-in directly.
  if (piggySupported && !ctxEnabled && !bitrefillSupported && !cardsrelaySupported && !piggySignedIn) {
    if (piggyAccount.isPending) {
      return <LoadingState testId="gift-account-loading" text={t("giftCards.checkingAccount")} />;
    }
    if (!piggyAccount.data) {
      return (
        <section className="card-l1 gift-panel form-stack">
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
      || (bitrefillSupported && bitrefillMerchants.isPending)
      || (cardsrelaySupported && isUs && cardsrelayMerchants.isPending));
  const failedCatalogs = [
    ctxEnabled && isUs && ctxMerchants.isError
      ? { provider: t("giftCards.ctxName"), message: problem(ctxMerchants.error, t("giftCards.ctx.providerError")), retry: ctxMerchants.refetch }
      : null,
    piggySignedIn && isUs && piggyBrands.isError
      ? { provider: t("giftCards.piggyName"), message: problem(piggyBrands.error, t("giftCards.providerError")), retry: piggyBrands.refetch }
      : null,
    bitrefillSupported && bitrefillMerchants.isError
      ? { provider: t("giftCards.bitrefillName"), message: problem(bitrefillMerchants.error, t("giftCards.bitrefill.providerError")), retry: bitrefillMerchants.refetch }
      : null,
    cardsrelaySupported && isUs && cardsrelayMerchants.isError
      ? { provider: t("giftCards.cardsrelayName"), message: problem(cardsrelayMerchants.error, t("giftCards.cardsrelay.providerError")), retry: cardsrelayMerchants.refetch }
      : null,
  ].filter((catalog) => catalog !== null);

  const visibleOrder =
    activeOrder &&
    ((activeOrder.provider === "piggy" && piggySignedIn) ||
      (activeOrder.provider === "ctx" && ctxSignedIn) ||
      (activeOrder.provider === "bitrefill" && bitrefillSupported) ||
      (activeOrder.provider === "cardsrelay" && cardsrelaySignedIn))
      ? activeOrder
      : null;

  const hasDetail = visibleOrder !== null || (tab === "shop" && selectedMerchant !== null);
  const merchantGrid = (merchants: UnifiedMerchant[], testId: string) => (
    <ul className="gift-grid" data-testid={testId}>
      {merchants.map((merchant) => {
        const favorite = favorites.has(merchant.key);
        const selected = selectedMerchant?.key === merchant.key && activeOrder === null;
        const rangeLabel =
          merchant.minCents !== null && merchant.maxCents !== null
            ? merchant.minCents === merchant.maxCents
              ? chipMoney(merchant.minCents, merchant.currency)
              : `${chipMoney(merchant.minCents, merchant.currency)}–${chipMoney(merchant.maxCents, merchant.currency)}`
            : merchant.currency !== "USD"
              ? merchant.currency
              : null;
        return (
          <li key={merchant.key}>
            <button
              type="button"
              className={`gift-merchant-card${selected ? " is-selected" : ""}`}
              aria-pressed={selected}
              data-testid={`gift-merchant-${merchant.key}`}
              onClick={() => {
                setSelectedKey(merchant.key);
                setActiveOrder(null);
              }}
            >
              <MerchantLogo
                walletId={walletId}
                networkDir={network.dirName}
                merchant={merchant}
                piggySignedIn={piggySignedIn}
                piggyCatalogReady={piggyCatalogReady}
              />
              <span className="gift-merchant-info">
                <span className="gift-merchant-name">{merchant.name}</span>
                <MerchantProviders merchant={merchant} />
                {(merchant.bestDiscountBps > 0 || rangeLabel) && (
                  <span className="gift-merchant-meta">
                    {merchant.bestDiscountBps > 0 && (
                      <span className="gift-discount-pill">
                        {t("giftCards.saveBadge", { percent: formatDiscountBps(merchant.bestDiscountBps) })}
                      </span>
                    )}
                    {rangeLabel && <span className="gift-merchant-range">{rangeLabel}</span>}
                  </span>
                )}
              </span>
            </button>
            <button
              type="button"
              className="gift-star"
              aria-label={t("giftCards.favoriteMerchant", { merchant: merchant.name })}
              aria-pressed={favorite}
              title={t(favorite ? "giftCards.removeFavorite" : "giftCards.addFavorite")}
              ref={(button) => {
                if (button && focusStar.current === merchant.key) {
                  focusStar.current = null;
                  button.focus();
                }
              }}
              onClick={(event) => {
                if (event.detail === 0) focusStar.current = merchant.key;
                toggleFavorite(merchant.key);
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill={favorite ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                <path d="m12 2 3.1 6.4 7 1-5.1 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5.1-5 7-1Z" />
              </svg>
            </button>
          </li>
        );
      })}
    </ul>
  );

  const anySignedIn = piggySignedIn || ctxSignedIn || bitrefillSignedIn || cardsrelaySignedIn;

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
                setFavorites(readGiftFavorites(giftFavoritesKey(walletId, network.dirName, e.target.value)));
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
            onClick={() => {
              setShowAccounts(true);
              if (piggySignedIn) void piggyAccount.refetch();
              if (ctxSignedIn) void ctxAccount.refetch();
              if (cardsrelaySignedIn) void cardsrelayAccount.refetch();
            }}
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
              <AccountReadError
                name={t("giftCards.piggyName")}
                message={problem(piggyAccount.error, t("giftCards.providerError"))}
                fetching={piggyAccount.isFetching}
                retry={() => void piggyAccount.refetch()}
              />
            )}
            {ctxEnabled && ctxAccount.data && (
              <CtxAccountPanel walletId={walletId} status={ctxAccount.data} />
            )}
            {ctxEnabled && ctxAccount.isError && (
              <AccountReadError
                name={t("giftCards.ctxName")}
                message={problem(ctxAccount.error, t("giftCards.ctx.providerError"))}
                fetching={ctxAccount.isFetching}
                retry={() => void ctxAccount.refetch()}
              />
            )}
            {cardsrelaySupported && cardsrelayAccount.data && (
              <CardsRelayAccountPanel walletId={walletId} status={cardsrelayAccount.data} />
            )}
            {cardsrelaySupported && cardsrelayAccount.isError && (
              <AccountReadError
                name={t("giftCards.cardsrelayName")}
                message={problem(cardsrelayAccount.error, t("giftCards.cardsrelay.providerError"))}
                fetching={cardsrelayAccount.isFetching}
                retry={() => void cardsrelayAccount.refetch()}
              />
            )}
            {bitrefillSupported && bitrefillAccount.data && (
              <BitrefillAccountPanel walletId={walletId} status={bitrefillAccount.data} />
            )}
            {bitrefillSupported && bitrefillAccount.isError && (
              <AccountReadError
                name={t("giftCards.bitrefillName")}
                message={problem(bitrefillAccount.error, t("giftCards.bitrefill.providerError"))}
                fetching={bitrefillAccount.isFetching}
                retry={() => void bitrefillAccount.refetch()}
              />
            )}
          </div>
        </Sheet>
      )}

      {piggySupported && (ctxEnabled || bitrefillSupported || cardsrelaySupported) && isUs && !piggySignedIn && !piggyAccount.isPending && !showAccounts && tab === "shop" && (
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
              {failedCatalogs.length > 0 && (
                <div className="gift-banner" data-testid="gift-catalog-error">
                  <div role="status">
                    {failedCatalogs.map(({ provider, message }) => (
                      <p key={provider}>{t("giftCards.catalogUnavailable", { provider, detail: message })}</p>
                    ))}
                  </div>
                  <DashButton variant="tintedBlue" size="small" onClick={() => failedCatalogs.forEach(({ retry }) => void retry())}>
                    {t("giftCards.retry")}
                  </DashButton>
                </div>
              )}
              {!catalogLoading && failedCatalogs.length === 0 && visibleMerchants.length === 0 && (
                <EmptyState
                  art="search"
                  title={t("giftCards.noMatches")}
                  testId="gift-no-matches"
                />
              )}
              {visibleMerchants.length > 0 && (
                <>
                  <div className="gift-subbar">
                    {pinned.length > 0 && <h3>{t(hasFavorites ? "giftCards.favorites" : "giftCards.recent")}</h3>}
                    <span className="gift-subbar-meta">{t("giftCards.merchantCount", { count: visibleMerchants.length })}</span>
                  </div>
                  {pinned.length > 0 && merchantGrid(pinned, "gift-pinned-grid")}
                  {pinned.length > 0 && rest.length > 0 && <h3 className="gift-more">{t("giftCards.moreMerchants")}</h3>}
                  {rest.length > 0 && merchantGrid(rest, "gift-merchant-grid")}
                </>
              )}
            </>
          ) : (
            (() => {
              const ordersLoading =
                (piggySignedIn && piggyOrders.isPending)
                || (ctxSignedIn && ctxOrders.isPending)
                || (bitrefillSupported && bitrefillOrders.isPending)
                || (cardsrelaySignedIn && cardsrelayOrders.isPending);
              const ordersError =
                (piggySignedIn && piggyOrders.isError ? problem(piggyOrders.error, t("giftCards.providerError")) : null) ??
                (ctxSignedIn && ctxOrders.isError ? problem(ctxOrders.error, t("giftCards.ctx.providerError")) : null) ??
                (bitrefillSupported && bitrefillOrders.isError ? problem(bitrefillOrders.error, t("giftCards.bitrefill.providerError")) : null) ??
                (cardsrelaySignedIn && cardsrelayOrders.isError ? problem(cardsrelayOrders.error, t("giftCards.cardsrelay.providerError")) : null);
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
            initialCardsRelayOrder={visibleOrder.initialCardsRelayOrder}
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
            network={network}
            piggyCatalogReady={piggyCatalogReady}
            ctxAccount={ctxAccount.data ?? null}
            piggyAccount={piggyAccount.data ?? null}
            piggyStored={piggyStored.data ?? []}
            bitrefillAccount={bitrefillAccount.data ?? null}
            cardsrelayAccount={cardsrelayAccount.data ?? null}
            onClose={() => setSelectedKey(null)}
            onOrderCreated={(created) => {
              setActiveOrder(created);
              void client.invalidateQueries({ queryKey: [QUERY_ROOT[created.provider], walletId, "orders"] });
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
