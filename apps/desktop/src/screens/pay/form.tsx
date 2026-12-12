// The Pay form (U-03; DP3-06 D8): a labelled field, the amount as typed and as the
// engine parses it, the live estimate of the draft and the refusal it brings, Max, and the footer
// with the fee line and Review.

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../api/backend";
import { keys, useBackend, usePaymentPending } from "../../api/queries";
import { useShownSync } from "../../api/syncDisplay";
import { device } from "../../app/device";
import { navigate, ui, useUi } from "../../app/ui";
import { useFiat } from "../../fiat/rates";
import { useDebounced } from "../../app/useDebounced";
import { AmountInput, useKeepsKeypad } from "../../components/AmountInput";
import { AmountText, DashButton, Glyph } from "../../components/basics";
import { InfoTip } from "../../components/InfoTip";
import { FiatSecondary, FiatToggle, useFiatEntry } from "../../fiat/entry";
import { fieldAmount, type useDisplay } from "../../format/display";
import { pendingShortfall } from "../../format/spendable";
import { useT, t } from "../../i18n";
import { availableLabel, changePolicy, coinSource, DEFAULT_ADVANCED, estimateRefusal, feeMode, incompleteText, isContact, mixedFeeText, pendingRefusal, sendErrorText, withSubtractFee, type Advanced, type CoinChoice, type Confirmed, type Outcome, type PayForm, type PayNotice, type PayRecipient, type Sending } from "./model";
import type { Recipient } from "../../api/generated/types";
import type { DraftApi, DraftSpec } from "./useDraft";

/** How long a field stays unchanged before it is checked and the draft estimated (U-03 D5). */
export const SETTLE_MS = 300;

type Shown = ReturnType<typeof useDisplay>;

/** Where a form is: editing, confirming, sending (the payment outlived the confirm sheet), or
 * showing the result. */
export type Phase =
  | { kind: "editing" }
  | { kind: "confirm"; confirmed: Confirmed; spec: DraftSpec; unsigned: boolean }
  | { kind: "sending"; sending: Sending; dismissed: boolean }
  | { kind: "result"; outcome: Outcome; retrying: boolean; dismissed: boolean };

/** One press of Send, from before its first call until its result sheet closes: signing
 * (`preparing`), handed to the broadcast (`sending`), then its result, with a Try again of it
 * running (`retrying`), or a notice on the form in place of a result, kept until it is dismissed. */
type Kept =
  | { kind: "preparing" | "sending"; attempt: number; sending: Sending; dismissed: boolean }
  | { kind: "result"; attempt: number; outcome: Outcome; retrying: boolean; dismissed: boolean }
  | { kind: "notice"; attempt: number; notice: PayNotice };

/** Each form's payment by `payFormKey`: a lock takes the page down at once, and the unlock shows
 * the same payment, not a form that looks unsent. Only the attempt kept under a key may change
 * it, so an older payment's late answer never replaces a newer one's. */
const kept = new Map<string, Kept>();
const keptListeners = new Set<() => void>();
const subscribeKept = (l: () => void) => {
  keptListeners.add(l);
  return () => void keptListeners.delete(l);
};

function paymentInProgress(payment: Kept | undefined): boolean {
  return payment?.kind === "preparing" || payment?.kind === "sending" || (payment?.kind === "result" && payment.retrying);
}

function keep(key: string, k: Kept | null) {
  if (k) kept.set(key, k);
  else kept.delete(key);
  keptListeners.forEach((l) => l());
}
let attempts = 0;

/** Tests: what the form under `key` keeps. */
export const keptPayment = (key: string): Kept | null => kept.get(key) ?? null;

/** Tests: nothing kept. */
export const resetKeptPayments = () => kept.clear();

export const payFormKey = (walletId: string, contact?: string) => (contact === undefined ? `${walletId}:address` : `${walletId}:contact:${contact}`);

/** What an outcome says once its draft closed: it has no retry. */
export const outliving = (o: Outcome): Outcome => (o.kind === "unknown" && o.retry ? { ...o, retry: false } : o);

/** A payment's own way to report, ignored once another payment took its form's place. */
export type PayAttempt = {
  finish?: () => void;
  /** Handed to the broadcast: it may reach the network from here. */
  broadcasting: (sending: Sending) => void;
  outcome: (o: Outcome) => void;
  /** Refused before anything was signed (the passphrase): the confirm sheet stays. */
  release: () => void;
  /** Refused before anything was signed, said by a notice on the form: the confirm sheet goes. */
  notice: (n: PayNotice) => void;
};

/** `attempt`'s handle on the payment kept under `key`. `live()`: its draft is still the page's
 * own, so an unknown result keeps its retry. */
export function payAttempt(key: string, attempt: number, live: () => boolean, onSettled: (o: Outcome | null) => void = () => {}): PayAttempt {
  const mine = () => kept.get(key)?.attempt === attempt;
  return {
    broadcasting: (sending) => {
      const current = kept.get(key);
      if (current?.attempt === attempt && (current.kind === "preparing" || current.kind === "sending")) {
        keep(key, { ...current, kind: "sending", sending });
      }
    },
    outcome: (o) => {
      const current = kept.get(key);
      if (current?.attempt !== attempt || current.kind === "notice") return;
      onSettled(o);
      keep(key, { kind: "result", attempt, outcome: live() ? o : outliving(o), retrying: false, dismissed: current.dismissed });
    },
    release: () => {
      if (mine() && kept.get(key)?.kind === "preparing") keep(key, null);
    },
    notice: (notice) => {
      if (!mine() || kept.get(key)?.kind !== "preparing") return;
      onSettled(null);
      keep(key, { kind: "notice", attempt, notice });
    },
  };
}

/** The notice kept under `key` was read: gone, as a new payment would replace it. */
export function dismissNotice(key: string) {
  if (kept.get(key)?.kind === "notice") keep(key, null);
}

/** Starts a payment under `key`, in place of whatever was kept there. */
export function beginPayment(key: string, sending: Sending): number {
  const attempt = ++attempts;
  keep(key, { kind: "preparing", attempt, sending, dismissed: false });
  return attempt;
}

/** Starts a Try again of the unknown result kept under `key`: its attempt, or `null` for none. */
export function beginRetry(key: string): number | null {
  const k = kept.get(key);
  if (k?.kind !== "result" || k.retrying || k.outcome.kind !== "unknown" || !k.outcome.retry) return null;
  keep(key, { ...k, retrying: true });
  return k.attempt;
}

/** The draft under `key` closed: an unknown result kept there loses its retry. */
export function draftClosed(key: string) {
  const k = kept.get(key);
  if (k?.kind === "result" && k.outcome.kind === "unknown" && k.outcome.retry) keep(key, { ...k, outcome: outliving(k.outcome) });
}

/** The result sheet closed on `attempt`'s result: what it was, or `null` when it is not kept (or
 * its Try again still runs). */
export function acknowledge(key: string, attempt: number): Outcome | null {
  const k = kept.get(key);
  if (k?.kind !== "result" || k.attempt !== attempt || k.retrying) return null;
  keep(key, null);
  return k.outcome;
}

/** A Pay form's sheets (U-03): Review's confirm, then the result. While either is up the form
 * estimates nothing (`held`), so the payment's own events re-check nothing behind them. A payment
 * that went, or may have, ends the form at once (`clear`); its draft stays open until the result
 * sheet closes, as unknown's Try again rebroadcasts through it. A failed one leaves the form as it was.
 * From Send the payment is kept under `key` (`payFormKey`), so a remounted form shows it.
 * A visit-scoped key is discarded on retirement; Swap tracks deposits separately.
 * `filledBy: "link"`, the form Pay's prefill and coins fill, which the broadcast spends. */
export function usePaySheets(key: string, walletId: string, draft: DraftApi, clear: () => void, filledBy: "link" | null = null, retention: "remount" | "visit" = "remount") {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState<Extract<Phase, { kind: "confirm" }> | null>(null);
  const stored = useSyncExternalStore(subscribeKept, () => kept.get(key) ?? null);
  const clearRef = useRef(clear);
  clearRef.current = clear;
  const scope = useRef(0);
  const mounted = useRef(true);
  const clearOnDone = useRef(false);
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    lastKey.current = key;
    scope.current += 1;
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      scope.current += 1;
      if (retention === "remount") draftClosed(key);
      else if (kept.has(key)) keep(key, null);
    };
  }, [key, retention]);
  const scoped = () => {
    const started = scope.current;
    const live = () => mounted.current && scope.current === started;
    // `null`: a notice, which leaves the form as it was.
    const settled = (o: Outcome | null) => {
      if (!live()) return;
      // A phone keeps the form as it was behind the sent sheet until that sheet is dismissed.
      if (o && o.kind !== "failed") {
        if (o.kind === "sent" && device.info.mobile) clearOnDone.current = true;
        else clearRef.current();
      }
      setConfirm(null);
    };
    return { live, settled };
  };
  const cancel = useCallback(() => {
    const current = kept.get(key);
    setConfirm(null);
    if (current?.kind !== "preparing" && current?.kind !== "sending") return false;
    keep(key, { ...current, dismissed: true });
    return true;
  }, [key]);
  const phase: Phase =
    stored?.kind === "result"
      ? { kind: "result", outcome: stored.outcome, retrying: stored.retrying, dismissed: stored.dismissed }
      : (confirm ?? (stored && stored.kind !== "notice" ? { kind: "sending", sending: stored.sending, dismissed: stored.dismissed } : { kind: "editing" }));
  return {
    phase,
    /** Whether a payment attempt is actively running (`preparing` or `sending`), even while `ConfirmSheet` is still open. */
    inFlight: stored?.kind === "preparing" || stored?.kind === "sending",
    /** What the last payment's refusal says on the form, until `dismissNotice` or another payment. */
    notice: stored?.kind === "notice" ? stored.notice : null,
    dismissNotice: () => dismissNotice(key),
    held: phase.kind === "confirm" || phase.kind === "sending" || (phase.kind === "result" && phase.outcome.kind !== "failed"),
    review: (confirmed: Confirmed, spec: DraftSpec, unsigned = false) => setConfirm({ kind: "confirm", confirmed, spec, unsigned }),
    cancel,
    /** Send was pressed, `sending` the payment as the review showed it. */
    begin: (sending: Sending): PayAttempt | null => {
      if (paymentInProgress(kept.get(key))) return null;
      const { live, settled } = scoped();
      const attempt = payAttempt(key, beginPayment(key, sending), live, settled);
      return {
        ...attempt,
        // From here the payment may reach the network: the link or the coins that filled the form
        // are spent on it, so a form mounted again (after a lock) starts empty rather than offering it again.
        broadcasting: (s) => {
          attempt.broadcasting(s);
          if (filledBy === "link" && live()) ui.set({ payPrefill: null, payCoins: null });
        },
      };
    },
    /** A result that is no payment's (Create Unsigned's "changed"). */
    outcome: (o: Outcome) => {
      if (retention === "visit" && (!mounted.current || lastKey.current !== key)) return;
      const { live, settled } = scoped();
      payAttempt(key, beginPayment(key, { amount: 0, fee: 0 }), live, settled).outcome(o);
    },
    retry: (): ((o: Outcome) => void) | null => {
      const attempt = beginRetry(key);
      if (attempt === null) return null;
      const { live } = scoped();
      return payAttempt(key, attempt, live).outcome;
    },
    done: (show: boolean) => {
      if (stored?.kind !== "result") return;
      const o = acknowledge(key, stored.attempt);
      if (!o) return;
      if (clearOnDone.current) {
        clearOnDone.current = false;
        clearRef.current();
      }
      if (o.kind !== "failed") {
        void draft.close();
        void client.invalidateQueries({ queryKey: keys.coinsAll(walletId) });
      }
      if (show && o.kind === "sent") navigate("activity", { detail: o.txid });
    },
  };
}

export function FormField({
  label,
  error,
  hint,
  aside,
  kept = false,
  children,
}: {
  label: string;
  error?: string | null;
  hint?: ReactNode;
  /** A small control on the line under the field, beside the error or hint (the amount's "Subtract fee"). */
  aside?: ReactNode;
  /** Keeps that line's room while the field has nothing to say, so what follows it does not move. */
  kept?: boolean;
  children: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string | undefined }) => ReactNode;
}) {
  const id = useId();
  const described = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  const said = error ? (
    <span id={`${id}-error`} className="field-error">
      {error}
    </span>
  ) : (
    hint && (
      <span id={`${id}-hint`} className="field-hint">
        {hint}
      </span>
    )
  );
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {children({ id, "aria-invalid": !!error, "aria-describedby": described })}
      {aside || kept ? (
        <div className="form-field-foot">
          <span className="form-field-said">{said}</span>
          {aside}
        </div>
      ) : (
        said
      )}
    </div>
  );
}

/** The draft paying `recipient` (and the added `more`) with the Advanced choices; `null` while
 * any is incomplete (`more` is `null` while an added recipient is). */
export function draftSpec(recipient: PayRecipient | null, a: Advanced, more: Recipient[] | null = []): DraftSpec | null {
  const fee = feeMode(a);
  const change = changePolicy(a);
  const noCoins = a.coins === "selected" && a.selected.length === 0;
  return recipient && more && fee && change && !noCoins ? { recipient, more, source: coinSource(a), fee, change } : null;
}

/** The amount field: the text, and once it settled the engine's parse of it (`undefined` while
 * empty or unread, `null` when it is not an amount). */
export function useAmountField(shown: Shown, initial: string) {
  const b = useBackend();
  const [text, setText] = useState(initial);
  const typed = text.trim();
  const checked = useDebounced(typed, SETTLE_MS);
  const parsed = useQuery({
    queryKey: ["parseAmount", shown.unit, checked],
    queryFn: () => b.parseAmount(checked, shown.unit),
    enabled: checked !== "",
    staleTime: Infinity,
  });
  const duffs = checked !== "" ? parsed.data : undefined;
  return { text, setText, duffs, error: amountFieldError(duffs, shown.invalidAmount, checked), settled: checked === typed };
}

/** Zeros and at most one separator ("0", "0.", "0.0"): an amount still being typed on its way to
 * "0.01", not a zero amount to refuse. Review stays off until the amount is above 0. */
const UNFINISHED_ZERO = /^(0+[.,]?0*|[.,]0+)$/;

/** The engine parses a sign as dash-qt does, so "-1" is a negative amount: refused as zero is. */
export function amountFieldError(duffs: number | null | undefined, invalid: string, text = ""): string | null {
  if (duffs === null) return invalid;
  if (duffs === 0 && UNFINISHED_ZERO.test(text.trim())) return null;
  return duffs !== undefined && duffs <= 0 ? t("pay.error.invalidAmount") : null;
}

/** Pay's amount field with its fiat entry (MP-01): the form reads `fiat.error` too, so Review is
 * never open while the field shows one. */
export function usePayAmount(shown: Shown, initial: string) {
  const amount = useAmountField(shown, initial);
  return { ...amount, fiat: useFiatEntry(shown, amount) };
}

/** What the chosen coin source can spend (the engine's `maxSpendable`), for "Available"; `undefined`
 * while it loads or when "Selected coins" has none yet. Under the coin keys, so coin events refresh it,
 * except while `hold` (a sheet is up). */
export function useAvailable(walletId: string, advanced: Advanced, hold: boolean): number | undefined {
  return useAvailableRead(walletId, advanced, hold).duffs;
}

/** `useAvailable`, and whether its read failed (unread and failed both leave `duffs` undefined). */
export function useAvailableRead(walletId: string, advanced: Advanced, hold: boolean): { duffs: number | undefined; failed: boolean } {
  const b = useBackend();
  const source = coinSource(advanced);
  const none = advanced.coins === "selected" && advanced.selected.length === 0;
  const available = useQuery({
    queryKey: [...keys.coinsAll(walletId), "available", source],
    queryFn: () => b.maxSpendable(walletId, source, feeMode(advanced) ?? feeMode(DEFAULT_ADVANCED)!),
    enabled: !none && !hold,
    retry: false,
  });
  return { duffs: none ? undefined : available.data, failed: !none && available.isError };
}

/** The draft's live estimate of `spec` and what its refusal says: on a field, or under the form
 * (`general`, with what holds the payment back besides), or as a `notice`. `hold`: estimate
 * nothing (locked, or the form says why not). */
export function useEstimate(walletId: string, draft: DraftApi, spec: DraftSpec | null, advanced: Advanced, hold: boolean, shown: Shown, recipientRevision: string) {
  const b = useBackend();
  const sync = useShownSync(b);
  const { chain, amountUnit } = shown;
  // Under the wallet's coin keys: a payment or new coins refresh the estimate (events.ts).
  const estimate = useQuery({
    queryKey: [...keys.coinsAll(walletId), "estimate", recipientRevision, spec] as const,
    queryFn: () => draft.estimate(spec!),
    enabled: !!spec && !hold,
    retry: false,
    gcTime: 0,
  });
  // A normal payment leaves a mixing wallet's mixed and mixing coins alone: say where they are.
  const normal = spec?.source.kind === "any";
  const mixing = useQuery({ queryKey: keys.coinjoinStatus(walletId), queryFn: () => b.coinjoinStatus(walletId), retry: false, enabled: normal });
  // A disabled query keeps its cached data: the hints are for the normal source alone.
  const { fullyMixed = 0, mixableUnfinished = 0 } = mixing.data?.balances ?? {};
  // With no mixing session running, a normal payment already counts the CoinJoin coins: nothing to point at.
  // Denominations the wallet cannot mix (restored BIP44 ones) are the send account's: a normal payment counts
  // them too, so none "stays apart".
  const idle = mixing.data?.state === "idle" && mixing.data.sessions.length === 0;
  const hints = normal ? { mixed: !idle && fullyMixed > 0, mixing: !idle && mixableUnfinished > 0, stalled: false } : undefined;
  const pending = usePaymentPending(walletId).confirming;
  const error = estimate.error;
  let refusal = estimate.isError ? sendErrorText(error, chain, amountUnit, hints) : null;
  if (normal && spec) {
    const requested = spec.recipient.amount + spec.more.reduce((sum, recipient) => sum + recipient.amount, 0);
    const shortfall = pendingRefusal(error, requested, pending, hints, shown.withUnit);
    if (shortfall) refusal = { text: shortfall, field: "amount" };
  }
  // A fully mixed payment refused as an absurd fee: offer Subtract fee with what it would send,
  // from the engine's own estimate of it (MX-FEE); a refusal of that too leaves the reason alone.
  const mixed = estimate.isError && spec ? mixedFeeText(estimate.error, spec, chain, amountUnit) : null;
  // With added recipients the offer would make a second one subtract the fee: none is offered.
  const subtracted = mixed && spec && spec.more.length === 0 ? { ...spec, recipient: withSubtractFee(spec.recipient) } : null;
  const offer = useQuery({
    queryKey: [...keys.coinsAll(walletId), "estimate", recipientRevision, subtracted] as const,
    queryFn: () => draft.estimate(subtracted!),
    enabled: !!subtracted && !hold,
    retry: false,
    gcTime: 0,
  });
  let general: string | null = null;
  let notice: PayNotice | null = null;
  if (mixed) general = mixed;
  // A refusal of a field shows under it and here too: Review's reason is the footer's.
  else if (estimate.isError) ({ general, notice } = estimateRefusal(estimate.error, !!spec && isContact(spec.recipient), refusal?.text ?? null, sync?.caughtUp !== true));
  else if (advanced.coins === "selected" && advanced.selected.length === 0) general = t("pay.form.chooseCoins");
  else if (!feeMode(advanced)) general = t("pay.form.enterRate");
  else if (advanced.changeAddress !== null && advanced.changeAddress.trim() === "") general = t("pay.form.enterChangeAddress");
  // The engine names which recipient it refused (`{kind: "recipient", index}`); without, the first.
  const data = estimate.isError ? (estimate.error as { data?: { kind?: string; index?: number } | null }).data : null;
  const refusedIndex = data?.kind === "recipient" && typeof data.index === "number" ? data.index : 0;
  const fieldError = (f: "address" | "amount", index = 0) => (refusal?.field === f && refusedIndex === index ? refusal.text : null);
  const ready = !!spec && estimate.isSuccess && !estimate.isFetching && !hold;
  return { estimate, general, notice, fieldError, ready, offer: subtracted && offer.isSuccess ? offer.data.totalSent : null };
}

/** Max (U-03): everything the chosen coins can pay, the fee subtracted from it. */
export function useMax(
  walletId: string,
  advanced: Advanced,
  shown: Shown,
  set: (amountText: string) => void,
  othersTotal = 0,
  othersPending = false,
  recipientRevision = "",
  acceptResult: () => boolean = () => true,
  offer: (max: number) => number = (max) => max,
) {
  const b = useBackend();
  const [error, setError] = useState<string | null>(null);
  const fee = feeMode(advanced);
  const source = coinSource(advanced);
  const pending = usePaymentPending(walletId).confirming;
  const scope = JSON.stringify([walletId, source, fee, shown.unit, recipientRevision]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const seq = useRef(0);
  const clearError = () => {
    seq.current += 1;
    setError(null);
  };
  // The added recipients' total now: an answer for another total is dropped.
  const others = useRef(othersTotal);
  others.current = othersTotal;
  const accept = useRef(acceptResult);
  accept.current = acceptResult;
  const run = async () => {
    setError(null);
    if (!fee || othersPending) return;
    const asked = others.current;
    const started = ++seq.current;
    const current = () => started === seq.current && scope === currentScope.current && asked === others.current && accept.current();
    try {
      const max = offer(await b.maxSpendable(walletId, source, fee));
      // With added recipients, Max is what is left once they are paid.
      if (!current()) return;
      if (max > asked) {
        set(fieldAmount(shown, max - asked));
      } else {
        setError((advanced.coins === "any" ? pendingShortfall(asked + 1, max, pending, shown.withUnit) : null)
          ?? t(asked > 0 ? "pay.error.exceedsBalance" : "common.noSpendable"));
      }
    } catch (e) {
      if (current()) setError(sendErrorText(e, shown.chain, shown.amountUnit)?.text ?? errorMessage(e));
    }
  };
  return { run, error, clearError, disabled: !fee || othersPending };
}

/** The amount with Max, then Subtract fee (U-03), and the fiat toggle with the other unit under it
 * (MP-01). `error`: the estimate's refusal of the amount. */
export function AmountFields({
  shown,
  amount,
  max,
  error,
  available,
  pending = 0,
  coins,
  subtractFee,
  onSubtractFee,
  inputRef,
  dock = false,
}: {
  shown: Shown;
  amount: ReturnType<typeof usePayAmount>;
  max: ReturnType<typeof useMax>;
  error: string | null;
  available: number | undefined;
  pending?: number;
  /** The coin source `available` counts. */
  coins: CoinChoice;
  subtractFee: boolean;
  onSubtractFee: (on: boolean) => void;
  inputRef?: Ref<HTMLInputElement>;
  /** A recipient is set: a phone's keypad comes up. */
  dock?: boolean;
}) {
  const t = useT();
  const { fiat } = amount;
  const keepsKeypad = useKeepsKeypad();
  const availableAmount = available === undefined ? "" : !shown.phone ? shown.full(available) : fiat.discreet ? shown.masked() : shown.brief(available);
  return (
    <FormField
      label={t("pay.form.amount", { unit: fiat.unitName })}
      error={fiat.error ?? amount.error ?? error ?? max.error}
      hint={
        (available !== undefined || fiat.toggle.shown) && (
          <>
            <FiatSecondary entry={fiat} duffs={amount.duffs} testId="pay-amount-other" />
            {available !== undefined &&
              (shown.phone ? (
                // One quiet line; the ⓘ only when part of the balance is still arriving.
                <span className="pay-available-line">
                  <span className="pay-available" data-testid="pay-available">
                    {coins === "any"
                      ? t("pay.form.availableShort", { amount: availableAmount, unit: shown.name })
                      : t("pay.form.availableLine", { label: availableLabel(coins), amount: availableAmount, unit: shown.name })}
                  </span>
                  {pending > 0 && !fiat.discreet && <AvailableInfo shown={shown} available={available} pending={pending} />}
                </span>
              ) : (
                <>
                  <span className="pay-available" data-testid="pay-available">
                    {t("pay.form.availableLine", { label: availableLabel(coins), amount: availableAmount, unit: shown.name })}
                  </span>
                  {pending > 0 && (
                    <span className="pay-available-pending">
                      <span className="pay-available-dot"> · </span>
                      {t("common.pendingAmount", { amount: shown.withUnit(pending) })}
                    </span>
                  )}
                </>
              ))}
          </>
        )
      }
      aside={
        <label className="checkbox-row pay-subtract-fee">
          <input type="checkbox" data-testid="pay-subtract-fee" checked={subtractFee} onChange={(e) => onSubtractFee(e.target.checked)} />
          {t("pay.form.subtractFee")}
        </label>
      }
    >
      {(p) => (
        <span className="amount-entry">
          <AmountInput
            {...p}
            inputRef={inputRef}
            dock={dock}
            unit={fiat.active ? fiat.currency : <Glyph factor={0.78} />}
            data-testid="pay-amount"
            value={fiat.value}
            autoComplete="off"
            placeholder={fiat.placeholder}
            onValue={(text) => {
              max.clearError();
              fiat.onChange(text);
            }}
          />
          <FiatToggle entry={fiat} shown={shown} testId="pay-amount-toggle" />
          <DashButton {...keepsKeypad} variant="tintedBlue" size="small" data-testid="pay-max" onClick={() => void max.run()} disabled={max.disabled}>
            {t("pay.form.max")}
          </DashButton>
        </span>
      )}
    </FormField>
  );
}


/** A phone's ⓘ after the available line: the exact amount, and what is still arriving. */
function AvailableInfo({ shown, available, pending }: { shown: Shown; available: number; pending: number }) {
  const t = useT();
  return (
    <InfoTip label={t("pay.form.availableInfo.open")} title={t("pay.form.availableInfo.title")} testId="pay-available-info">
      <p className="sheet-text" data-testid="pay-available-exact">
        {t("pay.form.availableInfo.available", { amount: shown.withUnit(available) })}
      </p>
      {pending > 0 && (
        <p className="sheet-text" data-testid="pay-available-pending">
          {t("pay.form.availableInfo.pending", { amount: shown.withUnit(pending) })}
        </p>
      )}
    </InfoTip>
  );
}

/** Today's value of an amount where a phone shows it (none while Discreet mode hides amounts). */
export function usePhoneFiat(phone: boolean): ((duffs: number) => string | null) | null {
  const fiat = useFiat();
  const discreet = useUi((s) => s.discreet);
  return phone && !discreet ? fiat.text : null;
}

/** A fee as a phone says it: in the local currency, else short, never eight decimals of dust. */
export function phoneFee(duffs: number, shown: Shown, fiat: ((duffs: number) => string | null) | null): string {
  const money = fiat?.(duffs);
  if (money) return money;
  if (duffs > 0 && duffs < TINY_FEE) return t("pay.form.feeUnder", { amount: shown.brief(TINY_FEE), unit: shown.name });
  const short = shown.brief(duffs);
  return short === shown.exact(duffs) ? `${short} ${shown.name}` : t("pay.form.feeAbout", { amount: short, unit: shown.name });
}

/** Below this a fee is "under" it (0.0001 DASH). */
const TINY_FEE = 10_000;

/** The fee line, or what holds the payment back; then Review. */
export function PayFooter({
  problem,
  fee,
  total = null,
  shown,
  ready,
  incomplete,
  reviewRef,
  offer,
  reviewLabel,
  form = "address",
}: {
  reviewLabel?: string;
  /** Which form this is, for what an incomplete one still needs. */
  form?: PayForm;
  problem: string | null;
  /** Subtract fee would send this amount; its button turns it on (MX-FEE). Pass it only for settled fields. */
  offer?: { amount: number; accept: () => void } | null;
  /** The form has no address or amount to estimate yet (as against an estimate still being worked out). */
  incomplete: boolean;
  /** The estimate's fee, when there is one for the current form. */
  fee: number | null;
  /** What leaves the wallet in all with that fee (the confirm sheet's total), when known. */
  total?: number | null;
  shown: Shown;
  ready: boolean;
  reviewRef: Ref<HTMLButtonElement>;
}) {
  const t = useT();
  const fiat = usePhoneFiat(shown.phone);
  const waiting = incomplete ? incompleteText(form) : t("pay.checking");
  return (
    <div className="pay-footer" data-testid="pay-footer">
      <div className="pay-footer-text" aria-live="polite">
        {problem ? (
          <>
            <span className="form-problem" id="pay-reason" data-testid="pay-problem">
              {problem}
            </span>
            {/* Outside #pay-reason, so Review's description stays the reason alone. */}
            {offer && (
              <span className="form-problem" data-testid="pay-offer">
                {" "}
                {t.rich("pay.form.offer", { amount: <AmountText text={shown.full(offer.amount)} unitName={shown.name} glyph={false} /> })}{" "}
                <DashButton variant="tintedBlue" size="small" data-testid="pay-subtract-offer" onClick={offer.accept}>
                  {t("pay.form.turnOnSubtractFee")}
                </DashButton>
              </span>
            )}
          </>
        ) : fee !== null ? (
          // A phone says the fee in one quiet line, in money people know; the exact fee and the total
          // are the Review's.
          <span className="pay-footer-sum" id="pay-reason">
            <span className="pay-fee-line" data-testid="pay-fee-line">
              {shown.phone
                ? t("pay.form.networkFee", { amount: phoneFee(fee, shown, fiat) })
                : t.rich("pay.form.networkFee", { amount: <AmountText text={shown.full(fee)} unitName={shown.name} glyph={false} /> })}
            </span>
            {!shown.phone && total !== null && (
              <span className="pay-total-line" data-testid="pay-total">
                {t.rich("pay.form.total", { amount: <AmountText text={shown.full(total)} unitName={shown.name} glyph={false} /> })}
              </span>
            )}
          </span>
        ) : !ready ? (
          <span className="field-hint" id="pay-reason" data-testid="pay-incomplete">
            {waiting}
          </span>
        ) : null}
      </div>
      <DashButton ref={reviewRef} type="submit" variant="filledBlue" size="large" data-testid="pay-continue" disabled={!ready} why={problem ?? waiting} whyId="pay-reason">
        {reviewLabel ?? t("pay.form.review")}
      </DashButton>
    </div>
  );
}
