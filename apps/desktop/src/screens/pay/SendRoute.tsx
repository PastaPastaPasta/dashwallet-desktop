import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo, SendRouteView } from "../../api/generated/types";
import { keys, useBackend, useLockStatus, useSendRoutes, useShieldedStatus } from "../../api/queries";
import { SHIELDED_CODES } from "../../api/pending";
import { isCode, SHIELDED_COPY } from "../../shielded/flow";
import { DashButton } from "../../components/basics";
import { QuestionSheet, Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { GrantSheet } from "../tools/common";
import { useFormats } from "../ShieldedSheet";
import { sourceLabel } from "./fromBalance";
import { autoRefusalText, paymentTotal, routeErrorText, routeOpen, routeText, sendRouteFor, type PaymentQuote, type SendRouteFlow } from "./sendRouteFlow";

function Row({ label, testId, children, address }: { label: string; testId: string; children: ReactNode; address?: boolean }) {
  return (
    <div className="detail-row">
      <dt className="detail-label">{label}</dt>
      <dd className={address ? "detail-value withdraw-to" : "detail-value"} data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

export function RouteConfirmSheet({ quote, walletId, network, onClose }: {
  quote: PaymentQuote;
  walletId: string;
  network: NetworkInfo;
  onClose: (started: boolean) => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const flow = useModel(sendRouteFor(b, walletId));
  const fmt = useFormats(network);
  const total = paymentTotal(quote);
  const status = useShieldedStatus(walletId);
  const warning = quote.source === "shielded" && (!!status.data?.unrecordedSpends.length || isCode(flow.error?.error, SHIELDED_CODES.unrecordedSpend));
  const [result, setResult] = useState<"sent" | "pending" | "unknown" | null>(null);
  const close = () => {
    if (flow.busy !== null) return;
    flow.clearError();
    onClose(result !== null);
  };
  const refused = flow.error !== null && flow.error.id === null ? routeErrorText(flow.error.error, flow.error.call, { credits: fmt.credits, duffs: fmt.duffs, chain: fmt.shown.chain, unit: fmt.shown.amountUnit }, quote.source) : null;
  const start = async () => {
    const view = await flow.start(quote, warning);
    void client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
    if (view === null) return;
    if (view === "unknown") setResult("unknown");
    else if ("txid" in view) {
      void client.invalidateQueries({ queryKey: keys.shieldedStatus(walletId) });
      setResult(view.state.kind === "applied" ? "sent" : "pending");
    } else onClose(true);
  };
  return (
    <Sheet title={result === null ? t("pay.confirm.title") : result === "sent" ? t("pay.result.title.sent") : result === "pending" ? t("pay.route.pendingTitle") : t("pay.result.title.unknown")} width="small" testId="pay-route-sheet" onClose={close}>
      <div className="form-stack">
        <dl className="detail-list topup-quote" data-testid="pay-route-confirm">
          <Row label={t("pay.route.confirm.to")} testId="pay-route-confirm-to" address>
            {quote.recipient}
          </Row>
          <Row label={t("pay.route.confirm.amount")} testId="pay-route-confirm-amount">
            <bdi dir="ltr">{fmt.duffs(quote.amountDuffs)}</bdi>
          </Row>
          <Row label={t("pay.route.confirm.from")} testId="pay-route-confirm-from">
            {sourceLabel(quote.source)}
          </Row>
          <Row label={t("pay.confirm.networkFee")} testId="pay-route-fee">{fmt.duffs(total - quote.amountDuffs)}</Row>
          <Row label={t("pay.confirm.total")} testId="pay-route-total">{fmt.duffs(total)}</Row>
        </dl>
        {result === "pending" && <p role="status" className="sheet-text">{t("pay.route.pending")}</p>}
        {result === "unknown" && <p role="status" className="sheet-text">{t("pay.route.unknown")}</p>}
        {warning && !result && <p className="sheet-text" role="alert" data-testid="pay-route-unrecorded">{SHIELDED_COPY.unrecorded.text}</p>}
        {refused && !isCode(flow.error?.error, SHIELDED_CODES.unrecordedSpend) && (
          <p className="form-problem" role="alert" data-testid="pay-route-refused">
            {refused}
          </p>
        )}
        <div className="sheet-actions">
          {result === null && <DashButton variant="tintedGray" size="large" data-testid="pay-route-back" disabled={flow.busy !== null} onClick={close}>
            {t("pay.route.confirm.back")}
          </DashButton>}
          <DashButton variant="filledBlue" size="large" data-testid="pay-route-go" disabled={flow.busy !== null} onClick={() => result ? close() : void start()}>
            {result ? t("pay.route.card.dismiss") : flow.busy === "start" ? t("pay.route.card.finishing") : warning ? SHIELDED_COPY.unrecorded.go.send : t("pay.confirm.send")}
          </DashButton>
        </div>
      </div>
    </Sheet>
  );
}

function RouteRow({ view, flow, network, onCancel }: { view: SendRouteView; flow: SendRouteFlow; network: NetworkInfo; onCancel: () => void }) {
  const t = useT();
  const client = useQueryClient();
  const fmt = useFormats(network);
  const { title, text } = routeText(view, fmt.duffs, useLockStatus().data?.encrypted !== false);
  const format = { credits: fmt.credits, duffs: fmt.duffs, chain: fmt.shown.chain, unit: fmt.shown.amountUnit };
  const refused = flow.error?.id === view.id ? routeErrorText(flow.error.error, flow.error.call, format) : null;
  const autoRefused = refused === null ? autoRefusalText(view, format) : null;
  const after = () => void client.invalidateQueries({ queryKey: keys.sendRoutes(flow.walletId) });
  return (
    <li className="pay-route-row" data-testid="pay-route-row" data-state={view.state.kind} data-auto={view.auto.kind}>
      <p className="pay-route-row-title">{title}</p>
      <p className="pay-route-row-to verbatim" data-testid="pay-route-row-to">{view.recipient}</p>
      <p className="sheet-text" data-testid="pay-route-row-text" role="status">
        {text}
      </p>
      {refused && (
        <p className="form-problem" role="alert" data-testid="pay-route-row-refused">
          {refused}
        </p>
      )}
      {autoRefused && (
        <p className="form-problem" role="alert" data-testid="pay-route-row-auto-refused">
          {autoRefused}
        </p>
      )}
      <div className="pay-route-row-actions">
        {view.state.kind === "ready" && view.auto.kind !== "armed" && (
          <DashButton variant="filledBlue" size="small" data-testid="pay-route-finish" disabled={flow.busy !== null} onClick={() => void flow.finish(view).then(after)}>
            {flow.busy === "finish" ? t("pay.route.card.finishing") : t("pay.route.card.finish")}
          </DashButton>
        )}
        {routeOpen(view) && (
          <DashButton variant="tintedGray" size="small" data-testid="pay-route-cancel" disabled={flow.busy !== null} onClick={onCancel}>
            {t("pay.route.card.cancel")}
          </DashButton>
        )}
        {!routeOpen(view) && (
          <DashButton variant="tintedGray" size="small" data-testid="pay-route-dismiss" disabled={flow.busy !== null} onClick={() => void flow.dismiss(view).then(after)}>
            {t("pay.route.card.dismiss")}
          </DashButton>
        )}
      </div>
    </li>
  );
}

/** Every two-step payment of the wallet that was not dismissed: on Pay and on Home, so one that a
 * restart interrupted is offered to finish or cancel where the app opens. */
export function SendRoutesCard({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const routes = useSendRoutes(walletId).data;
  const flow = useModel(sendRouteFor(b, walletId));
  const [asking, setAsking] = useState<SendRouteView | null>(null);
  // The flow's grant prompt, for the confirm's step 1 too: one per flow.
  if (!routes || routes.length === 0) return <GrantSheet grants={flow.grants} />;
  return (
    <section className="pay-routes card-l1" data-testid="pay-routes" aria-labelledby="pay-routes-title">
      <h2 className="pay-routes-title" id="pay-routes-title">
        {t("pay.route.card.title")}
      </h2>
      <ul className="pay-routes-list">
        {routes.map((v) => (
          <RouteRow key={v.id} view={v} flow={flow} network={network} onCancel={() => setAsking(v)} />
        ))}
      </ul>
      {asking && (
        <QuestionSheet
          title={t("pay.route.cancelAsk.title")}
          text={t("pay.route.cancelAsk.text")}
          confirm={t("pay.route.cancelAsk.confirm")}
          testId="pay-route-cancel-ask"
          confirmTestId="pay-route-cancel-yes"
          onConfirm={() => {
            const v = asking;
            setAsking(null);
            void flow.cancel(v).then(() => client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) }));
          }}
          onClose={() => setAsking(null)}
        />
      )}
      <GrantSheet grants={flow.grants} />
    </section>
  );
}
