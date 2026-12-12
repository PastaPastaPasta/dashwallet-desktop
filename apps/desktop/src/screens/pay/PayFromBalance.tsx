// Pay ▸ To a contact: the "From" step and a payment from the Shielded or Platform balance
// (C-funding D-C5, fromBalance.ts). The amount typed is what leaves the balance; the confirm says
// about what the contact receives and the fee (P13). No Max, no "subtract fee", no coin control.

import { useEffect, useId, useState, useSyncExternalStore, type CSSProperties, type Ref } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ContactPayQuoteInfo, PaymentSourceName, PlatformActivity } from "../../api/generated/types";
import { CREDITS_PER_DUFF, creditsToDuffs, SHIELDED_CODES } from "../../api/pending";
import { shieldedHold, useBackend, useShieldedStatus } from "../../api/queries";
import { useShownSync } from "../../api/syncDisplay";
import { openActivity, useUi } from "../../app/ui";
import { DashButton } from "../../components/basics";
import { DetailsPanel } from "../../components/ReviewSummary";
import { Sheet } from "../../components/sheet";
import type { Display as Shown } from "../../format/display";
import { FiatSecondary, FiatToggle } from "../../fiat/entry";
import { useT } from "../../i18n";
import { isCode, SHIELDED_COPY } from "../../shielded/flow";
import { GrantSheet } from "../tools/common";
import { FoldOnPhone } from "../../components/adaptive";
import { AmountInput, useKeepsKeypad } from "../../components/AmountInput";
import { FormField, type usePayAmount } from "./form";
import { contactPayFor, fromErrorText, outcomeText, sourceLabel, totalText, type ContactPayFlow, type FromRow, type PaySource } from "./fromBalance";
import { contactsUpdatingNotice } from "./model";
import { platformHoldText } from "../../api/platformHold";
import { nextMoveText } from "./sendMatrix";

/** The sources as one row of tiles, each a radio with its name and, quieter under it, its balance
 * (P16). Every tile can be picked. What the picked source needs said sits in one line under the
 * tiles, whose room is kept: why it cannot pay (it holds Review), what part of it can be sent, the
 * move that comes first when it pays through another balance (`onNext`), or that the form started
 * on it (`chosenForYou`), so the choice is never a silent one. A tile that is not picked keeps its
 * reason for a screen reader and as its tooltip. `disabled`: a payment from the form is still under way,
 * so its source stays. */
export function FromStep({ rows, source, onChange, chosenForYou = false, onNext, held = null, disabled = false }: {
  rows: readonly FromRow[];
  source: PaySource;
  onChange: (s: PaySource) => void;
  chosenForYou?: boolean;
  onNext?: (move: NonNullable<FromRow["next"]>) => void;
  /** What part of the picked Shielded balance waits on an earlier payment. */
  held?: string | null;
  disabled?: boolean;
}) {
  const t = useT();
  const id = useId();
  const chosen = rows.find((r) => r.source === source);
  return (
    <fieldset className="pay-from" data-testid="pay-from" disabled={disabled} aria-labelledby={`${id}-title`} aria-describedby={chosenForYou ? `${id}-chosen` : undefined}>
      <legend className="field-label" id={`${id}-title`}>
        {t("pay.contact.from.title")}
      </legend>
      <FoldOnPhone title={t("pay.contact.from.title")} value={chosen && <FromValue row={chosen} />} testId="pay-from-fold" disabled={disabled}>
        {(close) => (
      <div className="pay-from-list" data-count={rows.length}>
        {rows.map((r) => {
          const picked = source === r.source;
          return (
            <label key={r.source} className="pay-from-row" data-testid={`pay-from-${r.source}`} data-blocked={r.reason !== null || undefined} title={picked ? undefined : (r.reason ?? r.detail)}>
              <input
                type="radio"
                name={`${id}-source`}
                checked={picked}
                aria-describedby={r.reason !== null ? `${id}-${r.source}-reason` : r.detail ? `${id}-${r.source}-detail` : undefined}
                onChange={() => {
                  onChange(r.source);
                  close();
                }}
              />
              <span className="pay-from-name">{r.label}</span>
              {r.balance !== null ? (
                <span className="pay-from-balance" data-testid={`pay-from-${r.source}-balance`} style={{ "--balance-chars": r.balance.length } as CSSProperties}>
                  <bdi dir="ltr">{r.balance}</bdi>
                </span>
              ) : (
                // The balance's line stays while it is unread (coins still to choose): the card keeps its height.
                <span className="pay-from-balance" aria-hidden="true">
                  {"\u00a0"}
                </span>
              )}
              {!picked && r.reason !== null && (
                <span className="sr-only" id={`${id}-${r.source}-reason`} data-testid={`pay-from-${r.source}-reason`}>
                  {r.reason}
                </span>
              )}
              {!picked && r.reason === null && r.detail && (
                <span className="sr-only" id={`${id}-${r.source}-detail`}>
                  {r.detail}
                </span>
              )}
            </label>
          );
        })}
      </div>
        )}
      </FoldOnPhone>
      <div className="pay-from-said" data-testid="pay-from-said">
        {chosen && chosen.reason !== null ? (
          <span className="pay-from-note pay-with-reason" id={`${id}-${chosen.source}-reason`} data-testid={`pay-from-${chosen.source}-reason`}>
            {chosen.reason}
          </span>
        ) : (
          chosen?.detail && (
            <span className="pay-from-note" id={`${id}-${chosen.source}-detail`}>
              {chosen.detail}
            </span>
          )
        )}
        {chosenForYou && chosen && (
          <span className="pay-from-note pay-from-chosen" id={`${id}-chosen`} data-testid="pay-from-chosen">
            {t("pay.contact.from.chosenForYou", { source: chosen.label })}
          </span>
        )}
        {chosen?.next && onNext && (
          <span className="pay-from-next">
            <DashButton variant="tintedBlue" size="small" data-testid={`pay-from-${chosen.source}-next`} onClick={() => onNext(chosen.next!)}>
              {nextMoveText(chosen.next)}
            </DashButton>
          </span>
        )}
        {held && (
          <span className="pay-from-note pay-from-held" data-testid="pay-shielded-held">
            {held}
          </span>
        )}
      </div>
    </fieldset>
  );
}

/** The picked source on the phone's From row: its name and balance. */
function FromValue({ row }: { row: FromRow }) {
  return (
    <span className="pay-from-value" data-testid="pay-from-value">
      <span className="pay-from-value-name">{row.label}</span>
      {row.balance !== null && (
        <span className="pay-from-value-balance">
          <bdi dir="ltr">{row.balance}</bdi>
        </span>
      )}
    </span>
  );
}

/** The amount from a balance: what leaves it (P13), with no "subtract fee". A contact's payment has
 * no Max; a send from Shielded passes its `max` (PayFromShielded.tsx) and its refusal as `error`. */
export function BalanceAmount({ shown, amount, inputRef, max, error = null }: {
  shown: Shown;
  amount: ReturnType<typeof usePayAmount>;
  inputRef?: Ref<HTMLInputElement>;
  /** `why`: the tooltip while it waits (the footer says why too). */
  max?: { run: () => void; disabled: boolean; busy: boolean; why: string | null };
  error?: string | null;
}) {
  const t = useT();
  const { fiat } = amount;
  const keepsKeypad = useKeepsKeypad();
  return (
    <FormField kept label={t("pay.form.amount", { unit: fiat.unitName })} error={fiat.error ?? amount.error ?? error} hint={fiat.toggle.shown ? <FiatSecondary entry={fiat} duffs={amount.duffs} testId="pay-amount-other" /> : undefined}>
      {(p) => (
        <span className="amount-entry">
          <AmountInput {...p} inputRef={inputRef} data-testid="pay-amount" value={fiat.value} autoComplete="off" placeholder={fiat.placeholder} onValue={fiat.onChange} />
          <FiatToggle entry={fiat} shown={shown} testId="pay-amount-toggle" />
          {max && (
            <DashButton {...keepsKeypad} variant="tintedBlue" size="small" data-testid="pay-max" aria-busy={max.busy} disabled={max.disabled} title={max.disabled ? (max.why ?? undefined) : undefined} onClick={max.run}>
              {t("pay.form.max")}
            </DashButton>
          )}
        </span>
      )}
    </FormField>
  );
}

/** Amounts in duffs and credits with the unit, masked in discreet mode. */
function useMaskedAmounts(shown: Shown) {
  const discreet = useUi((s) => s.discreet);
  const amount = (duffs: number) => (discreet ? shown.masked() : shown.withUnit(duffs));
  return { amount, credit: (c: string) => amount(creditsToDuffs(c)) };
}

/** A payment from a balance in the contact form: its quote while the amount is settled, what holds
 * Review back, and the sheet once Review opened it. */
const emptySubscribe = () => () => {};
const emptyVersion = () => 0;

export function useBalancePay({
  walletId,
  identity,
  contact,
  source,
  duffs,
  settled,
  shown,
  blocked,
  basis,
  recipientRevision,
}: {
  walletId: string;
  identity: string | null;
  contact: string | null;
  source: PaymentSourceName;
  duffs: number | null | undefined;
  settled: boolean;
  shown: Shown;
  /** Why the chosen source cannot pay now: Review waits with it, and nothing is quoted. */
  blocked: string | null;
  /** What the quote depends on besides the amount (the balance, each read of Platform activity): a
   * change reads a new quote for the form. An open confirmation keeps the quote it showed. */
  basis: string;
  recipientRevision: string;
}) {
  const b = useBackend();
  const client = useQueryClient();
  const { credit } = useMaskedAmounts(shown);
  const flow = identity !== null && contact !== null ? contactPayFor(b, walletId, identity, contact) : null;
  useSyncExternalStore(flow?.subscribe ?? emptySubscribe, flow?.version ?? emptyVersion);
  const [confirmed, setConfirmed] = useState<ContactPayQuoteInfo | null>(null);
  const [retrying, setRetrying] = useState(false);
  const active = flow !== null && source !== "core";
  const credits = active && blocked === null && settled && typeof duffs === "number" && duffs > 0 ? String(BigInt(duffs) * CREDITS_PER_DUFF) : null;
  const open = confirmed !== null || (flow !== null && (flow.step !== "confirm" || flow.running));
  const quote = useQuery({
    queryKey: ["contactPayQuote", walletId, identity, contact, source, credits, basis, recipientRevision] as const,
    queryFn: () => b.contactPayQuote(walletId, identity!, contact!, credits!, source),
    enabled: credits !== null && !open,
    retry: false,
  });
  const hold = shieldedHold(useShieldedStatus(walletId).data);
  const problem = !active ? null : (blocked ?? (credits !== null && quote.isError ? (platformHoldText(quote.error, false) ?? fromErrorText(quote.error, credits, credit, source === "shielded" ? hold : null)) : null));
  const q = quote.data && quote.data.credits === credits && quote.data.source === source ? quote.data : null;
  const close = () => {
    setConfirmed(null);
    flow?.reset();
    void client.invalidateQueries({ queryKey: ["contactPayQuote", walletId, identity, contact] });
  };
  const retry = async () => {
    if (retrying) return;
    if (credits === null) return close();
    setRetrying(true);
    try {
      const result = await quote.refetch();
      if (result.isSuccess) {
        setConfirmed(result.data);
        flow?.reset();
      } else if (!contactsUpdatingNotice(result.error, true)) close();
    } finally {
      setRetrying(false);
    }
  };
  return {
    active,
    flow,
    confirmed,
    problem,
    incomplete: credits === null && blocked === null,
    ready: q !== null && !quote.isFetching && problem === null && !open,
    fee: q ? creditsToDuffs(q.feeCredits) : null,
    review: () => {
      if (q) setConfirmed(q);
    },
    close,
    retry,
    retrying,
  };
}

/** Confirm, then how the payment ended (the D-C5 Outcomes and Copy tables). */
export function BalancePaySheet({
  flow,
  quote,
  name,
  sub,
  note,
  shown,
  before,
  onClose,
  retrying,
  onRetry,
}: {
  flow: ContactPayFlow;
  quote: ContactPayQuoteInfo | null;
  /** The Platform activity as last read: a lost reply is settled against what is new since. */
  before: readonly PlatformActivity[] | null | undefined;
  name: string;
  /** What tells two contacts of one name apart: the `@username`, or the identity's short id. */
  sub: string;
  note: string | null;
  shown: Shown;
  /** `paid`: the payment went or may have, so the form clears. */
  onClose: (paid: boolean) => void;
  retrying: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const sync = useShownSync(useBackend());
  const { amount, credit } = useMaskedAmounts(shown);
  const { step, outcome } = flow;
  // A prompt still open when the sheet goes (a lock) is cancelled: the flow is not left running.
  useEffect(() => () => flow.grants.cancel(), [flow]);
  const close = () => onClose((step === "done" && outcome !== null && outcome.state !== "notSent") || step === "lost");
  const state = step === "lost" ? "pending" : outcome?.state;
  const text = state ? outcomeText(state, name) : null;
  const updating = step === "refused" ? contactsUpdatingNotice(flow.error, true, null, sync?.caughtUp !== true) : null;
  // A Shielded payment refused because one from before a restart may still go through: the user
  // may send anyway, as Transfer and a send from Shielded offer (DEC-1057).
  const unrecorded = step === "refused" && quote?.source === "shielded" && isCode(flow.error, SHIELDED_CODES.unrecordedSpend) ? quote : null;
  return (
    <>
      <Sheet title={t.rich("pay.contact.pay", { name: <span className="verbatim">{name}</span> })} width="small" testId="pay-balance-sheet" closable={!flow.running && !retrying} onClose={close}>
        <div data-testid="pay-balance-body" data-step={step}>
          {step === "confirm" && quote && (
            <>
              <p className="pay-payee-names" data-testid="pay-balance-payee">
                <span className="pay-payee-name">{name}</span>
                <span className="contact-row-username">{sub}</span>
              </p>
              <p className="sheet-text" data-testid="pay-balance-confirm">
                {t.rich("pay.contact.from.confirm", {
                  name: <span className="verbatim">{name}</span>,
                  amount: credit(quote.credits),
                  source: sourceLabel(quote.source),
                  received: amount(quote.expectedDuffs),
                  fee: credit(quote.feeCredits),
                })}
              </p>
              <p className="sheet-text" data-testid="pay-balance-total">
                {totalText(quote, name, credit)}
              </p>
              <div className="sheet-actions">
                <DashButton variant="tintedGray" size="large" data-testid="pay-balance-cancel" disabled={flow.running} onClick={() => onClose(false)}>
                  {t("common.cancel")}
                </DashButton>
                <DashButton variant="filledBlue" size="large" data-testid="pay-balance-go" disabled={flow.running} onClick={() => void flow.pay(quote, note, before)}>
                  {t("pay.confirm.send")}
                </DashButton>
              </div>
            </>
          )}
          {step === "running" && (
            <div role="status" className="topup-running">
              <p className="topup-title">
                {t("pay.result.sending")}
                <span className="spinner" aria-hidden="true" />
              </p>
            </div>
          )}
          {(step === "done" || step === "lost") && state && text && (
            <div role="status" data-result-success={state === "sent" || undefined}>
              <p className="topup-title" data-testid="pay-balance-outcome-title" data-state={step === "lost" ? "lost" : state}>
                {text.title}
              </p>
              <p className="sheet-text" data-testid="pay-balance-outcome-text">
                {text.text}
              </p>
              {state === "sent" && (
                <DetailsPanel testId="pay-balance-details" summary={t("transfer.outcome.details")}>
                  <div className="transfer-outcome-details">
                    <DashButton variant="tintedBlue" size="medium" data-testid="pay-balance-show" onClick={() => {
                      close();
                      openActivity();
                    }}>
                      {t("pay.result.show")}
                    </DashButton>
                  </div>
                </DetailsPanel>
              )}
              <div className="sheet-actions">
                {state === "pending" && (
                  <DashButton variant="tintedGray" size="large" data-testid="pay-balance-show" onClick={() => {
                    close();
                    openActivity();
                  }}>
                    {t("pay.result.show")}
                  </DashButton>
                )}
                <DashButton variant="filledBlue" size="large" data-testid="pay-balance-done" data-result-action={state === "sent" ? "" : undefined} onClick={close}>
                  {state === "sent" ? t("transfer.outcome.done") : state === "notSent" ? t("pay.result.back") : t("pay.result.close")}
                </DashButton>
              </div>
            </div>
          )}
          {updating && (
            <>
              <p className="contacts-hint card-l1 pay-banner is-updating" role="status" data-testid="pay-balance-updating">
                {updating.text}
              </p>
              <div className="sheet-actions">
                <DashButton variant="tintedGray" size="large" data-testid="pay-balance-close" disabled={retrying} onClick={() => onClose(false)}>
                  {t("pay.result.close")}
                </DashButton>
                <DashButton variant="filledBlue" size="large" data-testid="pay-balance-retry" disabled={retrying} onClick={onRetry}>
                  {t("pay.notice.tryAgain")}
                </DashButton>
              </div>
            </>
          )}
          {step === "refused" && !updating && (
            <>
              <p className="form-problem" role="alert" data-testid="pay-balance-refusal">
                {fromErrorText(flow.error, quote?.credits ?? null, credit)}
              </p>
              <p className="sheet-text">{t("pay.contact.nothingPaid")}</p>
              {unrecorded && <p className="sheet-text" data-testid="pay-balance-unrecorded">{SHIELDED_COPY.unrecorded.text}</p>}
              <div className="sheet-actions">
                <DashButton variant={unrecorded ? "tintedGray" : "filledBlue"} size="large" data-testid="pay-balance-close" onClick={() => onClose(false)}>
                  {t("pay.result.close")}
                </DashButton>
                {unrecorded && (
                  <DashButton variant="filledBlue" size="large" data-testid="pay-balance-anyway" onClick={() => void flow.pay(unrecorded, note, before, true)}>
                    {SHIELDED_COPY.unrecorded.go.send}
                  </DashButton>
                )}
              </div>
            </>
          )}
        </div>
      </Sheet>
      <GrantSheet grants={flow.grants} />
    </>
  );
}
