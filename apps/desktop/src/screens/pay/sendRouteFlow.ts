// Pay ▸ a two-step payment from the Shielded or Platform balance to a Dash address (see
// sendMatrix.ts): step 1 moves the funds to the user's own Dash wallet, step 2 pays the recipient
// from there as an ordinary Dash payment. The engine keeps the route's record (dw-engine
// `send::route`): it outlives the app, pays the recipient at most once, and never before step 1's
// funds can be spent. This module is the renderer's side: the grants each step asks for, the calls,
// and what Pay and Home say of a route in each state.

import type { Backend } from "../../api/backend";
import { isAppError } from "../../api/backend";
import type { AuthGrant, ShieldOutcome, SendRouteQuote, SendRouteSource, SendRouteView } from "../../api/generated/types";
import { t } from "../../i18n";
import type { Chain, Unit } from "../../format/amount";
import { failureText, Model } from "../../onboarding/model";
import { moveErrorText } from "../../platform/move";
import { shieldedErrorText } from "../../shielded/flow";
import { GrantModel, PAYMENT_PROMPT } from "../../tools/grant";
import { sendErrorText } from "./model";

export type SendRouteApi = Pick<Backend, "authorizeSet" | "shieldPayment" | "sendRouteStart" | "sendRouteFinish" | "sendRouteCancel" | "sendRouteDismiss" | "authorize" | "revokeGrant" | "lockStatus" | "paymentAuthentication" | "unlock" | "unlockMixingOnly">;

/** The least a step-2 grant leaves for its fee: the route's quoted fee is for a payment of a few
 * coins, and the Dash wallet may sign more. */
const FINISH_FEE_ROOM = 10_000;

/** The `spend` cap of step 2: the amount and room for its network fee. */
export const finishCap = (v: Pick<SendRouteView, "amountDuffs" | "step2FeeDuffs">): number => v.amountDuffs + Math.max(v.step2FeeDuffs * 10, FINISH_FEE_ROOM);

export type PaymentQuote = SendRouteQuote | {
  source: "core";
  paymentPlan: string;
  recipient: string;
  amountDuffs: number;
  totalDuffs: number;
  grant: SendRouteQuote["grant"];
};

export const paymentTotal = (quote: PaymentQuote) => quote.source === "core" ? quote.totalDuffs : Number((BigInt(quote.step1Credits) + 999n) / 1000n);

/** A route still to finish or cancel. */
export const routeOpen = (v: SendRouteView): boolean => v.state.kind === "moving" || v.state.kind === "ready";

/** The source's name as Pay's From says it. */
const sourceName = (s: SendRouteSource) => (s === "shielded" ? t("pay.contact.from.shielded") : t("pay.contact.from.platform"));

/** How a refusal's amounts read: credits for step 1's move, duffs for step 2's payment. */
export interface RouteErrorFormat {
  credits: (credits: string) => string;
  duffs: (duffs: number) => string;
  chain: Chain;
  unit: Unit;
}

/** Step 2's refusals that mean the Dash wallet lacks the funds: those step 1 moved were spent or
 * arrived short, and nothing else covers the payment. */
const SHORT = ["send.amount_exceeds_balance", "send.amount_with_fee_exceeds_balance", "send.insufficient_mixed_funds"];

/** A refusal of a route call, as the route card says it. `call`: the call refused. Step 1's are the
 * move's own words; the others (Finish, Cancel, Dismiss) are the Send screen's, never a bare code. */
export function routeErrorText(e: unknown, call: Busy, f: RouteErrorFormat, source?: PaymentQuote["source"] | null): string {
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
  if (call === "start") {
    if (!isAppError(e)) return failureText(e);
    if (e.code.startsWith("shielded.")) return shieldedErrorText(e, f.credits, f.duffs, source === "core" ? "add" : "out");
    return (e.code.startsWith("send.") ? sendErrorText(e, f.chain, f.unit)?.text : null) ?? moveErrorText(e, f.credits);
  }
  if (isAppError(e) && SHORT.includes(e.code)) return t("pay.route.refused.short");
  if (isAppError(e) && e.code === "vault.credential_required") return t("pay.route.refused.passphrase");
  return sendErrorText(e, f.chain, f.unit)?.text ?? t("pay.route.refused.failed");
}

/** What a route's card says: its title line and its state's text, claiming of step 1 and of the
 * funds only what the engine saw (`step1Known`, `arrivedDuffs`). An armed ready route waits for the
 * next unlock on an `encrypted` wallet (a fresh signing window), for the network otherwise. */
export function routeText(v: SendRouteView, amount: (duffs: number) => string, encrypted = true): { title: string; text: string } {
  const source = sourceName(v.source);
  const title = t("pay.route.card.to", { amount: amount(v.amountDuffs), source });
  switch (v.state.kind) {
    case "moving":
      return { title, text: v.auto.kind === "armed" ? t("pay.route.card.movingAuto") : t("pay.route.card.moving") };
    case "ready":
      // Ready stays ready once the funds arrived: they may have been spent since, or arrived short.
      // Below the amount itself, step 2 needs other coins for more than its fee.
      if (v.arrivedDuffs < v.amountDuffs) return { title, text: t("pay.route.card.readyShort", { amount: amount(v.amountDuffs) }) };
      if (v.auto.kind === "awaitingPassphrase") return { title, text: t("pay.route.card.awaitingPassphrase", { resume: t("pay.route.card.finish") }) };
      if (v.auto.kind !== "armed") return { title, text: t("pay.route.card.ready") };
      return { title, text: encrypted ? t("pay.route.card.readyAuto") : t("pay.route.card.readyAutoOpen") };
    case "sent":
      return { title, text: t("pay.route.card.sent") };
    case "notMoved":
      if (v.arrivedDuffs > 0) return { title, text: t("pay.route.card.notMovedArrived") };
      return { title, text: v.step1Known ? t("pay.route.card.notMoved") : t("pay.route.card.notMovedUnknown", { source }) };
    case "cancelled":
      if (!v.step1Known) return { title, text: v.state.moved ? t("pay.route.card.cancelledUnknown") : t("pay.route.card.cancelledNoRecord", { source }) };
      return { title, text: v.state.moved ? t("pay.route.card.cancelledMoved") : t("pay.route.card.cancelledNotMoved") };
  }
}

/** Why step 2 did not run on its own, as Finish's refusal reads; `null` unless it was refused
 * while the route is still open (Finish is offered). */
export function autoRefusalText(v: SendRouteView, f: RouteErrorFormat): string | null {
  if (v.auto.kind !== "refused" || !routeOpen(v)) return null;
  return t("pay.route.card.autoRefused", { reason: routeErrorText(v.auto.error, "finish", f) });
}

export type Busy = "start" | "finish" | "cancel" | "dismiss";

/** A wallet's two-step payments: one call at a time, each under the grant it needs. */
export class SendRouteFlow extends Model {
  busy: Busy | null = null;
  /** The route the last call was for, which call it was, and its refusal; `null` when it ended well. */
  error: { id: string | null; call: Busy; error: unknown } | null = null;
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
      this.error = { id, call: busy, error: e };
      return null;
    } finally {
      this.busy = null;
      this.changed();
    }
  }

  start(quote: PaymentQuote, confirmUnrecorded = false) {
    return this.run("start", null, async () => {
      const move = { kind: "platformOp" as const, ...quote.grant };
      const purpose = quote.source === "core" ? { kind: "shieldPayment" as const, maxDuffs: quote.totalDuffs, plan: quote.paymentPlan } : { ...move, spendDuffs: quote.amountDuffs + quote.step2FeeDuffs };
      let submitted = false;
      try {
        const got = await this.grants.withGrant<SendRouteView | ShieldOutcome>(purpose, this.walletId, (grant) => {
          if (quote.source === "core") {
            submitted = true;
            return this.api.shieldPayment(this.walletId, quote.recipient, quote.amountDuffs, grant.id);
          }
          if (!grant.spendGrant) throw new Error("missing payment authorization");
          submitted = true;
          return this.api.sendRouteStart(this.walletId, quote.source, quote.recipient, quote.amountDuffs, quote.step1Credits, grant.spendGrant.id, grant.id, quote.source === "shielded" && confirmUnrecorded);
        });
        return got?.value ?? null;
      } catch (error) {
        if (submitted && (!isAppError(error) || ["internal", "storage", "platform.broadcast_unknown", "platform.will_be_sent"].includes(error.code))) return "unknown" as const;
        throw error;
      }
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
