// Pay ▸ the two-step payment's parts (sendRoute.ts): the warning for a Shielded or Platform source
// paying a Dash address, the confirm that starts step 1, and the card that follows each route to its
// end, here and on Home, across restarts (the engine keeps the record).

import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo, SendRouteQuote, SendRouteView } from "../../api/generated/types";
import { keys, useBackend, useLockStatus, usePaymentAuthentication, useQuickUnlockPolicy, useSendRoutes } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { QuestionSheet, Sheet } from "../../components/sheet";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { GrantSheet } from "../tools/common";
import { useFormats } from "../ShieldedSheet";
import { autoRefusalText, confirmNote, routeErrorText, routeOpen, routeText, sendRouteFor, type ConfirmNote, type SendRouteFlow } from "./sendRouteFlow";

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

const NOTE_KEYS = {
  checking: "pay.route.confirm.finishNoteChecking",
  unknown: "pay.route.confirm.finishNoteUnknown",
  finish: "pay.route.confirm.finishNote",
  auto: "pay.route.confirm.finishNoteAuto",
  autoOpen: "pay.route.confirm.finishNoteAutoOpen",
} as const satisfies Record<ConfirmNote, string>;

/** Confirm ▸ the two steps, which side pays which fee, and Start: step 1 under its grant, whose
 * prompt `SendRoutesCard` shows (mounted beside it on Pay). */
export function RouteConfirmSheet({ quote, walletId, network, onClose }: {
  quote: SendRouteQuote;
  walletId: string;
  network: NetworkInfo;
  /** `started`: step 1 was handed off; the route card follows it from here. */
  onClose: (started: boolean) => void;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const flow = useModel(sendRouteFor(b, walletId));
  const fmt = useFormats(network);
  const sourceName = quote.source === "shielded" ? t("pay.contact.from.shielded") : t("pay.contact.from.platform");
  // Start sends the note's answer: step 2 runs on its own only if the note said so (and the engine
  // agrees). Start waits while the note's reads load; a failed read says so and leaves step 2 to Finish.
  const lock = useLockStatus();
  const encrypted = lock.data?.encrypted === true;
  const note = confirmNote(quote, lock, usePaymentAuthentication(encrypted), useQuickUnlockPolicy(encrypted));
  const auto = note === "auto" || note === "autoOpen";
  // Every note shares one cell, so the sheet keeps its size as the reads land.
  const notes = Object.keys(NOTE_KEYS) as ConfirmNote[];
  const noteText = (n: ConfirmNote) => t(NOTE_KEYS[n]);
  const refused = flow.error !== null && flow.error.id === null ? routeErrorText(flow.error.error, flow.error.call, { credits: fmt.credits, chain: fmt.shown.chain, unit: fmt.shown.amountUnit }) : null;
  const start = async () => {
    const view = await flow.start(quote, auto);
    void client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
    if (view !== null) onClose(true);
  };
  return (
    <Sheet title={t("pay.route.confirm.title")} width="small" testId="pay-route-sheet" onClose={() => onClose(false)}>
      <div className="form-stack">
        <dl className="detail-list topup-quote" data-testid="pay-route-confirm">
          <Row label={t("pay.route.confirm.to")} testId="pay-route-confirm-to" address>
            {quote.recipient}
          </Row>
          <Row label={t("pay.route.confirm.amount")} testId="pay-route-confirm-amount">
            <bdi dir="ltr">{fmt.duffs(quote.amountDuffs)}</bdi>
          </Row>
          <Row label={t("pay.route.confirm.from")} testId="pay-route-confirm-from">
            {sourceName}
          </Row>
        </dl>
        <section className="pay-route-step" data-testid="pay-route-step1">
          <h3 className="pay-route-step-title">{t("pay.route.confirm.step1Title")}</h3>
          <p className="sheet-text">
            {t("pay.route.confirm.step1Text", { total: fmt.credits(quote.step1Credits), source: sourceName, fee: fmt.credits(quote.step1FeeCredits), arrives: fmt.duffs(quote.step1ExpectedDuffs) })}
          </p>
        </section>
        <section className="pay-route-step" data-testid="pay-route-step2">
          <h3 className="pay-route-step-title">{t("pay.route.confirm.step2Title")}</h3>
          <p className="sheet-text">{t("pay.route.confirm.step2Text", { amount: fmt.duffs(quote.amountDuffs), fee: fmt.duffs(quote.step2FeeDuffs) })}</p>
          {quote.leftOverDuffs > 0 && <p className="field-hint" data-testid="pay-route-left-over">{t("pay.route.confirm.leftOver", { amount: fmt.duffs(quote.leftOverDuffs) })}</p>}
        </section>
        <div className="pay-route-note">
          <p className="field-hint" data-testid="pay-route-finish-note" data-auto={auto} data-note={note} role="status">
            {noteText(note)}
          </p>
          {notes.map((n) => (
            <p key={n} className="field-hint pay-route-note-sizer" aria-hidden="true">
              {noteText(n)}
            </p>
          ))}
        </div>
        {refused && (
          <p className="form-problem" role="alert" data-testid="pay-route-refused">
            {refused}
          </p>
        )}
        <div className="sheet-actions">
          <DashButton variant="tintedGray" size="large" data-testid="pay-route-back" disabled={flow.busy !== null} onClick={() => onClose(false)}>
            {t("pay.route.confirm.back")}
          </DashButton>
          <DashButton variant="filledBlue" size="large" data-testid="pay-route-go" disabled={flow.busy !== null || note === "checking"} onClick={() => void start()}>
            {flow.busy === "start" ? t("pay.route.confirm.starting") : t("pay.route.confirm.go")}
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
  const format = { credits: fmt.credits, chain: fmt.shown.chain, unit: fmt.shown.amountUnit };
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
        {view.state.kind === "ready" && (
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
