import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isAppError } from "../../api/backend";
import type { DexAsset, DexOrder, DexQuote, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { lockGeneration } from "../../api/lockGate";
import { keys, useBackend, useDexAssets, useLockStatus, usePaymentPending, usePlainSpendable, useSellEstimate } from "../../api/queries";
import { closeSendDraft } from "../../api/send";
import { navigate, openActivity, ui, useUi, type DexPrefill } from "../../app/ui";
import { useDebounced } from "../../app/useDebounced";
import { useBackHandler } from "../../app/navigation";
import { ActionBar } from "../../components/ActionBar";
import { CopyIconButton } from "../../components/copy";
import { FoldOnPhone } from "../../components/adaptive";
import { AddressLine } from "../../components/AddressLine";
import { useCompact } from "../../app/layout";
import { AmountInput } from "../../components/AmountInput";
import { DashButton, Icon } from "../../components/basics";
import { DetailRow } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { QrCode, QrPlaceholder } from "../../components/qr";
import { showToast } from "../../components/toast";
import { validateDexAddress } from "../../dex/address";
import { dashStringToDuffs, dexAmountProblem, normalizeDecimalInput, receiveInput } from "../../dex/amount";
import { AssetIcon } from "../../dex/AssetIcon";
import { buyDepositStatus, buyRefreshOffered, quoteLive } from "../../dex/expiry";
import { resolveCatalogAsset } from "../../dex/link";
import { quoteSellMax, sellMaxError } from "../../dex/max";
import { acknowledgeSell, modeAfterResult, modeAfterSend, pinReviewed, SellDeposit, sellDepositPending, sellKey, subscribeSellDeposits, unsettledSell, SWAP_DRAFT_CLOSED, type ReviewedSell, type SellMode, type SellSent } from "../../dex/sell";
import { amountAfterAssetChange, assetContract, defaultBuyAsset, isCanonicalAsset, pickerRows, sameAssetId } from "../../dex/picker";
import { buildDepositUri } from "../../dex/uri";
import { ENTRY_TEXT } from "../../fiat/entryText";
import { useFiat } from "../../fiat/rates";
import { display, useDisplay } from "../../format/display";
import { pendingShortfall } from "../../format/spendable";
import { useT, type Translate } from "../../i18n";
import { Page } from "../Routes";
import { ConfirmSheet } from "../pay/ConfirmSheet";
import { ExternalAmountFields, useDenominationSwitch, useExternalUnits } from "../pay/ExternalAmountFields";
import { buildExternalPricing, duffsToUnitInput, fiatAmountToDuffs, formatExternalSecondary, type ExternalUnit } from "../pay/externalAmount";
import { draftSpec, FormField, useEstimate, usePaySheets } from "../pay/form";
import { confirmedOf, DEFAULT_ADVANCED, failureText } from "../pay/model";
import { ResultSheet, SendingSheet } from "../pay/ResultSheet";
import type { DraftSpec } from "../pay/useDraft";
import "./dex.css";

type Mode =
  | { kind: "portal" }
  | { kind: "sell"; step: "amount" | "destination" | "review" }
  | { kind: "buy"; step: "amount" | "refund" | "deposit" }
  | SellMode;

const ACTIVE_STATUSES = new Set<DexOrder["status"]>(["awaitingDeposit", "pending", "swapping"]);
const ACTIVE_ORDER_POLL_MS = 5_000;
const POLL_INTERVAL_MS = 30_000;

function errText(e: unknown, fallback: string): string {
  return isAppError(e) ? e.message : fallback;
}

function amountProblemText(t: Translate, text: string, symbol: string, decimals: number): string | null {
  switch (dexAmountProblem(text, decimals)) {
    case null:
      return null;
    case "notNumber":
      return t("dex.amount.notNumber");
    case "comma":
      return t("dex.amount.comma");
    case "tooManyDecimals":
      return t("dex.amount.tooManyDecimals", { symbol, count: decimals });
    case "notPositive":
      return t("dex.amount.notPositive");
  }
}

function duffsToDashString(duffs: number): string {
  const whole = Math.floor(duffs / 100_000_000);
  const frac = String(duffs % 100_000_000).padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

function fmtUsd(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (price >= 1000) return `$${Math.round(price).toLocaleString("en-US")}`;
  if (price >= 1) return `$${price.toFixed(2)}`;
  return `$${price.toFixed(4)}`;
}

function fmtDuration(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "—";
  if (seconds < 60) return `~${seconds}s`;
  const mins = Math.max(1, Math.round(seconds / 60));
  return `~${mins} min`;
}

function fmtCountdown(expiresAt: number | null, nowSec: number): string | null {
  if (!expiresAt) return null;
  const diff = expiresAt - nowSec;
  if (diff <= 0) return null;
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** False once the quote's expiry passes; re-renders at that moment. */
function useQuoteLive(expiresAt: number | null | undefined): boolean {
  const [now, setNow] = useState(() => Date.now());
  const live = quoteLive(expiresAt, now);
  useEffect(() => {
    if (!live || expiresAt == null) return;
    const ms = expiresAt * 1000 - Date.now();
    if (ms <= 0) {
      setNow(Date.now());
      return;
    }
    const id = window.setTimeout(() => setNow(Date.now()), Math.min(ms + 50, 2_147_483_647));
    return () => window.clearTimeout(id);
  }, [expiresAt, live]);
  return live;
}

/** Custom DraftApi for Dash DEX Sell swaps using `dexPrepareSellDraft` (supports optional Maya OP_RETURN memo):
 * the deposit of the reviewed quote, broadcast once at most. */
function useDexSellDraft(walletId: string, locked: boolean, reviewed: ReviewedSell | null, onSent: (sent: SellSent) => void) {
  const b = useBackend();
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  const lockedNow = useRef(locked);
  lockedNow.current = locked;
  const attempt = useMemo(() => {
    if (!reviewed) return null;
    return {
      deposit: new SellDeposit(b, walletId, reviewed, (sent) => onSentRef.current(sent)),
      broadcasts: new Set<Promise<unknown>>(),
      txids: new Map<number, string>(),
      attempted: new Set<number>(),
      dismissed: false,
      retired: false,
      grantGeneration: null as number | null,
      /** Another wallet was shown since authorization began (even if this one is shown again). */
      walletSwitched: false,
      unwatch: null as (() => void) | null,
    };
  }, [b, walletId, reviewed]);
  const expiresAt = reviewed?.expiresAt ?? null;

  const close = useCallback(async () => {
    if (!attempt) return;
    const pending = attempt.deposit.retire();
    if (!pending) return;
    const handle = await pending.catch(() => null);
    if (handle === null) return;
    const running = [...attempt.broadcasts];
    await Promise.allSettled(running);
    try {
      const { warning } = await closeSendDraft(handle, running.length > 0);
      if (warning) showToast(warning);
    } catch {
      // Handle dropped on network switch.
    }
  }, [attempt]);

  useLayoutEffect(() => {
    if (!attempt) return;
    attempt.retired = false;
    attempt.deposit.activate();
    return () => {
      attempt.retired = true;
      if (attempt.dismissed) return;
      void close();
      attempt.unwatch?.();
      attempt.unwatch = null;
      if (attempt.broadcasts.size === 0) attempt.deposit.finishPayment();
    };
  }, [attempt, close]);

  const finishPayment = useCallback(() => {
    if (!attempt) return;
    if (attempt.dismissed && attempt.retired) void close();
    attempt.dismissed = false;
    attempt.grantGeneration = null;
    attempt.unwatch?.();
    attempt.unwatch = null;
    attempt.walletSwitched = false;
    attempt.deposit.finishPayment();
  }, [attempt, close]);

  const lockedForPayment = useCallback(() => lockedNow.current || !!attempt?.walletSwitched ||
    (attempt?.grantGeneration != null && attempt.grantGeneration !== lockGeneration()), [attempt]);

  const withDraft = useCallback(<T,>(job: (draft: number) => Promise<T>): Promise<T> => {
    if (!attempt) return Promise.reject(SWAP_DRAFT_CLOSED);
    return attempt.deposit.withDraft(
      (r) => b.dexPrepareSellDraft(walletId, r.depositAddress, r.amountDuffs, r.memo, r.expiresAt),
      lockedForPayment,
      job,
    );
  }, [b, walletId, attempt, lockedForPayment]);

  const estimate = useCallback(
    (_spec: DraftSpec) => withDraft((handle) => b.draftEstimate(handle)),
    [b, withDraft],
  );

  const prepare = useCallback(
    (_spec: DraftSpec, grantId: string) =>
      withDraft(async (d) => {
        if (!quoteLive(expiresAt, Date.now())) {
          throw { code: "send.cancelled", message: "This swap quote has expired.", data: null };
        }
        const prepared = await b.draftPrepare(d, grantId);
        attempt?.txids.set(prepared.handle, prepared.summary.txid);
        return { draft: d, prepared };
      }),
    [b, withDraft, expiresAt, attempt],
  );

  const createUnsigned = useCallback(async () => {
    throw { code: "invalid_argument", message: "Unsigned PSBT is not supported for DEX swaps.", data: null };
  }, []);

  const broadcast = useCallback(
    (d: number, prepared: number) => {
      if (!attempt?.deposit.active || lockedForPayment()) return Promise.reject(SWAP_DRAFT_CLOSED);
      const retry = attempt.attempted.has(prepared);
      attempt.attempted.add(prepared);
      const p = attempt.deposit.broadcast(d, prepared, attempt.txids.get(prepared) ?? "", retry);
      attempt.broadcasts.add(p);
      void p.finally(() => attempt.broadcasts.delete(p)).catch(() => undefined);
      return p;
    },
    [attempt, lockedForPayment],
  );

  const abandon = useCallback(
    async (d: number, prepared: number) => {
      await b.draftAbandon(d, prepared);
    },
    [b],
  );

  return useMemo(() => ({
    dexSwap: true,
    dexExpiresAt: expiresAt,
    estimate,
    prepare,
    createUnsigned,
    broadcast,
    abandon,
    close,
    beginPayment: () => {
      if (!attempt?.deposit.beginPayment()) return false;
      attempt.grantGeneration = lockGeneration();
      attempt.walletSwitched = false;
      attempt.unwatch?.();
      attempt.unwatch = ui.subscribe(() => {
        const shown = ui.get().walletId;
        if (shown !== null && shown !== walletId) attempt.walletSwitched = true;
      });
      return true;
    },
    dismissPayment: () => { if (attempt) attempt.dismissed = true; },
    finishPayment,
  }), [expiresAt, estimate, prepare, createUnsigned, broadcast, abandon, close, attempt, finishPayment, walletId]);
}

/** An address or transaction id: one line on a phone (AddressLine), as typed on a computer. */
function DexAddress({ value, testId }: { value: string | null | undefined; testId?: string }) {
  const compact = useCompact();
  if (!value) return <span className="dex-mono" data-testid={testId} />;
  return compact ? <AddressLine address={value} testId={testId} /> : <span className="dex-mono" data-testid={testId}>{value}</span>;
}

export function DexPage({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  // The network picker: Settings ▸ General in a window, Settings ▸ Advanced on a phone.
  const networkTab = useCompact() ? "advanced" : "general";
  return (
    <Page route="swap">
      {network.kind === "mainnet" ? (
        <DexMainnet wallet={wallet} network={network} />
      ) : (
        <section className="card-l1 dex-panel" data-testid="dex-unavailable">
          <h2>{t("dex.unavailable")}</h2>
          <DashButton variant="tintedBlue" data-testid="dex-network-settings" onClick={() => navigate("settings", { settingsTab: networkTab })}>
            {t("dex.networkSettings")}
          </DashButton>
        </section>
      )}
    </Page>
  );
}

function DexMainnet({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const { walletId } = wallet;
  const dexPrefill = useUi((s) => s.dexPrefill);
  const dexOrderId = useUi((s) => s.dexOrderId);

  const [mode, setMode] = useState<Mode>(() => (dexOrderId ? { kind: "order", orderId: dexOrderId } : { kind: "portal" }));
  const unsettled = useSyncExternalStore(subscribeSellDeposits, () => unsettledSell(walletId));
  const depositPending = useSyncExternalStore(subscribeSellDeposits, () => sellDepositPending(walletId));
  // Swap left while a deposit is being sent opens on the swap list when shown again, never on the
  // Review that sent it (App.tsx keeps the page while it is hidden).
  useLayoutEffect(() => () => {
    if (sellDepositPending(walletId)) setMode({ kind: "portal" });
  }, [walletId]);
  // A deposit's page may have gone before its order was saved: the list re-reads when it settles.
  useEffect(() => {
    void client.invalidateQueries({ queryKey: keys.dexOrders(walletId) });
  }, [client, walletId, unsettled]);
  const [sellAssetId, setSellAssetId] = useState("BTC.BTC");
  const [sellAmount, setSellAmount] = useState("");
  const [sellAddress, setSellAddress] = useState("");
  const [prefillBanner, setPrefillBanner] = useState<DexPrefill | null>(null);
  // Each hand-off from Pay starts Sell over: a kept Review must not pay the quote it pinned before.
  const [handoffs, setHandoffs] = useState(0);

  const [buyAssetId, setBuyAssetId] = useState("BTC.BTC");
  const [buyAmount, setBuyAmount] = useState("");
  const [buyRefund, setBuyRefund] = useState("");
  const [buyActiveOrderId, setBuyActiveOrderId] = useState<string | null>(null);

  const catalog = useDexAssets(walletId);

  const ordersQuery = useQuery({
    queryKey: keys.dexOrders(walletId),
    queryFn: () => b.dexOrders(walletId),
    staleTime: 15_000,
    retry: false,
  });

  const assets = catalog.data?.assets ?? [];
  const nearError = catalog.data?.nearError ?? null;
  const buyableCount = useMemo(() => assets.filter((a) => a.supportsBuy).length, [assets]);
  const orders = ordersQuery.data ?? [];

  useEffect(() => {
    if (!dexPrefill) return;
    if (catalog.isLoading) return;
    // A deposit that may have gone is read first: a handoff while one is unread is dropped, not
    // kept for later (or for another wallet).
    if (depositPending || unsettled || mode.kind === "sent") {
      ui.set({ dexPrefill: null });
      showToast(t("dex.sell.handoffDropped"));
      return;
    }
    const matched = resolveCatalogAsset(assets, dexPrefill.assetId, dexPrefill);
    setSellAssetId(matched?.id ?? dexPrefill.assetId);
    setSellAmount(dexPrefill.externalAmount ?? duffsToDashString(dexPrefill.dashDuffs));
    setSellAddress(dexPrefill.address);
    setPrefillBanner(dexPrefill);
    setHandoffs((n) => n + 1);
    setMode({ kind: "sell", step: matched && !matched.halted && matched.supportsSell ? "review" : "amount" });
    ui.set({ dexPrefill: null });
  }, [dexPrefill, catalog.isLoading, assets, mode.kind, depositPending, unsettled, t]);

  // Open a specific swap order directly when deep-linked from Transaction details.
  useEffect(() => {
    if (!dexOrderId) return;
    setMode({ kind: "order", orderId: dexOrderId });
    ui.set({ dexOrderId: null });
  }, [dexOrderId]);

  // Live 5-second status polling for the currently watched active swap order,
  // plus 30-second background polling for any other active swap orders while on Swap.
  // Also keep polling recent Buy orders completed heuristically (no provider outboundTxHash yet)
  // so NEAR's authoritative payout hash or refund status reconciles automatically.
  const needsProviderPoll = useCallback(
    (o: DexOrder) =>
      ACTIVE_STATUSES.has(o.status) ||
      (o.direction === "buy" &&
        o.provider === "near" &&
        o.status === "completed" &&
        !o.outboundTxHash &&
        Math.floor(Date.now() / 1000) - o.createdAt < 86_400),
    [],
  );

  const watchedActiveOrderId = useMemo(() => {
    if (mode.kind === "order") {
      const o = orders.find((x) => x.id === mode.orderId);
      return o && needsProviderPoll(o) ? o.id : null;
    }
    if (mode.kind === "buy" && mode.step === "deposit" && buyActiveOrderId) {
      const o = orders.find((x) => x.id === buyActiveOrderId);
      return o && needsProviderPoll(o) ? o.id : null;
    }
    return null;
  }, [mode, orders, buyActiveOrderId, needsProviderPoll]);

  const inFlightOrders = useRef(new Set<string>());
  const [refreshOks, setRefreshOks] = useState<Record<string, number>>({});
  const refreshSingleOrder = useCallback(
    async (orderId: string) => {
      if (inFlightOrders.current.has(orderId)) return;
      inFlightOrders.current.add(orderId);
      try {
        await b.dexRefreshOrder(walletId, orderId);
        setRefreshOks((prev) => ({ ...prev, [orderId]: (prev[orderId] ?? 0) + 1 }));
        await client.invalidateQueries({ queryKey: keys.dexOrders(walletId) });
      } finally {
        inFlightOrders.current.delete(orderId);
      }
    },
    [b, client, walletId],
  );

  const refreshWatchedRef = useRef<() => Promise<void>>(async () => {});
  refreshWatchedRef.current = async () => {
    if (!watchedActiveOrderId) return;
    try {
      await refreshSingleOrder(watchedActiveOrderId);
    } catch {
      // Next tick retries quietly; user can also click Refresh status.
    }
  };

  useEffect(() => {
    if (!watchedActiveOrderId) return;
    const id = window.setInterval(() => {
      void refreshWatchedRef.current();
    }, ACTIVE_ORDER_POLL_MS);
    return () => window.clearInterval(id);
  }, [watchedActiveOrderId]);

  const otherActiveIds = useMemo(
    () => orders.filter((o) => needsProviderPoll(o) && o.id !== watchedActiveOrderId).map((o) => o.id),
    [orders, watchedActiveOrderId, needsProviderPoll],
  );
  const otherActiveIdsKey = otherActiveIds.join(",");
  const bgInFlight = useRef(false);
  const refreshActiveOrders = useCallback(async () => {
    if (otherActiveIds.length === 0 || bgInFlight.current) return;
    bgInFlight.current = true;
    try {
      await Promise.allSettled(otherActiveIds.map((id) => refreshSingleOrder(id)));
    } finally {
      bgInFlight.current = false;
    }
  }, [otherActiveIds, refreshSingleOrder]);
  const refreshActiveRef = useRef(refreshActiveOrders);
  refreshActiveRef.current = refreshActiveOrders;

  useEffect(() => {
    if (!otherActiveIdsKey) return;
    const id = window.setInterval(() => {
      void refreshActiveRef.current();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [otherActiveIdsKey]);

  if (mode.kind === "order") {
    const order = orders.find((o) => o.id === mode.orderId);
    const asset = order ? resolveCatalogAsset(assets, order.assetId, order) : null;
    return (
      <OrderDetailView
        key={mode.orderId}
        walletId={walletId}
        order={order ?? null}
        loading={ordersQuery.isPending}
        asset={asset}
        onRefreshOrder={refreshSingleOrder}
        refreshOk={refreshOks[mode.orderId] ?? 0}
        onBack={() => setMode({ kind: "portal" })}
      />
    );
  }

  if (mode.kind === "sell") {
    return (
      <SellFlow
        key={handoffs}
        wallet={wallet}
        network={network}
        assets={assets}
        catalogPending={catalog.isLoading}
        nearError={nearError}
        onRetryCatalog={() => void catalog.refetch()}
        step={mode.step}
        setStep={(step) => setMode({ kind: "sell", step })}
        assetId={sellAssetId}
        setAssetId={setSellAssetId}
        amountText={sellAmount}
        setAmountText={setSellAmount}
        destAddress={sellAddress}
        setDestAddress={setSellAddress}
        prefillBanner={prefillBanner}
        onBackToPortal={() => {
          setPrefillBanner(null);
          setMode({ kind: "portal" });
        }}
        onLeave={(next) => {
          setPrefillBanner(null);
          void client.invalidateQueries({ queryKey: keys.dexOrders(walletId) });
          setMode(next);
        }}
      />
    );
  }

  if (mode.kind === "sent") {
    return (
      <SentUnrecordedView
        txid={mode.txid}
        known={mode.known}
        onBack={() => {
          acknowledgeSell(walletId, mode.txid);
          setMode({ kind: "portal" });
        }}
      />
    );
  }

  // The portal is the way into every new swap: an unread deposit that may have gone stands in its place.
  if (mode.kind === "portal" && unsettled) {
    return (
      <SentUnrecordedView
        key={unsettled.txid}
        txid={unsettled.txid}
        known={unsettled.known}
        inFlight={unsettled.inFlight}
        onBack={() => acknowledgeSell(walletId, unsettled.txid)}
      />
    );
  }

  if (mode.kind === "buy") {
    const activeOrder = buyActiveOrderId ? orders.find((o) => o.id === buyActiveOrderId) ?? null : null;
    return (
      <BuyFlow
        walletId={walletId}
        assets={assets}
        catalogPending={catalog.isLoading}
        nearError={nearError}
        onRetryCatalog={() => void catalog.refetch()}
        step={mode.step}
        setStep={(step) => setMode({ kind: "buy", step })}
        assetId={buyAssetId}
        setAssetId={setBuyAssetId}
        amountText={buyAmount}
        setAmountText={setBuyAmount}
        refundAddress={buyRefund}
        setRefundAddress={setBuyRefund}
        activeOrder={activeOrder}
        onOrderCreated={(orderId) => {
          setBuyActiveOrderId(orderId);
          void client.invalidateQueries({ queryKey: keys.dexOrders(walletId) });
          setMode({ kind: "buy", step: "deposit" });
        }}
        onRefreshOrder={refreshSingleOrder}
        refreshOk={buyActiveOrderId ? refreshOks[buyActiveOrderId] ?? 0 : 0}
        onBackToPortal={() => {
          setBuyActiveOrderId(null);
          setMode({ kind: "portal" });
        }}
      />
    );
  }

  // Portal view
  return (
    <div className="dex-stack" data-testid="dex-portal">
      {catalog.isPending && <LoadingState testId="dex-loading" text={t("dex.portal.loading")} />}

      {catalog.isError && (
        <section className="card-l1 dex-panel">
          <p className="form-problem" role="alert">{errText(catalog.error, t("dex.sell.quoteError"))}</p>
          <div className="dex-actions-end">
            <DashButton variant="tintedBlue" onClick={() => void catalog.refetch()}>{t("dex.portal.retry")}</DashButton>
          </div>
        </section>
      )}

      {nearError && (
        <div className="dex-banner dex-banner-warn" role="alert" data-testid="dex-near-warning">
          <span>{t("dex.portal.nearUnavailable")}</span>
          <DashButton variant="tintedBlue" size="small" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>
            {t("dex.portal.retry")}
          </DashButton>
        </div>
      )}

      <div className="dex-portal-grid">
        <section className="card-l1 dex-portal-card" data-testid="dex-buy-card">
          <div className="dex-portal-copy">
            <h2>{t("dex.portal.buyTitle")}</h2>
          </div>
          <DashButton
            variant="filledBlue"
            fill
            data-testid="dex-start-buy"
            disabled={buyableCount === 0}
            onClick={() => {
              const firstBuy = defaultBuyAsset(assets);
              if (firstBuy) setBuyAssetId(firstBuy.id);
              setBuyAmount("");
              setBuyRefund("");
              setBuyActiveOrderId(null);
              setMode({ kind: "buy", step: "amount" });
            }}
          >
            {t("dex.portal.buyAction")}
          </DashButton>
        </section>

        <section className="card-l1 dex-portal-card" data-testid="dex-sell-card">
          <div className="dex-portal-copy">
            <h2>{t("dex.portal.sellTitle")}</h2>
          </div>
          <DashButton
            variant="tintedBlue"
            fill
            data-testid="dex-start-sell"
            disabled={depositPending || assets.length === 0}
            why={depositPending ? t("pay.confirm.sending") : undefined}
            onClick={() => {
              setPrefillBanner(null);
              setSellAmount("");
              setSellAddress("");
              setMode({ kind: "sell", step: "amount" });
            }}
          >
            {t("dex.portal.sellAction")}
          </DashButton>
        </section>
      </div>

      {/* Nothing until there is a swap: the list is the page's last block, so it moves nothing. */}
      {orders.length > 0 && (
        <section className="card-l1 dex-panel" data-testid="dex-orders">
          <div className="dex-panel-head">
            <h2>{t("dex.portal.activeSwaps")}</h2>
            <DashButton variant="tintedGray" size="small" onClick={() => void refreshActiveOrders()}>
              {t("dex.portal.refreshAll")}
            </DashButton>
          </div>
          <ul className="dex-orders-list">
            {orders.map((order) => (
              <li key={order.id}>
                <button
                  type="button"
                  className="dex-order-row"
                  data-testid={`dex-order-${order.id}`}
                  onClick={() => setMode({ kind: "order", orderId: order.id })}
                >
                  <AssetIcon symbol={order.symbol} chain={order.chain} size={36} />
                  <span className="dex-order-main">
                    <span className="dex-order-title">
                      {order.direction === "buy"
                        ? `${order.fromAmount} ${order.symbol} → ${order.actualToAmount ?? order.expectedToAmount} DASH`
                        : `${order.fromAmount} DASH → ${order.actualToAmount ?? order.expectedToAmount} ${order.symbol}`}
                    </span>
                    <span className="dex-order-sub">
                      {order.provider === "near" ? t("dex.route.near") : t("dex.route.maya")} · {order.chain}
                    </span>
                  </span>
                  <OrderStatusPill status={buyDepositStatus(order.status, order.expiresAt, Math.floor(Date.now() / 1000))} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function AssetPicker({
  label,
  assets,
  selectedId,
  onSelect,
  buyOnly = false,
}: {
  label: string;
  assets: DexAsset[];
  selectedId: string;
  onSelect: (id: string) => void;
  buyOnly?: boolean;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const eligible = useMemo(() => assets.filter((a) => !buyOnly || a.supportsBuy), [assets, buyOnly]);
  const selected = useMemo(() => eligible.find((a) => sameAssetId(a.id, selectedId)) ?? null, [eligible, selectedId]);
  const { rows: filtered, hidden } = useMemo(
    () => pickerRows(eligible, { search, showAll, selectedId }),
    [eligible, search, showAll, selectedId],
  );

  return (
    <div className="dex-picker-wrap">
      <div className="dex-panel-head">
        <span className="dex-field-label">{label}</span>
        {selected && (
          <span className="dex-selected-pill" data-testid="dex-selected-asset">
            <AssetIcon symbol={selected.symbol} chain={selected.chain} size={18} showNetwork={false} />
            <span>{selected.symbol} · {selected.chainName}</span>
            {!isCanonicalAsset(selected) && <UnverifiedTag />}
          </span>
        )}
      </div>

      {/* A phone folds the list under one row that opens it in a sheet: no list scrolling inside the page. */}
      <FoldOnPhone
        title={label}
        testId="dex-asset-fold"
        value={
          selected && (
            <span className="dex-fold-asset">
              <AssetIcon symbol={selected.symbol} chain={selected.chain} size={24} showNetwork={false} />
              <span>{selected.symbol} · {selected.chainName}</span>
            </span>
          )
        }
      >
        {(close) => (
          <>
            <label className="search-field">
              <Icon id="searchMagnifyingGlass" size={16} className="search-icon" />
              <input
                type="search"
                aria-label={t("dex.sell.searchAssets")}
                placeholder={t("dex.sell.searchAssets")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>

            {filtered.length === 0 ? (
              <p className="field-hint">{t("dex.sell.noAssets")}</p>
            ) : (
              <ul className="dex-asset-list" role="listbox" aria-label={label}>
                {filtered.map((a) => {
                  const isSelected = sameAssetId(a.id, selectedId);
                  const canonical = isCanonicalAsset(a);
                  const contract = canonical ? null : assetContract(a.id);
                  return (
                    <li key={a.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        disabled={a.halted}
                        className={`dex-asset-btn${isSelected ? " is-selected" : ""}`}
                        data-testid={`dex-asset-${a.id}`}
                        data-canonical={canonical}
                        onClick={() => {
                          onSelect(a.id);
                          close();
                        }}
                      >
                        <AssetIcon symbol={a.symbol} chain={a.chain} size={36} />
                        <span className="dex-asset-meta">
                          <span className="dex-asset-sym-row">
                            <span className="dex-asset-sym">{a.symbol}</span>
                            <span className="dex-asset-chain">{a.chainName}</span>
                            {!canonical && <UnverifiedTag />}
                          </span>
                          {contract && <span className="dex-asset-contract dex-mono">{shortContract(contract)}</span>}
                        </span>
                        <span className="dex-asset-right">
                          <span>{fmtUsd(a.priceUsd)}</span>
                          {a.halted && <span className="dex-route-tag is-halted">{t("dex.route.halted")}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {(hidden > 0 || showAll || buyOnly) && (
              <div className="dex-picker-foot">
                {(hidden > 0 || showAll) && (
                  <DashButton variant="tintedBlue" size="small" data-testid="dex-picker-show-all" aria-pressed={showAll} onClick={() => setShowAll((v) => !v)}>
                    {showAll ? t("dex.picker.hideUnpriced") : t("dex.picker.showUnpriced", { count: hidden })}
                  </DashButton>
                )}
                {buyOnly && <p className="field-hint">{t("dex.buy.mayaExcludedNote")}</p>}
              </div>
            )}
          </>
        )}
      </FoldOnPhone>
    </div>
  );
}

function UnverifiedTag() {
  const t = useT();
  return (
    <span className="dex-route-tag is-unverified" data-testid="dex-asset-unverified" title={t("dex.picker.unverifiedHint")}>
      {t("dex.picker.unverified")}
    </span>
  );
}

/** On the steps that commit funds: names a non-canonical token's full contract. */
function UnverifiedNotice({ asset }: { asset: Pick<DexAsset, "id" | "chain" | "symbol"> }) {
  const t = useT();
  if (isCanonicalAsset(asset)) return null;
  return (
    <div className="dex-banner dex-banner-warn" role="note" data-testid="dex-unverified-notice">
      <span>
        <UnverifiedTag /> {t("dex.picker.unverifiedContract", { contract: assetContract(asset.id) ?? asset.id })}
      </span>
    </div>
  );
}

function shortContract(contract: string): string {
  return contract.length > 14 ? `${contract.slice(0, 8)}…${contract.slice(-4)}` : contract;
}

export function SellFlow({
  wallet,
  network,
  assets,
  catalogPending,
  nearError,
  onRetryCatalog,
  step,
  setStep,
  assetId,
  setAssetId,
  amountText,
  setAmountText,
  destAddress,
  setDestAddress,
  prefillBanner,
  onBackToPortal,
  onLeave,
}: {
  wallet: WalletSummary;
  network: NetworkInfo;
  assets: DexAsset[];
  catalogPending: boolean;
  nearError: string | null;
  onRetryCatalog: () => void;
  step: "amount" | "destination" | "review";
  setStep: (s: "amount" | "destination" | "review") => void;
  assetId: string;
  setAssetId: (id: string) => void;
  amountText: string;
  setAmountText: (v: string) => void;
  destAddress: string;
  setDestAddress: (v: string) => void;
  prefillBanner: DexPrefill | null;
  onBackToPortal: () => void;
  /** The deposit was sent, or may have been: the flow leaves Review for `mode`. */
  onLeave: (mode: SellMode) => void;
}) {
  const t = useT();
  const b = useBackend();
  const shown = useDisplay(network);
  const dash = display({ unit: "dash", decimalDigits: 8 }, network);
  const { walletId } = wallet;
  const locked = useLockStatus().data?.state === "locked";
  const client = useQueryClient();
  const spendable = usePlainSpendable(walletId).data;
  const pending = usePaymentPending(walletId).confirming;
  const [unit, setUnit] = useState<ExternalUnit>(prefillBanner?.externalAmount ? "asset" : "dash");
  const exactOutput = unit === "asset";
  const switcher = useDenominationSwitch();
  const [maxInput, setMaxInput] = useState(prefillBanner?.max ? { text: amountText, budget: prefillBanner.maxBudget ?? null } : null);

  const asset = useMemo(() => resolveCatalogAsset(assets, assetId), [assets, assetId]);
  const discreet = useUi((state) => state.discreet);
  const pricing = buildExternalPricing({ fiat: useFiat(), catalog: useDexAssets(walletId).data, asset, assetSymbol: asset?.symbol ?? "", discreet });
  const [fiatInput, setFiatInput] = useState({ text: null as string | null, currency: pricing.fiatCurrency });
  const fiatPrice = fiatInput.currency === pricing.fiatCurrency ? pricing.fiatPrice : null;
  const typedFiat = step === "amount" && unit === "fiat" && fiatPrice && fiatInput.text !== null
    ? fiatAmountToDuffs(fiatInput.text, fiatPrice, fiatInput.currency) : null;
  const converted = typedFiat === null ? null : typedFiat.kind === "ok" ? duffsToDashString(typedFiat.duffs) : "";
  useLayoutEffect(() => {
    if (converted !== null && converted !== amountText) setAmountText(converted);
  }, [converted, amountText, setAmountText]);
  const assetReady = !!asset?.nearAssetId && !asset.halted;
  const units = useExternalUnits({ unit, shown: dash, pricing, assetReady, available: spendable, pending, discreet, catalogPending, isMainnet: true });
  const duffs = exactOutput ? null : dashStringToDuffs(amountText);
  const debouncedAmount = useDebounced(amountText.trim(), 350);
  const isMaxInput = !exactOutput && maxInput?.text === amountText;
  const fiatText = fiatInput.text ?? (unit !== "fiat" || duffs === null ? "" : duffsToUnitInput(duffs, "fiat", dash, pricing, isMaxInput ? "floor" : "round"));
  if (unit === "fiat" && (!fiatPrice || (duffs !== null && fiatInput.text === null && !fiatText))) setUnit("dash");
  const amountForQuote = isMaxInput ? amountText : debouncedAmount;
  const addrError = asset ? validateDexAddress(asset.chain, destAddress) : null;
  const destination = destAddress.trim();

  const fiatError = typedFiat?.kind === "invalid" ? ENTRY_TEXT.invalid(fiatInput.currency)
    : typedFiat?.kind === "tooSmall" ? t("pay.external.amountTooSmall")
    : typedFiat?.kind === "tooLarge" ? ENTRY_TEXT.tooLarge
    : typedFiat?.kind === "zero" ? t("dex.amount.notPositive") : null;
  const amountFormatProblem = unit === "fiat" ? fiatError
    : exactOutput && !assetReady ? t("dex.sell.inputOnly")
    : exactOutput && asset ? amountProblemText(t, amountText, asset.symbol, asset.decimals)
    : amountProblemText(t, amountText, "DASH", 8);
  const balanceProblem = (deposit: number | null) => deposit !== null && spendable !== undefined && deposit > spendable
    ? pendingShortfall(deposit, spendable, pending, shown.withUnit) ?? t("dex.sell.exceedsBalance")
    : null;
  const shortfall = balanceProblem(duffs);

  const normalizedDebouncedSell = normalizeDecimalInput(amountForQuote);
  const normalizedSellAmount = useMemo(() => normalizeDecimalInput(amountText), [amountText]);
  const canEstimate = !!asset && !asset.halted && (exactOutput || duffs !== null) && normalizedSellAmount !== null && amountFormatProblem === null;
  const dryAmount = canEstimate && normalizedDebouncedSell === normalizedSellAmount ? normalizedSellAmount : null;
  const dryAddress = addrError === null && destination !== "" ? destination : null;

  const dryQuote = useSellEstimate(walletId, asset?.id, step === "amount" ? dryAmount : null, dryAddress, exactOutput);
  const dryQuoting = canEstimate && (dryAmount === null || dryQuote.isFetching);
  const dryEstimate = dryQuote.isFetching || dryQuote.isError ? undefined : dryQuote.data;
  const estimatedDuffs = exactOutput ? dashStringToDuffs(dryEstimate?.fromAmount ?? "") : duffs;
  const amountProblem = amountFormatProblem ?? (!exactOutput && amountText.trim() && duffs === null
    ? t("dex.sell.exceedsBalance") : balanceProblem(estimatedDuffs));

  // Only opening Review or pressing Refresh asks for a live quote.
  const sellVisitId = useId();
  const [quoteNonce, setQuoteNonce] = useState(0);
  const reviewIdentity = `${sellVisitId}:${quoteNonce}`;
  const [reviewed, setReviewed] = useState<ReviewedSell | null>(null);
  const [sent, setSent] = useState<SellSent | null>(null);
  const sentRef = useRef<SellSent | null>(null);
  const goStep = (next: "amount" | "destination" | "review") => {
    setReviewed(null);
    if (next === "review") setQuoteNonce((n) => n + 1);
    setStep(next);
  };
  const liveQuote = useQuery({
    queryKey: ["dex", walletId, "sell-live", asset?.id, normalizedSellAmount, destination, exactOutput, reviewIdentity],
    queryFn: () => isMaxInput && shortfall === null
      ? quoteSellMax(b, walletId, asset!, destination, duffs, maxInput.budget)
      : b.dexQuote(walletId, {
        direction: "sell",
        assetId: asset!.id,
        amount: normalizedSellAmount!,
        exactOutput,
        address: destination,
        dry: false,
      }),
    enabled: step === "review" && canEstimate && addrError === null && !wallet.watchOnly,
    retry: false,
    staleTime: "static",
    gcTime: 0,
  });

  const pinned = useMemo(
    () => (step === "review" ? pinReviewed(reviewed, liveQuote.data, asset, destination) : null),
    [step, reviewed, liveQuote.data, asset, destination],
  );
  useEffect(() => {
    if (pinned && pinned !== reviewed) setReviewed(pinned);
  }, [pinned, reviewed]);
  const quote: DexQuote | null = pinned?.quote ?? null;
  const requested = prefillBanner?.externalAmount && resolveCatalogAsset(assets, prefillBanner.assetId, prefillBanner) === asset
    ? prefillBanner.externalAmount : null;

  const onDepositSent = useCallback((s: SellSent) => {
    sentRef.current = s;
    setSent(s);
  }, []);
  const draft = useDexSellDraft(walletId, locked, pinned, onDepositSent);
  const quoteIsLive = useQuoteLive(quote?.expiresAt);

  const sheets = usePaySheets(`dexSell:${walletId}:${pinned ? sellKey(pinned) : "none"}:${reviewIdentity}`, walletId, draft, () => {
    // Wait for ResultSheet dismissal (`onDone`) or direct recorded-order transition before leaving SellFlow.
  }, null, "visit");
  const { phase } = sheets;
  const closePayment = () => {
    if (sheets.cancel()) draft.dismissPayment();
  };
  const confirmBtn = useRef<HTMLButtonElement>(null);

  // Transition directly from a recorded Sell broadcast into the unified Sell progress card
  // without forcing an intermediate "Sent" modal dismissal. When recording failed (`orderId === null`),
  // keep the ResultSheet visible and move to SentUnrecordedView on close.
  useLayoutEffect(() => {
    if (phase.kind === "result" && phase.outcome.kind === "sent" && sent?.orderId) {
      sheets.done(false);
      onLeave(modeAfterSend(sent));
    }
  }, [phase, sheets, sent, onLeave]);

  const spec = useMemo(() => {
    if (!pinned || wallet.watchOnly) return null;
    return draftSpec(
      {
        address: pinned.depositAddress,
        amount: pinned.amountDuffs,
        subtractFeeFromAmount: false,
        label: "Dash DEX",
        message: null,
      },
      DEFAULT_ADVANCED,
    );
  }, [pinned, wallet.watchOnly]);

  const { estimate, general, ready } = useEstimate(
    walletId,
    draft,
    spec,
    DEFAULT_ADVANCED,
    locked || sheets.held || !pinned || sent !== null,
    shown,
    `dex:${reviewIdentity}:${pinned ? sellKey(pinned) : ""}`,
  );

  const reviewShortfall = exactOutput ? balanceProblem(pinned?.amountDuffs ?? null) : shortfall;
  const txProblem = general ?? (estimate.isError ? failureText(estimate.error, shown.chain, shown.amountUnit) : ready ? null : reviewShortfall);
  const noMax = pendingShortfall(1, 0, pending, shown.withUnit) ?? t("common.noSpendable");
  const reviewQuoteProblem = amountFormatProblem ?? shortfall ?? (liveQuote.isError
    ? isMaxInput ? sellMaxError(liveQuote.error, shown.withUnit) : errText(liveQuote.error, t("dex.sell.quoteError"))
    : liveQuote.isSuccess ? (liveQuote.data === null ? noMax : t("dex.sell.quoteError")) : null);
  const max = useMutation({
    mutationFn: (selected: DexAsset) => b.dexSellMax(walletId, selected.id, dryAddress, null),
  });
  const { reset: resetMaxResult } = max;
  const maxRequest = useRef(0);
  useLayoutEffect(() => () => {
    maxRequest.current += 1;
  }, [walletId, assetId, step, spendable]);
  useLayoutEffect(() => {
    resetMaxResult();
  }, [resetMaxResult, spendable]);
  const resetMax = () => {
    maxRequest.current += 1;
    resetMaxResult();
  };
  // A phone's back steps back through the flow, then to the swap portal; never while a payment is held.
  useBackHandler(true, () => {
    if (sheets.held || sent !== null) return;
    if (step === "review") goStep("destination");
    else if (step === "destination") goStep("amount");
    else {
      resetMax();
      onBackToPortal();
    }
  }, { page: true });
  const maxProblem = max.isError
    ? sellMaxError(max.error, shown.withUnit)
    : max.isSuccess && max.data === null ? noMax : null;

  const selectAsset = (id: string) => {
    resetMax();
    if (!sameAssetId(asset?.id ?? assetId, id)) {
      switcher.reset();
      setMaxInput(null);
      if (exactOutput) {
        setUnit("dash");
        setAmountText("");
      }
    }
    setAssetId(id);
  };

  const editAmount = (text: string) => {
    resetMax();
    switcher.reset();
    setMaxInput(null);
    if (unit === "fiat") setFiatInput({ text, currency: pricing.fiatCurrency });
    else setAmountText(text);
  };

  const selectUnit = (next: ExternalUnit) => {
    if (next === unit) return;
    resetMax();
    setUnit(next);
    if (next === "asset") {
      const target = receiveInput(dryEstimate?.expectedToAmount ?? "", pricing.assetDecimals);
      setAmountText(switcher.toAsset(duffs === null ? null : { duffs, mode: isMaxInput ? "floor" : "round" }, target));
      return;
    }
    const spend = exactOutput ? switcher.toSpend(normalizedSellAmount ?? "") : null;
    const nextDuffs = spend?.duffs ?? estimatedDuffs;
    const deposit = nextDuffs === null ? "" : duffsToDashString(nextDuffs);
    if (next === "fiat") setFiatInput({ text: null, currency: pricing.fiatCurrency });
    setAmountText(deposit);
  };

  const fillMax = () => {
    if (!asset) return;
    const request = ++maxRequest.current;
    max.mutate(asset, {
      onSuccess: (quote) => {
        if (request !== maxRequest.current || !quote) return;
        const amount = normalizeDecimalInput(quote.fromAmount);
        if (!amount) return;
        client.setQueryData(keys.sellEstimate(walletId, asset.id, amount, dryAddress, false), quote);
        switcher.reset();
        setUnit("dash");
        setMaxInput({ text: amount, budget: null });
        setAmountText(amount);
      },
    });
  };

  return (
    <div className="dex-stack" data-testid="dex-sell-flow">
      <div className="dex-panel-head">
        <div className="dex-steps" aria-label={t("dex.sell.title")}>
          <span className={`dex-step ${step === "amount" ? "is-active" : "is-done"}`}>1. {t("dex.sell.stepAmount")}</span>
          <span className={`dex-step ${step === "destination" ? "is-active" : step === "review" ? "is-done" : ""}`}>2. {t("dex.sell.stepDestination")}</span>
          <span className={`dex-step ${step === "review" ? "is-active" : ""}`}>3. {t("dex.sell.stepReview")}</span>
        </div>
        <DashButton variant="tintedGray" size="small" disabled={sheets.held} onClick={() => {
          resetMax();
          onBackToPortal();
        }}>{t("dex.sell.backToPortal")}</DashButton>
      </div>

      {prefillBanner && (
        <div className="dex-banner dex-banner-info" data-testid="dex-prefill-banner">
          {prefillBanner.externalAmount ? t("dex.sell.requestedAmount", { amount: prefillBanner.externalAmount, symbol: prefillBanner.symbol }) : t("dex.sell.prefilledBanner", {
            amount: duffsToDashString(prefillBanner.dashDuffs),
            asset: asset?.name ?? prefillBanner.symbol,
          })}
        </div>
      )}

      {nearError && (
        <div className="dex-banner dex-banner-warn" role="alert">
          <span>{t("dex.portal.nearUnavailable")}</span>
          <DashButton variant="tintedBlue" size="small" onClick={onRetryCatalog}>{t("dex.portal.retry")}</DashButton>
        </div>
      )}

      {wallet.watchOnly && (
        <p className="form-problem" role="alert">{t("dex.sell.watchOnly")}</p>
      )}

      {catalogPending && <LoadingState testId="dex-sell-loading" text={t("dex.portal.loading")} />}

      {step === "amount" && !catalogPending && (
        <>
          <section className="card-l1 dex-panel" data-testid="dex-sell-step1">
            <h2>{t("dex.sell.title")}</h2>
            <AssetPicker
              label={t("dex.sell.selectAsset")}
              assets={assets}
              selectedId={asset?.id ?? assetId}
              onSelect={selectAsset}
            />

            <div className="dex-amount-part">
              <ExternalAmountFields
                prefix="dex-sell"
                shown={dash}
                maxPending={max.isPending}
                amount={{
                  ...units,
                  value: unit === "fiat" ? fiatText : amountText,
                  shownError: amountProblem,
                  maxError: maxProblem,
                  secondary: formatExternalSecondary(estimatedDuffs, unit, dash, { ...pricing, assetPriceUsd: null }, b.locale),
                  maxDisabled: !asset || asset.halted || locked || wallet.watchOnly || max.isPending,
                  onChange: editAmount,
                  onMax: fillMax,
                  selectUnit,
                }}
              />
            </div>

            <div
              className={`dex-quote-box${dryQuoting ? " is-loading" : ""}${!dryEstimate && !dryQuote.isError ? " is-empty" : ""}`}
              data-testid={dryEstimate ? "dex-sell-dry-quote" : "dex-sell-quote-slot"}
            >
              <span className="field-hint">{exactOutput ? t("dex.sell.estimatedDeposit") : t("dex.sell.youReceive")}</span>
              {dryQuote.isError ? (
                <div className="dex-quote-error">
                  <p className="form-problem" role="alert">{errText(dryQuote.error, t("dex.sell.quoteError"))}</p>
                  <DashButton variant="tintedBlue" size="small" disabled={dryQuote.isFetching} onClick={() => void dryQuote.refetch()}>
                    {t("dex.portal.retry")}
                  </DashButton>
                </div>
              ) : dryEstimate && asset ? (
                <>
                  <span className="dex-quote-big">≈ {exactOutput ? dryEstimate.fromAmount : dryEstimate.expectedToAmount} {exactOutput ? "DASH" : asset.symbol}</span>
                  <span className="field-hint">
                    {dryEstimate.provider === "near" ? t("dex.route.near") : t("dex.route.maya")} · {fmtDuration(dryEstimate.estimatedSeconds)}
                  </span>
                </>
              ) : (
                <>
                  <span className="dex-quote-big is-placeholder">— {exactOutput ? "DASH" : asset?.symbol ?? ""}</span>
                  <span className="field-hint" role="status">
                    {dryQuoting ? t("dex.sell.quoting") : asset && !asset.nearAssetId ? t("dex.sell.inputOnly") : null}
                  </span>
                </>
              )}
            </div>

            <ActionBar className="dex-actions">
              <DashButton variant="tintedGray" onClick={onBackToPortal}>{t("dex.sell.back")}</DashButton>
              <DashButton
                variant="filledBlue"
                data-testid="dex-sell-next-dest"
                disabled={!canEstimate || estimatedDuffs === null || amountProblem !== null || max.isPending || dryQuote.isError || wallet.watchOnly}
                onClick={() => goStep("destination")}
              >
                {t("dex.sell.continueToAddress")}
              </DashButton>
            </ActionBar>
          </section>
        </>
      )}

      {step === "destination" && asset && (
        <section className="card-l1 dex-panel">
          <h2>{t("dex.sell.stepDestination")}</h2>
          <FormField
            label={t("dex.sell.destinationLabel", { chain: asset.chainName })}
            hint={t("dex.sell.destinationHint")}
            error={destAddress.trim() ? addrError : null}
          >
            {(p) => (
              <input
                {...p}
                className="verbatim"
                data-testid="dex-sell-address"
                spellCheck={false}
                autoComplete="off"
                placeholder={t("dex.sell.destinationPlaceholder", { chain: asset.chainName })}
                value={destAddress}
                onChange={(e) => setDestAddress(e.target.value)}
              />
            )}
          </FormField>

          <ActionBar className="dex-actions">
            <DashButton variant="tintedGray" onClick={() => goStep("amount")}>{t("dex.sell.back")}</DashButton>
            <DashButton
              variant="filledBlue"
              data-testid="dex-sell-next-review"
              disabled={addrError !== null || wallet.watchOnly}
              onClick={() => goStep("review")}
            >
              {t("dex.sell.continueToReview")}
            </DashButton>
          </ActionBar>
        </section>
      )}

      {step === "review" && asset && (
        <section className="card-l1 dex-panel" data-testid="dex-sell-review">
          <div className="dex-panel-head">
            <div className="dex-progress-head-left">
              <AssetIcon symbol={asset.symbol} chain={asset.chain} size={32} />
              <h2>{t("dex.sell.stepReview")}</h2>
            </div>
            <DashButton variant="tintedGray" size="small" disabled={liveQuote.isFetching || sheets.held || sent !== null} onClick={() => goStep("review")}>
              {t("dex.sell.refreshQuote")}
            </DashButton>
          </div>
          <UnverifiedNotice asset={asset} />

          {!quote && (reviewQuoteProblem
            ? <p className="form-problem" role="alert">{reviewQuoteProblem}</p>
            : liveQuote.isFetching && <LoadingState testId="dex-sell-quoting" text={t("dex.sell.quoting")} />)}

          {quote && (
            <>
              <div className="dex-quote-box">
                <span className="field-hint">{t("dex.sell.youSend")} → {exactOutput ? t("dex.sell.recipientReceives", { symbol: asset.symbol }) : t("dex.sell.youReceive")}</span>
                <span className="dex-quote-big" data-testid="dex-sell-summary-line">
                  {quote.fromAmount} DASH → {exactOutput ? "" : "≈ "}{quote.expectedToAmount} {asset.symbol}
                </span>
              </div>

              <div className="dex-detail-rows">
                {requested && (
                  <DetailRow label={t("dex.sell.requestedFromPay")}>
                    <span data-testid="dex-sell-requested-from-pay">{requested} {asset.symbol}</span>
                  </DetailRow>
                )}
                <DetailRow label={t("dex.sell.provider")}>
                  {quote.provider === "near" ? t("dex.route.near") : t("dex.route.maya")}
                </DetailRow>
                {quote.minToAmount && (
                  <DetailRow label={t("dex.sell.minReceive")}>{quote.minToAmount} {asset.symbol}</DetailRow>
                )}
                <DetailRow label={t("dex.sell.estimatedTime")}>{fmtDuration(quote.estimatedSeconds)}</DetailRow>
                <DetailRow label={t("dex.order.destination")}>
                  <DexAddress value={pinned?.toAddress} testId="dex-sell-dest-shown" />
                </DetailRow>
                <DetailRow label={t("dex.sell.depositAddress")}>
                  <DexAddress value={pinned?.depositAddress} testId="dex-sell-deposit-shown" />
                </DetailRow>
                {pinned?.memo && (
                  <DetailRow label={t("dex.sell.depositMemo")}>
                    <span className="dex-mono">{pinned.memo}</span>
                  </DetailRow>
                )}
                <DetailRow label={t("dex.sell.networkFee")}>
                  {txProblem ? "—" : estimate.data ? shown.withUnit(estimate.data.fee) : t("dex.sell.preparing")}
                </DetailRow>
              </div>

              {requested && Number(quote.minToAmount ?? quote.expectedToAmount) < Number(requested) && (
                <div className="dex-banner dex-banner-warn" role="status" data-testid="dex-sell-requested-shortfall">
                  {t("dex.sell.requestedShortfall", { requested, symbol: asset.symbol })}
                </div>
              )}
              {exactOutput && <div className="dex-banner dex-banner-info">{t("dex.sell.fixedReceive")}</div>}

              {txProblem && <p className="form-problem" role="alert">{txProblem}</p>}
              {!quoteIsLive && (
                <p className="form-problem" role="alert" data-testid="dex-sell-quote-expired">{t("dex.sell.quoteExpired")}</p>
              )}
            </>
          )}

          <ActionBar className="dex-actions">
            <div className="dex-actions-end">
              <DashButton variant="tintedGray" disabled={sheets.held || sent !== null} onClick={() => goStep("destination")}>{t("dex.sell.back")}</DashButton>
              <DashButton variant="tintedBlue" disabled={sheets.held || sent !== null} onClick={() => goStep("amount")}>{t("dex.sell.stepAmount")}</DashButton>
            </div>
            <DashButton
              ref={confirmBtn}
              variant="filledBlue"
              data-testid="dex-sell-confirm"
              disabled={!quote || !quoteIsLive || !spec || !ready || txProblem !== null || !estimate.data || wallet.watchOnly || sent !== null}
              onClick={() => {
                if (!spec || !estimate.data || !quote || sentRef.current || !quoteLive(quote.expiresAt, Date.now())) return;
                const confirmed = {
                  ...confirmedOf(spec.recipient, estimate.data, spec.change),
                  hasSwapMemo: quote.requiresMemo,
                };
                sheets.review(confirmed, spec);
              }}
            >
              {t("dex.sell.confirmAndSend")}
            </DashButton>
          </ActionBar>
        </section>
      )}

      {phase.kind === "confirm" && (
        <ConfirmSheet
          confirmed={phase.confirmed}
          spec={phase.spec}
          coins={DEFAULT_ADVANCED}
          walletId={walletId}
          network={network}
          draft={draft}
          returnFocus={() => confirmBtn.current}
          onCancel={closePayment}
          onOutcome={sheets.outcome}
          onSend={(sending) => {
            if (!draft.beginPayment()) return null;
            const attempt = sheets.begin(sending);
            if (attempt) return { ...attempt, finish: draft.finishPayment };
            draft.finishPayment();
            return null;
          }}
        />
      )}
      {phase.kind === "sending" && !phase.dismissed && <SendingSheet sending={phase.sending} network={network} onClose={closePayment} />}
      {phase.kind === "result" && !(phase.outcome.kind === "sent" && sent?.orderId) && (
        <ResultSheet
          outcome={phase.outcome}
          network={network}
          draft={draft}
          returnFocus={() => confirmBtn.current}
          retrying={phase.retrying}
          onRetry={sheets.retry}
          onDone={(show) => {
            const next = modeAfterResult(sentRef.current, phase.outcome);
            sheets.done(show);
            if (next) onLeave(next);
          }}
        />
      )}
    </div>
  );
}

export function BuyFlow({
  walletId,
  assets,
  catalogPending,
  nearError,
  onRetryCatalog,
  step,
  setStep,
  assetId,
  setAssetId,
  amountText,
  setAmountText,
  refundAddress,
  setRefundAddress,
  activeOrder,
  onOrderCreated,
  onRefreshOrder,
  refreshOk,
  onBackToPortal,
}: {
  walletId: string;
  assets: DexAsset[];
  catalogPending: boolean;
  nearError: string | null;
  onRetryCatalog: () => void;
  step: "amount" | "refund" | "deposit";
  setStep: (s: "amount" | "refund" | "deposit") => void;
  assetId: string;
  setAssetId: (id: string) => void;
  amountText: string;
  setAmountText: (v: string) => void;
  refundAddress: string;
  setRefundAddress: (v: string) => void;
  activeOrder: DexOrder | null;
  onOrderCreated: (orderId: string) => void;
  onRefreshOrder: (orderId: string) => Promise<void>;
  refreshOk: number;
  onBackToPortal: () => void;
}) {
  const t = useT();
  const b = useBackend();
  const amountId = useId();
  const buyAssets = useMemo(() => assets.filter((a) => a.supportsBuy), [assets]);
  const asset = useMemo(() => resolveCatalogAsset(buyAssets, assetId), [buyAssets, assetId]);
  // The amount waits out typing together with its token, so a new token never quotes an amount typed for the old one.
  const assetKey = `${asset?.id ?? ""}\n`;
  const debouncedEntry = useDebounced(assetKey + amountText.trim(), 350);
  const debouncedAmount = debouncedEntry.startsWith(assetKey) ? debouncedEntry.slice(assetKey.length) : "";
  const normalizedDebouncedBuy = useMemo(() => normalizeDecimalInput(debouncedAmount), [debouncedAmount]);
  const normalizedBuyAmount = useMemo(() => normalizeDecimalInput(amountText), [amountText]);
  const amountProblem = asset ? amountProblemText(t, amountText, asset.symbol, asset.decimals) : null;
  const debouncedProblem = asset ? dexAmountProblem(debouncedAmount, asset.decimals) : null;
  const validAmount = normalizedBuyAmount !== null && amountProblem === null;
  const refundError = asset ? validateDexAddress(asset.chain, refundAddress) : null;

  const [creating, setCreating] = useState(false);
  useBackHandler(true, () => {
    if (creating) return;
    if (step === "refund") setStep("amount");
    else onBackToPortal();
  }, { page: true });
  const [createError, setCreateError] = useState<string | null>(null);
  const [refreshFailure, setRefreshFailure] = useState<{ text: string; refreshOk: number } | null>(null);
  const [createdQuote, setCreatedQuote] = useState<DexQuote | null>(null);

  const dryQuote = useQuery({
    queryKey: ["dex", walletId, "buy-dry", asset?.id, normalizedDebouncedBuy],
    queryFn: () =>
      b.dexQuote(walletId, {
        direction: "buy",
        assetId: asset!.id,
        amount: normalizedDebouncedBuy!,
        address: refundError === null ? refundAddress.trim() : null,
        dry: true,
      }),
    enabled: step === "amount" && !!asset && normalizedDebouncedBuy !== null && debouncedProblem === null && amountProblem === null,
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === walletId && prevQuery?.queryKey[3] === asset?.id && normalizedDebouncedBuy !== null && amountProblem === null ? prev : undefined,
    retry: false,
    staleTime: 15_000,
  });

  // An emptied or unreadable amount shows no estimate, not one cached for an earlier amount.
  const buyEstimate = normalizedBuyAmount !== null ? dryQuote.data : undefined;
  const buyEstimateError = normalizedBuyAmount !== null && dryQuote.isError;

  const selectAsset = (id: string) => {
    setAmountText(amountAfterAssetChange("buy", asset?.id ?? assetId, id, amountText));
    setAssetId(id);
  };

  const handleCreateOrder = async () => {
    if (!asset || refundError || !normalizedBuyAmount || amountProblem) return;
    setCreating(true);
    setCreateError(null);
    try {
      const q = await b.dexQuote(walletId, {
        direction: "buy",
        assetId: asset.id,
        amount: normalizedBuyAmount,
        address: refundAddress.trim(),
        dry: false,
      });
      setCreatedQuote(q);
      if (q.orderId) onOrderCreated(q.orderId);
      else setStep("deposit");
    } catch (e) {
      setCreateError(errText(e, t("dex.sell.quoteError")));
    } finally {
      setCreating(false);
    }
  };

  const depositCompleted = activeOrder?.status === "completed";

  return (
    <div className="dex-stack" data-testid="dex-buy-flow">
      <div className="dex-panel-head">
        <div className="dex-steps" aria-label={t("dex.buy.title")}>
          <span className={`dex-step ${step === "amount" ? "is-active" : "is-done"}`}>1. {t("dex.buy.stepAmount")}</span>
          <span className={`dex-step ${step === "refund" ? "is-active" : step === "deposit" ? "is-done" : ""}`}>2. {t("dex.buy.stepRefund")}</span>
          <span className={`dex-step ${step === "deposit" ? (depositCompleted ? "is-done" : "is-active") : ""}`}>3. {t("dex.buy.stepDeposit")}</span>
        </div>
        <DashButton variant="tintedGray" size="small" onClick={onBackToPortal}>{t("dex.sell.backToPortal")}</DashButton>
      </div>

      {catalogPending && <LoadingState testId="dex-buy-loading" text={t("dex.portal.loading")} />}

      {step === "amount" && !catalogPending && buyAssets.length === 0 && (
        <section className="card-l1 dex-panel" data-testid="dex-buy-unavailable">
          <h2>{t("dex.buy.title")}</h2>
          <p className="form-problem" role="alert">{nearError ?? t("dex.buy.unavailable")}</p>
          <div className="dex-actions">
            <DashButton variant="tintedGray" onClick={onBackToPortal}>{t("dex.sell.back")}</DashButton>
            <DashButton variant="filledBlue" onClick={onRetryCatalog}>{t("dex.portal.retry")}</DashButton>
          </div>
        </section>
      )}

      {step === "amount" && !catalogPending && buyAssets.length > 0 && (
        <>
          <section className="card-l1 dex-panel" data-testid="dex-buy-step1">
            <h2>{t("dex.buy.title")}</h2>
            <AssetPicker
              label={t("dex.buy.selectAsset")}
              assets={assets}
              selectedId={asset?.id ?? assetId}
              onSelect={selectAsset}
              buyOnly
            />

            {asset && (
              <div className="dex-field-block dex-amount-part">
                <label className="dex-field-label" htmlFor={amountId}>{t("dex.buy.youPay", { symbol: asset.symbol })}</label>
                <AmountInput
                  id={amountId}
                  className="dex-input"
                  data-testid="dex-buy-amount"
                  placeholder="0.00"
                  aria-invalid={!!amountProblem}
                  value={amountText}
                  onValue={setAmountText}
                />
                <div className="dex-field-feedback">
                  {amountProblem && <p className="field-error" role="alert">{amountProblem}</p>}
                </div>
              </div>
            )}

            <div
              className={`dex-quote-box${dryQuote.isFetching ? " is-loading" : ""}${!buyEstimate && !buyEstimateError ? " is-empty" : ""}`}
              data-testid={buyEstimate ? "dex-buy-dry-quote" : "dex-buy-quote-slot"}
            >
              <span className="field-hint">{t("dex.buy.youReceive")}</span>
              {buyEstimateError ? (
                <div className="dex-quote-error">
                  <p className="form-problem" role="alert">{errText(dryQuote.error, t("dex.sell.quoteError"))}</p>
                  <DashButton variant="tintedBlue" size="small" disabled={dryQuote.isFetching} onClick={() => void dryQuote.refetch()}>
                    {t("dex.portal.retry")}
                  </DashButton>
                </div>
              ) : buyEstimate ? (
                <>
                  <span className="dex-quote-big">≈ {buyEstimate.expectedToAmount} DASH</span>
                  <span className="field-hint">
                    {dryQuote.isFetching
                      ? t("dex.sell.quoting")
                      : `${t("dex.route.near")} · ${fmtDuration(buyEstimate.estimatedSeconds)}`}
                  </span>
                </>
              ) : (
                <>
                  <span className="dex-quote-big is-placeholder">— DASH</span>
                  <span className="field-hint" role="status">
                    {dryQuote.isFetching && t("dex.sell.quoting")}
                  </span>
                </>
              )}
            </div>

            <ActionBar className="dex-actions">
              <DashButton variant="tintedGray" onClick={onBackToPortal}>{t("dex.sell.back")}</DashButton>
              <DashButton
                variant="filledBlue"
                data-testid="dex-buy-next-refund"
                disabled={!asset || !validAmount || dryQuote.isError}
                onClick={() => setStep("refund")}
              >
                {t("dex.buy.continueToRefund")}
              </DashButton>
            </ActionBar>
          </section>
        </>
      )}

      {step === "refund" && asset && (
        <section className="card-l1 dex-panel">
          <h2>{t("dex.buy.stepRefund")}</h2>
          <UnverifiedNotice asset={asset} />
          <FormField
            label={t("dex.buy.refundLabel", { chain: asset.chainName })}
            error={refundAddress.trim() ? refundError : null}
          >
            {(p) => (
              <input
                {...p}
                className="verbatim"
                data-testid="dex-buy-refund"
                spellCheck={false}
                autoComplete="off"
                placeholder={t("dex.buy.refundPlaceholder", { chain: asset.chainName })}
                value={refundAddress}
                onChange={(e) => setRefundAddress(e.target.value)}
              />
            )}
          </FormField>

          <div className="dex-banner dex-banner-warn">{t("dex.buy.refundWarning")}</div>
          {createError && <p className="form-problem" role="alert">{createError}</p>}

          <ActionBar className="dex-actions">
            <DashButton variant="tintedGray" disabled={creating} onClick={() => setStep("amount")}>{t("dex.sell.back")}</DashButton>
            <DashButton
              variant="filledBlue"
              data-testid="dex-buy-create-order"
              disabled={creating || refundError !== null}
              onClick={() => void handleCreateOrder()}
            >
              {creating ? t("dex.buy.creatingOrder") : t("dex.buy.createOrder")}
            </DashButton>
          </ActionBar>
        </section>
      )}

      {step === "deposit" && asset && (
        <BuyProgressCard
          walletId={walletId}
          asset={asset}
          order={activeOrder}
          fallbackDepositAddress={createdQuote?.depositAddress ?? ""}
          fallbackDepositMemo={createdQuote?.depositMemo ?? null}
          fallbackFromAmount={createdQuote?.fromAmount ?? amountText.trim()}
          fallbackExpectedDash={createdQuote?.expectedToAmount ?? "0"}
          fallbackExpiresAt={createdQuote?.expiresAt ?? null}
          onRefresh={async () => {
            if (!activeOrder) return;
            setRefreshFailure(null);
            try {
              await onRefreshOrder(activeOrder.id);
            } catch (e) {
              setRefreshFailure({ text: errText(e, t("dex.sell.quoteError")), refreshOk });
            }
          }}
          refreshError={refreshFailure?.refreshOk === refreshOk ? refreshFailure.text : null}
          onBack={onBackToPortal}
        />
      )}
    </div>
  );
}

function BuyProgressCard({
  walletId,
  asset,
  order,
  fallbackDepositAddress,
  fallbackDepositMemo,
  fallbackFromAmount,
  fallbackExpectedDash,
  fallbackExpiresAt,
  onRefresh,
  onBack,
  refreshError,
  assetKnown = true,
}: {
  walletId: string;
  asset: Pick<DexAsset, "id" | "symbol" | "chain" | "chainName" | "decimals">;
  order: DexOrder | null;
  fallbackDepositAddress: string;
  fallbackDepositMemo: string | null;
  fallbackFromAmount: string;
  fallbackExpectedDash: string;
  fallbackExpiresAt: number | null;
  onRefresh: () => Promise<void>;
  onBack: () => void;
  refreshError?: string | null;
  assetKnown?: boolean;
}) {
  const t = useT();
  const b = useBackend();
  const depositAddress = order?.depositAddress ?? fallbackDepositAddress;
  const depositMemo = order?.depositMemo ?? fallbackDepositMemo;
  const fromAmount = order?.fromAmount ?? fallbackFromAmount;
  const receivedDash = order?.actualToAmount ?? order?.expectedToAmount ?? fallbackExpectedDash;
  const expiresAt = order?.expiresAt ?? fallbackExpiresAt;
  const orderStatus = order?.status ?? "awaitingDeposit";

  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const status = buyDepositStatus(orderStatus, expiresAt, nowSec);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (status !== "awaitingDeposit") return;
    const id = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000);
    return () => window.clearInterval(id);
  }, [status]);

  const countdown = status === "awaitingDeposit" ? fmtCountdown(expiresAt, nowSec) : null;
  const isAwaiting = status === "awaitingDeposit";
  const isSwapping = status === "pending" || status === "swapping";
  const isCompleted = status === "completed";
  const isTerminalProblem = status === "expired" || status === "refunded" || status === "failed";

  const depositUri = useMemo(
    () => (assetKnown ? buildDepositUri(asset, depositAddress, fromAmount, depositMemo) : depositAddress),
    [assetKnown, asset, depositAddress, fromAmount, depositMemo],
  );
  const qr = useQuery({
    queryKey: ["dex", walletId, "qr", depositUri],
    queryFn: () => b.qrMatrix(depositUri),
    enabled: isAwaiting && assetKnown && depositUri.length > 0,
    staleTime: Infinity,
  });

  const title = isCompleted
    ? t("dex.buy.completedTitle")
    : isSwapping
      ? t("dex.buy.swappingTitle", { amount: fromAmount, symbol: asset.symbol })
      : isTerminalProblem
        ? `${t("dex.order.directionBuy")} · ${asset.symbol}`
        : t("dex.buy.depositTitle", { amount: fromAmount, symbol: asset.symbol, chain: asset.chainName });

  const subtitle = isCompleted
    ? t("dex.buy.completedSubtitle", { amount: receivedDash })
    : isSwapping
      ? t("dex.buy.swappingSubtitle")
      : isAwaiting
        ? null
        : status === "expired"
          ? t("dex.buy.expired")
          : order?.refundReason ?? t(`dex.order.status.${status}`);

  const stage1State = isAwaiting ? "is-active" : isTerminalProblem && status === "expired" ? "is-stopped" : "is-done";
  const stage2State = isSwapping
    ? "is-active is-pulsing"
    : isCompleted
      ? "is-done"
      : status === "failed"
        ? "is-failed"
        : status === "refunded"
          ? "is-stopped"
          : "";
  const stage3State = isCompleted ? "is-done" : "";

  const panelTestId = isAwaiting ? "dex-buy-deposit" : isSwapping ? "dex-buy-swapping" : "dex-order-detail";

  return (
    <section className="card-l1 dex-panel" data-testid={panelTestId} data-status={status}>
      <div className="dex-panel-head">
        <div className="dex-progress-head-left">
          <AssetIcon symbol={asset.symbol} chain={asset.chain} size={36} />
          <h2>{title}</h2>
        </div>
        <div className="dex-progress-head-right">
          {isAwaiting && countdown && (
            <span className="dex-expiry-chip">{t("dex.buy.expiresIn", { time: countdown })}</span>
          )}
          <span className={`dex-status-pill dex-status-${status}`}>{t(`dex.order.status.${status}`)}</span>
        </div>
      </div>
      {isAwaiting && <UnverifiedNotice asset={asset} />}

      <div className="dex-progress-track" role="list" aria-label={t("dex.buy.title")} data-testid="dex-buy-progress">
        <span className={`dex-progress-node ${stage1State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{stage1State === "is-done" ? "✓" : "1"}</span>
          <span>{t("dex.buy.stageDeposit")}</span>
        </span>
        <span className={`dex-progress-line${stage1State === "is-done" ? " is-filled" : ""}`} aria-hidden="true" />
        <span className={`dex-progress-node ${stage2State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{stage2State === "is-done" ? "✓" : "2"}</span>
          <span>{t("dex.buy.stageSwapping")}</span>
        </span>
        <span className={`dex-progress-line${isCompleted ? " is-filled" : ""}`} aria-hidden="true" />
        <span className={`dex-progress-node ${stage3State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{isCompleted ? "✓" : "3"}</span>
          <span>{t("dex.buy.stageDone")}</span>
        </span>
      </div>

      {subtitle && <p className="field-hint" data-testid={isCompleted ? "dex-buy-completed" : undefined}>{subtitle}</p>}

      {refreshError && <p className="form-problem" role="alert">{refreshError}</p>}
      {isAwaiting && depositMemo && (
        <div className="dex-banner dex-banner-warn">{t("dex.buy.memoWarning")}</div>
      )}

      <div className="dex-qr-layout">
        {isAwaiting ? (
          assetKnown ? (
            <div className="dex-qr-col">
              <div className="dex-qr-frame">
                {qr.data ? (
                  <QrCode matrix={qr.data} size={200} label={depositUri} testId="dex-buy-qr" />
                ) : (
                  <QrPlaceholder size={200} label={depositUri} />
                )}
              </div>
              {depositUri !== depositAddress && <CopyIconButton text={depositUri} label={t("dex.buy.copyUri")} testId="dex-buy-copy-uri" />}
            </div>
          ) : null
        ) : isSwapping ? (
          <div className="dex-stage-visual is-swapping" role="status">
            <div className="dex-swap-pair">
              <AssetIcon symbol={asset.symbol} chain={asset.chain} size={40} />
              <span className="dex-swap-arrow" aria-hidden="true">→</span>
              <AssetIcon symbol="DASH" chain="DASH" size={40} showNetwork={false} />
            </div>
            <span className="dex-stage-caption">{t("dex.buy.swappingBadge")}</span>
            <span className="field-hint">≈ {receivedDash} DASH</span>
          </div>
        ) : isCompleted ? (
          <div className="dex-stage-visual is-completed" role="status">
            <span className="dex-stage-check" aria-hidden="true">✓</span>
            <span className="dex-stage-caption">{t("dex.order.received")}</span>
            <span className="dex-stage-amount">{receivedDash} DASH</span>
          </div>
        ) : (
          <div className={`dex-stage-visual ${status === "failed" ? "is-failed" : "is-warn"}`} role="status">
            <span className="dex-stage-alert" aria-hidden="true">!</span>
            <span className="dex-stage-caption">{t(`dex.order.status.${status}`)}</span>
          </div>
        )}

        <div className="dex-detail-rows">
          {isAwaiting ? (
            <>
              <DetailRow label={t("dex.buy.youReceive")}>≈ {receivedDash} DASH</DetailRow>
              <DetailRow label={t("dex.order.deposit")}>
                <span className="dex-copyable">
                  <DexAddress value={depositAddress} testId="dex-buy-deposit-addr" />
                  <CopyIconButton text={depositAddress} label={t("dex.buy.copyAddress")} />
                </span>
              </DetailRow>
              {depositMemo && (
                <DetailRow label={t("dex.order.memo")}>
                  <span className="dex-copyable">
                    <span className="dex-mono">{depositMemo}</span>
                    <CopyIconButton text={depositMemo} label={t("dex.buy.copyMemo")} />
                  </span>
                </DetailRow>
              )}
              {order && (
                <DetailRow label={t("dex.buy.receivingAddress")}>
                  <DexAddress value={order.toAddress} />
                </DetailRow>
              )}
            </>
          ) : (
            <>
              <DetailRow label={status === "expired" ? t("dex.buy.youPay", { symbol: asset.symbol }) : t("dex.order.sent")}>
                {fromAmount} {asset.symbol}
              </DetailRow>
              <DetailRow label={isCompleted ? t("dex.order.received") : t("dex.order.expected")}>
                {isCompleted ? `${receivedDash} DASH` : `≈ ${receivedDash} DASH`}
              </DetailRow>
              <DetailRow label={t("dex.order.provider")}>
                {t("dex.route.near")}
              </DetailRow>
              {order && (
                <DetailRow label={t("dex.buy.receivingAddress")}>
                  <DexAddress value={order.toAddress} />
                </DetailRow>
              )}
              {depositAddress && status !== "expired" && (
                <DetailRow label={t("dex.order.deposit")}>
                  <DexAddress value={depositAddress} />
                </DetailRow>
              )}
              {order?.refundAddress && (
                <DetailRow label={t("dex.order.refund")}>
                  <DexAddress value={order.refundAddress} />
                </DetailRow>
              )}
              {order?.dashTxid && (
                <DetailRow label={t("dex.order.dashTx")}>
                  <DexAddress value={order.dashTxid} />
                </DetailRow>
              )}
              {order?.outboundTxHash && (
                <DetailRow label={t("dex.order.outboundTx")}>
                  <DexAddress value={order.outboundTxHash} />
                </DetailRow>
              )}
              {order?.refundReason && (
                <DetailRow label={t("dex.order.refundReason")}>{order.refundReason}</DetailRow>
              )}
            </>
          )}
        </div>
      </div>

      <div className="dex-actions">
        <DashButton variant="tintedGray" onClick={onBack}>{t("dex.order.close")}</DashButton>
        <div className="dex-actions-end">
          {order?.explorerUrl && (
            <DashButton variant="plainBlue" size="small" onClick={() => void b.dexOpenExplorer(order.explorerUrl!)}>
              {t("dex.order.openExplorer")}
            </DashButton>
          )}
          {buyRefreshOffered(orderStatus, status) && (
            <DashButton
              variant="tintedBlue"
              size="small"
              disabled={refreshing || !order}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await onRefresh();
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              {t("dex.order.refresh")}
            </DashButton>
          )}
        </div>
      </div>
    </section>
  );
}

function OrderStatusPill({ status }: { status: DexOrder["status"] }) {
  const t = useT();
  return <span className={`dex-status-pill dex-status-${status}`}>{t(`dex.order.status.${status}`)}</span>;
}

/** A swap whose deposit was sent (`known`) or may have been, with no order record: it says so
 * and offers no second payment. */
function SentUnrecordedView({ txid, known, inFlight = false, onBack }: { txid: string; known: boolean; inFlight?: boolean; onBack: () => void }) {
  const t = useT();
  return (
    <section className="card-l1 dex-panel" data-testid={known ? "dex-sell-sent-unrecorded" : "dex-sell-sent-unknown"}>
      <div className="dex-panel-head">
        <h2>{known ? t("dex.sent.title") : t("dex.sent.unknownTitle")}</h2>
      </div>
      <div className="dex-banner dex-banner-warn" role="alert">{known ? t("dex.sent.unrecorded") : t("dex.sent.unknown")}</div>
      <div className="dex-detail-rows">
        <DetailRow label={t("dex.order.dashTx")}>
          <DexAddress value={txid} testId="dex-sell-sent-txid" />
        </DetailRow>
      </div>
      {inFlight && (
        <p className="field-hint" role="status" data-testid="dex-sell-sent-in-flight">{t("dex.sent.stillSending")}</p>
      )}
      <div className="dex-actions">
        <DashButton variant="tintedGray" data-testid="dex-sell-sent-back" disabled={inFlight} onClick={onBack}>{t("dex.sent.back")}</DashButton>
        <DashButton variant="tintedBlue" size="small" onClick={() => openActivity({ detail: txid })}>
          {t("dex.sent.showTransaction")}
        </DashButton>
      </div>
    </section>
  );
}

function OrderDetailView({
  walletId,
  order,
  loading = false,
  asset,
  onRefreshOrder,
  refreshOk,
  onBack,
}: {
  walletId: string;
  order: DexOrder | null;
  loading?: boolean;
  asset: DexAsset | null;
  onRefreshOrder: (orderId: string) => Promise<void>;
  refreshOk: number;
  onBack: () => void;
}) {
  const t = useT();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailure, setRefreshFailure] = useState<{ text: string; refreshOk: number } | null>(null);
  const error = refreshFailure?.refreshOk === refreshOk ? refreshFailure.text : null;
  useBackHandler(true, onBack, { page: true });

  if (!order) {
    return (
      <section className="card-l1 dex-panel">
        {loading ? <LoadingState testId="dex-order-loading" text={t("dex.portal.loading")} /> : <p className="field-hint">{t("dex.portal.noOrders")}</p>}
        <DashButton variant="tintedGray" onClick={onBack}>{t("dex.order.close")}</DashButton>
      </section>
    );
  }

  const refresh = async () => {
    setRefreshing(true);
    setRefreshFailure(null);
    try {
      await onRefreshOrder(order.id);
    } catch (e) {
      setRefreshFailure({ text: errText(e, t("dex.sell.quoteError")), refreshOk });
    } finally {
      setRefreshing(false);
    }
  };

  if (order.direction === "buy") {
    const buyAsset = asset ?? {
      id: order.assetId,
      symbol: order.symbol,
      chain: order.chain,
      chainName: order.chain,
      decimals: 8,
    };
    return (
      <BuyProgressCard
        walletId={walletId}
        asset={buyAsset}
        assetKnown={Boolean(asset && asset.supportsBuy && asset.nearAssetId !== null)}
        order={order}
        fallbackDepositAddress={order.depositAddress}
        fallbackDepositMemo={order.depositMemo}
        fallbackFromAmount={order.fromAmount}
        fallbackExpectedDash={order.expectedToAmount}
        fallbackExpiresAt={order.expiresAt}
        onRefresh={refresh}
        onBack={onBack}
        refreshError={error}
      />
    );
  }

  const sellAsset = asset ?? {
    id: order.assetId,
    symbol: order.symbol,
    chain: order.chain,
    chainName: order.chain,
    decimals: 8,
  };

  return (
    <SellProgressCard
      order={order}
      asset={sellAsset}
      refreshing={refreshing}
      refreshError={error}
      onRefresh={refresh}
      onBack={onBack}
    />
  );
}

function SellProgressCard({
  order,
  asset,
  refreshing,
  refreshError,
  onRefresh,
  onBack,
}: {
  order: DexOrder;
  asset: Pick<DexAsset, "id" | "symbol" | "chain" | "chainName" | "decimals">;
  refreshing: boolean;
  refreshError: string | null;
  onRefresh: () => Promise<void>;
  onBack: () => void;
}) {
  const t = useT();
  const b = useBackend();
  const { status } = order;
  const toAmount = order.actualToAmount ?? order.expectedToAmount;
  const providerName = order.provider === "near" ? t("dex.route.near") : t("dex.route.maya");

  const isAwaiting = status === "awaitingDeposit";
  const isPending = status === "pending";
  const isSwapping = status === "swapping";
  const isActive = isAwaiting || isPending || isSwapping;
  const isCompleted = status === "completed";
  const isTerminalProblem = status === "expired" || status === "refunded" || status === "failed";

  const title = isCompleted
    ? t("dex.sell.completedTitle")
    : isActive
      ? t("dex.sell.swappingTitle", { amount: order.fromAmount, symbol: order.symbol })
      : `${t("dex.order.directionSell")} · ${order.symbol}`;

  const subtitle = isCompleted
    ? t("dex.sell.completedSubtitle", { amount: toAmount, symbol: order.symbol, chain: asset.chainName })
    : isSwapping
      ? t("dex.sell.swappingSubtitle", { symbol: order.symbol, chain: asset.chainName })
      : isActive
        ? null
        : order.refundReason ?? t(`dex.order.status.${status}`);

  const stage1State = isAwaiting ? "is-active" : status === "expired" ? "is-stopped" : "is-done";
  const stage2State = isPending || isSwapping
    ? "is-active is-pulsing"
    : isCompleted
      ? "is-done"
      : status === "failed"
        ? "is-failed"
        : status === "refunded"
          ? "is-stopped"
          : "";
  const stage3State = isCompleted ? "is-done" : "";

  return (
    <section className="card-l1 dex-panel" data-testid="dex-order-detail" data-status={status}>
      <div className="dex-panel-head">
        <div className="dex-progress-head-left">
          <AssetIcon symbol={order.symbol} chain={order.chain} size={36} />
          <h2>{title}</h2>
        </div>
        <span className={`dex-status-pill dex-status-${status}`}>{t(`dex.order.status.${status}`)}</span>
      </div>

      <div className="dex-progress-track" role="list" aria-label={t("dex.sell.title")} data-testid="dex-sell-progress">
        <span className={`dex-progress-node ${stage1State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{stage1State === "is-done" ? "✓" : "1"}</span>
          <span>{t("dex.sell.stageSent")}</span>
        </span>
        <span className={`dex-progress-line${stage1State === "is-done" ? " is-filled" : ""}`} aria-hidden="true" />
        <span className={`dex-progress-node ${stage2State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{stage2State === "is-done" ? "✓" : "2"}</span>
          <span>{t("dex.sell.stageSwapping")}</span>
        </span>
        <span className={`dex-progress-line${isCompleted ? " is-filled" : ""}`} aria-hidden="true" />
        <span className={`dex-progress-node ${stage3State}`} role="listitem">
          <span className="dex-progress-dot" aria-hidden="true">{isCompleted ? "✓" : "3"}</span>
          <span>{t("dex.sell.stageDone")}</span>
        </span>
      </div>

      {subtitle && <p className="field-hint" data-testid={isCompleted ? "dex-sell-completed" : undefined}>{subtitle}</p>}

      {refreshError && <p className="form-problem" role="alert">{refreshError}</p>}

      <div className="dex-qr-layout">
        {isActive ? (
          <div className="dex-stage-visual is-swapping" role="status">
            <div className="dex-swap-pair">
              <AssetIcon symbol="DASH" chain="DASH" size={40} showNetwork={false} />
              <span className="dex-swap-arrow" aria-hidden="true">→</span>
              <AssetIcon symbol={order.symbol} chain={order.chain} size={40} />
            </div>
            <span className="dex-stage-caption">
              {isSwapping ? t("dex.sell.swappingBadge", { symbol: order.symbol }) : t("dex.sell.pendingBadge")}
            </span>
            <span className="field-hint">≈ {toAmount} {order.symbol}</span>
          </div>
        ) : isCompleted ? (
          <div className="dex-stage-visual is-completed" role="status">
            <span className="dex-stage-check" aria-hidden="true">✓</span>
            <span className="dex-stage-caption">{t("dex.sell.delivered")}</span>
            <span className="dex-stage-amount">{toAmount} {order.symbol}</span>
          </div>
        ) : (
          <div className={`dex-stage-visual ${status === "failed" ? "is-failed" : "is-warn"}`} role="status">
            <span className="dex-stage-alert" aria-hidden="true">!</span>
            <span className="dex-stage-caption">{t(`dex.order.status.${isTerminalProblem ? status : "failed"}`)}</span>
          </div>
        )}

        <div className="dex-detail-rows">
          <DetailRow label={t("dex.order.sent")}>
            {order.fromAmount} DASH
          </DetailRow>
          <DetailRow label={isCompleted ? t("dex.sell.delivered") : t("dex.order.expected")}>
            {isCompleted ? `${toAmount} ${order.symbol}` : `≈ ${toAmount} ${order.symbol}`}
          </DetailRow>
          <DetailRow label={t("dex.order.provider")}>
            {providerName}
          </DetailRow>
          <DetailRow label={t("dex.order.destination")}>
            <DexAddress value={order.toAddress} />
          </DetailRow>
          {order.refundAddress && (
            <DetailRow label={t("dex.order.refund")}>
              <DexAddress value={order.refundAddress} />
            </DetailRow>
          )}
          <DetailRow label={t("dex.order.deposit")}>
            <DexAddress value={order.depositAddress} />
          </DetailRow>
          {order.depositMemo && (
            <DetailRow label={t("dex.order.memo")}>
              <span className="dex-mono">{order.depositMemo}</span>
            </DetailRow>
          )}
          {order.dashTxid && (
            <DetailRow label={t("dex.order.dashTx")}>
              <DexAddress value={order.dashTxid} />
            </DetailRow>
          )}
          {order.outboundTxHash && (
            <DetailRow label={t("dex.order.outboundTx")}>
              <DexAddress value={order.outboundTxHash} />
            </DetailRow>
          )}
          {order.refundReason && (
            <DetailRow label={t("dex.order.refundReason")}>{order.refundReason}</DetailRow>
          )}
        </div>
      </div>

      <div className="dex-actions">
        <DashButton variant="tintedGray" onClick={onBack}>{t("dex.order.close")}</DashButton>
        <div className="dex-actions-end">
          {order.explorerUrl && (
            <DashButton variant="plainBlue" size="small" onClick={() => void b.dexOpenExplorer(order.explorerUrl!)}>
              {t("dex.order.openExplorer")}
            </DashButton>
          )}
          {ACTIVE_STATUSES.has(status) && (
            <DashButton
              variant="tintedBlue"
              size="small"
              data-testid="dex-order-refresh"
              disabled={refreshing}
              onClick={() => void onRefresh()}
            >
              {t("dex.order.refresh")}
            </DashButton>
          )}
        </div>
      </div>
    </section>
  );
}
