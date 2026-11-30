import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { isAppError } from "../../api/backend";
import type { CtxOrder } from "../../api/generated/CtxOrder";
import type { GiftOrder } from "../../api/generated/GiftOrder";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { CopyDashButton } from "../../components/copy";
import { CopyValue } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { useT } from "../../i18n";
import { Checkout } from "./Checkout";
import { CtxCheckout } from "./CtxCheckout";
import { MerchantLogo } from "./MerchantLogo";
import {
  cleanOrderMerchantName,
  dollars,
  findMerchantForOrder,
  merchantInitials,
  type ProviderId,
  type UnifiedMerchant,
} from "./model";

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
}

type StatusTone = "ready" | "processing" | "pending" | "danger" | "muted";

function OrderHeader({
  walletId,
  networkDir,
  piggySignedIn,
  piggyCatalogReady,
  merchant,
  title,
  cents,
  statusLabel,
  statusTone,
  onClose,
}: {
  walletId: string;
  networkDir: string;
  piggySignedIn: boolean;
  piggyCatalogReady: boolean;
  merchant: UnifiedMerchant | null;
  title: string;
  cents: number | null;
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
      {cents !== null && (
        <div className="gift-voucher-amount">
          <span className="gift-voucher-price">${dollars(cents)}</span>
          <span className="gift-voucher-currency">USD</span>
        </div>
      )}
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
}: {
  code: string | null;
  codeLabel: string;
  pin: string | null;
  pinLabel: string;
  claimHost: string | null;
  onOpenClaim?: () => void;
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
            variant={code ? "tintedBlue" : "filledBlue"}
            size="medium"
            className="gift-cta-full"
            onClick={onOpenClaim}
          >
            {t("giftCards.redeem", { host: claimHost })}
          </DashButton>
        )}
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
  requiresConfirm,
  paidWarning,
  fallbackError,
  onDelete,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  requiresConfirm: () => boolean;
  paidWarning: boolean;
  fallbackError: string;
  onDelete: () => Promise<void>;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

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
      {confirming ? (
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
        </div>
      )}
    </div>
  );
}

export interface OrderPaneProps {
  walletId: string;
  provider: ProviderId;
  orderId: string;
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
  return <PiggyOrderPane {...props} />;
}

function PiggyOrderPane({
  walletId,
  orderId,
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
  const info = useQuery({
    queryKey: ["giftCards", walletId, "detail", orderId],
    queryFn: () => b.giftCardDetails(walletId, orderId),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      if (!data || state.status === "error") return false;
      return data.status === "processing" ||
        (data.status === "awaitingPayment" &&
          (data.order.txid !== null || (data.order.invoice === null && data.order.expiresAt * 1000 > Date.now())))
        ? 5000
        : false;
    },
  });
  const details = info.data;
  useEffect(() => {
    if (!details) return;
    client.setQueryData<GiftOrder[]>(["giftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id && (o.txid !== details.order.txid || o.expiresAt !== details.order.expiresAt)
          ? { ...o, txid: details.order.txid, expiresAt: details.order.expiresAt }
          : o,
      ),
    );
  }, [client, walletId, details]);
  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (card: number, host: string) => {
    setClaimError(null);
    void b.giftCardOpenClaim(walletId, orderId, card, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.providerError"))));
  };
  const paidWarning =
    details !== undefined &&
    (details.order.txid !== null || details.status === "processing" || details.status === "complete");
  const isSafeOneClick = () =>
    details !== undefined &&
    details.order.txid === null &&
    (details.status === "cancelled" ||
      (details.status === "awaitingPayment" && Date.now() >= details.order.expiresAt * 1000));
  const deleteOrder = async () => {
    await b.giftCardDeleteOrder(walletId, orderId);
    client.setQueryData<GiftOrder[]>(
      ["giftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["giftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["giftCards", walletId, "detail", orderId] });
    onClose();
  };

  const title = details ? cleanOrderMerchantName(details.order.name) : t("giftCards.order");
  const matchedMerchant = details ? findMerchantForOrder(details.order.name, merchants) : null;
  const isExpiredUnpaid =
    details !== undefined &&
    details.status === "awaitingPayment" &&
    details.order.txid === null &&
    Date.now() >= details.order.expiresAt * 1000;
  const statusLabel = details
    ? isExpiredUnpaid
      ? t("giftCards.expiredStatus")
      : t(`giftCards.status.${details.status}`)
    : null;
  const statusTone: StatusTone = !details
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
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={matchedMerchant}
        title={title}
        cents={details ? details.order.cents : null}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {info.isPending && <LoadingState testId="gift-order-loading" text={t("giftCards.loadingOrder")} />}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.providerError"))}</p>}

      {details && (
        <>
          {details.order.invoice && (
            <Checkout details={details} invoice={details.order.invoice} network={network} walletId={walletId} />
          )}
          {details.status === "processing" && (
            <div className="gift-state-card is-inline" role="status">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">{t("giftCards.processingHint")}</p>
            </div>
          )}
          {details.status === "awaitingPayment" && details.order.invoice === null && (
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
          {details.order.invoice !== null && isExpiredUnpaid && matchedMerchant && (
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
  const info = useQuery({
    queryKey: ["ctxGiftCards", walletId, "detail", orderId],
    queryFn: () => b.ctxGiftCardDetails(walletId, orderId),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) => {
      const data = state.data;
      if (!data || state.status === "error") return false;
      return data.order.status === "paid" || (data.order.status === "unpaid" && data.order.txid !== null)
        ? 5000
        : false;
    },
  });
  const details = info.data;
  useEffect(() => {
    if (!details) return;
    client.setQueryData<CtxOrder[]>(["ctxGiftCards", walletId, "orders"], (prev) =>
      prev?.map((o) =>
        o.id === details.order.id && (o.status !== details.order.status || o.txid !== details.order.txid)
          ? { ...o, status: details.order.status, txid: details.order.txid }
          : o,
      ),
    );
  }, [client, walletId, details]);
  const [claimError, setClaimError] = useState<string | null>(null);
  const openClaim = (host: string) => {
    setClaimError(null);
    void b.ctxGiftCardOpenClaim(walletId, orderId, host)
      .catch((e: unknown) => setClaimError(problem(e, t("giftCards.ctx.providerError"))));
  };
  const paidWarning =
    details !== undefined &&
    (details.order.txid !== null || details.order.status === "paid" || details.order.status === "fulfilled");
  const isSafeOneClick = () =>
    details !== undefined &&
    details.order.txid === null &&
    (details.order.status === "rejected" ||
      (details.order.status === "unpaid" &&
        (details.order.invoice === null || Date.now() >= details.order.expiresAt * 1000)));
  const deleteOrder = async () => {
    await b.ctxGiftCardDeleteOrder(walletId, orderId);
    client.setQueryData<CtxOrder[]>(
      ["ctxGiftCards", walletId, "orders"],
      (prev) => prev?.filter((o) => o.id !== orderId),
    );
    void client.invalidateQueries({ queryKey: ["ctxGiftCards", walletId, "orders"] });
    client.removeQueries({ queryKey: ["ctxGiftCards", walletId, "detail", orderId] });
    onClose();
  };

  const rawName = details ? details.order.merchantName || details.order.id : "";
  const title = details ? cleanOrderMerchantName(rawName) : t("giftCards.order");
  const matchedMerchant = details ? findMerchantForOrder(rawName, merchants) : null;
  const isExpiredUnpaid =
    details !== undefined &&
    details.order.status === "unpaid" &&
    details.order.txid === null &&
    (details.order.invoice === null || Date.now() >= details.order.expiresAt * 1000);
  const statusLabel = details
    ? isExpiredUnpaid
      ? t("giftCards.expiredStatus")
      : t(`giftCards.ctx.status.${details.order.status}`)
    : null;
  const statusTone: StatusTone = !details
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
        walletId={walletId}
        networkDir={network.dirName}
        piggySignedIn={piggySignedIn}
        piggyCatalogReady={piggyCatalogReady}
        merchant={matchedMerchant}
        title={title}
        cents={details ? details.order.cents : null}
        statusLabel={statusLabel}
        statusTone={statusTone}
        onClose={onClose}
      />

      {info.isPending && <LoadingState testId="ctx-order-loading" text={t("giftCards.ctx.loadingOrder")} />}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.ctx.providerError"))}</p>}

      {details && (
        <>
          {details.order.invoice && (
            <CtxCheckout details={details} invoice={details.order.invoice} network={network} walletId={walletId} />
          )}
          {details.order.status === "paid" && (
            <div className="gift-state-card is-inline" role="status">
              <span className="spinner" aria-hidden="true" />
              <p className="field-hint">{t("giftCards.processingHint")}</p>
            </div>
          )}
          {details.order.status === "unpaid" && details.order.invoice === null && (
            <div className="gift-state-card">
              <p className="field-hint">{t("giftCards.expired")}</p>
              {matchedMerchant && (
                <DashButton variant="tintedBlue" size="small" onClick={() => onBuyAgain(matchedMerchant.key)}>
                  {t("giftCards.buyAgain")}
                </DashButton>
              )}
            </div>
          )}
          {details.order.invoice !== null && isExpiredUnpaid && matchedMerchant && (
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
        requiresConfirm={() => !isSafeOneClick()}
        paidWarning={paidWarning}
        fallbackError={t("giftCards.ctx.providerError")}
        onDelete={deleteOrder}
      />
    </aside>
  );
}
