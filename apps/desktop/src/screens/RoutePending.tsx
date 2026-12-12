// A two-step payment on Home and in Activity (transfer/routePending.ts): one pending row To the
// recipient, its own sheet (Finish where only the user can, Cancel, Dismiss once it ended), the Dash
// balance sheet's Finish for one waiting on the user, and Home's one line for one in trouble.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { NetworkInfo, SendRouteView } from "../api/generated/types";
import { keys, useBackend, useLockStatus, useSendRoutes } from "../api/queries";
import { device } from "../app/device";
import { AddressLine } from "../components/AddressLine";
import { DashButton } from "../components/basics";
import type { RowDecor } from "../components/history";
import { QuestionSheet, Sheet } from "../components/sheet";
import type { ActivityRow } from "../history/sourceRows";
import { t, useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { routeAttention, routeIdOf, routeNeedsUser, type RouteAttention } from "../transfer/routePending";
import { autoRefusalText, routeErrorText, routeOpen, routeText, sendRouteFor, type SendRouteFlow } from "./pay/sendRouteFlow";
import { useFormats } from "./ShieldedSheet";
import { GrantSheet } from "./tools/common";

const ATTENTION_TEXT: Record<RouteAttention, (amount: string) => string> = {
  notMoved: (amount) => t("pay.route.pending.notMoved", { amount }),
  refused: (amount) => t("pay.route.pending.refused", { amount }),
  short: (amount) => t("pay.route.pending.short", { amount }),
  late: (amount) => t("pay.route.pending.late", { amount }),
};

function useRoutes(walletId: string) {
  const b = useBackend();
  const flow = useModel(sendRouteFor(b, walletId));
  const routes = useSendRoutes(walletId).data ?? null;
  const now = b.now().getTime();
  const refusedId = flow.error?.call === "finish" ? flow.error.id : null;
  return { flow, routes, now, refused: (v: SendRouteView) => refusedId === v.id };
}

/** "To <recipient>", the address on one line. */
function ToRecipient({ address }: { address: string }) {
  const tr = useT();
  return (
    <span className="route-to">
      <span className="route-to-word">{tr("pay.route.pending.to")}</span> <AddressLine address={address} />
    </span>
  );
}

/** History's side of the open payments: the routes (for `withRoutes`), a route row's decor, and the
 * sheet a route row opens. */
export function useRouteHistory(walletId: string) {
  const { flow, routes } = useRoutes(walletId);
  return {
    list: routes,
    /** Changes whenever what the routes show changes (a read may hand back the same objects). */
    key: (routes ?? []).map((v) => `${v.id}:${v.state.kind}:${v.auto.kind}`).join(","),
    decorate: (row: ActivityRow): RowDecor | undefined => {
      const v = routes?.find((r) => `route:${r.id}` === row.txid);
      return v ? { title: `${t("pay.route.pending.to")} ${v.recipient}`, titleNode: <ToRecipient address={v.recipient} /> } : undefined;
    },
    /** Opens the payment's sheet for a route row; `false` for any other row. */
    open: (row: { txid: string }): boolean => {
      const id = routeIdOf(row);
      if (id === null) return false;
      flow.show(id);
      return true;
    },
  };
}

/** Home's lines for payments in trouble: what happened, and Details (the payment's sheet). */
export function useRouteAttention(walletId: string, network: NetworkInfo) {
  const { flow, routes, now, refused } = useRoutes(walletId);
  const fmt = useFormats(network, "compact");
  return (routes ?? []).flatMap((v) => {
    const kind = routeAttention(v, now, refused(v));
    if (!kind) return [];
    return [{ key: `route:${v.id}`, id: `route-${kind}`, text: ATTENTION_TEXT[kind](fmt.duffs(v.amountDuffs)), action: t("activity.invalidSource.details"), run: () => flow.show(v.id) }];
  });
}

/** The Dash balance's sheet: payments whose step 2 only the user can send, each with Finish. */
export function RouteFinishPart({ walletId, network, onFinishing }: { walletId: string; network: NetworkInfo; onFinishing: () => void }) {
  const tr = useT();
  const client = useQueryClient();
  const { flow, routes, now, refused } = useRoutes(walletId);
  const fmt = useFormats(network, "compact");
  const waiting = (routes ?? []).filter((v) => routeNeedsUser(v, now, refused(v)));
  if (waiting.length === 0) return null;
  return (
    <div className="pending-transfers" data-testid="route-finish-part">
      {waiting.map((v) => (
        <p key={v.id} className="pending-transfer-row" data-testid="route-finish-row">
          <span className="route-finish-what">
            <ToRecipient address={v.recipient} />
            <bdi dir="ltr" className="route-finish-amount">
              {fmt.duffs(v.amountDuffs)}
            </bdi>
          </span>
          <DashButton
            variant="tintedBlue"
            size="small"
            data-testid="route-finish"
            disabled={flow.busy !== null}
            onClick={() => {
              onFinishing();
              void flow.finish(v).then((done) => {
                if (done) device.haptic("success");
                return client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
              });
            }}
          >
            {tr("pay.route.card.finish")}
          </DashButton>
        </p>
      ))}
    </div>
  );
}

/** The open payment's sheet, and the route flow's grant prompt: mounted on Home and Activity. */
export function RouteSheet({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  const { flow, routes } = useRoutes(walletId);
  const v = flow.shown === null ? null : (routes?.find((r) => r.id === flow.shown) ?? null);
  return (
    <>
      {v && <RouteSheetBody view={v} flow={flow} walletId={walletId} network={network} />}
      <GrantSheet grants={flow.grants} />
    </>
  );
}

function RouteSheetBody({ view: v, flow, walletId, network }: { view: SendRouteView; flow: SendRouteFlow; walletId: string; network: NetworkInfo }) {
  const tr = useT();
  const client = useQueryClient();
  const fmt = useFormats(network, "compact");
  const [asking, setAsking] = useState(false);
  const encrypted = useLockStatus().data?.encrypted !== false;
  const format = { credits: fmt.credits, chain: fmt.shown.chain, unit: fmt.shown.amountUnit };
  const refusal = flow.error?.id === v.id ? routeErrorText(flow.error.error, flow.error.call, format) : autoRefusalText(v, format);
  // On its way: no words but Pending. Otherwise what is known of the money.
  const onItsWay = routeOpen(v) && refusal === null && !(v.state.kind === "ready" && v.arrivedDuffs < v.amountDuffs);
  const text = onItsWay ? null : routeText(v, fmt.duffs, encrypted).text;
  const after = () => void client.invalidateQueries({ queryKey: keys.sendRoutes(walletId) });
  const close = () => {
    flow.clearError();
    flow.show(null);
  };
  return (
    <Sheet title={tr("pay.route.pending.title")} width="small" testId="route-sheet" onClose={close}>
      <dl className="detail-list" data-testid="route-sheet-facts">
        <div className="detail-row">
          <dt className="detail-label">{tr("pay.route.confirm.to")}</dt>
          <dd className="detail-value" data-testid="route-sheet-to">
            <AddressLine address={v.recipient} />
          </dd>
        </div>
        <div className="detail-row">
          <dt className="detail-label">{tr("pay.route.confirm.amount")}</dt>
          <dd className="detail-value" data-testid="route-sheet-amount">
            <bdi dir="ltr">{fmt.duffs(v.amountDuffs)}</bdi>
            {onItsWay && (
              <>
                {" "}
                <span className="chip" data-testid="route-sheet-pending">
                  {tr("pay.route.pending.chip")}
                </span>
              </>
            )}
          </dd>
        </div>
      </dl>
      {text && (
        <p className="sheet-text" data-testid="route-sheet-text" role="status">
          {text}
        </p>
      )}
      {refusal && (
        <p className="form-problem" role="alert" data-testid="route-sheet-refused">
          {refusal}
        </p>
      )}
      <div className="sheet-actions">
        {routeOpen(v) && (
          <DashButton variant="tintedGray" size="large" data-testid="route-sheet-cancel" disabled={flow.busy !== null} onClick={() => setAsking(true)}>
            {tr("pay.route.card.cancel")}
          </DashButton>
        )}
        {v.state.kind === "ready" && (
          <DashButton variant="filledBlue" size="large" data-testid="route-sheet-finish" disabled={flow.busy !== null} onClick={() => void flow.finish(v).then(after)}>
            {flow.busy === "finish" ? tr("pay.route.card.finishing") : tr("pay.route.card.finish")}
          </DashButton>
        )}
        {!routeOpen(v) && (
          <DashButton
            variant="filledBlue"
            size="large"
            data-testid="route-sheet-dismiss"
            disabled={flow.busy !== null}
            onClick={() =>
              void flow.dismiss(v).then(() => {
                after();
                if (flow.error === null) close();
              })
            }
          >
            {tr("pay.route.card.dismiss")}
          </DashButton>
        )}
      </div>
      {asking && (
        <QuestionSheet
          title={tr("pay.route.cancelAsk.title")}
          text={tr("pay.route.cancelAsk.text")}
          confirm={tr("pay.route.cancelAsk.confirm")}
          testId="pay-route-cancel-ask"
          confirmTestId="pay-route-cancel-yes"
          onConfirm={() => {
            setAsking(false);
            void flow.cancel(v).then(after);
          }}
          onClose={() => setAsking(false)}
        />
      )}
    </Sheet>
  );
}
