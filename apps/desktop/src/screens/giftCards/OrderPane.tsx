import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { isAppError } from "../../api/backend";
import type { BitrefillOrder, CardsRelayCard, CardsRelayOrder, CardsRelayOrderDetails, CtxOrder, GiftOrder, NetworkInfo } from "../../api/generated/types";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { CopyDashButton } from "../../components/copy";
import { CopyValue } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { ProviderIdentity } from "./ProviderIdentity";
import { BitrefillCheckout } from "./BitrefillCheckout";
import { Checkout } from "./Checkout";
import { CtxCheckout } from "./CtxCheckout";
import { GiftBarcode } from "./GiftBarcode";
import { InsufficientNote } from "./InsufficientNote";
import { MerchantLogo } from "./MerchantLogo";
import {
  bitrefillPlaceholder,
  cardsrelayPlaceholder,
  cleanOrderMerchantName,
  ctxPlaceholder,
  deleteOffered,
  findMerchantForOrder,
  formatMoney,
  FULFILLMENT_GRACE_MS,
  fulfillmentProgressPercent,
  merchantInitials,
  piggyPlaceholder,
  quotedShortfall,
  type ProviderId,
  type UnifiedMerchant,
} from "./model";

/** Timestamps of payments broadcast in this session, so the 30s fulfillment bar survives tab switches. */
const recentSends = new Map<string, number>();

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

function useFulfillmentGrace(sendKey: string, isFinished: boolean) {
  const [sentAt, setSentAt] = useState<number | null>(() => recentSends.get(sendKey) ?? null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    setSentAt(recentSends.get(sendKey) ?? null);
    setNow(Date.now());
  }, [sendKey]);

  useEffect(() => {
    if (!isFinished) return;
    recentSends.delete(sendKey);
    setSentAt(null);
  }, [sendKey, isFinished]);

  useEffect(() => {
    if (sentAt === null || isFinished) return;
    const deadline = sentAt + FULFILLMENT_GRACE_MS;
    const initial = Date.now();
    setNow(initial);
    if (initial >= deadline) return;
    const tick = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= deadline) window.clearInterval(tick);
    }, 100);
    return () => window.clearInterval(tick);
  }, [sentAt, isFinished]);

  const markSent = useCallback(() => {
    const at = Date.now();
    recentSends.set(sendKey, at);
    setSentAt(at);
    setNow(at);
  }, [sendKey]);

  const elapsedMs = sentAt !== null ? Math.max(0, now - sentAt) : 0;
  const inGraceWindow = sentAt !== null && !isFinished && elapsedMs < FULFILLMENT_GRACE_MS;
  const hadRecentSend = sentAt !== null && !isFinished && elapsedMs >= FULFILLMENT_GRACE_MS;
  const progressPercent = inGraceWindow ? fulfillmentProgressPercent(elapsedMs) : 0;

  return { inGraceWindow, hadRecentSend, elapsedMs, progressPercent, markSent };
}

function useExpiryClock(expiresAt: number | null | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const initial = Date.now();
    setNow(initial);
    if (!expiresAt || expiresAt <= 0) return;
    const remaining = expiresAt * 1000 - initial;
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 50);
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  return now;
}

function FulfillmentProgress({ elapsedMs, progressPercent }: { elapsedMs: number; progressPercent: number }) {
  const t = useT();
  const titleId = useId();
  const pct = Math.min(100, Math.max(0, progressPercent));
  const pastInitial = elapsedMs >= 7_000;
  return (
    <div className="gift-fulfilling-card" role="status" data-testid="gift-fulfilling">
      <div className="gift-fulfilling-head">
        <span id={titleId} className="gift-fulfilling-title">
          {t(pastInitial ? "giftCards.issuingStillWaiting" : "giftCards.issuingTitle")}
        </span>
      </div>
      <div
        className="gift-progress-track"
        role="progressbar"
        aria-labelledby={titleId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        data-testid="gift-fulfilling-bar"
      >
        <div className="gift-progress-fill" style={{ width: `${pct.toFixed(1)}%` }} />
      </div>
      <p className="field-hint">
        {t(pastInitial ? "giftCards.issuingChecking" : "giftCards.issuingHint")}
      </p>
    </div>
  );
}

type StatusTone = "ready" | "processing" | "pending" | "danger" | "muted";

function OrderHeader({
  provider,
  walletId,
  networkDir,
  piggySignedIn,
  piggyCatalogReady,
  merchant,
  title,
  cents,
  currency = "USD",
  statusLabel,
  statusTone,
  onClose,
}: {
  provider: ProviderId;
  walletId: string;
  networkDir: string;
  piggySignedIn: boolean;
  piggyCatalogReady: boolean;
  merchant: UnifiedMerchant | null;
  title: string;
  cents: number | null;
  currency?: string;
  statusLabel: string | null;
  statusTone: StatusTone;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className="gift-voucher-hero">
      <div className="gift-detail-head">
        {merchant ? (
          <MerchantLogo
            walletId={walletId}
            networkDir={networkDir}
            merchant={merchant}
            piggySignedIn={piggySignedIn}
            piggyCatalogReady={piggyCatalogReady}
            large
          />
        ) : (
          <span className="gift-logo-tile is-large is-fallback" aria-hidden="true">
            {merchantInitials(title)}
          </span>
        )}
        <div className="gift-detail-title-group">
          <h2>{title}</h2>
          <ProviderIdentity provider={provider} context="soldBy" />
          {statusLabel && (
            <span className={`gift-status-badge is-${statusTone}`} role="status">
              <span className="gift-status-badge-dot" aria-hidden="true" />
              {statusLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          className="gift-icon-close"
          onClick={onClose}
          aria-label={t("giftCards.closeDetail")}
        >
          ✕
        </button>
      </div>
      {cents !== null && (() => {
        const formatted = formatMoney(cents, currency);
        const showCode = !formatted.toUpperCase().includes(currency.toUpperCase());
        return (
          <div className="gift-voucher-amount">
            <span className="gift-voucher-price">{formatted}</span>
            {showCode && <span className="gift-voucher-currency">{currency}</span>}
          </div>
        );
      })()}
    </div>
  );
}

function VoucherCard({
  code,
  codeLabel,
  pin,
  pinLabel,
  claimHost,
  onOpenClaim,
  children,
}: {
  code: string | null;
  codeLabel: string;
  pin: string | null;
  pinLabel: string;
  claimHost: string | null;
  onOpenClaim?: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  return (
    <div className="gift-voucher-ticket">
      <div className="gift-voucher-divider" aria-hidden="true" />
      <div className="gift-voucher-body">
        {code && (
          <div className="gift-code-block">
            <span className="gift-code-label">{codeLabel}</span>
            <div className="gift-code-well">
              <code className="gift-code-value">{code}</code>
            </div>
            <CopyDashButton
              text={code}
              variant="filledBlue"
              size="medium"
              className="gift-cta-full"
              data-testid="gift-copy-code"
            >
              {t("giftCards.copyCode")}
            </CopyDashButton>
          </div>
        )}
        {pin && (
          <div className="gift-pin-block">
            <div className="gift-pin-info">
              <span className="gift-code-label">{pinLabel}</span>
              <code className="gift-pin-value">{pin}</code>
            </div>
            <CopyDashButton text={pin} variant="tintedGray" size="small" data-testid="gift-copy-pin">
              {t("giftCards.copyPin")}
            </CopyDashButton>
          </div>
        )}
        {claimHost && onOpenClaim && (
          <DashButton
            variant={code ? "tintedGray" : "filledBlue"}
            size={code ? "small" : "medium"}
            className="gift-cta-full"
            onClick={onOpenClaim}
          >
            {t("giftCards.redeem", { host: claimHost })}
          </DashButton>
        )}
        {children}
      </div>
    </div>
  );
}

function OrderMeta({ orderId }: { orderId: string }) {
  const t = useT();
  return (
    <div className="gift-order-meta">
      <span className="gift-order-meta-label">{t("giftCards.orderId")}</span>
      <CopyValue value={orderId} label={t("giftCards.orderId")} mono />
    </div>
  );
}

function OrderFooter({
  refreshing,
  onRefresh,
  canDelete,
  requiresConfirm,
  paidWarning,
  fallbackError,
  onDelete,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  canDelete: boolean;
  requiresConfirm: () => boolean;
  paidWarning: boolean;
  fallbackError: string;
  onDelete: () => Promise<void>;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  useEffect(() => {
    if (!canDelete) setConfirming(false);
  }, [canDelete]);

  const performDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete();
    } catch (e: unknown) {
      setDeleteError(problem(e, fallbackError));
      setDeleting(false);
    }
  };

  return (
    <div className="gift-detail-footer">
      {deleteError && <p className="form-problem" role="alert">{deleteError}</p>}
      {confirming && canDelete ? (
        <div className="gift-delete-confirm" data-testid="gift-order-delete-confirm-box">
          <p className="field-hint">
            {t(paidWarning ? "giftCards.deletePaidWarning" : "giftCards.deleteConfirmHint")}
          </p>
          <div className="gift-actions">
            <DashButton
              variant="plainRed"
              size="small"
              disabled={deleting}
              data-testid="gift-order-delete-confirm"
              onClick={() => void performDelete()}
            >
              {deleting ? t("giftCards.deletingOrder") : t("giftCards.confirmDeleteOrder")}
            </DashButton>
            <DashButton
              variant="tintedGray"
              size="small"
              disabled={deleting}
              data-testid="gift-order-delete-cancel"
              onClick={() => {
                setConfirming(false);
                setDeleteError(null);
              }}
            >
              {t("giftCards.cancelDeleteOrder")}
            </DashButton>
          </div>
        </div>
      ) : (
        <div className="gift-actions gift-actions-spread">
          <DashButton variant="tintedGray" size="small" disabled={refreshing || deleting} onClick={onRefresh}>
            {t("giftCards.refresh")}
          </DashButton>
          {canDelete && (
            <DashButton
              variant="plainRed"
              size="small"
              disabled={deleting}
              data-testid="gift-order-delete"
              onClick={() => {
                if (requiresConfirm()) {
                  setDeleteError(null);
                  setConfirming(true);
                } else {
                  void performDelete();
                }
              }}
            >
              {deleting ? t("giftCards.deletingOrder") : t("giftCards.deleteOrder")}
            </DashButton>
          )}
        </div>
      )}
    </div>
  );
}

export interface OrderPaneProps {
  walletId: string;
  provider: ProviderId;
  orderId: string;
  preview?: { merchantName: string; cents: number | null; currency?: string };
  initialPiggyOrder?: GiftOrder;
  initialCtxOrder?: CtxOrder;
  initialBitrefillOrder?: BitrefillOrder;
  initialCardsRelayOrder?: CardsRelayOrder;
  network: NetworkInfo;
  merchants: readonly UnifiedMerchant[];
  piggySignedIn: boolean;
  piggyCatalogReady: boolean;
  onClose: () => void;
  onBuyAgain: (merchantKey: string) => void;
}

export function OrderPane(props: OrderPaneProps) {
  if (props.provider === "ctx") {
    return <CtxOrderPane {...props} />;
  }
  if (props.provider === "bitrefill") {
    return <BitrefillOrderPane {...props} />;
  }
  if (props.provider === "cardsrelay") {
    return <CardsRelayOrderPane {...props} />;
  }
  return <PiggyOrderPane {...props} />;
}

function PiggyOrderPane({
  walletId,
  orderId,
  preview,
  initialPiggyOrder,
  network,
  merchants,
  piggySignedIn,
  piggyCatalogReady,
  onClose,
  onBuyAgain,
}: OrderPaneProps) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const sendKey = `piggy:${orderId}`;
  const info = useQuery({
    queryKey: ["giftCards", walletId, "detail", orderId],
    queryFn: () => b.giftCardDetails(walletId, orderId),
    placeholderData: initialPiggyOrder ? piggyPlaceholder(initialPiggyOrder) : undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      const sentAt = recentSends.get(sendKey);
      const inGrace = sentAt !== undefined && Date.now() - sentAt < FULFILLMENT_GRACE_MS;
      if (data && (data.status === "complete" || data.status === "cancelled")) return false;
      const nonTerminalPaid =
        sentAt !== undefined ||
        (data !== undefined &&
          (data.status === "processing" ||
            (data.status === "awaitingPayment" &&
              (data.order.txid !== null || (!data.invoiceVerifiable && data.order.expiresAt * 1000 > Date.now())))));
      const quoteOpen = ((data?.order ?? initialPiggyOrder)?.expiresAt ?? 0) * 1000 > Date.now();
      if (state.status === "error") return nonTerminalPaid ? 10_000 : quoteOpen ? 5000 : false;
      if (!data) return false;
      if (inGrace) return 2000;
      return nonTerminalPaid ? 5000 : false;
    },
  });
  const details = info.data;
  const orderShort = info.isError ? quotedShortfall(info.error) : null;
  const isFinished = details !== undefined && (details.status === "complete" || details.status === "cancelled");
  const { inGraceWindow, hadRecentSend, elapsedMs, progressPercent, markSent } = useFulfillmentGrace(sendKey, isFinished);

  useEffect(() => {
    if (!details || info.isPlaceholderData) return;
    client.setQueryData<GiftOrder[]>(["giftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id && (o.txid !== details.order.txid || o.expiresAt !== details.order.expiresAt)
          ? { ...o, txid: details.order.txid, expiresAt: details.order.expiresAt }
          : o,
      ),
    );
  }, [client, walletId, details, info.isPlaceholderData]);

  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (card: number, host: string) => {
    setClaimError(null);
    void b.giftCardOpenClaim(walletId, orderId, card, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.providerError"))));
  };
  const paidWarning =
    inGraceWindow ||
    hadRecentSend ||
    (details !== undefined &&
      (details.order.txid !== null || details.status === "processing" || details.status === "complete"));
  const canDelete = deleteOffered(
    inGraceWindow || hadRecentSend || (details !== undefined && (details.order.txid !== null || details.order.paymentUnknown)),
    isFinished,
  );
  const isSafeOneClick = () =>
    !inGraceWindow &&
    !hadRecentSend &&
    !info.isPlaceholderData &&
    details !== undefined &&
    details.order.txid === null &&
    (details.status === "cancelled" ||
      (details.status === "awaitingPayment" && Date.now() >= details.order.expiresAt * 1000));
  const deleteOrder = async () => {
    await b.giftCardDeleteOrder(walletId, orderId);
    recentSends.delete(sendKey);
    client.setQueryData<GiftOrder[]>(
      ["giftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["giftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["giftCards", walletId, "detail", orderId] });
    onClose();
  };

  const displayRawName = details ? details.order.name : preview?.merchantName ?? "";
  const title = displayRawName ? cleanOrderMerchantName(displayRawName) : t("giftCards.order");
  const cents = details ? details.order.cents : preview?.cents ?? null;
  const matchedMerchant = displayRawName ? findMerchantForOrder(displayRawName, merchants) : null;
  const expiryNow = useExpiryClock(details?.order.expiresAt);
  const isExpiredUnpaid =
    !inGraceWindow &&
    !hadRecentSend &&
    details !== undefined &&
    details.status === "awaitingPayment" &&
    details.order.txid === null &&
    expiryNow >= details.order.expiresAt * 1000;
  const statusLabel = inGraceWindow
    ? t("giftCards.issuingStatus")
    : details
      ? isExpiredUnpaid
        ? t("giftCards.expiredStatus")
        : t(`giftCards.status.${details.status}`)
      : null;
  const statusTone: StatusTone = inGraceWindow
    ? "processing"
    : !details
      ? "muted"
      : details.status === "complete"
        ? "ready"
        : details.status === "processing"
          ? "processing"
          : details.status === "cancelled"
            ? "danger"
            : isExpiredUnpaid
              ? "muted"
              : "pending";

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <OrderHeader
        provider="piggy"
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={matchedMerchant}
        title={title}
        cents={cents}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {((info.isPending && !details) || info.isPlaceholderData) && (
        <LoadingState testId="gift-order-loading" text={t("giftCards.loadingOrder")} />
      )}
      {orderShort && <InsufficientNote short={orderShort} network={network} order />}
      {info.isError && !orderShort && (
        <p className="form-problem" role="alert">{problem(info.error, t("giftCards.providerError"))}</p>
      )}

      {details && (
        <>
          {inGraceWindow && <FulfillmentProgress elapsedMs={elapsedMs} progressPercent={progressPercent} />}
          {details.order.invoice && (details.invoiceVerifiable || details.order.txid !== null || hadRecentSend) && (
            <Checkout
              details={details}
              invoice={details.order.invoice}
              network={network}
              walletId={walletId}
              inGraceWindow={inGraceWindow}
              onPaymentSent={markSent}
            />
          )}
          {!inGraceWindow &&
            !info.isPlaceholderData &&
            details.status === "awaitingPayment" &&
            details.order.invoice !== null &&
            !details.invoiceVerifiable &&
            details.order.txid === null &&
            !hadRecentSend &&
            !isExpiredUnpaid && (
              <div className="gift-state-card" role="status" data-testid="gift-invoice-unverifiable">
                <p className="field-hint">{t("giftCards.invoicePending")}</p>
              </div>
            )}
          {!inGraceWindow && details.status === "processing" && (
            <div className="gift-state-card is-inline" role="status">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">
                {t(hadRecentSend ? "giftCards.processingDelayed" : "giftCards.processingHint")}
              </p>
            </div>
          )}
          {!inGraceWindow &&
            details.status === "awaitingPayment" &&
            details.order.invoice === null &&
            details.order.txid === null &&
            !hadRecentSend && (
            <div className="gift-state-card">
              <p className="field-hint">
                {t(isExpiredUnpaid ? "giftCards.expired" : "giftCards.invoicePending")}
              </p>
              {isExpiredUnpaid && matchedMerchant && (
                <DashButton variant="tintedBlue" size="small" onClick={() => onBuyAgain(matchedMerchant.key)}>
                  {t("giftCards.buyAgain")}
                </DashButton>
              )}
            </div>
          )}
          {!inGraceWindow && details.order.invoice !== null && isExpiredUnpaid && matchedMerchant && (
            <DashButton variant="tintedBlue" size="small" className="gift-cta-full" onClick={() => onBuyAgain(matchedMerchant.key)}>
              {t("giftCards.buyAgain")}
            </DashButton>
          )}
          {details.status === "complete" &&
            (details.cards.some((c) => c.code || c.pin || c.claimHost) ? (
              details.cards.map((card, i) => (
                <VoucherCard
                  key={i}
                  code={card.code}
                  codeLabel={t("giftCards.claimCode")}
                  pin={card.pin}
                  pinLabel={t("giftCards.pin")}
                  claimHost={card.claimHost}
                  onOpenClaim={card.claimHost ? () => openClaim(i, card.claimHost!) : undefined}
                />
              ))
            ) : (
              <div className="gift-state-card">
                <p className="field-hint">{t("giftCards.noCodes")}</p>
              </div>
            ))}
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
          <OrderMeta orderId={details.order.id} />
        </>
      )}

      <OrderFooter
        refreshing={info.isFetching}
        onRefresh={() => void info.refetch()}
        canDelete={canDelete}
        requiresConfirm={() => !isSafeOneClick()}
        paidWarning={paidWarning}
        fallbackError={t("giftCards.providerError")}
        onDelete={deleteOrder}
      />
    </aside>
  );
}

function CtxOrderPane({
  walletId,
  orderId,
  preview,
  initialCtxOrder,
  network,
  merchants,
  piggySignedIn,
  piggyCatalogReady,
  onClose,
  onBuyAgain,
}: OrderPaneProps) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const sendKey = `ctx:${orderId}`;
  const info = useQuery({
    queryKey: ["ctxGiftCards", walletId, "detail", orderId],
    queryFn: () => b.ctxGiftCardDetails(walletId, orderId),
    placeholderData: initialCtxOrder ? ctxPlaceholder(initialCtxOrder) : undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      const sentAt = recentSends.get(sendKey);
      const inGrace = sentAt !== undefined && Date.now() - sentAt < FULFILLMENT_GRACE_MS;
      if (data?.finished) return false;
      const nonTerminalPaid =
        sentAt !== undefined || (data !== undefined && (data.order.status === "paid" || data.order.txid !== null));
      if (state.status === "error") return nonTerminalPaid ? 10_000 : false;
      if (!data) return false;
      if (inGrace) return 2000;
      return nonTerminalPaid ? 5000 : false;
    },
  });
  const details = info.data;
  const isFinished = details !== undefined && details.finished;
  const { inGraceWindow, hadRecentSend, elapsedMs, progressPercent, markSent } = useFulfillmentGrace(sendKey, isFinished);

  useEffect(() => {
    if (!details || info.isPlaceholderData) return;
    client.setQueryData<CtxOrder[]>(["ctxGiftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id && (o.status !== details.order.status || o.txid !== details.order.txid)
          ? { ...o, status: details.order.status, txid: details.order.txid }
          : o,
      ),
    );
  }, [client, walletId, details, info.isPlaceholderData]);

  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (host: string) => {
    setClaimError(null);
    void b.ctxGiftCardOpenClaim(walletId, orderId, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.ctx.providerError"))));
  };
  const paidWarning =
    inGraceWindow ||
    hadRecentSend ||
    (details !== undefined &&
      (details.order.txid !== null || details.order.status === "paid" || details.order.status === "fulfilled"));
  const canDelete = deleteOffered(
    inGraceWindow || hadRecentSend || (details !== undefined && (details.order.txid !== null || details.order.paymentUnknown)),
    isFinished,
  );
  const isSafeOneClick = () =>
    !inGraceWindow &&
    !hadRecentSend &&
    !info.isPlaceholderData &&
    details !== undefined &&
    details.order.txid === null &&
    (details.order.status === "rejected" ||
      (details.order.status === "unpaid" && Date.now() >= details.order.expiresAt * 1000));
  const deleteOrder = async () => {
    await b.ctxGiftCardDeleteOrder(walletId, orderId);
    recentSends.delete(sendKey);
    client.setQueryData<CtxOrder[]>(
      ["ctxGiftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["ctxGiftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "detail", orderId] });
    onClose();
  };

  const displayRawName = details ? details.order.merchantName || preview?.merchantName || details.order.id : preview?.merchantName ?? "";
  const title = displayRawName ? cleanOrderMerchantName(displayRawName) : t("giftCards.order");
  const cents = details ? details.order.cents : preview?.cents ?? null;
  const matchedMerchant = displayRawName ? findMerchantForOrder(displayRawName, merchants) : null;
  const expiryNow = useExpiryClock(details?.order.expiresAt);
  const isExpiredUnpaid =
    !inGraceWindow &&
    !hadRecentSend &&
    details !== undefined &&
    details.order.status === "unpaid" &&
    details.order.txid === null &&
    expiryNow >= details.order.expiresAt * 1000;
  const statusLabel = inGraceWindow
    ? t("giftCards.issuingStatus")
    : details
      ? isExpiredUnpaid
        ? t("giftCards.expiredStatus")
        : t(`giftCards.ctx.status.${details.order.status}`)
      : null;
  const statusTone: StatusTone = inGraceWindow
    ? "processing"
    : !details
      ? "muted"
      : details.order.status === "fulfilled"
        ? "ready"
        : details.order.status === "paid"
          ? "processing"
          : details.order.status === "rejected"
            ? "danger"
            : isExpiredUnpaid
              ? "muted"
              : "pending";

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <OrderHeader
        provider="ctx"
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={matchedMerchant}
        title={title}
        cents={cents}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {((info.isPending && !details) || info.isPlaceholderData) && (
        <LoadingState testId="ctx-order-loading" text={t("giftCards.ctx.loadingOrder")} />
      )}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.ctx.providerError"))}</p>}

      {details && (
        <>
          {inGraceWindow && <FulfillmentProgress elapsedMs={elapsedMs} progressPercent={progressPercent} />}
          {details.order.invoice && (details.invoiceVerifiable || details.order.txid !== null || hadRecentSend) && (
            <CtxCheckout
              details={details}
              invoice={details.order.invoice}
              network={network}
              walletId={walletId}
              inGraceWindow={inGraceWindow}
              onPaymentSent={markSent}
            />
          )}
          {!inGraceWindow &&
            !info.isPlaceholderData &&
            details.order.status === "unpaid" &&
            !details.invoiceVerifiable &&
            details.order.txid === null &&
            !hadRecentSend &&
            !isExpiredUnpaid && (
              <div className="gift-state-card" role="status" data-testid="ctx-invoice-unverifiable">
                <p className="field-hint">{t("giftCards.ctx.invoicePending")}</p>
              </div>
            )}
          {!inGraceWindow && details.order.status === "paid" && (
            <div className="gift-state-card is-inline" role="status">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">
                {t(hadRecentSend ? "giftCards.processingDelayed" : "giftCards.processingHint")}
              </p>
            </div>
          )}
          {!inGraceWindow &&
            details.order.status === "unpaid" &&
            details.order.invoice === null &&
            details.order.txid === null &&
            !hadRecentSend &&
            isExpiredUnpaid && (
            <div className="gift-state-card">
              <p className="field-hint">{t("giftCards.expired")}</p>
              {matchedMerchant && (
                <DashButton variant="tintedBlue" size="small" onClick={() => onBuyAgain(matchedMerchant.key)}>
                  {t("giftCards.buyAgain")}
                </DashButton>
              )}
            </div>
          )}
          {!inGraceWindow && details.order.invoice !== null && isExpiredUnpaid && matchedMerchant && (
            <DashButton variant="tintedBlue" size="small" className="gift-cta-full" onClick={() => onBuyAgain(matchedMerchant.key)}>
              {t("giftCards.buyAgain")}
            </DashButton>
          )}
          {details.order.status === "fulfilled" &&
            (details.cardNumber || details.cardPin || details.redeemUrl ? (
              <VoucherCard
                code={details.cardNumber}
                codeLabel={t("giftCards.ctx.cardNumber")}
                pin={details.cardPin}
                pinLabel={t("giftCards.ctx.cardPin")}
                claimHost={details.redeemUrl}
                onOpenClaim={details.redeemUrl ? () => openClaim(details.redeemUrl!) : undefined}
              />
            ) : (
              <div className="gift-state-card">
                <p className="field-hint">{t("giftCards.ctx.noCodes")}</p>
              </div>
            ))}
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
          <OrderMeta orderId={details.order.id} />
        </>
      )}

      <OrderFooter
        refreshing={info.isFetching}
        onRefresh={() => void info.refetch()}
        canDelete={canDelete}
        requiresConfirm={() => !isSafeOneClick()}
        paidWarning={paidWarning}
        fallbackError={t("giftCards.ctx.providerError")}
        onDelete={deleteOrder}
      />
    </aside>
  );
}

function BitrefillOrderPane({
  walletId,
  orderId,
  preview,
  initialBitrefillOrder,
  network,
  merchants,
  piggySignedIn,
  piggyCatalogReady,
  onClose,
  onBuyAgain,
}: OrderPaneProps) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const sendKey = `bitrefill:${orderId}`;
  const info = useQuery({
    queryKey: ["bitrefillGiftCards", walletId, "detail", orderId],
    queryFn: () => b.bitrefillGiftCardDetails(walletId, orderId),
    placeholderData: initialBitrefillOrder ? bitrefillPlaceholder(initialBitrefillOrder) : undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      const sentAt = recentSends.get(sendKey);
      const inGrace = sentAt !== undefined && Date.now() - sentAt < FULFILLMENT_GRACE_MS;
      if (data?.finished) return false;
      const nonTerminalPaid =
        sentAt !== undefined ||
        (data !== undefined && (data.order.status === "processing" || data.order.txid !== null));
      if (state.status === "error") return nonTerminalPaid ? 10_000 : false;
      if (!data) return false;
      if (inGrace) return 2000;
      return nonTerminalPaid ? 10_000 : false;
    },
  });
  const details = info.data;
  const isFinished = details !== undefined && details.finished;
  const { inGraceWindow, hadRecentSend, elapsedMs, progressPercent, markSent } = useFulfillmentGrace(sendKey, isFinished);

  useEffect(() => {
    if (!details || info.isPlaceholderData) return;
    client.setQueryData<BitrefillOrder[]>(["bitrefillGiftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id && (o.status !== details.order.status || o.txid !== details.order.txid)
          ? { ...o, status: details.order.status, txid: details.order.txid }
          : o,
      ),
    );
  }, [client, walletId, details, info.isPlaceholderData]);

  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (cardIndex: number, host: string) => {
    setClaimError(null);
    void b.bitrefillGiftCardOpenClaim(walletId, orderId, cardIndex, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.bitrefill.providerError"))));
  };
  const paidWarning =
    inGraceWindow ||
    hadRecentSend ||
    (details !== undefined &&
      (details.order.txid !== null || details.order.status === "processing" || details.order.status === "complete"));
  const canDelete =
    !info.isPlaceholderData &&
    (details?.order.createdAt ?? 0) > 0 &&
    deleteOffered(
      inGraceWindow || hadRecentSend || (details !== undefined && (details.order.txid !== null || details.order.paymentUnknown)),
      isFinished,
    );
  const isSafeOneClick = () =>
    !inGraceWindow &&
    !hadRecentSend &&
    !info.isPlaceholderData &&
    details !== undefined &&
    details.order.txid === null &&
    (details.order.status === "failed" ||
      (details.order.status === "unpaid" &&
        (details.order.invoice === null || Date.now() >= details.order.expiresAt * 1000)));
  const deleteOrder = async () => {
    await b.bitrefillGiftCardDeleteOrder(walletId, orderId);
    recentSends.delete(sendKey);
    client.setQueryData<BitrefillOrder[]>(
      ["bitrefillGiftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["bitrefillGiftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["bitrefillGiftCards", walletId, "detail", orderId] });
    onClose();
  };

  const displayRawName = details ? details.order.merchantName || preview?.merchantName || details.order.id : preview?.merchantName ?? "";
  const exactMerchant = details?.order.merchantId
    ? merchants.find((m) => m.bitrefill?.id === details.order.merchantId) ?? null
    : null;
  const title = exactMerchant?.name ?? (displayRawName ? cleanOrderMerchantName(displayRawName) : t("giftCards.order"));
  const cents = details ? details.order.faceMinor : preview?.cents ?? null;
  const currency = details?.order.currency || preview?.currency || "USD";
  const expiryNow = useExpiryClock(details?.order.expiresAt);
  const isExpiredUnpaid =
    !inGraceWindow &&
    !hadRecentSend &&
    details !== undefined &&
    details.order.status === "unpaid" &&
    details.order.txid === null &&
    (details.order.invoice === null || expiryNow >= details.order.expiresAt * 1000);
  const statusLabel = inGraceWindow
    ? t("giftCards.issuingStatus")
    : details
      ? isExpiredUnpaid
        ? t("giftCards.expiredStatus")
        : t(`giftCards.bitrefill.status.${details.order.status}`)
      : null;
  const statusTone: StatusTone = inGraceWindow
    ? "processing"
    : !details
      ? "muted"
      : details.order.status === "complete"
        ? "ready"
        : details.order.status === "processing"
          ? "processing"
          : details.order.status === "failed"
            ? "danger"
            : isExpiredUnpaid
              ? "muted"
              : "pending";

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <OrderHeader
        provider="bitrefill"
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={exactMerchant}
        title={title}
        cents={cents}
        currency={currency}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {((info.isPending && !details) || info.isPlaceholderData) && (
        <LoadingState testId="bitrefill-order-loading" text={t("giftCards.bitrefill.loadingOrder")} />
      )}
      {info.isError && (
        <p className="form-problem" role="alert">{problem(info.error, t("giftCards.bitrefill.providerError"))}</p>
      )}

      {details && (
        <>
          {inGraceWindow && <FulfillmentProgress elapsedMs={elapsedMs} progressPercent={progressPercent} />}
          {details.order.invoice && (details.invoiceVerifiable || details.order.txid !== null || hadRecentSend) && (
            <BitrefillCheckout
              details={details}
              invoice={details.order.invoice}
              network={network}
              walletId={walletId}
              inGraceWindow={inGraceWindow}
              onPaymentSent={markSent}
            />
          )}
          {!inGraceWindow &&
            !info.isPlaceholderData &&
            details.order.status === "unpaid" &&
            !details.invoiceVerifiable &&
            details.order.txid === null &&
            !hadRecentSend &&
            !isExpiredUnpaid && (
              <div className="gift-state-card" role="status" data-testid="bitrefill-invoice-unverifiable">
                <p className="field-hint">{t("giftCards.bitrefill.invoicePending")}</p>
              </div>
            )}
          {!inGraceWindow && details.order.status === "processing" && (
            <div className="gift-state-card is-inline" role="status">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">
                {t(hadRecentSend ? "giftCards.processingDelayed" : "giftCards.processingHint")}
              </p>
            </div>
          )}
          {!inGraceWindow &&
            details.order.status === "unpaid" &&
            details.order.invoice === null &&
            details.order.txid === null &&
            !hadRecentSend &&
            isExpiredUnpaid && (
            <div className="gift-state-card">
              <p className="field-hint">{t("giftCards.expired")}</p>
              {exactMerchant && (
                <DashButton variant="tintedBlue" size="small" onClick={() => onBuyAgain(exactMerchant.key)}>
                  {t("giftCards.buyAgain")}
                </DashButton>
              )}
            </div>
          )}
          {!inGraceWindow && details.order.invoice !== null && isExpiredUnpaid && exactMerchant && (
            <DashButton variant="tintedBlue" size="small" className="gift-cta-full" onClick={() => onBuyAgain(exactMerchant.key)}>
              {t("giftCards.buyAgain")}
            </DashButton>
          )}
          {details.order.status === "complete" &&
            (details.cards.some((c) => c.code || c.pin || c.claimHost || c.instructions) ? (
              details.cards.map((card, i) => (
                <div key={`${orderId}-${i}`} className="gift-bitrefill-card">
                  {(card.code || card.pin || card.claimHost) && (
                    <VoucherCard
                      code={card.code}
                      codeLabel={t("giftCards.claimCode")}
                      pin={card.pin}
                      pinLabel={t("giftCards.pin")}
                      claimHost={card.claimHost}
                      onOpenClaim={card.claimHost ? () => openClaim(i, card.claimHost!) : undefined}
                    />
                  )}
                  {card.instructions && (
                    <div className="gift-instructions" data-testid="gift-instructions">
                      <span className="gift-code-label">{t("giftCards.instructions")}</span>
                      <p className="field-hint">{card.instructions}</p>
                    </div>
                  )}
                </div>
              ))
            ) : (
              <div className="gift-state-card">
                <p className="field-hint">{t("giftCards.bitrefill.noCodes")}</p>
              </div>
            ))}
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
          <OrderMeta orderId={details.order.id} />
        </>
      )}

      <OrderFooter
        refreshing={info.isFetching}
        onRefresh={() => void info.refetch()}
        canDelete={canDelete}
        requiresConfirm={() => !isSafeOneClick()}
        paidWarning={paidWarning}
        fallbackError={t("giftCards.bitrefill.providerError")}
        onDelete={deleteOrder}
      />
    </aside>
  );
}

function CardsRelayVoucher({ card, index, count, onOpenClaim }: {
  card: CardsRelayCard;
  index: number;
  count: number;
  onOpenClaim: (index: number, host: string) => void;
}) {
  const t = useT();
  const barcodeLabel = t("giftCards.cardsrelay.barcode");
  return (
    <div className="gift-voucher-card" data-testid={`cardsrelay-card-${index}`}>
      {count > 1 && <span className="gift-code-label">{t("giftCards.cardsrelay.cardOf", { n: index + 1, count })}</span>}
      <VoucherCard
        code={card.number}
        codeLabel={t("giftCards.cardsrelay.cardNumber")}
        pin={card.pin}
        pinLabel={t("giftCards.cardsrelay.cardPin")}
        claimHost={card.redeemHost}
        onOpenClaim={card.redeemHost ? () => onOpenClaim(index, card.redeemHost!) : undefined}
      >
        {card.redeemChallenge && (
          <div className="gift-pin-block">
            <div className="gift-pin-info">
              <span className="gift-code-label">{t("giftCards.cardsrelay.redeemCode")}</span>
              <code className="gift-pin-value">{card.redeemChallenge}</code>
            </div>
            <CopyDashButton text={card.redeemChallenge} variant="tintedGray" size="small" data-testid="gift-copy-challenge">
              {t("giftCards.copyCode")}
            </CopyDashButton>
          </div>
        )}
        {card.barcodeValue && (
          <div className="gift-barcode-block">
            <span className="gift-code-label">{barcodeLabel}</span>
            <GiftBarcode value={card.barcodeValue} format={card.barcodeFormat} label={barcodeLabel} />
            <span className="gift-barcode-value" data-testid="gift-barcode-value">{card.barcodeValue}</span>
          </div>
        )}
      </VoucherCard>
    </div>
  );
}

function RefundNote({ details, network }: { details: CardsRelayOrderDetails; network: NetworkInfo }) {
  const t = useT();
  const shown = useDisplay(network);
  const { order, refund, partialRefund } = details;
  const reason = order.status === "rejected" ? order.reason : null;
  const sent = partialRefund ?? refund;
  return (
    <>
      {reason && (
        <div className="gift-state-card" role="status" data-testid="cardsrelay-reason">
          <p className="field-hint">{t(`giftCards.cardsrelay.reason.${reason === "other" ? "declined" : reason}`)}</p>
        </div>
      )}
      {partialRefund && (
        <div className="gift-state-card" role="status" data-testid="cardsrelay-partial-refund">
          <p className="field-hint">
            {t(partialRefund.sent ? "giftCards.cardsrelay.partialSent" : "giftCards.cardsrelay.partialPending", { count: partialRefund.cards ?? 1 })}
          </p>
        </div>
      )}
      {sent?.sent && (sent.txid || (sent.duffs !== null && sent.address)) && (
        <div className="gift-state-card" data-testid="cardsrelay-refund-sent">
          {sent.duffs !== null && sent.address && (
            <p className="field-hint">{t("giftCards.cardsrelay.refundSent", { amount: shown.withUnit(sent.duffs), address: sent.address })}</p>
          )}
          {sent.txid && <CopyValue value={sent.txid} label={t("giftCards.cardsrelay.refundTxLabel")} mono />}
        </div>
      )}
    </>
  );
}

function CardsRelayOrderPane({
  walletId,
  orderId,
  preview,
  initialCardsRelayOrder,
  network,
  merchants,
  piggySignedIn,
  piggyCatalogReady,
  onClose,
  onBuyAgain,
}: OrderPaneProps) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const sendKey = `cardsrelay:${orderId}`;
  const info = useQuery({
    queryKey: ["cardsrelayGiftCards", walletId, "detail", orderId],
    queryFn: () => b.cardsrelayGiftCardDetails(walletId, orderId),
    placeholderData: initialCardsRelayOrder ? cardsrelayPlaceholder(initialCardsRelayOrder) : undefined,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      const sentAt = recentSends.get(sendKey);
      const inGrace = sentAt !== undefined && Date.now() - sentAt < FULFILLMENT_GRACE_MS;
      if (data?.finished) return false;
      const owed =
        sentAt !== undefined || (data !== undefined && (data.order.status === "paid" || data.order.txid !== null));
      if (state.status === "error") return owed ? 10_000 : false;
      if (!data) return false;
      if (inGrace) return 2000;
      if (data.order.status === "rejected") return owed ? 30_000 : false;
      return owed ? 5000 : false;
    },
  });
  const details = info.data;
  const isFinished = details !== undefined && details.finished;
  const { inGraceWindow, hadRecentSend, elapsedMs, progressPercent, markSent } = useFulfillmentGrace(sendKey, isFinished);

  useEffect(() => {
    if (!details || info.isPlaceholderData) return;
    client.setQueryData<CardsRelayOrder[]>(["cardsrelayGiftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id
          && (o.status !== details.order.status || o.reason !== details.order.reason || o.txid !== details.order.txid)
          ? { ...o, status: details.order.status, reason: details.order.reason, txid: details.order.txid }
          : o,
      ),
    );
  }, [client, walletId, details, info.isPlaceholderData]);

  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (card: number, host: string) => {
    setClaimError(null);
    void b.cardsrelayGiftCardOpenClaim(walletId, orderId, card, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.cardsrelay.providerError"))));
  };
  const paidWarning =
    inGraceWindow ||
    hadRecentSend ||
    (details !== undefined &&
      (details.order.txid !== null || details.order.status === "paid" || details.order.status === "fulfilled"));
  const canDelete =
    !info.isFetching &&
    !info.isError &&
    deleteOffered(
      inGraceWindow || hadRecentSend || (details !== undefined && (details.order.txid !== null || details.order.paymentUnknown)),
      isFinished,
    );
  const isSafeOneClick = () =>
    !inGraceWindow &&
    !hadRecentSend &&
    !info.isPlaceholderData &&
    details !== undefined &&
    details.order.txid === null &&
    (details.order.status === "rejected" ||
      (details.order.status === "unpaid" && Date.now() >= details.order.expiresAt * 1000));
  const deleteOrder = async () => {
    try {
      await b.cardsrelayGiftCardDeleteOrder(walletId, orderId);
    } catch (e) {
      await client.invalidateQueries({ queryKey: ["cardsrelayGiftCards", walletId] });
      throw e;
    }
    recentSends.delete(sendKey);
    client.setQueryData<CardsRelayOrder[]>(
      ["cardsrelayGiftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["cardsrelayGiftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["cardsrelayGiftCards", walletId, "detail", orderId] });
    onClose();
  };

  const displayRawName = details ? details.order.merchantName || preview?.merchantName || details.order.id : preview?.merchantName ?? "";
  const title = displayRawName ? cleanOrderMerchantName(displayRawName) : t("giftCards.order");
  const cents = details ? details.order.cents : preview?.cents ?? null;
  const matchedMerchant = displayRawName ? findMerchantForOrder(displayRawName, merchants) : null;
  const delayed = matchedMerchant?.cardsrelayOffers.some((o) => o.delayed) ?? false;
  const expiryNow = useExpiryClock(details?.order.expiresAt);
  const isExpiredUnpaid =
    !inGraceWindow &&
    !hadRecentSend &&
    details !== undefined &&
    details.order.status === "unpaid" &&
    details.order.txid === null &&
    expiryNow >= details.order.expiresAt * 1000;
  const reason = details?.order.status === "rejected" ? details.order.reason : null;
  const refunding = reason === "refundPending" || reason === "underpaid";
  const statusLabel = inGraceWindow
    ? t("giftCards.issuingStatus")
    : details
      ? isExpiredUnpaid
        ? t("giftCards.expiredStatus")
        : reason === "refunded"
          ? t("giftCards.status.refunded")
          : refunding
            ? t("giftCards.status.refunding")
            : t(`giftCards.cardsrelay.status.${details.order.status}`)
      : null;
  const statusTone: StatusTone = inGraceWindow
    ? "processing"
    : !details
      ? "muted"
      : details.order.status === "fulfilled"
        ? "ready"
        : details.order.status === "paid"
          ? "processing"
          : reason === "refunded"
            ? "muted"
            : refunding
              ? "pending"
              : details.order.status === "rejected"
                ? "danger"
                : isExpiredUnpaid
                  ? "muted"
                  : "pending";

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <OrderHeader
        provider="cardsrelay"
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={matchedMerchant}
        title={title}
        cents={cents}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {((info.isPending && !details) || info.isPlaceholderData) && (
        <LoadingState testId="cardsrelay-order-loading" text={t("giftCards.cardsrelay.loadingOrder")} />
      )}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.cardsrelay.providerError"))}</p>}

      {details && (
        <>
          {inGraceWindow && <FulfillmentProgress elapsedMs={elapsedMs} progressPercent={progressPercent} />}
          {details.order.invoice && (details.invoiceVerifiable || details.order.txid !== null || hadRecentSend) && (
            <CtxCheckout
              provider="cardsrelay"
              details={details}
              invoice={details.order.invoice}
              network={network}
              walletId={walletId}
              inGraceWindow={inGraceWindow}
              onPaymentSent={markSent}
            />
          )}
          {!inGraceWindow &&
            !info.isPlaceholderData &&
            details.order.status === "unpaid" &&
            !details.invoiceVerifiable &&
            details.order.txid === null &&
            !hadRecentSend &&
            !isExpiredUnpaid && (
              <div className="gift-state-card" role="status" data-testid="cardsrelay-invoice-unverifiable">
                <p className="field-hint">{t("giftCards.cardsrelay.invoicePending")}</p>
              </div>
            )}
          {details.order.status === "unpaid" && delayed && !isExpiredUnpaid && (
            <p className="field-hint">{t("giftCards.cardsrelay.delayed")}</p>
          )}
          {!inGraceWindow && details.order.status === "paid" && (
            <div className="gift-state-card is-inline" role="status" data-testid="cardsrelay-issuing">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">{t("giftCards.cardsrelay.issuing")}</p>
            </div>
          )}
          {!inGraceWindow &&
            details.order.status === "unpaid" &&
            details.order.invoice === null &&
            details.order.txid === null &&
            !hadRecentSend &&
            isExpiredUnpaid && (
            <div className="gift-state-card">
              <p className="field-hint">{t("giftCards.expired")}</p>
              {matchedMerchant && (
                <DashButton variant="tintedBlue" size="small" onClick={() => onBuyAgain(matchedMerchant.key)}>
                  {t("giftCards.buyAgain")}
                </DashButton>
              )}
            </div>
          )}
          {!inGraceWindow && details.order.invoice !== null && isExpiredUnpaid && matchedMerchant && (
            <DashButton variant="tintedBlue" size="small" className="gift-cta-full" onClick={() => onBuyAgain(matchedMerchant.key)}>
              {t("giftCards.buyAgain")}
            </DashButton>
          )}
          {details.cards.map((card, index) => (
            <CardsRelayVoucher key={index} card={card} index={index} count={details.cards.length} onOpenClaim={openClaim} />
          ))}
          <RefundNote details={details} network={network} />
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
          <OrderMeta orderId={details.order.id} />
          {details.order.refundAddress && details.order.status !== "fulfilled" && (
            <p className="field-hint" data-testid="cardsrelay-refund-address">
              {t("giftCards.cardsrelay.refundTo", { address: details.order.refundAddress })}
            </p>
          )}
        </>
      )}

      <OrderFooter
        refreshing={info.isFetching}
        onRefresh={() => void info.refetch()}
        canDelete={canDelete}
        requiresConfirm={() => !isSafeOneClick()}
        paidWarning={paidWarning}
        fallbackError={t("giftCards.cardsrelay.providerError")}
        onDelete={deleteOrder}
      />
    </aside>
  );
}
