// Pay ▸ a payment from the Shielded or Platform balance to a Dash address (sendRoute.ts): the warning
// above Review, and the confirm that starts it. The payment then lives in history (RoutePending.tsx).

import { useEffect, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo, SendRouteQuote } from "../../api/generated/types";
import { creditsToDuffsUp } from "../../api/pending";
import { keys, useBackend, useLockStatus, usePaymentAuthentication, useQuickUnlockPolicy, useSendRoutes } from "../../api/queries";
import { AddressLine } from "../../components/AddressLine";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { useFormats } from "../ShieldedSheet";
import { confirmNote, routeErrorText, routeOpen, sendRouteFor } from "./sendRouteFlow";

/** The large warning when the Shielded or Platform balance pays a Dash address: the two-step route
 * first. Shielded's direct send is the form's own Review below it, the second choice; Platform has
 * none (the engine pays its withdrawals only to the wallet's own addresses). */
export function RouteWarning({ source, routeWhy }: {
  source: "shielded" | "platform";
  /** Why the route cannot start yet (no amount, its quote refused), else `null`. */
  routeWhy: string | null;
}) {
  const t = useT();
  const sourceName = source === "shielded" ? t("pay.contact.from.shielded") : t("pay.contact.from.platform");
  return (
    <section className="pay-route-warning" role="note" aria-labelledby="pay-route-warning-title" data-testid="pay-route-warning" data-source={source}>
      <h3 className="pay-route-warning-title" id="pay-route-warning-title">
        {t("pay.route.warning.title")}
      </h3>
      <p className="pay-route-warning-text">{t("pay.route.warning.text", { source: sourceName })}</p>
      <div className="pay-route-warning-actions">
        <DashButton variant="filledBlue" size="large" data-testid="pay-route-start" type="submit" disabled={routeWhy !== null} why={routeWhy ?? undefined}>
          {t("pay.route.warning.route")}
        </DashButton>
      </div>
      {source === "platform" && <p className="field-hint" data-testid="pay-route-direct-off">{t("pay.route.warning.directOff")}</p>}
    </section>
  );
}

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

/** Confirm ▸ what is paid, to whom, from where, the fee and the total, and Send: step 1 under its
 * grant (the prompt is Pay's `RouteSheet`). Once started, the payment's own sheet takes over. */
export function RouteConfirmSheet({ quote, walletId, network, onClose }: {
  quote: SendRouteQuote;
  walletId: string;
  network: NetworkInfo;
  /** `started`: step 1 was handed off. */
  onClose: (started: boolean) => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const flow = useModel(sendRouteFor(b, walletId));
  const fmt = useFormats(network);
  const routes = useSendRoutes(walletId).data;
  const sourceName = quote.source === "shielded" ? t("pay.contact.from.shielded") : t("pay.contact.from.platform");
  // Start sends whether step 2 may run on its own (dw-engine `route_auto_usable` checks it again).
  // Start waits while the reads it rests on load; a failed read leaves step 2 to Finish.
  const lock = useLockStatus();
  const encrypted = lock.data?.encrypted === true;
  const note = confirmNote(quote, lock, usePaymentAuthentication(encrypted), useQuickUnlockPolicy(encrypted));
  const auto = note === "auto" || note === "autoOpen";
  const fee = creditsToDuffsUp(quote.step1FeeCredits) + quote.step2FeeDuffs;
  // A refusal of an earlier Start is not this one's; a route's own refusal stays (Home says it).
  useEffect(() => {
    if (flow.error?.call === "start") flow.clearError();
  }, [flow]);
  const failed = flow.error !== null && flow.error.id === null ? flow.error.error : null;
  const refused = failed !== null ? routeErrorText(failed, "start", { credits: fmt.credits, chain: fmt.shown.chain, unit: fmt.shown.amountUnit }) : null;
  // Refused while a payment is open (another one, or this one recorded before its move failed): its
  // sheet finishes or cancels it.
  const other = failed !== null ? (routes?.find(routeOpen) ?? null) : null;
  const start = async () => {
    const view = await flow.start(quote, auto);
    void client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
    if (view === null) return;
    onClose(true);
    flow.show(view.id);
  };
  return (
    <Sheet title={t("pay.confirm.title")} width="small" testId="pay-route-sheet" onClose={() => onClose(false)}>
      <div className="form-stack">
        <dl className="detail-list card-l1 topup-quote" data-testid="pay-route-confirm">
          <Row label={t("pay.confirm.payTo")} testId="pay-route-confirm-to">
            <AddressLine address={quote.recipient} />
          </Row>
          <Row label={t("pay.route.confirm.amount")} testId="pay-route-confirm-amount">
            <bdi dir="ltr">{fmt.duffs(quote.amountDuffs)}</bdi>
          </Row>
          <Row label={t("pay.route.confirm.from")} testId="pay-route-confirm-from">
            {sourceName}
          </Row>
          <Row label={t("pay.confirm.networkFee")} testId="pay-route-confirm-fee">
            <bdi dir="ltr">{fmt.duffs(fee)}</bdi>
          </Row>
          <Row label={t("pay.confirm.total")} testId="pay-route-confirm-total">
            <bdi dir="ltr">{fmt.duffs(quote.amountDuffs + fee)}</bdi>
          </Row>
        </dl>
        {refused && (
          <p className="form-problem" role="alert" data-testid="pay-route-refused">
            {refused}
          </p>
        )}
        <div className="sheet-actions">
          {other ? (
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
            <DashButton variant="tintedGray" size="large" data-testid="pay-route-back" disabled={flow.busy !== null} onClick={() => onClose(false)}>
              {t("pay.route.confirm.back")}
            </DashButton>
          )}
          <DashButton
            variant="filledBlue"
            size="large"
            data-testid="pay-route-go"
            data-note={note}
            disabled={flow.busy !== null || note === "checking"}
            onClick={() => void start()}
          >
            {flow.busy === "start" ? t("pay.confirm.sending") : t("pay.confirm.send")}
          </DashButton>
        </div>
      </div>
    </Sheet>
  );
}
