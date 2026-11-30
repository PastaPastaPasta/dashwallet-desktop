import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { isAppError } from "../../api/backend";
import type { CtxOrder } from "../../api/generated/CtxOrder";
import type { GiftOrder } from "../../api/generated/GiftOrder";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { CopyValue, DetailRow } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { useT } from "../../i18n";
import { Checkout } from "./Checkout";
import { CtxCheckout } from "./CtxCheckout";
import { cleanMerchantName, dollars, type ProviderId } from "./model";

function problem(error: unknown, fallback: string): string {
  return isAppError(error) ? error.message : fallback;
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
    <>
      {deleteError && <p className="form-problem" role="alert">{deleteError}</p>}
      {confirming ? (
        <div className="gift-delete-confirm" data-testid="gift-order-delete-confirm-box">
          <p className="field-hint">
            {t(paidWarning ? "giftCards.deletePaidWarning" : "giftCards.deleteConfirmHint")}
          </p>
          <div className="gift-actions">
            <DashButton
              variant="plainRed"
              disabled={deleting}
              data-testid="gift-order-delete-confirm"
              onClick={() => void performDelete()}
            >
              {deleting ? t("giftCards.deletingOrder") : t("giftCards.confirmDeleteOrder")}
            </DashButton>
            <DashButton
              variant="tintedGray"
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
          <DashButton variant="tintedGray" disabled={refreshing || deleting} onClick={onRefresh}>
            {t("giftCards.refresh")}
          </DashButton>
          <DashButton
            variant="plainRed"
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
    </>
  );
}

export function OrderPane({
  walletId,
  provider,
  orderId,
  network,
  onClose,
}: {
  walletId: string;
  provider: ProviderId;
  orderId: string;
  network: NetworkInfo;
  onClose: () => void;
}) {
  if (provider === "ctx") {
    return <CtxOrderPane walletId={walletId} orderId={orderId} network={network} onClose={onClose} />;
  }
  return <PiggyOrderPane walletId={walletId} orderId={orderId} network={network} onClose={onClose} />;
}

function PiggyOrderPane({
  walletId,
  orderId,
  network,
  onClose,
}: {
  walletId: string;
  orderId: string;
  network: NetworkInfo;
  onClose: () => void;
}) {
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

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <div className="gift-detail-head">
        <div className="gift-detail-title-group">
          <h2>
            {details
              ? `${cleanMerchantName(details.order.name)} · $${dollars(details.order.cents)} USD`
              : t("giftCards.order")}
          </h2>
          {details && (
            <p className="gift-status" role="status">{t(`giftCards.status.${details.status}`)}</p>
          )}
        </div>
        <DashButton variant="tintedGray" size="small" onClick={onClose} aria-label={t("giftCards.closeDetail")}>
          ✕
        </DashButton>
      </div>

      {info.isPending && <LoadingState testId="gift-order-loading" text={t("giftCards.loadingOrder")} />}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.providerError"))}</p>}

      {details && (
        <>
          {details.order.invoice && (
            <Checkout details={details} invoice={details.order.invoice} network={network} walletId={walletId} />
          )}
          {details.status === "awaitingPayment" && details.order.invoice === null && (
            <p className="field-hint">
              {t(Date.now() >= details.order.expiresAt * 1000 ? "giftCards.expired" : "giftCards.invoicePending")}
            </p>
          )}
          {details.status === "complete" &&
            (details.cards.some((c) => c.code || c.pin || c.claimHost) ? (
              details.cards.map((card, i) => (
                <div className="gift-redemption" key={i}>
                  {(card.code || card.pin) && (
                    <dl className="detail-list">
                      {card.code && (
                        <DetailRow label={t("giftCards.claimCode")}>
                          <CopyValue value={card.code} label={t("giftCards.claimCode")} />
                        </DetailRow>
                      )}
                      {card.pin && (
                        <DetailRow label={t("giftCards.pin")}>
                          <CopyValue value={card.pin} label={t("giftCards.pin")} />
                        </DetailRow>
                      )}
                    </dl>
                  )}
                  {card.claimHost && (
                    <DashButton variant="tintedBlue" onClick={() => openClaim(i, card.claimHost!)}>
                      {t("giftCards.redeem", { host: card.claimHost })}
                    </DashButton>
                  )}
                </div>
              ))
            ) : (
              <p className="field-hint">{t("giftCards.noCodes")}</p>
            ))}
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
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
  onClose,
}: {
  walletId: string;
  orderId: string;
  network: NetworkInfo;
  onClose: () => void;
}) {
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

  return (
    <aside className="gift-detail-pane" aria-label={t("giftCards.order")} data-testid="gift-order-pane">
      <div className="gift-detail-head">
        <div className="gift-detail-title-group">
          <h2>
            {details
              ? `${cleanMerchantName(details.order.merchantName || details.order.id)} · $${dollars(details.order.cents)} USD`
              : t("giftCards.order")}
          </h2>
          {details && (
            <p className="gift-status" role="status">{t(`giftCards.ctx.status.${details.order.status}`)}</p>
          )}
        </div>
        <DashButton variant="tintedGray" size="small" onClick={onClose} aria-label={t("giftCards.closeDetail")}>
          ✕
        </DashButton>
      </div>

      {info.isPending && <LoadingState testId="ctx-order-loading" text={t("giftCards.ctx.loadingOrder")} />}
      {info.isError && <p className="form-problem" role="alert">{problem(info.error, t("giftCards.ctx.providerError"))}</p>}

      {details && (
        <>
          {details.order.invoice && (
            <CtxCheckout details={details} invoice={details.order.invoice} network={network} walletId={walletId} />
          )}
          {details.order.status === "unpaid" && details.order.invoice === null && (
            <p className="field-hint">{t("giftCards.expired")}</p>
          )}
          {details.order.status === "fulfilled" && (
            details.cardNumber || details.cardPin || details.redeemUrl ? (
              <div className="gift-redemption">
                {(details.cardNumber || details.cardPin) && (
                  <dl className="detail-list">
                    {details.cardNumber && (
                      <DetailRow label={t("giftCards.ctx.cardNumber")}>
                        <CopyValue value={details.cardNumber} label={t("giftCards.ctx.cardNumber")} />
                      </DetailRow>
                    )}
                    {details.cardPin && (
                      <DetailRow label={t("giftCards.ctx.cardPin")}>
                        <CopyValue value={details.cardPin} label={t("giftCards.ctx.cardPin")} />
                      </DetailRow>
                    )}
                  </dl>
                )}
                {details.redeemUrl && (
                  <DashButton variant="tintedBlue" onClick={() => openClaim(details.redeemUrl!)}>
                    {t("giftCards.redeem", { host: details.redeemUrl })}
                  </DashButton>
                )}
              </div>
            ) : (
              <p className="field-hint">{t("giftCards.ctx.noCodes")}</p>
            )
          )}
          {claimError && <p className="form-problem" role="alert">{claimError}</p>}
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
