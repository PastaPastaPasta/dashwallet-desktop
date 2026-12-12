// Gift cards inside Spend & buy. There is no catalog of their own: the providers' merchants join
// the Stores list (`useGiftCatalog`), a merchant's card starts a purchase (`GiftBuyPane`), and My
// gift cards (`MyGiftCards`) holds the cards bought and the providers' accounts.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { isAppError } from "../../api/backend";
import type { BitrefillOrder, CtxOrder, GiftOrder, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { navigate, useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { EmptyState, LoadingState } from "../../components/history";
import { Sheet } from "../../components/sheet";
import { monogramTone } from "../../explore/model";
import { systemRegionLocale, useT } from "../../i18n";
import { BitrefillAccountPanel, CtxAccountPanel, PiggyAccountPanel } from "./AccountForms";
import { MerchantLogo } from "./MerchantLogo";
import { combineOrders, findMerchantForOrder, forgetSignedOutOrders, formatMoney, merchantInitials, mergeMerchants, SUPPORTED_COUNTRIES, type ProviderId, type UnifiedMerchant } from "./model";
import { OrderPane } from "./OrderPane";
import { ProviderIdentity } from "./ProviderIdentity";
import { PurchasePane } from "./PurchasePane";
import "./giftCards.css";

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

// ------------------------------------------------------------------ country

/** The country whose gift cards Bitrefill lists (CTX and PiggyCards sell US cards only): the
 * system's region when supported, else the US; chosen in the Stores filters, kept for the run. */
let country: string = (() => {
  try {
    const region = new Intl.Locale(systemRegionLocale() ?? "en-US").region;
    return SUPPORTED_COUNTRIES.some((c) => c.code === region) ? region! : "US";
  } catch {
    return "US";
  }
})();
const countryWatchers = new Set<() => void>();

export function setGiftCountry(code: string) {
  country = code;
  for (const w of countryWatchers) w();
}

export function useGiftCountry(): string {
  return useSyncExternalStore(
    (w) => {
      countryWatchers.add(w);
      return () => void countryWatchers.delete(w);
    },
    () => country,
    () => country,
  );
}

// ------------------------------------------------------------------ the catalog

/** The providers on for this network, their accounts, their merchants merged into one list,
 * and the cards bought. React Query shares each read between the screens that ask for it. */
export function useGiftCatalog(wallet: WalletSummary, network: NetworkInfo) {
  const t = useT();
  const b = useBackend();
  const { walletId } = wallet;
  const where = useGiftCountry();
  const piggySupported = useUi((s) => s.prefs.giftCardsNetworks.includes(network.dirName)) && network.kind === "mainnet";
  const ctxEnabled = useUi((s) => s.prefs.ctxGiftCardsNetworks.includes(network.dirName));
  const bitrefillSupported = useUi((s) => s.prefs.bitrefillGiftCardsNetworks.includes(network.dirName)) && network.kind === "mainnet";
  const isUs = where === "US";

  const piggyAccount = useQuery({ queryKey: ["giftCards", walletId, "account"], queryFn: () => b.giftCardAccount(walletId), enabled: piggySupported, gcTime: 0, retry: false });
  const piggyStored = useQuery({ queryKey: ["giftCards", walletId, "accounts"], queryFn: () => b.giftCardAccounts(walletId), enabled: piggySupported, gcTime: 0, retry: false });
  const ctxAccount = useQuery({ queryKey: ["ctxGiftCards", walletId, "account"], queryFn: () => b.ctxGiftCardAccount(walletId), enabled: ctxEnabled, gcTime: 0, retry: false });
  const bitrefillAccount = useQuery({ queryKey: ["bitrefillGiftCards", walletId, "account"], queryFn: () => b.bitrefillGiftCardAccount(walletId), enabled: bitrefillSupported, gcTime: 0, retry: false });

  const piggySignedIn = piggySupported && piggyAccount.data?.kind === "signedIn";
  const ctxSignedIn = ctxEnabled && ctxAccount.data?.kind === "signedIn";
  const bitrefillSignedIn = bitrefillSupported && bitrefillAccount.data?.kind === "signedIn";

  const ctxMerchants = useQuery({ queryKey: ["ctxGiftCards", network.dirName, "merchants"], queryFn: () => b.ctxGiftCardMerchants(), enabled: ctxEnabled && isUs, staleTime: 5 * 60_000, retry: false });
  const piggyBrands = useQuery({ queryKey: ["giftCards", walletId, "brands"], queryFn: () => b.giftCardBrands(walletId), enabled: piggySignedIn && isUs, staleTime: 5 * 60_000, retry: false });
  const piggyCatalog = useQuery({ queryKey: ["giftCards", walletId, "catalog"], queryFn: () => b.giftCardCatalog(walletId), enabled: piggySignedIn && isUs, staleTime: 5 * 60_000, retry: false });
  const bitrefillMerchants = useQuery({
    queryKey: ["bitrefillGiftCards", network.dirName, walletId, "merchants", where],
    queryFn: () => b.bitrefillGiftCardMerchants(walletId, where),
    enabled: bitrefillSupported,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const piggyOrders = useQuery({ queryKey: ["giftCards", walletId, "orders"], queryFn: () => b.giftCardOrders(walletId), enabled: piggySignedIn, gcTime: 0, retry: false });
  const ctxOrders = useQuery({ queryKey: ["ctxGiftCards", walletId, "orders"], queryFn: () => b.ctxGiftCardOrders(walletId), enabled: ctxSignedIn, gcTime: 0, retry: false });
  const bitrefillOrders = useQuery({ queryKey: ["bitrefillGiftCards", walletId, "orders"], queryFn: () => b.bitrefillGiftCardOrders(walletId), enabled: bitrefillSupported, gcTime: 0, retry: false });

  const merchants = useMemo(
    () =>
      mergeMerchants(
        ctxEnabled && isUs ? (ctxMerchants.data ?? []) : [],
        piggySignedIn && isUs ? (piggyBrands.data ?? []) : [],
        piggySignedIn && isUs ? (piggyCatalog.data ?? []) : [],
        bitrefillSupported ? (bitrefillMerchants.data ?? []) : [],
      ),
    [ctxEnabled, isUs, ctxMerchants.data, piggySignedIn, piggyBrands.data, piggyCatalog.data, bitrefillSupported, bitrefillMerchants.data],
  );
  const orders = useMemo(
    () => combineOrders(piggySignedIn ? (piggyOrders.data ?? []) : [], ctxSignedIn ? (ctxOrders.data ?? []) : [], bitrefillSupported ? (bitrefillOrders.data ?? []) : []),
    [piggySignedIn, piggyOrders.data, ctxSignedIn, ctxOrders.data, bitrefillSupported, bitrefillOrders.data],
  );

  const failed = [
    ctxEnabled && isUs && ctxMerchants.isError ? { provider: t("giftCards.ctxName"), message: problem(ctxMerchants.error, t("giftCards.ctx.providerError")), retry: ctxMerchants.refetch } : null,
    piggySignedIn && isUs && piggyBrands.isError ? { provider: t("giftCards.piggyName"), message: problem(piggyBrands.error, t("giftCards.providerError")), retry: piggyBrands.refetch } : null,
    bitrefillSupported && bitrefillMerchants.isError
      ? { provider: t("giftCards.bitrefillName"), message: problem(bitrefillMerchants.error, t("giftCards.bitrefill.providerError")), retry: bitrefillMerchants.refetch }
      : null,
  ].filter((f) => f !== null);

  return {
    on: piggySupported || ctxEnabled || bitrefillSupported,
    piggySupported,
    ctxEnabled,
    bitrefillSupported,
    piggySignedIn,
    ctxSignedIn,
    bitrefillSignedIn,
    piggyAccount,
    piggyStored,
    ctxAccount,
    bitrefillAccount,
    merchants,
    loading: (ctxEnabled && isUs && ctxMerchants.isPending) || (piggySignedIn && isUs && piggyBrands.isPending) || (bitrefillSupported && bitrefillMerchants.isPending),
    failed,
    piggyCatalogReady: !piggySignedIn || piggyCatalog.isFetched,
    orders,
    ordersLoading: (piggySignedIn && piggyOrders.isPending) || (ctxSignedIn && ctxOrders.isPending) || (bitrefillSupported && bitrefillOrders.isPending),
    ordersError:
      (piggySignedIn && piggyOrders.isError ? problem(piggyOrders.error, t("giftCards.providerError")) : null) ??
      (ctxSignedIn && ctxOrders.isError ? problem(ctxOrders.error, t("giftCards.ctx.providerError")) : null) ??
      (bitrefillSupported && bitrefillOrders.isError ? problem(bitrefillOrders.error, t("giftCards.bitrefill.providerError")) : null),
  };
}

export type GiftCatalog = ReturnType<typeof useGiftCatalog>;

/** The order open in a pane, dropped (with its cached voucher) when its provider signs out or
 * switches accounts. */
function useActiveOrder(catalog: GiftCatalog, walletId: string) {
  const client = useQueryClient();
  const [active, setActive] = useState<ActiveOrder | null>(null);
  const piggyEmail = catalog.piggySignedIn && catalog.piggyAccount.data?.kind === "signedIn" ? catalog.piggyAccount.data.email : null;
  const ctxEmail = catalog.ctxSignedIn && catalog.ctxAccount.data?.kind === "signedIn" ? catalog.ctxAccount.data.email : null;
  const prevPiggy = useRef(piggyEmail);
  const prevCtx = useRef(ctxEmail);
  const prevBitrefill = useRef(catalog.bitrefillSignedIn);
  useEffect(() => {
    if (prevPiggy.current === piggyEmail) return;
    prevPiggy.current = piggyEmail;
    setActive((cur) => (cur?.provider === "piggy" ? null : cur));
    client.removeQueries({ queryKey: ["giftCards", walletId, "detail"] });
  }, [piggyEmail, walletId, client]);
  useEffect(() => {
    if (prevCtx.current === ctxEmail) return;
    prevCtx.current = ctxEmail;
    setActive((cur) => (cur?.provider === "ctx" ? null : cur));
    client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "detail"] });
  }, [ctxEmail, walletId, client]);
  useEffect(() => {
    if (prevBitrefill.current && !catalog.bitrefillSignedIn) {
      setActive((cur) => (cur?.provider === "bitrefill" ? null : cur));
      client.removeQueries({ queryKey: ["bitrefillGiftCards", walletId, "detail"] });
    }
    prevBitrefill.current = catalog.bitrefillSignedIn;
  }, [catalog.bitrefillSignedIn, walletId, client]);
  useEffect(() => {
    if (forgetSignedOutOrders(client, walletId, { piggy: catalog.piggySignedIn, ctx: catalog.ctxSignedIn }, active?.provider ?? null)) setActive(null);
  }, [client, walletId, catalog.piggySignedIn, catalog.ctxSignedIn, active?.provider]);
  const visible =
    active && ((active.provider === "piggy" && catalog.piggySignedIn) || (active.provider === "ctx" && catalog.ctxSignedIn) || (active.provider === "bitrefill" && catalog.bitrefillSupported)) ? active : null;
  const created = (order: ActiveOrder) => {
    setActive(order);
    const root = order.provider === "ctx" ? "ctxGiftCards" : order.provider === "bitrefill" ? "bitrefillGiftCards" : "giftCards";
    void client.invalidateQueries({ queryKey: [root, walletId, "orders"] });
  };
  return { active: visible, setActive, created };
}

// ------------------------------------------------------------------ accounts

function AccountReadError({ name, message, fetching, retry }: { name: string; message: string; fetching: boolean; retry: () => void }) {
  const t = useT();
  return (
    <div className="card-l1 gift-panel form-stack">
      <h3>{name}</h3>
      <p className="form-problem" role="alert">
        {message}
      </p>
      <div className="gift-actions">
        <DashButton variant="tintedBlue" size="small" disabled={fetching} onClick={retry}>
          {t("giftCards.retry")}
        </DashButton>
      </div>
    </div>
  );
}

/** Each provider's account: sign in, sign out, switch. */
export function GiftAccountsSheet({ wallet, catalog, onClose, returnFocus }: { wallet: WalletSummary; catalog: GiftCatalog; onClose: () => void; returnFocus?: () => HTMLElement | null }) {
  const t = useT();
  const { walletId } = wallet;
  const c = catalog;
  return (
    <Sheet title={t("giftCards.accounts")} width="medium" testId="gift-accounts-drawer" returnFocus={returnFocus} onClose={onClose}>
      <div className="gift-accounts-sheet">
        {c.piggySupported && c.piggyAccount.data && <PiggyAccountPanel walletId={walletId} status={c.piggyAccount.data} stored={c.piggyStored.data ?? []} />}
        {c.piggySupported && c.piggyAccount.isError && (
          <AccountReadError name={t("giftCards.piggyName")} message={problem(c.piggyAccount.error, t("giftCards.providerError"))} fetching={c.piggyAccount.isFetching} retry={() => void c.piggyAccount.refetch()} />
        )}
        {c.ctxEnabled && c.ctxAccount.data && <CtxAccountPanel walletId={walletId} status={c.ctxAccount.data} />}
        {c.ctxEnabled && c.ctxAccount.isError && (
          <AccountReadError name={t("giftCards.ctxName")} message={problem(c.ctxAccount.error, t("giftCards.ctx.providerError"))} fetching={c.ctxAccount.isFetching} retry={() => void c.ctxAccount.refetch()} />
        )}
        {c.bitrefillSupported && c.bitrefillAccount.data && <BitrefillAccountPanel walletId={walletId} status={c.bitrefillAccount.data} />}
        {c.bitrefillSupported && c.bitrefillAccount.isError && (
          <AccountReadError
            name={t("giftCards.bitrefillName")}
            message={problem(c.bitrefillAccount.error, t("giftCards.bitrefill.providerError"))}
            fetching={c.bitrefillAccount.isFetching}
            retry={() => void c.bitrefillAccount.refetch()}
          />
        )}
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ buying

/** Buying one merchant's gift card, from its card in Stores: the purchase, then the order it made.
 * A window shows it beside the list; a phone covers the list with it. */
export function GiftBuyPane({
  wallet,
  network,
  merchant,
  onClose,
  onOtherStore,
  details,
}: {
  wallet: WalletSummary;
  network: NetworkInfo;
  merchant: UnifiedMerchant;
  onClose: () => void;
  onOtherStore?: () => void;
  /** Where the merchant is, under its purchase (Stores' directory). */
  details?: ReactNode;
}) {
  const catalog = useGiftCatalog(wallet, network);
  const { active, setActive, created } = useActiveOrder(catalog, wallet.walletId);
  // The catalog may re-read while buying: the newest copy of this merchant, else the one chosen.
  const current = catalog.merchants.find((m) => m.key === merchant.key) ?? merchant;
  if (active)
    return (
      <OrderPane
        key={`${active.provider}:${active.id}`}
        walletId={wallet.walletId}
        provider={active.provider}
        orderId={active.id}
        preview={active.preview}
        initialPiggyOrder={active.initialPiggyOrder}
        initialCtxOrder={active.initialCtxOrder}
        initialBitrefillOrder={active.initialBitrefillOrder}
        network={network}
        merchants={catalog.merchants}
        piggySignedIn={catalog.piggySignedIn}
        piggyCatalogReady={catalog.piggyCatalogReady}
        onClose={onClose}
        onBuyAgain={() => setActive(null)}
        onOtherStore={onOtherStore}
      />
    );
  return (
    <PurchasePane
      key={current.key}
      merchant={current}
      wallet={wallet}
      network={network}
      piggyCatalogReady={catalog.piggyCatalogReady}
      ctxAccount={catalog.ctxAccount.data ?? null}
      piggyAccount={catalog.piggyAccount.data ?? null}
      piggyStored={catalog.piggyStored.data ?? []}
      bitrefillAccount={catalog.bitrefillAccount.data ?? null}
      onClose={onClose}
      onOrderCreated={created}
      details={details}
    />
  );
}

// ------------------------------------------------------------------ my gift cards

/** The cards bought, newest first, each opening its voucher (and "Buy again" its purchase); the
 * providers' accounts behind Accounts. With every provider off, the way to turn them on. */
export function MyGiftCards({ wallet, network, onOtherStore }: { wallet: WalletSummary; network: NetworkInfo; onOtherStore?: () => void }) {
  const t = useT();
  const catalog = useGiftCatalog(wallet, network);
  const { active, setActive } = useActiveOrder(catalog, wallet.walletId);
  const [accounts, setAccounts] = useState(false);
  const [again, setAgain] = useState<UnifiedMerchant | null>(null);
  const accountsButton = useRef<HTMLButtonElement>(null);
  const { walletId } = wallet;
  const c = catalog;

  if (!c.on)
    return (
      <div className="gift-banner" data-testid="gift-unavailable">
        <p>{t("giftCards.unavailable")}</p>
        <DashButton variant="tintedBlue" size="small" onClick={openGiftCardSettings}>
          {t("giftCards.openSettings")}
        </DashButton>
      </div>
    );

  const anySignedIn = c.piggySignedIn || c.ctxSignedIn || c.bitrefillSignedIn;
  if (again)
    return (
      <div className="gift-body has-detail">
        <GiftBuyPane wallet={wallet} network={network} merchant={again} onClose={() => setAgain(null)} onOtherStore={onOtherStore} />
      </div>
    );
  return (
    <div className="gift-layout" data-testid="gift-cards">
      <div className="gift-toolbar">
        <div className="gift-toolbar-controls">
          <DashButton
            ref={accountsButton}
            variant="tintedGray"
            size="small"
            className="gift-accounts-btn"
            aria-haspopup="dialog"
            data-testid="gift-accounts-toggle"
            onClick={() => {
              setAccounts(true);
              if (c.piggySignedIn) void c.piggyAccount.refetch();
              if (c.ctxSignedIn) void c.ctxAccount.refetch();
            }}
          >
            <span className={`gift-status-dot${anySignedIn ? " is-active" : ""}`} aria-hidden="true" />
            {t("giftCards.accounts")}
          </DashButton>
        </div>
      </div>
      {accounts && <GiftAccountsSheet wallet={wallet} catalog={c} onClose={() => setAccounts(false)} returnFocus={() => accountsButton.current} />}
      <div className={`gift-body${active ? " has-detail" : ""}`}>
        <div className="gift-list-pane">
          {c.ordersLoading && c.orders.length === 0 && <LoadingState testId="gift-orders-loading" text={t("giftCards.loadingOrder")} />}
          {c.ordersError && (
            <p className="form-problem" role="alert">
              {c.ordersError}
            </p>
          )}
          {!c.ordersLoading && !c.ordersError && c.orders.length === 0 && <EmptyState title={t("giftCards.myCards")} message={t("giftCards.noOrders")} testId="gift-orders-empty" />}
          {c.orders.length > 0 && (
            <ul className="gift-orders-list" data-testid="gift-orders-list">
              {c.orders.map((order) => {
                const selected = active?.provider === order.provider && active.id === order.id;
                const matched = findMerchantForOrder(order.merchantName, c.merchants);
                const expired =
                  !order.hasTxid && !order.paymentUnknown && (!order.statusHint || order.statusHint === "awaitingPayment") && (order.expiresAt === 0 || order.expiresAt * 1000 <= Date.now());
                const formatted = order.cents !== null ? formatMoney(order.cents, order.currency) : null;
                return (
                  <li key={order.key}>
                    <button
                      type="button"
                      className={`gift-order-row${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      data-testid={`gift-order-${order.id}`}
                      onClick={() => setActive({ provider: order.provider, id: order.id, preview: { merchantName: order.merchantName, cents: order.cents, currency: order.currency } })}
                    >
                      {matched ? (
                        <MerchantLogo walletId={walletId} networkDir={network.dirName} merchant={matched} piggySignedIn={c.piggySignedIn} piggyCatalogReady={c.piggyCatalogReady} />
                      ) : (
                        <span className={`gift-logo-tile is-fallback tone-${monogramTone(order.merchantName)}`} aria-hidden="true">
                          {merchantInitials(order.merchantName)}
                        </span>
                      )}
                      <span className="gift-order-row-main">
                        <span className="gift-order-row-title">{order.merchantName}</span>
                        <ProviderIdentity provider={order.provider} />
                        <span className="gift-order-row-sub">
                          {expired ? `${t("giftCards.expiredStatus")} · ` : order.statusHint ? `${t(`giftCards.status.${order.statusHint}`)} · ` : ""}
                          <span className="mono">{order.id}</span>
                        </span>
                      </span>
                      <span className="gift-order-row-end">
                        {formatted !== null && (
                          <span className="gift-order-row-amount">
                            {formatted}
                            {!formatted.toUpperCase().includes(order.currency.toUpperCase()) && (
                              <>
                                {" "}
                                <span className="gift-order-row-currency">{order.currency}</span>
                              </>
                            )}
                          </span>
                        )}
                        <span className="gift-order-row-chevron" aria-hidden="true">
                          ›
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {active && (
          <OrderPane
            key={`${active.provider}:${active.id}`}
            walletId={walletId}
            provider={active.provider}
            orderId={active.id}
            preview={active.preview}
            initialPiggyOrder={active.initialPiggyOrder}
            initialCtxOrder={active.initialCtxOrder}
            initialBitrefillOrder={active.initialBitrefillOrder}
            network={network}
            merchants={c.merchants}
            piggySignedIn={c.piggySignedIn}
            piggyCatalogReady={c.piggyCatalogReady}
            onClose={() => setActive(null)}
            onBuyAgain={(merchantKey) => {
              const m = c.merchants.find((x) => x.key === merchantKey);
              setActive(null);
              if (m) setAgain(m);
            }}
            onOtherStore={onOtherStore}
          />
        )}
      </div>
    </div>
  );
}
