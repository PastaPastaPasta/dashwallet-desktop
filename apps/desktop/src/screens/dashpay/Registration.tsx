// The username registration wizard (DASHPAY F2, F4; DP1-09), on the Join page: step 1 the name
// with its live checks, step 2 the cost and Confirm & pay, then the registration's progress or
// result for its row (the design's R1–R11). The view model is dashpay/registration.ts, the flow
// dashpay/wizard.ts; the passphrase prompt is U-05's GrantSheet.

import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RegistrationQuote } from "../../api/generated/types";
import { hasCode } from "../../api/backend";
import { myQr } from "../../contacts/add";
import { useMyUserLink } from "../../contacts/queries";
import { CLAIM_COPY, claimErrorText } from "../../dashpay/claim";
import { ActionBar } from "../../components/ActionBar";
import { DashButton } from "../../components/basics";
import { CompactOnly } from "../../components/adaptive";
import { Sheet, useLayeredSheet } from "../../components/sheet";
import { useBackend, usePoolBalances } from "../../api/queries";
import { MAINNET_SOURCES, PRIVACY_COPY, privacyHeading, privacyStep, shieldedReason, type PaySource, type PaySourceRow } from "../../dashpay/payWith";
import { FiatLine, timeText, useFiat } from "../../fiat/rates";
import { useCompact } from "../../app/layout";
import { useCostTable } from "../../dashpay/profileQueries";
import { known } from "../../format/homeBalance";
import { useInstantChecks, useLabelQuote, useNameChecks, useNameCredits, usePlatformSource, useShieldedReadiness, useUsernameCheck, useUsernameQuote, useVoteFor } from "../../dashpay/queries";
import { instantCheck, suggest } from "../../dashpay/instantName";
import { INSTANT_COPY, voteDuration } from "../../dashpay/instantOffer";
import type { NetworkKind, NetworkInfo } from "../../api/generated/types";
import { identityShortfall, TOPUP_COPY } from "../../dashpay/topup";
import {
  availabilityLine,
  canChoose,
  confirmModel,
  MAX_LABEL,
  phoneOffer,
  platformRefusalText,
  REG_COPY,
  RULE_TEXT,
  startErrorText,
  type ScreenActionKind,
  type ScreenModel,
} from "../../dashpay/registration";
import { isWaitingForSync, type CardStep, type StatusInputs } from "../../dashpay/status";
import type { RegistrationWizard } from "../../dashpay/wizard";
import { useModel } from "../../onboarding/model";
import { GrantSheet } from "../tools/common";
import { t, useT } from "../../i18n";
import { navigate } from "../../app/ui";
import { transferFor } from "../../transfer/model";
import { VotingInfoSheet } from "./AboutDashPay";
import { ShareSheet } from "./ShareSheet";
import { IdentityTopUp } from "./TopUpSheet";
import { WelcomeSteps } from "./Welcome";

export function StepHeader({ n, step, title, id }: { n: 1 | 2; step: string; title: string; id: string }) {
  useT();
  return (
    <header className="registration-header">
      <p className="registration-step" data-testid="registration-step">
        {REG_COPY.header(n, step)}
      </p>
      <h2 className="registration-title" id={id}>
        {title}
      </h2>
    </header>
  );
}

export function InstantConfirmation({ label }: { label: string | null }) {
  useT();
  if (label === null) return null;
  return <p className="registration-line verbatim" data-testid="registration-confirm-instant">{INSTANT_COPY.confirm(label)}</p>;
}

/** The last call's refusal; a claim's (`claim`, DP5-03 C12) in its own words, and one paid from
 * the Platform balance (`fromPlatform`: the wizard's source, or the row's) in that balance's. */
export function ErrorLine({ wiz, inputs, claim = false, fromPlatform = wiz.fromPlatform }: { wiz: RegistrationWizard; inputs: StatusInputs; claim?: boolean; fromPlatform?: boolean }) {
  useT();
  if (wiz.error === null) return null;
  return (
    <p className="registration-error" role="alert" data-testid="registration-error">
      {claim || wiz.mode.kind === "invitation" ? claimErrorText(wiz.error, inputs.amount) : startErrorText(wiz.error, inputs.amount, inputs.discreet, fromPlatform)}
    </p>
  );
}

/** The instant username's offer (D4 reversed; iOS `CreateInstantUsernameSheet`), over step 1 once
 * a contested name is chosen: Create instant username is the default, focused, so Enter takes it. */
export function InstantOfferSheet({ wiz, network, votePollMs }: { wiz: RegistrationWizard; network: NetworkKind; votePollMs?: number | null }) {
  useT();
  const create = () => wiz.createInstant(suggest(wiz.label));
  return (
    <Sheet title={INSTANT_COPY.title} width="small" testId="instant-offer" onClose={() => wiz.dismissOffer()}>
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        {INSTANT_COPY.offer(voteDuration(network, votePollMs)).map((text) => (
          <p key={text} className="sheet-text">
            {text}
          </p>
        ))}
        <div className="sheet-actions">
          <DashButton variant="tintedGray" size="large" data-testid="instant-offer-decline" onClick={() => wiz.declineInstant()}>
            {INSTANT_COPY.decline}
          </DashButton>
          <DashButton variant="filledBlue" size="large" type="submit" data-autofocus data-testid="instant-offer-create">
            {INSTANT_COPY.create}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}

/** The instant username's form (D4 reversed): iOS's explainer, the suggestion, and one line for
 * the checks in iOS's order (`instantCheck`). */
function InstantStep({ wiz, walletId }: { wiz: RegistrationWizard; walletId: string }) {
  useT();
  const id = useId();
  const candidate = (wiz.temporaryLabel ?? "").trim();
  const { check, availability, pending } = useInstantChecks(walletId, wiz.label, candidate);
  const c = instantCheck(wiz.label, candidate, check, availability, pending);
  return (
    <section className="registration card-l1" data-testid="registration-instant" aria-labelledby={`${id}-title`}>
      <StepHeader n={1} step={REG_COPY.name.step} title={REG_COPY.name.instantTitle} id={`${id}-title`} />
      <p className="registration-line verbatim" data-testid="registration-instant-explainer">
        {INSTANT_COPY.explainer(wiz.label)}
      </p>
      <form
        className="registration-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (c.ok) wiz.confirmInstant();
        }}
      >
        <label className="form-field">
          {REG_COPY.name.field}
          <input
            className="verbatim"
            data-testid="registration-instant-field"
            value={wiz.temporaryLabel ?? ""}
            maxLength={MAX_LABEL}
            autoFocus
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={c.line?.tone === "problem"}
            aria-describedby={`${id}-check`}
            onChange={(e) => wiz.setTemporaryLabel(e.target.value)}
          />
        </label>
        <p className="registration-availability" id={`${id}-check`} role="status" data-testid="registration-instant-check" data-kind={c.kind} data-tone={c.line?.tone}>
          {c.line?.text}
        </p>
        <ActionBar className="registration-actions">
          <DashButton variant="tintedGray" data-testid="registration-back" onClick={() => wiz.back()}>
            {REG_COPY.confirm.back}
          </DashButton>
          <DashButton variant="filledBlue" type="submit" data-testid="registration-next" disabled={!c.ok}>
            {REG_COPY.name.next}
          </DashButton>
        </ActionBar>
      </form>
    </section>
  );
}

/** Step 1 (IOS-066, F4): the checklist as the user types, then the network's answer. */
function NameStep({ wiz, walletId, inputs, network }: { wiz: RegistrationWizard; walletId: string; inputs: StatusInputs; network: NetworkKind }) {
  useT();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const focusedOnEntry = useRef(false);
  const layered = useLayeredSheet();
  useEffect(() => {
    if (layered || focusedOnEntry.current) return;
    focusedOnEntry.current = true;
    if (lost()) field.current?.focus();
  }, [layered]);
  const [votingInfo, setVotingInfo] = useState(false);
  const waitingForSync = isWaitingForSync(inputs.status);
  // The engine checks the label as given; the host trims it.
  const label = wiz.label.trim();
  const ownIdentity = wiz.mode.kind === "credits" ? wiz.mode.identity : undefined;
  const { check, availability, pending } = useNameChecks(walletId, label);
  const line = availabilityLine(check, availability, pending, ownIdentity);
  // An instant username (DP1-10 D13) is never one the network votes on, nor is a name an
  // invitation cannot pay a vote for (DP5-03 D15).
  const instant = wiz.mode.kind === "credits" && wiz.mode.instant === true;
  const extra = wiz.mode.kind === "credits" && wiz.mode.extra === true;
  const returnTo = wiz.mode.kind === "credits" ? wiz.mode.returnTo : undefined;
  const limited = wiz.mode.kind === "invitation" && !wiz.mode.contestedAllowed;
  const refused = (instant || limited) && check?.contested === true;
  const ok = canChoose(check, availability, pending) && !refused;
  const passed = (rule: keyof typeof RULE_TEXT) => check?.rules.find((r) => r.rule === rule)?.passed;
  const stepTitle = instant ? REG_COPY.name.instantTitle : extra ? REG_COPY.name.addTitle : REG_COPY.name.title;
  const cancel = () => {
    wiz.close();
    if (returnTo === "profile") navigate("profile");
    else if (returnTo === "settings") navigate("settings", { settingsTab: "advanced" });
  };
  return (
    <section className="registration card-l1" data-testid="registration-name" aria-labelledby={`${id}-title`}>
      <StepHeader n={1} step={extra ? REG_COPY.name.addStep : REG_COPY.name.step} title={stepTitle} id={`${id}-title`} />
      <form
        className="registration-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !waitingForSync) wiz.next(check?.contested === true);
        }}
      >
        <label className="form-field">
          {REG_COPY.name.field}
          <input
            ref={field}
            className="verbatim"
            data-testid="registration-name-field"
            value={wiz.label}
            maxLength={MAX_LABEL}
            autoFocus
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={label !== "" && check?.valid === false}
            aria-describedby={`${id}-rules`}
            onChange={(e) => wiz.setLabel(e.target.value)}
          />
        </label>
        <ul className="registration-rules" id={`${id}-rules`} data-testid="registration-rules">
          {(Object.keys(RULE_TEXT) as (keyof typeof RULE_TEXT)[]).map((rule) => (
            <li key={rule} data-passed={label === "" ? undefined : String(passed(rule) ?? false)}>
              {RULE_TEXT[rule]}
            </li>
          ))}
        </ul>
        <p className="registration-availability" role="status" data-testid="registration-availability" data-tone={line?.tone}>
          {line?.text}
        </p>
        {refused && (
          <p className="registration-line registration-problem" role="alert" data-testid="registration-instant-only">
            {limited ? CLAIM_COPY.name.contestedRefused : REG_COPY.name.instantOnly}
          </p>
        )}
        {check?.contested && !refused && (
          <div className="registration-contested" data-testid="registration-contested">
            <p className="registration-line">{REG_COPY.name.contested}</p>
            <DashButton variant="tintedBlue" size="small" data-testid="registration-voting-info" onClick={() => setVotingInfo(true)}>
              {REG_COPY.name.votingLink}
            </DashButton>
          </div>
        )}
        {waitingForSync && (
          <p className="registration-line registration-sync-wait" id={`${id}-sync-wait`} role="note" data-testid="registration-sync-wait">
            {REG_COPY.name.syncWait}
          </p>
        )}
        <ActionBar className="registration-actions">
          {wiz.picked ? (
            <DashButton variant="tintedGray" data-testid="registration-back" onClick={() => wiz.back()}>
              {REG_COPY.confirm.back}
            </DashButton>
          ) : (
            <DashButton variant="tintedGray" data-testid="registration-cancel" onClick={cancel}>
              {REG_COPY.name.cancel}
            </DashButton>
          )}
          <DashButton
            variant="filledBlue"
            type="submit"
            data-testid="registration-next"
            aria-describedby={waitingForSync ? `${id}-sync-wait` : undefined}
            disabled={!ok || waitingForSync}
          >
            {REG_COPY.name.next}
          </DashButton>
        </ActionBar>
      </form>
      {votingInfo && <VotingInfoSheet onClose={() => setVotingInfo(false)} />}
      {wiz.offer && !waitingForSync && <InstantOfferSheet wiz={wiz} network={network} votePollMs={availability?.kind === "available" ? availability.votePollMs : undefined} />}
    </section>
  );
}

const lost = () => document.activeElement === null || document.activeElement === document.body;

/** While the wizard runs a call its button is disabled, and once the row shows its progress the
 * button is gone, so focus falls to <body>; a passphrase sheet closing onto a disabled button
 * cannot give it back either. A frame after a render (after the sheet gave focus back itself if it
 * could), focus lost goes to `target` if it was lost on mount, when a call or a passphrase sheet
 * ended, while a call runs, or because this screen's control that had it went away or was
 * disabled. When the passphrase was cancelled meanwhile and nothing runs, focus parked there goes
 * back to that control if it is enabled again. A sheet over it does not count; focus the user moved
 * elsewhere, a click on text included, stays. */
function useFocusFallback(wiz: RegistrationWizard, target: () => HTMLElement | null | undefined, off = false) {
  useModel(wiz);
  const { pending } = useModel(wiz.grants);
  const busy = wiz.running !== null;
  // This screen's control that had focus last, while it may still lose it to the screen.
  const last = useRef<HTMLButtonElement | null>(null);
  // Not parked, or the control focus was lost from and the grants' cancel count then.
  const parked = useRef<{ from: HTMLButtonElement | null; epoch: number } | undefined>(undefined);
  const seen = useRef<{ busy: boolean; pending: unknown } | null>(null);
  const due = useRef(false);
  useEffect(() => {
    const foreign = (at: HTMLElement, t: HTMLElement | null | undefined) => {
      const sheet = at.closest('[role="dialog"]');
      return sheet !== null && !sheet.contains(t ?? null);
    };
    const into = (e: FocusEvent) => {
      const at = e.target;
      const t = target();
      if (!(at instanceof HTMLElement) || at === t || foreign(at, t)) return;
      parked.current = undefined;
      const scope = t?.closest('[role="dialog"]') ?? t?.closest("section");
      last.current = at instanceof HTMLButtonElement && scope?.contains(at) ? at : null;
    };
    // Judged after the event: Chromium blurs a control as it is removed, before it leaves the page.
    const away = (e: FocusEvent) => {
      const at = last.current;
      if (at === null || e.target !== at) return;
      queueMicrotask(() => {
        if (last.current === at && at.isConnected && !at.matches(":disabled")) last.current = null;
      });
    };
    document.addEventListener("focusin", into);
    document.addEventListener("focusout", away);
    return () => {
      document.removeEventListener("focusin", into);
      document.removeEventListener("focusout", away);
    };
  }, []);
  useEffect(() => {
    if (seen.current === null || seen.current.busy !== busy || seen.current.pending !== pending) due.current = true;
    seen.current = { busy, pending };
    if (off || pending) return;
    const frame = requestAnimationFrame(() => {
      const edge = due.current;
      due.current = false;
      const t = target();
      const p = parked.current;
      const from = p?.from;
      if (!busy && p && p.epoch !== wiz.grants.epoch && from?.isConnected && !from.matches(":disabled") && document.activeElement === t) return from.focus();
      const held = document.activeElement?.matches(":disabled") === true;
      if (!lost() && !held) return;
      const dropped = last.current !== null && (!last.current.isConnected || last.current.matches(":disabled"));
      if (!(edge || busy || held || dropped)) return;
      parked.current = p ?? { from: last.current, epoch: wiz.grants.epoch };
      last.current = null;
      t?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
}

/** The wedge (m4 §2.2, DEC-197): a start refused behind a registration whose funding is unknown.
 * A refusal of the start past it shows here, over the step. */
function WedgeSheet({ wiz, quote, inputs }: { wiz: RegistrationWizard; quote: RegistrationQuote; inputs: StatusInputs }) {
  useT();
  const text = useRef<HTMLParagraphElement>(null);
  useFocusFallback(wiz, () => text.current?.closest<HTMLElement>('[role="dialog"]'));
  return (
    <Sheet title={REG_COPY.wedge.title} width="small" testId="registration-wedge" onClose={() => wiz.dismissWedge()}>
      <p className="sheet-text" ref={text}>{REG_COPY.wedge.text}</p>
      <ErrorLine wiz={wiz} inputs={inputs} />
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" data-testid="registration-wedge-cancel" onClick={() => wiz.dismissWedge()}>
          {REG_COPY.wedge.cancel}
        </DashButton>
        <DashButton
          variant="filledBlue"
          size="large"
          data-testid="registration-wedge-ok"
          disabled={wiz.running !== null}
          onClick={() => void wiz.confirmWedge(quote)}
        >
          {REG_COPY.wedge.confirm}
        </DashButton>
      </div>
    </Sheet>
  );
}

/** Why a Shielded quote cannot be paid now (C-funding F16), its first failing check; `null` for
 * another source's quote or one that can. */
function useShieldedBlock(wiz: RegistrationWizard, quote: RegistrationQuote | undefined, inputs: StatusInputs): string | null {
  const b = useBackend();
  if (!wiz.fromShielded || !quote) return null;
  return shieldedReason(quote.readiness, inputs.amount, (secs) => timeText(secs, b.locale));
}

/** Step 2's cost: the quote in Dash (D2) from the Dash wallet or the Platform balance (C-funding
 * F9), or what the identity's credits may pay (D6). */
function CostLines({
  wiz,
  walletId,
  identity,
  contested,
  voteFor,
  inputs,
}: {
  wiz: RegistrationWizard;
  walletId: string;
  identity: string | null;
  contested: boolean;
  /** How long the network votes on a contested name (`voteDuration`). */
  voteFor: string;
  inputs: StatusInputs;
}) {
  useT();
  const pair = identity !== null && wiz.temporaryLabel !== null;
  const quote = useLabelQuote(walletId, wiz.label, identity === null || pair, wiz.source ?? "core", wiz.temporaryLabel, identity);
  const credits = useNameCredits(walletId, pair ? null : identity, wiz.label);
  const pools = usePoolBalances(walletId);
  const block = useShieldedBlock(wiz, quote.data, inputs);
  const compact = useCompact();
  // Either read failing says so (review r2 L1); a balance quote's refusal says why.
  const failed = identity !== null && !pair ? credits : quote;
  if (failed.isError) {
    const why = pair && hasCode(failed.error, "platform.insufficient_credits")
      ? startErrorText(failed.error, inputs.amount)
      : ((wiz.fromPlatform || wiz.fromShielded) && platformRefusalText(failed.error, inputs.amount)) || REG_COPY.confirm.quoteFailed;
    return (
      <p className="registration-line registration-problem" data-testid="registration-quote-failed">
        {why}
      </p>
    );
  }
  if (identity !== null) {
    const grant = pair ? (wiz.quoteStands(quote.dataUpdatedAt) ? quote.data?.grant : undefined) : credits.data;
    return (
      <>
        <p className="registration-line">{grant ? REG_COPY.confirm.fromCredits(grant.maxCredits, inputs.amount) : REG_COPY.confirm.quoting}</p>
        {grant && contested && (
          <p className="registration-line" data-testid="registration-confirm-contested">
            {REG_COPY.confirm.contestedCredits(voteFor)}
          </p>
        )}
      </>
    );
  }
  if (!quote.data || !wiz.quoteStands(quote.dataUpdatedAt)) return <p className="registration-line">{REG_COPY.confirm.quoting}</p>;
  const model = confirmModel(quote.data, inputs.amount, voteFor, wiz.fromShielded && known(pools.shielded) ? pools.shielded : null, inputs.discreet);
  // A phone leads with what the name gets and its price, with the network fee after it.
  if (compact && phoneOffer(quote.data, undefined))
    return (
      <>
        <OfferLines walletId={walletId} quote={quote.data} voteFor={voteFor} inputs={inputs} />
        {model.shortfall && (
          <p className="registration-line registration-problem" data-testid="registration-shortfall">
            {model.shortfall}
          </p>
        )}
        {block !== null && (
          <p className="registration-line registration-problem" data-testid="registration-shielded-block">
            {block}
          </p>
        )}
      </>
    );
  return (
    <>
      <p className="registration-fee">
        <span>{REG_COPY.confirm.fee}</span>
        <span className="registration-fee-amount" data-testid="registration-fee">
          {model.cost}
        </span>
      </p>
      {model.lines.map((line) => (
        <p key={line} className="registration-line">
          {line}
        </p>
      ))}
      {model.shortfall && (
        <p className="registration-line registration-problem" data-testid="registration-shortfall">
          {model.shortfall}
        </p>
      )}
      {block !== null && (
        <p className="registration-line registration-problem" data-testid="registration-shielded-block">
          {block}
        </p>
      )}
    </>
  );
}

/** The phone's cost card (the step's message names the username): what the name gets, its price
 * with its value, then the network fee and the total; a contested name's vote in one sentence. */
function OfferLines({ walletId, quote, voteFor, inputs }: { walletId: string; quote: RegistrationQuote; voteFor: string; inputs: StatusInputs }) {
  useT();
  const fiat = useFiat();
  const costs = useCostTable(walletId);
  const offer = phoneOffer(quote, costs.data?.contactRequest);
  if (!offer) return null;
  const O = REG_COPY.confirm.offer;
  const value = (duffs: number, testId: string) => <FiatLine fiat={fiat} duffs={duffs} hidden={inputs.discreet} className="registration-offer-fiat" testId={testId} />;
  return (
    <div className="registration-offer" data-testid="registration-offer">
      <p className="registration-offer-gets">{O.gets}</p>
      <p className="registration-offer-price">
        <span className="registration-fee-amount" data-testid="registration-fee">
          {inputs.amount(offer.priceDuffs)}
        </span>
        {value(offer.priceDuffs, "registration-fee-fiat")}
      </p>
      {offer.requests !== null && (
        <p className="registration-offer-includes" data-testid="registration-offer-includes">
          {O.includes(offer.requests)}
        </p>
      )}
      <dl className="registration-offer-rows">
        <div className="registration-offer-row">
          <dt>{O.networkFee}</dt>
          <dd data-testid="registration-network-fee">
            {inputs.amount(offer.feeDuffs)}
            {value(offer.feeDuffs, "registration-network-fee-fiat")}
          </dd>
        </div>
        <div className="registration-offer-row is-total">
          <dt>{O.total}</dt>
          <dd data-testid="registration-total">
            {inputs.amount(offer.totalDuffs)}
            {value(offer.totalDuffs, "registration-total-fiat")}
          </dd>
        </div>
      </dl>
      {quote.contested && (
        <p className="registration-offer-contested" data-testid="registration-confirm-contested">
          {O.contested(voteFor)}
        </p>
      )}
    </div>
  );
}

/** Step 2 (IOS-067): the cost in Dash (D2) from the wallet's coins, or the identity's credits (D6). */
function ConfirmStep({ wiz, walletId, inputs, network }: { wiz: RegistrationWizard; walletId: string; inputs: StatusInputs; network: NetworkInfo }) {
  useT();
  const id = useId();
  const [accepted, setAccepted] = useState(false);
  const [requestedTopUp, setRequestedTopUp] = useState<bigint | null>(null);
  const identity = wiz.mode.kind === "credits" ? wiz.mode.identity : null;
  const extra = wiz.mode.kind === "credits" && wiz.mode.extra === true;
  const pair = identity !== null && wiz.temporaryLabel !== null;
  // The same reads as CostLines (shared through the query cache).
  const quote = useLabelQuote(walletId, wiz.label, identity === null || pair, wiz.source ?? "core", wiz.temporaryLabel, identity);
  // F4: a start refused for a changed cost shows the new one; F22: so does a run's.
  const stands = wiz.quoteStands(quote.dataUpdatedAt);
  const { refetch } = quote;
  useEffect(() => {
    if (!stands) void refetch();
  }, [stands, refetch]);
  const credits = useNameCredits(walletId, pair ? null : identity, wiz.label);
  const quoteShortfall = pair && quote.isError ? identityShortfall(quote.error) : null;
  const shortfall = identity === null ? null : requestedTopUp ?? identityShortfall(wiz.error);
  const check = useUsernameCheck(wiz.label);
  const contested = identity !== null ? (check.data?.contested ?? false) : (quote.data?.contested ?? false);
  const voteFor = useVoteFor(walletId, wiz.label, network.kind);
  const block = useShieldedBlock(wiz, quote.data, inputs);
  const waitingForSync = isWaitingForSync(inputs.status);
  // A refetch that fails keeps the last quote: Pay waits for one that stands, and a Shielded one
  // for every readiness check.
  const ready =
    identity !== null && !pair
      ? credits.isSuccess && !credits.isFetching && check.data?.valid === true
      : quote.data !== undefined && !quote.isError && stands && (pair ? !quote.isFetching : confirmModel(quote.data, inputs.amount, voteFor).shortfall === null && block === null);
  const disabled = waitingForSync || !ready || wiz.running !== null || shortfall !== null || (contested && !accepted);
  const pay = async () => {
    if (disabled) return;
    if (identity !== null && !pair && credits.data) {
      await wiz.registerName(identity, credits.data);
    } else if (quote.data) {
      await wiz.confirm(quote.data);
    }
    if (identity !== null && hasCode(wiz.error, "platform.grant_exceeded")) {
      setAccepted(false);
      void (pair ? quote.refetch() : credits.refetch());
    }
  };
  return (
    <section className="registration card-l1" data-testid="registration-confirm" aria-labelledby={`${id}-title`}>
      <StepHeader n={2} step={REG_COPY.confirm.step} title={extra ? REG_COPY.confirm.addTitle : REG_COPY.confirm.title} id={`${id}-title`} />
      <p className="registration-line verbatim">{REG_COPY.confirm.message(wiz.label)}</p>
      <InstantConfirmation label={wiz.temporaryLabel} />
      <div className="registration-cost" data-testid="registration-cost">
        <CostLines wiz={wiz} walletId={walletId} identity={identity} contested={contested} voteFor={voteFor} inputs={inputs} />
      </div>
      {contested && (
        <label className="registration-accept">
          <input type="checkbox" data-testid="registration-accept" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
          {REG_COPY.confirm.accept}
        </label>
      )}
      {waitingForSync && (
        <p className="registration-line registration-sync-wait" id={`${id}-sync-wait`} role="note" data-testid="registration-sync-wait">
          {REG_COPY.confirm.syncWait}
        </p>
      )}
      {shortfall === null && <ErrorLine wiz={wiz} inputs={inputs} />}
      <ActionBar className="registration-actions">
        <DashButton variant="tintedGray" data-testid="registration-back" disabled={wiz.running !== null} onClick={() => wiz.back()}>
          {REG_COPY.confirm.back}
        </DashButton>
        {quoteShortfall !== null && (
          <DashButton variant="tintedBlue" data-testid="registration-top-up" disabled={waitingForSync || wiz.running !== null} onClick={() => setRequestedTopUp(quoteShortfall)}>
            {TOPUP_COPY.title}
          </DashButton>
        )}
        <DashButton
          variant="filledBlue"
          data-testid="registration-pay"
          aria-describedby={waitingForSync ? `${id}-sync-wait` : undefined}
          disabled={disabled}
          onClick={pay}
        >
          {wiz.running !== null && <span className="spinner" aria-hidden="true" />}
          {identity !== null ? REG_COPY.confirm.register : REG_COPY.confirm.pay}
        </DashButton>
      </ActionBar>
      {wiz.wedge !== null && quote.data && <WedgeSheet wiz={wiz} quote={quote.data} inputs={inputs} />}
      {identity !== null && shortfall !== null && (
        <IdentityTopUp
          walletId={walletId}
          identity={identity}
          network={network}
          shortfall={shortfall}
          onClose={(applied) => {
            setRequestedTopUp(null);
            wiz.clearError();
            if (applied) {
              setAccepted(false);
              void (pair ? quote.refetch() : credits.refetch());
            }
          }}
        />
      )}
    </section>
  );
}

/** One source to pick: its label, its note or balance, and why it cannot pay. */
function SourceChoice({ id, row, note, selected, wiz }: { id: string; row: PaySourceRow; note: string | null; selected: boolean; wiz: RegistrationWizard }) {
  return (
    <label className="topup-choice pay-with-source" data-testid={`pay-with-${row.source}`} data-disabled={row.reason !== null || undefined}>
      <input
        type="radio"
        name={`${id}-source`}
        checked={selected}
        disabled={row.reason !== null}
        aria-describedby={`${id}-${row.source}-note`}
        onChange={() => wiz.setSource(row.source)}
      />
      <span className="topup-choice-amount">{row.label}</span>
      <span className="topup-choice-buys" id={`${id}-${row.source}-note`}>
        {note !== null && <span data-testid={`pay-with-${row.source}-note`}>{note}</span>}
        {row.balance !== null && (
          <span className="pay-with-balance" data-testid={`pay-with-${row.source}-balance`}>
            <bdi dir="ltr">{row.balance}</bdi>
          </span>
        )}
        {row.reason !== null && (
          <span className="pay-with-reason" data-testid={`pay-with-${row.source}-reason`}>
            {row.reason}
          </span>
        )}
      </span>
    </label>
  );
}

const SOURCE_NOTE: Partial<Record<PaySource, () => string>> = { shielded: () => PRIVACY_COPY.shieldedNote, core: () => PRIVACY_COPY.coreNote };

/** "Make your username private" (C-funding F19; the iOS and Android wallets' step): Shielded first
 * when it can pay, Dash wallet always, Platform behind Advanced when it can pay.
 * While Shielded cannot pay, a tip card replaces the sources, with "Shield your funds
 * first" (Transfer to Shielded) and "Continue without privacy". */
function PrivacyStep({ wiz, walletId, inputs, network, onCore }: { wiz: RegistrationWizard; walletId: string; inputs: StatusInputs; network: NetworkKind; onCore: () => void }) {
  useT();
  const id = useId();
  const b = useBackend();
  const [advanced, setAdvanced] = useState(false);
  const core = useUsernameQuote(walletId, true) ?? null;
  const pools = usePoolBalances(walletId);
  const readiness = useShieldedReadiness(walletId, network !== "mainnet");
  const platform = usePlatformSource(walletId, network !== "mainnet");
  const step = privacyStep({
    core,
    platformDuffs: known(pools.platform) ? pools.platform : null,
    platform,
    shieldedDuffs: known(pools.shielded) ? pools.shielded : null,
    readiness,
    shieldedHold: pools.shieldedHold,
    amount: inputs.amount,
    clock: (secs) => timeText(secs, b.locale),
    discreet: inputs.discreet,
    live: network === "mainnet" ? MAINNET_SOURCES : undefined,
  });
  const waitingForSync = isWaitingForSync(inputs.status);
  const preselect = step.kind === "sources" ? step.preselect : null;
  const offered = step.kind === "sources" ? [...step.rows, ...(advanced && step.platform ? [step.platform] : [])] : advanced && step.platform ? [step.platform] : [];
  const chosen = offered.find((r) => r.source === (wiz.source ?? preselect));
  const shieldFirst = () => {
    if (waitingForSync) return;
    wiz.close();
    navigate("home");
    transferFor(b, walletId).start("coreToShielded");
  };
  const heading = privacyHeading(step);
  return (
    <section className="registration card-l1" data-testid="registration-pay-with" data-kind={step.kind} aria-labelledby={`${id}-title`}>
      <header className="registration-header">
        <h2 className="registration-title" id={`${id}-title`}>
          {heading.title}
        </h2>
      </header>
      {heading.body !== null && (
        <p className="registration-line" data-testid="privacy-body">
          {heading.body}
        </p>
      )}
      <form
        className="registration-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (waitingForSync || chosen?.reason !== null) return;
          if (chosen.source === "core") onCore();
          else {
            wiz.setSource(chosen.source);
            wiz.pickSource();
          }
        }}
      >
        {step.kind === "loading" && <p className="registration-line">{t("transfer.loading")}</p>}
        {step.kind === "tip" && (
          <div className="privacy-tip" role="note" data-testid="privacy-tip" data-kind={step.tip.kind} data-tone={step.tip.kind === "pool" ? "warning" : undefined}>
            <p className="privacy-tip-title">{step.tip.title}</p>
            <p className="privacy-tip-text">{step.tip.text}</p>
          </div>
        )}
        {offered.length > 0 && (
          <fieldset className="topup-choices pay-with-sources" aria-labelledby={`${id}-title`}>
            {offered.map((r) => (
              <SourceChoice key={r.source} id={id} row={r} note={SOURCE_NOTE[r.source]?.() ?? null} selected={chosen === r} wiz={wiz} />
            ))}
          </fieldset>
        )}
        {step.platform !== null && !advanced && (
          <DashButton variant="tintedBlue" size="small" data-testid="privacy-advanced" onClick={() => setAdvanced(true)}>
            {PRIVACY_COPY.advanced}
          </DashButton>
        )}
        <ActionBar className="registration-actions">
          {wiz.sourceDeferred ? (
            <DashButton variant="tintedGray" data-testid="registration-back" onClick={() => wiz.back()}>
              {REG_COPY.confirm.back}
            </DashButton>
          ) : (
            <DashButton variant="tintedGray" data-testid="registration-cancel" onClick={() => wiz.close()}>
              {REG_COPY.name.cancel}
            </DashButton>
          )}
          {step.kind === "tip" ? (
            <>
              <DashButton variant="tintedGray" data-testid="privacy-without" disabled={waitingForSync} onClick={onCore}>
                {PRIVACY_COPY.withoutPrivacy}
              </DashButton>
              {chosen && (
                <DashButton variant="tintedGray" type="submit" data-testid="registration-next" disabled={waitingForSync || chosen.reason !== null}>
                  {REG_COPY.name.next}
                </DashButton>
              )}
              <DashButton variant="filledBlue" data-testid="privacy-shield-first" disabled={waitingForSync || !step.shieldFirst} onClick={shieldFirst}>
                {PRIVACY_COPY.shieldFirst}
              </DashButton>
            </>
          ) : (
            <DashButton variant="filledBlue" type="submit" data-testid="registration-next" disabled={waitingForSync || chosen === undefined || chosen.reason !== null}>
              {REG_COPY.name.next}
            </DashButton>
          )}
        </ActionBar>
      </form>
    </section>
  );
}

/** Steps 1 and 2 (after the source step when it was opened), and the passphrase prompt their grants
 * ask for. */
export function WizardSteps({ wiz, walletId, inputs, network, onCore }: { wiz: RegistrationWizard; walletId: string; inputs: StatusInputs; network: NetworkInfo; onCore: () => void }) {
  useT();
  useModel(wiz);
  return (
    <>
      {wiz.step === "source" && <PrivacyStep wiz={wiz} walletId={walletId} inputs={inputs} network={network.kind} onCore={onCore} />}
      {wiz.step === "name" && <NameStep wiz={wiz} walletId={walletId} inputs={inputs} network={network.kind} />}
      {wiz.step === "instant" && <InstantStep wiz={wiz} walletId={walletId} />}
      {wiz.step === "confirm" && <ConfirmStep wiz={wiz} walletId={walletId} inputs={inputs} network={network} />}
      <GrantSheet grants={wiz.grants} />
    </>
  );
}

const STEP_STATE: Partial<Record<ScreenModel["kind"], "failed" | "waiting">> = { retry: "failed", failed: "failed", stopped: "failed", paused: "waiting", unlock: "waiting", repair: "waiting", held: "waiting" };

/** The three steps of a registration as a phone's stepper: those passed ticked, the one under way
 * running (or waiting on the user, or stopped), the rest to come. */
function RegistrationStepper({ step, claim, kind }: { step: CardStep; claim: boolean; kind: ScreenModel["kind"] }) {
  const tr = useT();
  const names = [claim ? tr("dashpay.step.checkingInvitation") : tr("dashpay.step.payment"), tr("dashpay.step.identity"), tr("dashpay.step.username")];
  return (
    <ol className="registration-stepper" data-testid="registration-stepper" aria-label={tr("dashpay.step.progress")}>
      {names.map((name, i) => {
        const n = i + 1;
        const state = n < step.n ? "done" : n > step.n ? "todo" : (STEP_STATE[kind] ?? "current");
        return (
          <li key={name} data-state={state} aria-current={n === step.n ? "step" : undefined}>
            {name}
          </li>
        );
      })}
    </ol>
  );
}

/** A registration's progress or result (R1–R11), or a name's from credits (D6). `data-kind` is
 * the screen, `data-phase` and `data-waiting` the row's. */
export function RegistrationScreen({
  wiz,
  model,
  phase,
  waiting,
  claim = false,
  fromPlatform = false,
  onAction,
  inputs,
  share = null,
}: {
  wiz: RegistrationWizard;
  model: ScreenModel;
  phase?: string;
  waiting?: string | null;
  /** The row is an invitation's claim (DP5-03): its refusals in the claim's words. */
  claim?: boolean;
  /** The row is paid from the Platform balance: its refusals in that balance's words. */
  fromPlatform?: boolean;
  onAction: (kind: ScreenActionKind) => void;
  inputs: StatusInputs;
  /** Whose username the welcome's Share my username shows, once known. */
  share?: { walletId: string; identity: string; username: string | null } | null;
}) {
  const tr = useT();
  useModel(wiz);
  const id = useId();
  const [votingInfo, setVotingInfo] = useState(false);
  const [sharing, setSharing] = useState(false);
  // As on My Profile, sharing follows the engine's link for the name shown. An open sheet closes
  // once that link is refused or the name is gone, and waits for another click.
  const link = useMyUserLink(share?.walletId ?? "", share?.identity ?? "", share !== null);
  const linkKind = share ? myQr(link, share.username).kind : null;
  const sheetOpen = linkKind === "link" || linkKind === "loading";
  useEffect(() => {
    if (!sheetOpen) setSharing(false);
  }, [sheetOpen]);
  const { step } = model;
  const welcome = model.kind === "done";
  const section = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [announced, setAnnounced] = useState("");
  const shown = useRef<boolean | null>(null);
  const latest = useRef(model);
  latest.current = model;
  // The progress screen's controls go when it turns into the welcome, and focus with them; start
  // keyboard users at the title then, and on any screen that appears with focus lost. Focus still
  // somewhere else stays, and the welcome is announced instead, as it is when the title already
  // has focus and so does not take it anew.
  useFocusFallback(wiz, () => title.current, welcome);
  useEffect(() => {
    const from = shown.current;
    shown.current = welcome;
    if (!welcome) return setAnnounced("");
    // `kept`: the title may hold focus from before, with no new focus event to read it.
    // `late`: from a frame, where the text is committed at once, before a sheet can cover it again.
    const announce = (kept: boolean, late = false) => {
      const active = document.activeElement;
      if (active !== title.current && (lost() || section.current?.contains(active))) title.current?.focus();
      else if (active !== title.current || kept) {
        const say = () => setAnnounced(REG_COPY.announced(latest.current.title, latest.current.lines));
        if (late) flushSync(say);
        else say();
      }
    };
    // Behind a sheet the screen is inert, so neither reaches a reader: once it is not, a frame
    // later (after the sheet gave focus back).
    const covered = () => section.current?.closest("[inert]") != null;
    if (!covered()) return announce(from === false);
    let frame = 0;
    const watch = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (covered()) return;
        watch.disconnect();
        announce(false, true);
      });
    });
    watch.observe(document.body, { attributes: true, attributeFilter: ["inert"], subtree: true });
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
    };
    // Only the switch to the welcome moves focus or speaks, not a later change of its text.
  }, [welcome]);
  return (
    <section
      ref={section}
      className={welcome ? "registration registration-welcome card-l1" : "registration card-l1"}
      data-testid="registration-screen"
      data-kind={model.kind}
      data-phase={phase}
      data-waiting={waiting ?? undefined}
      aria-labelledby={welcome ? undefined : `${id}-title`}
    >
      <p role="status" className="sr-only" data-testid="registration-announced">
        {announced}
      </p>
      {/* Changes as the run moves on, announced politely, as the Home card (DP1-08 D25). The
          welcome is announced by its focused title instead, so it is not read twice. */}
      <div role={welcome ? undefined : "status"} className="registration-live">
        <h2
          className="registration-title verbatim"
          id={`${id}-title`}
          ref={title}
          tabIndex={-1}
          aria-describedby={welcome ? `${id}-lines` : undefined}
        >
          {model.title}
          {model.busy && <span className="spinner registration-spinner" aria-hidden="true" />}
        </h2>
        {step && (
          <div className="dashpay-card-step" data-testid="registration-progress-step">
            <span>{tr("dashpay.step.shown", { step: `${step.n}/3`, text: step.text })}</span>
            <progress className="dashpay-card-progress" max={3} value={step.n} aria-label={tr("dashpay.step.progress")} />
          </div>
        )}
        <div data-testid="registration-lines" id={`${id}-lines`}>
          {model.lines.map((line) => (
            <p key={line} className="registration-line verbatim">
              {line}
            </p>
          ))}
        </div>
      </div>
      {step && (
        <CompactOnly>
          <RegistrationStepper step={step} claim={claim} kind={model.kind} />
        </CompactOnly>
      )}
      {wiz.finished && (
        <p className="registration-line verbatim" role="status" data-testid="registration-finished">
          {REG_COPY.finished(wiz.finished)}
        </p>
      )}
      <ErrorLine wiz={wiz} inputs={inputs} claim={claim} fromPlatform={fromPlatform} />
      {welcome && (
        <WelcomeSteps
          disabled={wiz.running !== null}
          canEdit={inputs.main !== undefined}
          canShare={linkKind === "link"}
          onStep={(kind) => (kind === "share" ? setSharing(true) : onAction(kind))}
        />
      )}
      <ActionBar className="registration-actions">
        {model.actions.map((a, i) => (
          <DashButton
            key={a.kind}
            variant={i === 0 && !welcome ? "filledBlue" : "tintedBlue"}
            data-testid={`registration-${a.kind}`}
            disabled={wiz.running !== null}
            onClick={() => (a.kind === "votingInfo" ? setVotingInfo(true) : onAction(a.kind))}
          >
            {wiz.running !== null && i === 0 && <span className="spinner" aria-hidden="true" />}
            {a.label}
          </DashButton>
        ))}
      </ActionBar>
      <GrantSheet grants={wiz.grants} />
      {votingInfo && <VotingInfoSheet onClose={() => setVotingInfo(false)} />}
      {sharing && share && sheetOpen && (
        <ShareSheet
          walletId={share.walletId}
          identity={share.identity}
          who={share.username ? { name: null, username: share.username } : null}
          testId="welcome-share-sheet"
          returnFocus={() => {
            const button = document.getElementById("welcome-share");
            return button instanceof HTMLButtonElement && !button.disabled ? button : title.current;
          }}
          onClose={() => setSharing(false)}
        />
      )}
    </section>
  );
}
