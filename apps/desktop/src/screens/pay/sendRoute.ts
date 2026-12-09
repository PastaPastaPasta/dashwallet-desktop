// Pay ▸ a two-step payment from the Shielded or Platform balance to a Dash address (see
// sendMatrix.ts): step 1 moves the funds to the user's own Dash wallet, step 2 pays the recipient
// from there as an ordinary Dash payment. The engine keeps the route's record (dw-engine
// `send::route`): it outlives the app, pays the recipient at most once, and never before step 1's
// funds can be spent. This module is the renderer's side: the grants each step asks for, the calls,
// and what Pay and Home say of a route in each state.

import type { Backend } from "../../api/backend";
import { isAppError } from "../../api/backend";
import type { AuthGrant, SendRouteQuote, SendRouteSource, SendRouteView } from "../../api/generated/types";
import { t } from "../../i18n";
import { failureText, Model } from "../../onboarding/model";
import { moveErrorText } from "../../platform/move";
import { GrantModel, PAYMENT_PROMPT } from "../../tools/grant";

export type SendRouteApi = Pick<Backend, "sendRouteStart" | "sendRouteFinish" | "sendRouteCancel" | "sendRouteDismiss" | "authorize" | "revokeGrant" | "lockStatus" | "paymentAuthentication" | "unlock" | "unlockMixingOnly">;

/** The least a step-2 grant leaves for its fee: the route's quoted fee is for a payment of a few
 * coins, and the Dash wallet may sign more. */
const FINISH_FEE_ROOM = 10_000;

/** The `spend` cap of step 2: the amount and room for its network fee. */
export const finishCap = (v: Pick<SendRouteView, "amountDuffs" | "step2FeeDuffs">): number => v.amountDuffs + Math.max(v.step2FeeDuffs * 10, FINISH_FEE_ROOM);

/** A route still to finish or cancel. */
export const routeOpen = (v: SendRouteView): boolean => v.state.kind === "moving" || v.state.kind === "ready";

/** The source's name as Pay's From says it. */
const sourceName = (s: SendRouteSource) => (s === "shielded" ? t("pay.contact.from.shielded") : t("pay.contact.from.platform"));

/** A refusal of a route call, as the route card says it. */
export function routeErrorText(e: unknown, amount: (credits: string) => string): string {
  if (isAppError(e) && e.code === "send.route_refused") {
    const reason = e.data?.kind === "reason" ? e.data.reason : "";
    switch (reason) {
      case "open":
        return t("pay.route.refused.open");
      case "changed":
        return t("pay.route.refused.changed");
      case "moving":
        return t("pay.route.card.moving");
      case "sent":
        return t("pay.route.card.sent");
      case "cancelled":
        return t("pay.route.refused.cancelled");
      case "notMoved":
        return t("pay.route.card.notMoved");
      default:
        return t("pay.route.refused.retry");
    }
  }
  if (isAppError(e)) return moveErrorText(e, amount);
  return failureText(e);
}

/** What a route's card says: its title line and its state's text. */
export function routeText(v: SendRouteView, amount: (duffs: number) => string): { title: string; text: string } {
  const title = t("pay.route.card.to", { amount: amount(v.amountDuffs), source: sourceName(v.source) });
  switch (v.state.kind) {
    case "moving":
      return { title, text: t("pay.route.card.moving") };
    case "ready":
      return { title, text: t("pay.route.card.ready") };
    case "sent":
      return { title, text: t("pay.route.card.sent") };
    case "notMoved":
      return { title, text: t("pay.route.card.notMoved") };
    case "cancelled":
      return { title, text: v.state.moved ? t("pay.route.card.cancelledMoved") : t("pay.route.card.cancelledNotMoved") };
  }
}

type Busy = "start" | "finish" | "cancel" | "dismiss";

/** A wallet's two-step payments: one call at a time, each under the grant it needs. */
export class SendRouteFlow extends Model {
  busy: Busy | null = null;
  /** The route the last call was for, and its refusal; `null` when it ended well. */
  error: { id: string | null; error: unknown } | null = null;
  readonly grants: GrantModel;

  constructor(
    private readonly api: SendRouteApi,
    readonly walletId: string,
  ) {
    super();
    this.grants = new GrantModel(api);
    this.grants.prompt = PAYMENT_PROMPT;
    this.grants.subscribe(() => this.changed());
  }

  private async run<T>(busy: Busy, id: string | null, call: () => Promise<T>): Promise<T | null> {
    if (this.busy !== null) return null;
    this.busy = busy;
    this.error = null;
    this.changed();
    try {
      return await call();
    } catch (e) {
      this.error = { id, error: e };
      return null;
    } finally {
      this.busy = null;
      this.changed();
    }
  }

  /** Step 1 of `q` under a `platformOp` grant of its caps. `null`: the grant was declined or the call refused. */
  start(q: SendRouteQuote): Promise<SendRouteView | null> {
    return this.run("start", null, async () => {
      const grant = { kind: "platformOp" as const, maxDuffs: q.grant.maxDuffs, maxCredits: q.grant.maxCredits };
      const got = await this.grants.withGrant(grant, this.walletId, (g: AuthGrant) => this.api.sendRouteStart(this.walletId, q.source, q.recipient, q.amountDuffs, q.step1Credits, g.id));
      return got?.value ?? null;
    });
  }

  /** Step 2 of a ready route under a `spend` grant of its amount and fee room. */
  finish(v: SendRouteView): Promise<SendRouteView | null> {
    return this.run("finish", v.id, async () => {
      const got = await this.grants.withGrant({ kind: "spend", maxDuffs: finishCap(v) }, this.walletId, (g: AuthGrant) => this.api.sendRouteFinish(this.walletId, v.id, g.id));
      return got?.value ?? null;
    });
  }

  cancel(v: SendRouteView): Promise<SendRouteView | null> {
    return this.run("cancel", v.id, () => this.api.sendRouteCancel(this.walletId, v.id));
  }

  dismiss(v: SendRouteView): Promise<null> {
    return this.run("dismiss", v.id, () => this.api.sendRouteDismiss(this.walletId, v.id));
  }

  /** Drops a shown refusal. */
  clearError() {
    if (this.error === null) return;
    this.error = null;
    this.changed();
  }
}

const flows = new Map<string, SendRouteFlow>();

/** The wallet's route flow, kept while the app runs (a call's result outlives Pay). */
export function sendRouteFor(api: SendRouteApi, walletId: string): SendRouteFlow {
  let f = flows.get(walletId);
  if (!f) {
    f = new SendRouteFlow(api, walletId);
    flows.set(walletId, f);
  }
  return f;
}

/** Tests: forget every flow (a fresh app). */
export function resetSendRoutes() {
  flows.clear();
}
