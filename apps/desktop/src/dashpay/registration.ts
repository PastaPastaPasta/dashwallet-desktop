// The registration wizard's view model (DASHPAY §4 `RegistrationViewModel`, F2, F4; DP1-09): the
// name step's checklist and availability, the confirm step's cost, and the progress and result
// screens for a registration's row (the design's R1–R11). Plain TypeScript over the generated
// types, no React; the flow's own state is wizard.ts, the screens screens/dashpay/Registration.tsx.
// The step and wait copy is DP1-08's (status.ts), so Home, the chip and the wizard agree (D11).
// Copy follows Android `strings-dashpay.xml` (v11.9.1), adapted where the desktop differs.

import { hasCode, isAppError } from "../api/backend";
import { FLOW_NAME } from "../api/lockReport";
import { creditsToDuffs, creditsToDuffsUp } from "../api/pending";
import type { NameAvailability, FinishReport, LockKind, NameOutcome, RegistrationQuote, RegistrationStatus, UsernameCheck, UsernameRuleName } from "../api/generated/types";
import { waitText } from "../onboarding/model";
import { messageTable, t } from "../i18n";
import { listed } from "../network/choice";
import { INSTANT_COPY, type TemporaryOutcome } from "./instantOffer";
import { PAY_WITH_COPY } from "./payWith";
import { awaitsContinue, checksAgain, COPY, failureText, heldWithBoth, stepOf, waitLine, withTable, type CardStep } from "./status";
import { platformHoldText } from "../api/platformHold";
import { progressOffer } from "./alerts";

/** The engine's cap (`check_username`'s `maxLength`); the field takes no more. */
export const MAX_LABEL = 23;

/** F4: `name_availability` waits for the typing to settle. */
export const AVAILABILITY_DEBOUNCE_MS = 400;

/** The kinds whose transfers couldn't be read, `""` for none. */
export const unreadText = (kinds: readonly LockKind[]): string =>
  kinds.length > 0 ? t("dashpay.finished.unread", { kinds: listed(kinds.map((k) => t(`dashpay.finished.kind.${k}`))) }) : "";

const kindName = (kind: LockKind) => (kind === "shielded" ? t("dashpay.finished.kind.shielded") : FLOW_NAME.platformAddressFund);

/** Each kind's part of a report that has an "Add from Dash wallet" row, so the two are told apart. */
const byKindText = (r: FinishReport): string[] =>
  r.byKind.some((k) => k.kind === "platformAddress")
    ? r.byKind.map((k) =>
        k.stillPending > 0
          ? t("dashpay.finished.byKindPending", { kind: kindName(k.kind), completed: k.completed, stillPending: k.stillPending })
          : t("dashpay.finished.byKind", { kind: kindName(k.kind), completed: k.completed }),
      )
    : [];

/** Finish transfers' report. */
const finishedText = (r: FinishReport): string => {
  const counts =
    r.alreadyUsed > 0
      ? t("dashpay.finished.countsUsed", { resumed: r.resumed, completed: r.completed, stillPending: r.stillPending, alreadyUsed: r.alreadyUsed })
      : t("dashpay.finished.counts", { resumed: r.resumed, completed: r.completed, stillPending: r.stillPending });
  return [counts, ...byKindText(r), ...(r.unread.length > 0 ? [unreadText(r.unread)] : [])].join(" ");
};

const reg = <K extends string>(prefix: string, keys: readonly K[]) => messageTable(`dashpay.registration.${prefix}`, keys);
const username = (label: string) => ({ username: `@${label}` });

export const REG_COPY = {
  header: (n: 1 | 2) => t("dashpay.registration.header", { n }),
  name: reg("name", ["title", "addTitle", "field", "contested", "votingLink", "instantTitle", "instantOnly", "syncWait", "next", "cancel"]),
  confirm: withTable(reg("confirm", ["title", "addTitle", "fee", "quoting", "quoteFailed", "accept", "syncWait", "pay", "register", "back"]), {
    message: (label: string) => t("dashpay.registration.confirm.message", username(label)),
    offer: withTable(reg("confirm.offer", ["networkFee", "total"]), {
      contested: (duration: string) => t("dashpay.registration.confirm.offer.contested", { duration }),
    }),
    contested: (duration: string) => t("dashpay.registration.confirm.contested", { duration }),
    contestedCredits: (duration: string) => t("dashpay.registration.confirm.contestedCredits", { duration }),
    shortfall: (amount: string) => t("dashpay.registration.confirm.shortfall", { amount }),
    fromCredits: (credits: string, amount: (duffs: number) => string) => t("dashpay.registration.confirm.fromCredits", { amount: amount(creditsToDuffs(credits)) }),
    fromPlatform: (total: string, funding: string, fee: string) => t("dashpay.registration.confirm.fromPlatform", { total, funding, fee }),
    shielded: {
      leaves: (denomination: string) => t("dashpay.registration.confirm.shielded.leaves", { denomination }),
      fee: (fee: string) => t("dashpay.registration.confirm.shielded.fee", { fee }),
      starts: (start: string, left: string | null) =>
        left === null ? t("dashpay.registration.confirm.shielded.startsNoneLeft", { start }) : t("dashpay.registration.confirm.shielded.starts", { start, left }),
      change: (change: string) => t("dashpay.registration.confirm.shielded.change", { change }),
      get whole() {
        return t("dashpay.registration.confirm.shielded.whole");
      },
    },
  }),
  progress: withTable(reg("progress", ["title", "close", "home", "ok", "readFailed", "finish"]), {
    authorize: (label: string) => t("dashpay.registration.progress.authorize", username(label)),
    unlock: (label: string) => t("dashpay.registration.progress.unlock", username(label)),
    get continue() {
      return COPY.continue;
    },
    get moveToCore() {
      return COPY.moveToCore;
    },
    get unlockAction() {
      return COPY.unlock;
    },
    get repair() {
      return COPY.repair.action;
    },
  }),
  get recovery() {
    return t("dashpay.registration.recovery");
  },
  failed: reg("failed", ["title", "another", "startNew", "reviewCost"]),
  stopped: reg("stopped", ["title"]),
  done: withTable(reg("done", ["next", "action", "requestSent", "requestRefused"]), {
    title: (label: string) => t("dashpay.registration.done.title", username(label)),
  }),
  extraDone: withTable(reg("extraDone", ["backToProfile", "backToIdentities"]), {
    title: (label: string) => t("dashpay.registration.extraDone.title", username(label)),
    message: (label: string) => t("dashpay.registration.extraDone.message", username(label)),
  }),
  nameFailed: withTable(reg("nameFailed", ["title", "another", "review"]), {
    message: (label: string, why: string) => t("dashpay.registration.nameFailed.message", { ...username(label), why }),
  }),
  voting: withTable(reg("voting", ["title", "action", "info"]), {
    message: (label: string) => t("dashpay.registration.voting.message", username(label)),
  }),
  wedge: reg("wedge", ["title", "text", "confirm", "cancel"]),
  announced: (title: string, lines: string[]) => (lines.length ? t("dashpay.registration.announced", { title, lines: lines.join(" ") }) : title),
  finished: finishedText,
};

// ---------------------------------------------------------------------------------------------
// Step 1: the name (IOS-066, F4)

/** Android's checklist rows, plus the engine's double-hyphen rule. */
export const RULE_TEXT: Readonly<Record<UsernameRuleName, string>> = reg("rule", ["minLength", "maxLength", "allowedCharacters", "noEdgeHyphen", "noDoubleHyphen"]);

export type AvailabilityTone = "pending" | "ok" | "problem" | "neutral";

export interface AvailabilityLine {
  text: string;
  tone: AvailabilityTone;
}

/** The line under the checklist: `null` until the label is valid. `pending` while the typing has
 * not settled or the answer is not in. */
export function availabilityLine(
  check: UsernameCheck | undefined,
  availability: NameAvailability | undefined,
  pending: boolean,
  ownIdentity?: string,
): AvailabilityLine | null {
  if (!check?.valid) return null;
  if (pending || !availability) return { text: t("dashpay.registration.availability.checking"), tone: "pending" };
  switch (availability.kind) {
    case "available":
      return { text: t("dashpay.registration.availability.available"), tone: "ok" };
    case "contestOpen":
      return {
        text: t("dashpay.registration.availability.contestOpen"),
        tone: "neutral",
      };
    case "taken":
      if (ownIdentity !== undefined && availability.owner === ownIdentity)
        return { text: t("dashpay.registration.availability.alreadyOwned"), tone: "problem" };
      return { text: t("dashpay.registration.availability.taken"), tone: "problem" };
    case "locked":
      return { text: t("dashpay.registration.availability.locked"), tone: "problem" };
    case "invalid":
      return { text: t("dashpay.registration.availability.invalid"), tone: "problem" };
    case "unknown":
      return { text: t("dashpay.registration.availability.unknown"), tone: "neutral" };
  }
}

/** D3: Continue on a valid label the network did not refuse. */
export function canChoose(check: UsernameCheck | undefined, availability: NameAvailability | undefined, pending: boolean): boolean {
  if (!check?.valid || pending || !availability) return false;
  return availability.kind === "available" || availability.kind === "contestOpen" || availability.kind === "unknown";
}

// ---------------------------------------------------------------------------------------------
// Step 2: the cost (IOS-067)

export interface ConfirmModel {
  /** The fee line's amount: the quote's total (lock and fee). */
  cost: string;
  lines: string[];
  /** D5: the quote's total above what the funding can spend now. */
  shortfall: string | null;
}

/** A Shielded quote's lines (C-funding F20): the denomination that leaves the balance, the fee,
 * what the identity starts with and what stays after the names and the profile (that clause only
 * above zero), the change when there is some, and a note when the denomination is the whole
 * balance. The quote's grant is the denomination plus the names and the profile; its remaining
 * credits the denomination less the fee, the names and the profile. */
function shieldedLines(quote: RegistrationQuote, denomination: string, change: string | null, amount: (duffs: number) => string, balanceDuffs: number | null, discreet: boolean): string[] {
  const d = BigInt(denomination);
  const left = BigInt(quote.remainingCredits);
  const start = left + (BigInt(quote.grant.maxCredits) - d);
  const c = REG_COPY.confirm.shielded;
  const initial = amount(creditsToDuffs(String(start)));
  const balance = start === left ? t("dashpay.identityOnly.starts", { amount: initial }) : c.starts(initial, left > 0n ? amount(creditsToDuffs(String(left))) : null);
  const lines = [c.leaves(amount(creditsToDuffs(denomination))), c.fee(amount(creditsToDuffsUp(d > start ? d - start : 0n))), balance];
  if (discreet) return lines;
  if (change !== null && BigInt(change) > 0n) lines.push(c.change(amount(creditsToDuffs(change))));
  else if (change !== null && balanceDuffs === creditsToDuffs(denomination)) lines.push(c.whole);
  return lines;
}

/** The phone's cost card for a quote paid from the Dash wallet: the username's price, the network
 * fee and the total, and how many contact requests the DashPay balance it starts with pays for
 * (`null` without the cost table). `null` for a Platform or Shielded quote, whose lines say what
 * leaves those balances. */
export interface PhoneOffer {
  priceDuffs: number;
  feeDuffs: number;
  totalDuffs: number;
  requests: number | null;
}

export function phoneOffer(quote: RegistrationQuote, contactRequestCredits: string | undefined): PhoneOffer | null {
  if (quote.platform !== null || quote.readiness !== null) return null;
  const cost = contactRequestCredits === undefined ? 0n : BigInt(contactRequestCredits);
  const left = BigInt(quote.remainingCredits);
  return {
    priceDuffs: quote.lockDuffs,
    feeDuffs: quote.feeDuffs,
    totalDuffs: quote.totalDuffs,
    requests: cost > 0n && left > 0n ? Number(left / cost) : null,
  };
}

/** The progress screen's way out: "OK" on a phone that cannot notify when `newIdentity`'s run
 * ends (alerts.ts). */
const homeLabel = (newIdentity: boolean) => (progressOffer(newIdentity) === "ok" ? REG_COPY.progress.ok : REG_COPY.progress.home);

/** The quote's cost: from the Dash wallet, its total and what the funding can spend; from the
 * Platform balance (C-funding F9), what leaves it, the identity's funding and the fee; from the
 * Shielded balance (F20), its denomination, and in discreet mode nothing that tells the balance
 * (its change, or that it is all spent). Neither balance quote has a shortfall: one the Platform
 * balance cannot pay is refused, and a Shielded one says why in its readiness. */
export function confirmModel(
  quote: RegistrationQuote,
  amount: (duffs: number) => string,
  voteFor: string,
  shieldedDuffs: number | null = null,
  discreet = false,
): ConfirmModel {
  const r = quote.readiness;
  if (r !== null && r.denomination !== null) {
    const lines = shieldedLines(quote, r.denomination, r.change, amount, shieldedDuffs, discreet);
    if (quote.contested) lines.push(REG_COPY.confirm.contested(voteFor));
    return { cost: amount(creditsToDuffs(r.denomination)), lines, shortfall: null };
  }
  const p = quote.platform;
  const cost = amount(p ? creditsToDuffsUp(BigInt(p.fundingCredits) + BigInt(p.feeCredits)) : quote.totalDuffs);
  const lines = p ? [REG_COPY.confirm.fromPlatform(cost, amount(creditsToDuffsUp(p.fundingCredits)), amount(creditsToDuffsUp(p.feeCredits)))] : [];
  if (quote.contested) lines.push(REG_COPY.confirm.contested(voteFor));
  return {
    cost,
    lines,
    shortfall: !p && quote.availableDuffs < quote.totalDuffs ? REG_COPY.confirm.shortfall(amount(quote.totalDuffs)) : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Progress and results (R1–R11)

/** The design's screens for a row. */
export type ScreenKind =
  /** R1: running. */
  | "progress"
  /** R2: idle, waiting for a grant. */
  | "paused"
  /** R3: waiting for the full unlock. */
  | "unlock"
  /** R4, R5: the funding's outcome is unknown, or a lock waits for Finish transfers. */
  | "repair"
  /** R6: failed, retryable. */
  | "retry"
  /** R7: failed for good, nothing committed. */
  | "failed"
  /** R8: failed for good with funds committed. */
  | "stopped"
  /** R9 */
  | "done"
  | "identityReady"
  /** Extra username added to an existing identity. */
  | "extraDone"
  /** R10: the identity exists, its name was refused. */
  | "nameFailed"
  /** R11 */
  | "voting"
  /** A Platform payment that may still go through: Continue or Move to Dash wallet. */
  | "held";

/** `instantRetry`: D13's instant username, prefilled with the row's temporary name that failed. */
export type ScreenActionKind =
  | "home"
  | "continue"
  | "moveToCore"
  | "unlock"
  | "finish"
  | "repair"
  | "another"
  | "reconfirm"
  | "done"
  | "wallet"
  | "profile"
  | "settings"
  | "votingInfo"
  | "instantRetry"
  | "reviewName"
  | Exclude<WelcomeStepKind, "share">;

/** R9's next steps (PRODUCT #4). */
export type WelcomeStepKind = "editProfile" | "findFriends" | "share";

export const shareTitle = () => t("dashpay.registration.welcome.share.title");

const WELCOME_KINDS: readonly WelcomeStepKind[] = ["editProfile", "findFriends", "share"];

export const welcomeSteps = (): { kind: WelcomeStepKind; title: string }[] =>
  WELCOME_KINDS.map((kind) => ({ kind, title: t(`dashpay.registration.welcome.${kind}.title`) }));

export interface ScreenAction {
  kind: ScreenActionKind;
  label: string;
}

export interface ScreenModel {
  identity?: string;
  kind: ScreenKind;
  label: string;
  title: string;
  lines: string[];
  /** The three steps, while the registration is under way. */
  step: CardStep | null;
  busy: boolean;
  /** The first is the primary action. */
  actions: ScreenAction[];
}

export interface ScreenInputs {
  receivedName?: string | null;
  /** A contest for the row's label is open (the status's `contestPending`). */
  contestPending: boolean;
  /** When the contest ends (UNIX s), if known. */
  contestEndsAt: number | null;
  date: (secs: number) => string;
  amount: (duffs: number) => string;
  discreet: boolean;
  /** What became of the row's temporary name (instantOffer.ts `temporaryOutcome`). */
  temporary?: TemporaryOutcome;
}

const act = (kind: ScreenActionKind, label: string): ScreenAction => ({ kind, label });

/** R10: why a name step refused for good (m4 §2.2 "Settled after the identity"). */
export function nameFailureText(code: string): string {
  switch (code) {
    case "name.taken":
      return t("dashpay.registration.nameFailure.taken");
    case "name.contest_open":
      return t("dashpay.registration.nameFailure.contestOpen");
    case "name.locked":
      return t("dashpay.registration.nameFailure.locked");
    case "name.invalid":
    case "name.unavailable_for_invite":
      return t("dashpay.registration.nameFailure.invalid");
    case "platform.insufficient_credits":
    case "platform.grant_exceeded":
      return t("dashpay.registration.nameFailure.credits");
    default:
      return t("dashpay.failure.stoppedWith", { code });
  }
}

export const onlyLocalCompletionRemains = (row: RegistrationStatus): boolean =>
  row.identityOnly === true && row.phase === "identityRegistered" && row.identity !== null;

export const isExistingNamePair = (row: RegistrationStatus): boolean =>
  row.temporaryLabel !== null && row.identity !== null && row.txid === null && !row.invitation && !row.fromPlatform && !row.fromShielded;

/** The screen for `row` (the design's R1–R11). */
export function screenModel(row: RegistrationStatus, i: ScreenInputs): ScreenModel {
  const { label } = row;
  const existing = isExistingNamePair(row);
  const step = existing || row.identityOnly ? null : stepOf(row.phase, row.failure, row.invitation !== null);
  const progressTitle = row.identityOnly ? t("dashpay.identityOnly.creating") : REG_COPY.progress.title;
  const anotherLabel = row.identityOnly ? REG_COPY.failed.startNew : REG_COPY.failed.another;
  const base = (kind: ScreenKind, title: string, lines: string[], actions: ScreenAction[], rest: Partial<ScreenModel> = {}): ScreenModel => ({
    kind,
    label,
    title,
    lines,
    step,
    busy: false,
    actions,
    ...rest,
  });
  if (row.phase === "done") {
    if (row.identityOnly && row.identity) {
      const line = i.receivedName ? t("dashpay.identityOnly.received", { name: i.receivedName }) : t("dashpay.identityOnly.receive");
      return base("identityReady", t("dashpay.identityOnly.ready"), [line],
        [act("done", t("dashpay.identityOnly.done")), act("profile", t("dashpay.identityOnly.profile"))],
        i.receivedName ? {} : { identity: row.identity });
    }
    if (row.nameFailure) {
      const actions = [act("another", REG_COPY.nameFailed.another)];
      if (row.nameFailure === "platform.insufficient_credits" && row.identity) actions.unshift(act("reviewName", REG_COPY.nameFailed.review));
      return base("nameFailed", REG_COPY.nameFailed.title, [REG_COPY.nameFailed.message(label, nameFailureText(row.nameFailure))], actions, {
        step: null,
      });
    }
    const voting = i.contestPending || (existing && row.temporaryNameOutcome != null);
    const done = voting ? votingScreen(label, row.contestEndsAt ?? i.contestEndsAt, i.date, instantOf(row, i), existing) : doneScreen(label);
    const note = requestNote(row);
    return note ? { ...done, lines: [...done.lines, note] } : done;
  }
  if (row.phase === "contested") return votingScreen(label, row.contestEndsAt ?? i.contestEndsAt, i.date, instantOf(row, i), existing);

  // Unknown funding first: a failed row may still wait on it (m4 §2.2 `waiting`).
  if (row.waiting === "fundingUnknown")
    return base("repair", progressTitle, [COPY.repair.unknown, REG_COPY.recovery], [act("repair", REG_COPY.progress.repair)]);
  if (row.waiting === "needsFinish")
    return base("repair", progressTitle, [COPY.repair.finish, REG_COPY.recovery], [act("finish", REG_COPY.progress.finish), act("repair", REG_COPY.progress.repair)]);

  const f = row.failure;
  if (f) {
    const why = failureText(f, i.amount, i.discreet, row.fromPlatform, row.fromShielded, row.identityOnly);
    if (row.identityOnly && f.code === "invitation.already_has_identity")
      return base("failed", REG_COPY.failed.title, [why], [act("profile", t("dashpay.identityOnly.profile"))]);
    const recovery = row.fundsCommitted ? [REG_COPY.recovery] : [];
    if (f.retryable) {
      // D7: a funded row is never discarded from here.
      const actions = [act("continue", REG_COPY.progress.continue)];
      if (!row.fundsCommitted) actions.push(act("another", anotherLabel));
      return base("retry", progressTitle, [COPY.paused, why, ...recovery], actions);
    }
    // D27: the engine may take a new start past it (its lock settled), so a new name is offered;
    // a refusal shows this row again (`registration.in_progress`).
    if (row.fundsCommitted)
      return base("stopped", REG_COPY.stopped.title, [why, REG_COPY.recovery], [act("repair", REG_COPY.progress.repair), act("another", anotherLabel)]);
    // F22: a run whose plan changed goes back to Confirm with a new quote.
    if (row.fromPlatform && f.code === "registration.quote_changed")
      return base("failed", REG_COPY.failed.title, [why], [act("reconfirm", REG_COPY.failed.reviewCost)], { step: null });
    // The attempt's keys failed, not the name: the same name may be chosen again.
    const paid = f.code === "registration.refunded" || f.code === "registration.payment_consumed";
    const another = (row.fromPlatform || row.fromShielded) && paid ? REG_COPY.failed.startNew : anotherLabel;
    return base("failed", REG_COPY.failed.title, [why], [act("another", another)], { step: null });
  }

  if (row.waiting === "paymentHeld")
    return base("held", progressTitle, [heldWithBoth()], [act("continue", REG_COPY.progress.continue), act("moveToCore", REG_COPY.progress.moveToCore)]);
  if (checksAgain(row)) return base("paused", progressTitle, [waitLine(row) ?? ""], [act("continue", REG_COPY.progress.continue)]);
  if (awaitsContinue(row)) return base("paused", progressTitle, [row.identityOnly ? t("dashpay.identityOnly.authorize") : REG_COPY.progress.authorize(label)], [act("continue", REG_COPY.progress.continue)]);
  if (row.waiting === "unlock") return base("unlock", progressTitle, [row.identityOnly ? t("dashpay.identityOnly.unlock") : REG_COPY.progress.unlock(label)], [act("unlock", REG_COPY.progress.unlockAction)]);

  const wait = waitLine(row);
  return base("progress", progressTitle, [...(wait ? [wait] : []), ...(existing ? [] : [REG_COPY.progress.close])], [act("home", homeLabel(!existing))], {
    busy: true,
  });
}

/** D23: the page's row while a draft this session started is not read yet, or when the read
 * failed (review r2 L2). */
export function pendingModel(readFailed = false, identityOnly = false): ScreenModel {
  return {
    kind: "progress",
    label: "",
    title: identityOnly ? t("dashpay.identityOnly.creating") : REG_COPY.progress.title,
    lines: readFailed ? [REG_COPY.progress.readFailed] : [],
    step: null,
    busy: !readFailed,
    actions: [act("home", homeLabel(false))],
  };
}

/** The result of a name registered from credits (D6): R9, an extra-username confirmation, or R11
 * once its contest started. An instant username (D13) registered while `contested` is voted on
 * says so (iOS's success line). */
export function namedModel(
  label: string,
  outcome: NameOutcome,
  date: (secs: number) => string,
  contested: string | null = null,
  extra?: { returnTo?: "profile" | "settings" },
): ScreenModel {
  if (outcome.kind === "contestStarted") return votingScreen(label, outcome.endsAt, date);
  if (extra) {
    const action = extra.returnTo === "settings" ? act("settings", REG_COPY.extraDone.backToIdentities) : act("profile", REG_COPY.extraDone.backToProfile);
    return { kind: "extraDone", label, title: REG_COPY.extraDone.title(label), lines: [REG_COPY.extraDone.message(label)], step: null, busy: false, actions: [action] };
  }
  const done = doneScreen(label);
  return contested === null ? done : { ...done, lines: [...done.lines, INSTANT_COPY.success(label, contested)] };
}

/** The row's temporary name and what became of it, once known. */
const instantOf = (row: RegistrationStatus, i: ScreenInputs) =>
  row.temporaryLabel !== null && i.temporary ? { label: row.temporaryLabel, outcome: i.temporary } : null;

/** R11: the vote on `label` began. With a temporary name beside it, iOS's success line, or its
 * failure line with Try again. */
function votingScreen(label: string, endsAt: number | null, date: (secs: number) => string, instant: { label: string; outcome: NonNullable<TemporaryOutcome> } | null = null, existing = false): ScreenModel {
  const lines = [REG_COPY.voting.message(label), endsAt === null ? COPY.voting.notify : COPY.voting.endsOn(date(endsAt))];
  const actions = [act("done", REG_COPY.voting.action), act("votingInfo", REG_COPY.voting.info)];
  if (instant?.outcome === "owned") lines.push(INSTANT_COPY.success(instant.label, label));
  if (instant?.outcome === "failed") {
    lines.push(INSTANT_COPY.failure(instant.label, existing));
    actions.unshift(act("instantRetry", INSTANT_COPY.retry));
  }
  return { kind: "voting", label, title: REG_COPY.voting.title, lines, step: null, busy: false, actions };
}

/** DP5-03 C2 (F2, D8): a claim's Done note on the request to its inviter; `null` when none was
 * asked (no inviter, or the user opted out). */
export function requestNote(row: RegistrationStatus): string | null {
  const inv = row.invitation;
  if (!inv?.inviter || row.phase !== "done") return null;
  return inv.requestFailure ? REG_COPY.done.requestRefused : REG_COPY.done.requestSent;
}

/** R9: the welcome; its next steps are WELCOME_STEPS. */
function doneScreen(label: string): ScreenModel {
  return { kind: "done", label, title: REG_COPY.done.title(label), lines: [], step: null, busy: false, actions: [act("wallet", REG_COPY.done.action)] };
}

/** A row a run drives: the progress screen re-reads it on a timer (D15). */
export function isRunning(row: RegistrationStatus | undefined): boolean {
  if (!row || row.failure || row.phase === "done" || row.phase === "contested" || row.phase === "failed" || awaitsContinue(row) || checksAgain(row)) return false;
  return row.waiting !== "unlock" && row.waiting !== "fundingUnknown" && row.waiting !== "needsFinish";
}

// ---------------------------------------------------------------------------------------------
// Refusals of a start, a resume and a name

/** A refusal of a quote or start from the Platform balance (C-funding F4, F9), as Confirm says it;
 * `null` for one not about that balance. */
export function platformRefusalText(e: unknown, amount: (duffs: number) => string, identityOnly = false): string | null {
  if (hasCode(e, "platform.insufficient_credits") && e.data?.kind === "credits") {
    const needed = amount(creditsToDuffsUp(e.data.needed));
    return identityOnly ? t("dashpay.identityOnly.short", { amount: needed }) : REG_COPY.confirm.shortfall(needed);
  }
  if (hasCode(e, "credits.move_pending")) return PAY_WITH_COPY.movePending;
  if (hasCode(e, "platform.feature_off")) return PAY_WITH_COPY.notOffered;
  if (hasCode(e, "registration.quote_changed")) return t("dashpay.registration.startError.quoteChanged");
  return null;
}

/** Why a start, resume or name registration was refused, as the wizard says it; `fromPlatform`: it
 * was paid from the Platform balance, whose refusals say so first. */
export function startErrorText(e: unknown, amount: (duffs: number) => string, discreet = false, fromPlatform = false, identityOnly = false): string {
  const held = platformHoldText(e);
  if (held) return held;
  const platform = fromPlatform ? platformRefusalText(e, amount, identityOnly) : null;
  if (platform !== null) return platform;
  if (identityOnly && hasCode(e, "registration.shielded_not_ready")) return t("dashpay.identityOnly.shieldedNotReady");
  if (identityOnly && hasCode(e, "registration.not_synced")) return t("dashpay.identityOnly.sync");
  if (hasCode(e, "registration.funding_insufficient") && e.data?.kind === "duffs") {
    const { needed, available } = e.data;
    if (identityOnly) return needed === null ? t("dashpay.identityOnly.insufficient") : t("dashpay.identityOnly.short", { amount: amount(needed) });
    if (needed === null) return t("dashpay.failure.fundingShort");
    return discreet
      ? t("dashpay.failure.fundingNeeded", { needed: amount(needed) })
      : t("dashpay.failure.fundingNeededAvailable", { needed: amount(needed), available: amount(available) });
  }
  if (hasCode(e, "registration.shielded_not_ready")) return t("dashpay.failure.shieldedNotReady");
  if (hasCode(e, "registration.coins_locked")) return t("dashpay.registration.startError.coinsLocked");
  if (hasCode(e, "registration.not_synced")) return t("dashpay.registration.startError.notSynced");
  if (hasCode(e, "registration.funding_unknown_recent")) {
    const secs = e.data?.kind === "draftWait" ? e.data.waitSecs : null;
    // m4 §2.2, verbatim.
    return secs === null
      ? t("dashpay.registration.startError.fundingUnknownLater")
      : t("dashpay.registration.startError.fundingUnknownWait", { wait: waitText(secs) });
  }
  if (hasCode(e, "registration.already_has_username")) return t("dashpay.registration.startError.hasUsername");
  if (hasCode(e, "registration.in_progress")) return t("dashpay.registration.startError.inProgress");
  if (hasCode(e, "platform.grant_exceeded")) return t("dashpay.registration.startError.grantExceeded");
  if (hasCode(e, "platform.insufficient_credits")) return t("dashpay.registration.startError.insufficientCredits");
  if (hasCode(e, "name.taken")) return t("dashpay.registration.startError.taken");
  if (hasCode(e, "name.locked")) return t("dashpay.registration.startError.locked");
  if (hasCode(e, "name.invalid")) return t("dashpay.registration.startError.invalid");
  if (hasCode(e, "name.contest_open")) return t("dashpay.registration.startError.contestOpen");
  if (hasCode(e, "platform.unavailable") || hasCode(e, "platform.timeout")) return t("dashpay.registration.startError.unreachable");
  if (hasCode(e, "platform.context_unavailable")) return t("dashpay.registration.startError.notSynced");
  if (hasCode(e, "vault.locked") || hasCode(e, "vault.mixing_only") || hasCode(e, "platform.signer_unavailable")) return t("dashpay.registration.startError.unlock");
  return isAppError(e) || e instanceof Error ? e.message : String(e);
}
