// Pay ▸ a payment the address's own balance cannot make (sendRoute.ts): the Shielded or Platform
// balance paying a Dash address, or the Dash wallet paying a Shielded one, authorized once and
// routed by destination. The confirm starts it; a route then lives in history (RoutePending.tsx).

import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo } from "../../api/generated/types";
import { keys, useBackend, useSendRoutes, useShieldedStatus } from "../../api/queries";
import { SHIELDED_CODES } from "../../api/pending";
import { isCode, SHIELDED_COPY } from "../../shielded/flow";
import { AddressLine } from "../../components/AddressLine";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { useFormats } from "../ShieldedSheet";
import { sourceLabel } from "./fromBalance";
import { paymentTotal, routeErrorText, routeOpen, sendRouteFor, type PaymentQuote } from "./sendRouteFlow";

function Row({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="detail-row">
      <dt className="detail-label">{label}</dt>
      <dd className="detail-value" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

/** Confirm ▸ what is paid, to whom, from where, the fee and the total, and Send: the payment under
 * one grant bound to its quote (the prompt is Pay's `RouteSheet`). A route once started has its own
 * sheet; a payment to a Shielded address says how it went here. */
export function RouteConfirmSheet({ quote, walletId, network, onClose }: {
  quote: PaymentQuote;
  walletId: string;
  network: NetworkInfo;
  /** `started`: the payment was handed off. */
  onClose: (started: boolean) => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const flow = useModel(sendRouteFor(b, walletId));
  const fmt = useFormats(network);
  const routes = useSendRoutes(walletId).data;
  const total = paymentTotal(quote);
  const status = useShieldedStatus(walletId);
  // A Shielded spend from before a restart may still go through: Send says so and sends anyway (DEC-1057).
  const warning = quote.source === "shielded" && (!!status.data?.unrecordedSpends.length || isCode(flow.error?.error, SHIELDED_CODES.unrecordedSpend));
  const [result, setResult] = useState<"sent" | "pending" | "unknown" | null>(null);
  // A refusal of an earlier Start is not this one's; a route's own refusal stays (Home says it).
  useEffect(() => {
    if (flow.error?.call === "start") flow.clearError();
  }, [flow]);
  const close = () => {
    if (flow.busy !== null) return;
    flow.clearError();
    onClose(result !== null);
  };
  const failed = flow.error !== null && flow.error.id === null ? flow.error.error : null;
  const refused = failed !== null ? routeErrorText(failed, flow.error!.call, { credits: fmt.credits, duffs: fmt.duffs, chain: fmt.shown.chain, unit: fmt.shown.amountUnit }, quote.source) : null;
  // Refused while a payment is open (another one, or this one recorded before its move failed): its
  // sheet finishes or cancels it.
  const other = failed !== null ? (routes?.find(routeOpen) ?? null) : null;
  const start = async () => {
    const view = await flow.start(quote, warning);
    void client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
    if (view === null) return;
    if (view === "unknown") setResult("unknown");
    else if ("txid" in view) {
      void client.invalidateQueries({ queryKey: keys.shieldedStatus(walletId) });
      setResult(view.state.kind === "applied" ? "sent" : "pending");
    } else {
      onClose(true);
      flow.show(view.id);
    }
  };
  return (
    <Sheet title={result === null ? t("pay.confirm.title") : result === "sent" ? t("pay.result.title.sent") : result === "pending" ? t("pay.route.pendingTitle") : t("pay.result.title.unknown")} width="small" testId="pay-route-sheet" onClose={close}>
      <div className="form-stack">
        <dl className="detail-list card-l1 topup-quote" data-testid="pay-route-confirm">
          <Row label={t("pay.confirm.payTo")} testId="pay-route-confirm-to">
            <AddressLine address={quote.recipient} />
          </Row>
          <Row label={t("pay.route.confirm.amount")} testId="pay-route-confirm-amount">
            <bdi dir="ltr">{fmt.duffs(quote.amountDuffs)}</bdi>
          </Row>
          <Row label={t("pay.route.confirm.from")} testId="pay-route-confirm-from">
            {sourceLabel(quote.source)}
          </Row>
          <Row label={t("pay.confirm.networkFee")} testId="pay-route-fee">
            <bdi dir="ltr">{fmt.duffs(total - quote.amountDuffs)}</bdi>
          </Row>
          <Row label={t("pay.confirm.total")} testId="pay-route-total">
            <bdi dir="ltr">{fmt.duffs(total)}</bdi>
          </Row>
        </dl>
        {result === "pending" && <p role="status" className="sheet-text">{t("pay.route.pendingNote")}</p>}
        {result === "unknown" && <p role="status" className="sheet-text">{t("pay.route.unknown")}</p>}
        {warning && !result && <p className="sheet-text" role="alert" data-testid="pay-route-unrecorded">{SHIELDED_COPY.unrecorded.text}</p>}
        {refused && !isCode(flow.error?.error, SHIELDED_CODES.unrecordedSpend) && (
          <p className="form-problem" role="alert" data-testid="pay-route-refused">
            {refused}
          </p>
        )}
        <div className="sheet-actions">
          {result === null &&
            (other ? (
              <DashButton
                variant="tintedGray"
                size="large"
                data-testid="pay-route-show-open"
                disabled={flow.busy !== null}
                onClick={() => {
                  flow.clearError();
                  onClose(false);
                  flow.show(other.id);
                }}
              >
                {t("pay.route.refused.show")}
              </DashButton>
            ) : (
              <DashButton variant="tintedGray" size="large" data-testid="pay-route-back" disabled={flow.busy !== null} onClick={close}>
                {t("pay.route.confirm.back")}
              </DashButton>
            ))}
          <DashButton variant="filledBlue" size="large" data-testid="pay-route-go" disabled={flow.busy !== null} onClick={() => (result ? close() : void start())}>
            {result ? t("pay.route.card.dismiss") : flow.busy === "start" ? t("pay.confirm.sending") : warning ? SHIELDED_COPY.unrecorded.go.send : t("pay.confirm.send")}
          </DashButton>
        </div>
      </div>
    </Sheet>
  );
}
