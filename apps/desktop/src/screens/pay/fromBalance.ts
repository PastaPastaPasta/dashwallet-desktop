// Pay ▸ To a contact ▸ From (C-funding D-C5, P13–P16): the Dash wallet, Mixed, the Shielded balance
// or the Platform balance, each with its balance and, when it cannot pay, its one reason. The form
// starts on a source that can pay (defaultSource.ts) and does not keep that choice (P16). A non-Core
// source is one engine call (`contactPayQuote`, then `contactPay` under a `platformOp` grant the quote sizes);
// its flow is kept per contact while the app runs, so leaving Pay while it runs keeps its result.

import { createElement, type ReactNode } from "react";
import type { Backend } from "../../api/backend";
import { isAppError } from "../../api/backend";
import type { AppError, AuthGrant, CoinJoinStatus, ContactActivityItem, ContactPayOutcomeInfo, ContactPayQuoteInfo, LockResolutionName, NetworkInfo, PaymentLockInfo, PaymentSourceName, PlatformActivity } from "../../api/generated/types";
import { SHIELDED_CODES } from "../../api/pending";
import type { ShieldedHold } from "../../api/queries";
import type { PoolReading } from "../../format/homeBalance";
import { t } from "../../i18n";
import { failureText, Model } from "../../onboarding/model";
import { isHeldOp, moveErrorText, onMoveSettledNotify } from "../../platform/move";
import { outsideShieldedSpend, shieldedErrorText } from "../../shielded/flow";
import { SHIELDED_SPENDS_COPY } from "../../shielded/spends";
import { GrantModel, PAYMENT_PROMPT } from "../../tools/grant";
import { platformHoldText } from "../../api/platformHold";
import type { CoinChoice } from "./model";
import { nextMove, pairNote, pairRoute, type SendDest } from "./sendMatrix";

export type PaySource = PaymentSourceName | "mixed";

/** The sources this build's engine pays a contact from. */
export const LIVE_SOURCES: ReadonlySet<PaySource> = new Set<PaySource>(["core", "shielded", "platform"]);

const CORE_ONLY: ReadonlySet<PaySource> = new Set<PaySource>(["core"]);

/** The sources a network pays from: mainnet keeps the balances off until their funds review (the
 * engine refuses them there as `platform.feature_off`). */
export const liveSources = (network: NetworkInfo["kind"]): ReadonlySet<PaySource> => (network === "mainnet" ? CORE_ONLY : LIVE_SOURCES);

/** What Pay offers from any coins (Max and the available line): while the mixer runs, no more than
 * the Dash wallet row, which leaves out the funds Home shows set aside as Mixing. */
export const plainOffer = (available: number | undefined, coins: CoinChoice, pool: number | undefined, mixer: CoinJoinStatus["state"] | undefined): number | undefined =>
  available !== undefined && pool !== undefined && coins === "any" && mixer !== undefined && mixer !== "idle" ? Math.min(available, pool) : available;

/** The Dash wallet row's amount: the hand-picked coins' `available` under coin control, else the plain pool. */
export const coreRowDuffs = (handPicked: boolean, available: number | undefined, pool: number | undefined): number | undefined => (handPicked ? available : pool);

export interface FromInputs {
  /** What the Dash wallet can spend, in duffs; `undefined` while unread. */
  coreDuffs: number | undefined;
  mixedDuffs?: number;
  /** What Mixed can send (`maxSpendable` of the fully mixed coins); `undefined` while unread or failed. */
  mixedAvailable?: number;
  /** The read of `mixedAvailable` failed. */
  mixedFailed?: boolean;
  /** CoinJoin coins held after a mixing session (`heldFromMixing`): counted in Mixed, never sent from it. */
  mixedHeld?: number;
  recipientPool?: "platform" | "shielded";
  directAddress?: boolean;
  /** The typed address's kind, once read: every source can be picked for it, and a pair this form
   * does not send says which move comes first (sendMatrix.ts). */
  dest?: SendDest;
  shielded: PoolReading;
  platform: PoolReading;
  /** Duffs with the unit. */
  amount: (duffs: number) => string;
  discreet: boolean;
  /** Review accepts the payee's request too: that payment is the Dash wallet's. */
  acceptsToo: boolean;
  /** What payments that may still go through hold of the Shielded balance. */
  shieldedHold?: ShieldedHold | null;
  live?: ReadonlySet<PaySource>;
  /** This build cannot spend from Shielded (shielded/spends.ts). */
  shieldedSpendsOff?: boolean;
}

export interface FromRow {
  source: PaySource;
  label: string;
  /** The balance with its unit; `null` while unread or in discreet mode. */
  balance: string | null;
  /** The balance in duffs; `undefined` while unread. */
  duffs?: number;
  /** Why this source cannot pay now; `null` when it can. Every row stays selectable: a picked row
   * with a reason holds Review and says it. */
  reason: string | null;
  detail?: string;
  /** The Transfer move that comes first when this source pays the recipient through another balance. */
  next?: ReturnType<typeof nextMove>;
}

const LABEL: Record<PaySource, string> = {
  get core() {
    return t("pay.contact.from.core");
  },
  get mixed() {
    return t("home.pools.mixed.title");
  },
  get shielded() {
    return t("pay.contact.from.shielded");
  },
  get platform() {
    return t("pay.contact.from.platform");
  },
};

export const sourceLabel = (source: PaySource): string => LABEL[source];

/** Why Mixed cannot pay, or `null`: no reason while what it can send is unread. A balance that none
 * of it can send says why, rather than that there are no mixed funds. */
function mixedUnsendable(duffs: number, available: number | undefined, failed = false, held = 0): string | null {
  if (available !== undefined && available > 0) return null;
  if (duffs === 0) return t("pay.contact.from.mixedEmpty");
  if (available === undefined) return failed ? t("pay.contact.from.mixedUnread") : null;
  return held > 0 ? t("pay.contact.from.mixedHeld") : t("pay.contact.from.mixedBusy");
}

/** One row per source in the design order. */
export function fromRows(i: FromInputs): FromRow[] {
  const live = i.live ?? LIVE_SOURCES;
  const shown = (duffs: number | undefined) => (duffs === undefined || i.discreet ? null : i.amount(duffs));
  const routed = (source: PaySource): { reason: string | null; next?: FromRow["next"] } => {
    if (!i.directAddress || i.dest === undefined) return { reason: null };
    const route = pairRoute(source, i.dest);
    const reason = pairNote(route, LABEL[source]);
    return reason === null ? { reason } : { reason, next: nextMove(route) };
  };
  const poolReason = (source: "shielded" | "platform", duffs: number | undefined): string | null => {
    const route = routed(source).reason;
    if (route !== null) return route;
    if (source === "shielded" && i.shieldedSpendsOff) return SHIELDED_SPENDS_COPY.source;
    if (!i.directAddress && !live.has(source)) return t("pay.contact.from.notOffered");
    if (i.acceptsToo) return t("pay.contact.from.acceptsToo");
    if (duffs !== 0) return null;
    return source === "shielded" && i.shieldedHold ? t("pay.contact.from.shieldedHeld") : t("pay.contact.from.empty");
  };
  const pool = (source: "shielded" | "platform", reading: PoolReading): FromRow => {
    const duffs = typeof reading === "number" ? reading : reading === "absent" ? 0 : undefined;
    return { source, label: LABEL[source], balance: shown(duffs), duffs, reason: poolReason(source, duffs), next: routed(source).next };
  };
  const coreRoute = routed("core");
  const mixedRoute = routed("mixed");
  const coreReason = coreRoute.reason;
  const mixedReason = mixedRoute.reason ?? (i.mixedDuffs === undefined ? null : mixedUnsendable(i.mixedDuffs, i.mixedAvailable, i.mixedFailed, i.mixedHeld));
  const mixedDetail = !mixedReason && !i.discreet && i.mixedAvailable !== undefined && i.mixedAvailable !== i.mixedDuffs
    ? t("pay.contact.from.mixedAvailable", { amount: i.amount(i.mixedAvailable) })
    : undefined;
  return [
    { source: "core", label: LABEL.core, balance: shown(i.coreDuffs), duffs: i.coreDuffs, reason: coreReason, next: coreRoute.next },
    ...(i.mixedDuffs === undefined ? [] : [{ source: "mixed" as const, label: LABEL.mixed, balance: shown(i.mixedDuffs), duffs: i.mixedAvailable, reason: mixedReason, detail: mixedDetail, next: mixedRoute.next }]),
    pool("shielded", i.shielded),
    pool("platform", i.platform),
  ];
}

/** Why the chosen source cannot pay now, or `null`. The form never moves a choice to another
 * source by itself: a balance that empties or is read late holds Review with this reason. */
export const chosenReason = (rows: readonly FromRow[], chosen: PaySource): string | null => rows.find((r) => r.source === chosen)?.reason ?? null;

/** The payee's name as typed. A contact with no alias is shown under its username. */
const ownName = (name: string) => createElement("span", { className: "verbatim" }, name);

/** What leaves the balance in all: the amount and the quoted Platform fee (the engine takes the fee
 * on top, D-C5). `credit` formats credits with the unit. */
export function totalText(quote: ContactPayQuoteInfo, contact: string, credit: (credits: string) => string): ReactNode {
  const total = String(BigInt(quote.credits) + BigInt(quote.feeCredits));
  return t.rich("pay.contact.from.total", { total: credit(total), source: sourceLabel(quote.source), amount: credit(quote.credits), contact: ownName(contact), fee: credit(quote.feeCredits) });
}

/** Whether a Shielded refusal for too little is the hold's: what is held would cover the shortfall. */
const heldShort = (e: AppError, hold: ShieldedHold | null): boolean =>
  hold !== null && e.data?.kind === "credits" && BigInt(e.data.needed) <= BigInt(e.data.available) + BigInt(hold.credits);

/** A quote's or a payment's refusal, as the D-C5 Copy table says it. `credits` is what was asked;
 * `hold` what payments that may still go through hold of the Shielded balance. */
export function fromErrorText(e: unknown, credits: string | null, amount: (credits: string) => string, hold: ShieldedHold | null = null): string {
  const held = platformHoldText(e);
  if (held) return held;
  if (!isAppError(e)) return failureText(e);
  if (e.code.startsWith("shielded.") && e.code !== SHIELDED_CODES.insufficientFunds) return shieldedErrorText(e, amount, (d) => amount(String(BigInt(d) * 1000n)), "out");
  switch (e.code) {
    case "shielded.insufficient_funds":
      return heldShort(e, hold) ? t("pay.contact.from.shieldedHeld") : moveErrorText(e, amount);
    case "credits.withdrawal_out_of_range":
      if (e.data?.kind === "creditRange" && credits !== null && BigInt(credits) < BigInt(e.data.min)) return t("pay.contact.from.belowMinimum", { min: amount(e.data.min) });
      return moveErrorText(e, amount);
    case "credits.move_pending":
      return t("pay.contact.from.movePending");
    case "platform.feature_off":
      return t("pay.contact.from.notOffered");
    case "contact.payment_locked":
      return t("pay.contact.banner.paymentLock");
    default:
      return moveErrorText(e, amount);
  }
}

/** What the result says of an outcome. */
export function outcomeText(state: ContactPayOutcomeInfo["state"], name: string): { title: string; text: ReactNode } {
  switch (state) {
    case "sent":
      return { title: t("pay.result.title.sent"), text: t.rich("pay.contact.from.sent", { name: ownName(name) }) };
    case "pending":
      return { title: t("pay.result.title.unknown"), text: t("pay.contact.from.unknown") };
    case "notSent":
      return { title: t("pay.result.title.failed"), text: t("pay.contact.from.notSent") };
  }
}

export type ContactPayApi = Pick<Backend, "contactPay" | "platformActivity" | "dashpayContact" | "contactActivity" | "authorize" | "revokeGrant" | "lockStatus" | "paymentAuthentication" | "unlock" | "unlockMixingOnly">;

/** `lost`: the call failed after it was sent, without a definitive refusal: it may have paid. */
export type FromStep = "confirm" | "running" | "done" | "refused" | "lost";

/** Codes that say the payment may already be out: the engine could not confirm its outcome. A
 * Shielded payout refused for the pool's note floor is held by the engine unless its journal proves
 * the spend never went out (shielded_payout.rs). */
const MAYBE_OUT: ReadonlySet<string> = new Set(["internal", "platform.broadcast_unknown", "platform.will_be_sent", SHIELDED_CODES.poolTooSmall]);

/** A refusal the engine answered before anything was signed (every coded refusal but `MAYBE_OUT`'s). */
const definitive = (e: unknown) => isAppError(e) && !MAYBE_OUT.has(e.code);

/** One payment from a balance: the grant the quote sizes, then `contactPay` (one call at a time). */
export class ContactPayFlow extends Model {
  step: FromStep = "confirm";
  outcome: ContactPayOutcomeInfo | null = null;
  /** A payment whose reply was lost: the contact stays held, after the sheet closes too, until a
   * read taken after the loss settles it (`reconcile`, `reconcileShielded`). `source`: the balance it
   * paid from. `known`: the payout rows to this contact the last read before the attempt listed (none
   * of them is this payment); `null` when there was no such read, and then a row from `since` on
   * (seconds) counts. `lostAt`: when the reply was lost (ms). */
  unresolved: { source: PaymentSourceName; known: ReadonlySet<string> | null; since: number; lostAt: number } | null = null;
  error: unknown = null;
  running = false;
  /** A read for `recheck` is running. */
  checking = false;
  readonly grants: GrantModel;

  constructor(
    private readonly api: ContactPayApi,
    readonly walletId: string,
    readonly identity: string,
    readonly contact: string,
  ) {
    super();
    this.grants = new GrantModel(api);
    this.grants.prompt = PAYMENT_PROMPT;
    this.grants.subscribe(() => this.changed());
  }

  /** Settles a lost reply from a Platform activity read that started at `startedAt` (ms): a payout
   * to this contact since the attempt that is done was sent, and one that failed and can no longer
   * land, or none at all, was not (the engine records a payout before it signs). While one may
   * still land, or the read started before the loss or failed, the contact stays held: `null`. */
  reconcile(rows: readonly PlatformActivity[] | null | undefined, startedAt: number): Exclude<LockResolutionName, "unknown"> | null {
    const u = this.unresolved;
    if (u === null || u.source !== "platform" || !rows || startedAt < u.lostAt) return null;
    const mine = rows.filter((r) => this.isMine(r) && (u.known ? !u.known.has(r.id) : r.at >= u.since));
    if (mine.some(isHeldOp)) return null;
    this.unresolved = null;
    this.changed();
    return mine.some((r) => r.state === "done") ? "sent" : "notSent";
  }

  /** Settles a lost Shielded reply from reads that started at `startedAt` (ms): the contact's lock
   * and its payments (Shielded payouts are never Platform activity). The engine claims the lock
   * before anything is signed and keeps it while the payout may still land, so while it holds, so
   * does the form. With the lock gone, a payout row to the contact since the attempt was sent, and
   * none was not (a payout never sent is left out of the contact's payments). A failed read, or one
   * started before the loss, settles nothing: `null`. */
  reconcileShielded(lock: PaymentLockInfo | null | undefined, items: readonly ContactActivityItem[] | null | undefined, startedAt: number): Exclude<LockResolutionName, "unknown"> | null {
    const u = this.unresolved;
    if (u === null || u.source !== "shielded" || lock === undefined || !items || startedAt < u.lostAt || lock !== null) return null;
    const mine = items.filter((i) => i.source === "shielded" && i.direction === "sent" && (u.known ? !u.known.has(i.reference) : (i.timestamp ?? u.since) >= u.since));
    this.unresolved = null;
    this.changed();
    return mine.length > 0 ? "sent" : "notSent";
  }

  /** This contact's Shielded payout references as last read, or `null` when the read failed. */
  private async shieldedPayouts(): Promise<ContactActivityItem[] | null> {
    try {
      return (await this.api.contactActivity(this.walletId, this.identity, this.contact, null, "sent")).items.filter((i) => i.source === "shielded");
    } catch {
      return null;
    }
  }

  /** A payout row of this contact; one the engine could not name may be this one too. */
  private isMine = (r: PlatformActivity) => r.kind === "contactPayment" && (!r.contact || r.contact.identity === this.contact);

  /** Reads Platform activity now, after the loss, and settles the lost reply from it. */
  async recheck(): Promise<Exclude<LockResolutionName, "unknown"> | null> {
    if (this.unresolved === null || this.checking) return null;
    const startedAt = Date.now();
    this.checking = true;
    this.changed();
    try {
      if (this.unresolved.source !== "shielded") return this.reconcile(await this.api.platformActivity(this.walletId), startedAt);
      const detail = await this.api.dashpayContact(this.walletId, this.identity, this.contact);
      const lock = detail ? detail.paymentLock : undefined;
      return this.reconcileShielded(lock, lock === null ? await this.shieldedPayouts() : null, startedAt);
    } catch {
      return null;
    } finally {
      this.checking = false;
      this.changed();
    }
  }

  /** Back to the form: drops a seen result or refusal (not a running call). A lost reply's hold stays. */
  reset() {
    if (this.running) return;
    this.step = "confirm";
    this.outcome = null;
    this.error = null;
    this.grants.cancel();
    this.changed();
  }

  /** `before`: the Platform activity as last read, to tell this payment's row from earlier ones (a
   * Shielded payment reads the contact's payments itself). `confirmUnrecorded`: the user chose to
   * send although a Shielded payment from before a restart may still go through. */
  async pay(quote: ContactPayQuoteInfo, note: string | null, before?: readonly PlatformActivity[] | null, confirmUnrecorded = false): Promise<void> {
    if (this.running || this.unresolved !== null) return;
    let ran = false;
    const shielded = quote.source === "shielded";
    const since = Math.floor(Date.now() / 1000) - 1;
    this.running = true;
    this.error = null;
    this.changed();
    let known: ReadonlySet<string> | null = before ? new Set(before.filter(this.isMine).map((r) => r.id)) : null;
    try {
      if (shielded) {
        const earlier = await this.shieldedPayouts();
        known = earlier ? new Set(earlier.map((i) => i.reference)) : null;
      }
      const grant = { kind: "platformOp" as const, maxDuffs: quote.grant.maxDuffs, maxCredits: quote.grant.maxCredits };
      const got = await this.grants.withGrant(grant, this.walletId, (g: AuthGrant) => {
        ran = true;
        this.step = "running";
        this.changed();
        const pay = () => this.api.contactPay(this.walletId, this.identity, this.contact, { credits: quote.credits, source: quote.source, note, confirmUnrecorded }, g.id);
        return shielded ? outsideShieldedSpend(this.walletId, pay) : pay();
      });
      if (got) {
        this.outcome = got.value;
        this.step = "done";
      } else this.step = "confirm";
    } catch (e) {
      this.error = e;
      this.step = ran && !definitive(e) ? "lost" : "refused";
      if (this.step === "lost") this.unresolved = { source: quote.source, known, since, lostAt: Date.now() };
    } finally {
      this.running = false;
      // Balances, Activity and the contact's lock follow a payment as they follow a move.
      if (ran) onMoveSettledNotify();
      this.changed();
    }
  }
}

const flows = new Map<string, ContactPayFlow>();

/** The contact's payment flow, created on first use and kept while the app runs. */
export function contactPayFor(api: ContactPayApi, walletId: string, identity: string, contact: string): ContactPayFlow {
  const key = `${walletId}:${identity}:${contact}`;
  let f = flows.get(key);
  if (!f) {
    f = new ContactPayFlow(api, walletId, identity, contact);
    flows.set(key, f);
  }
  return f;
}

/** Tests: forget every flow (a fresh app). */
export function resetContactPays() {
  flows.clear();
}
