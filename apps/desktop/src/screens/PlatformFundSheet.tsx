// "Add from Dash wallet" (platform/fund.ts): the quote's confirmation, progress and outcome, which
// Transfer shows after its form (TransferSheet.tsx). Home's Unfinished transfers card
// (UnfinishedTransfersCard.tsx) lists the locks that were not applied yet.

import { useId, useRef } from "react";
import type { NetworkInfo, PendingPlatformFund, PlatformFundQuote } from "../api/generated/types";
import { CREDITS_PER_DUFF, creditsToDuffs, fundAmount } from "../api/pending";
import { usePendingPlatformFunds, usePlatformActivity, usePlatformAddresses, usePlatformFundQuote } from "../api/queries";
import { useUi } from "../app/ui";
import { DashButton } from "../components/basics";
import { MoveSteps } from "../components/MoveSteps";
import { TransferOutcome } from "../components/TransferOutcome";
import { reviewDuffs, ReviewSummary } from "../components/ReviewSummary";
import { useDisplay } from "../format/display";
import { feeWarning, feeWarningText } from "../format/feeWarning";
import { useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { preparingText } from "../transfer/preparing";
import { endedBeforeApply, finishAfter, fundCanChange, fundErrorText, FUND_COPY as C, type PlatformFundFlow } from "../platform/fund";
import { coreMaxNotes } from "../transfer/model";
import { platformHoldText } from "../api/platformHold";

/** Formats for the sheet: Dash in the display unit with its full decimals, masked in discreet mode. */
function useFormats(network: NetworkInfo) {
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const duffs = (d: number) => (discreet ? shown.masked() : `${shown.full(d)} ${shown.name}`);
  return { shown, duffs, credits: (c: string) => duffs(creditsToDuffs(c)) };
}

type Formats = ReturnType<typeof useFormats>;

/** A fund's two fees in credits: the lock's network fee and Platform's. */
const fees = (q: PlatformFundQuote) => [BigInt(q.feeDuffs) * CREDITS_PER_DUFF, BigInt(q.feeCredits)];

function ConfirmStep({ flow, walletId, fmt }: { flow: PlatformFundFlow; walletId: string; fmt: Formats }) {
  const tr = useT();
  const request = flow.request?.kind === "add" ? flow.request : null;
  const quote = usePlatformFundQuote(walletId, request ? fundAmount(request) : null);
  const q = quote.data;
  const { duffs, credits } = fmt;
  // The fees (the lock's and Platform's) against what is added.
  const warning = q ? feeWarning(BigInt(q.feeDuffs) * CREDITS_PER_DUFF + BigInt(q.feeCredits), BigInt(q.duffs) * CREDITS_PER_DUFF) : null;
  return (
    <>
      {quote.isError ? (
        <p className="form-problem" role="alert" data-testid="platform-fund-quote-error">
          {platformHoldText(quote.error, false) ?? fundErrorText(quote.error, credits, duffs, { request })}
        </p>
      ) : !q ? (
        <p className="sheet-text" role="status">
          {C.confirm.quoting}
        </p>
      ) : (
        <ReviewSummary
          testId="platform-fund-confirm"
          source="core"
          destination={C.confirm.rows.toValue}
          destinationId="platform-fund-confirm-to-label"
          address={q.to}
          addressId="platform-fund-confirm-to"
          received={BigInt(q.credits)}
          receivedId="platform-fund-confirm-receive"
          receivedBound="atLeast"
          taken={BigInt(q.totalDuffs) * CREDITS_PER_DUFF}
          takenId="platform-fund-confirm-total"
          duffs={duffs}
          fees={[
            { label: tr("transfer.review.networkFee"), credits: fees(q)[0], testId: "platform-fund-confirm-fee" },
            { label: tr("transfer.review.platformFeeAtMost"), credits: fees(q)[1], testId: "platform-fund-confirm-platform-fee" },
          ]}
          amount={{ credits: BigInt(q.duffs) * CREDITS_PER_DUFF, testId: "platform-fund-confirm-amount" }}
          fromAmount={q.max ? "networkPlatform" : "platform"}
        />
      )}
      {q && request?.all && (
        <div className="core-max-confirm" data-testid="core-max-confirm">
          <p className="sheet-text">{tr("transfer.fund.confirm.maxAll", { total: duffs(q.totalDuffs), fee: duffs(q.feeDuffs), platformFee: duffs(Number(reviewDuffs(BigInt(q.totalDuffs) * CREDITS_PER_DUFF, fees(q), BigInt(q.credits)).fees[1])), receive: credits(q.credits) })}</p>
          {coreMaxNotes(q.max, duffs).map((note) => (
            <p key={note} className="field-hint" data-testid="core-max-note">
              {note}
            </p>
          ))}
        </div>
      )}
      {warning && (
        <p className="fee-warning" role="alert" data-testid="platform-fund-fee-warning">
          {feeWarningText(warning)}
        </p>
      )}
      <div className="sheet-actions">
        <DashButton variant="tintedGray" size="large" data-testid="platform-fund-back" disabled={flow.running} onClick={() => flow.back()}>
          {C.confirm.back}
        </DashButton>
        <DashButton
          variant="filledBlue"
          size="large"
          data-testid="platform-fund-go"
          why={quote.isError ? C.confirm.quoteFailed : flow.running ? C.running.title : C.confirm.quoting}
          disabled={!q || quote.isError || quote.isFetching || flow.running}
          onClick={() => q && void flow.run(q.grant, q.max?.coinSet)}
        >
          {C.confirm.go}
        </DashButton>
      </div>
    </>
  );
}

function Outcome({ flow, fmt, pending, network, onAnother }: { flow: PlatformFundFlow; fmt: Formats; pending: readonly PendingPlatformFund[] | null | undefined; network: NetworkInfo; onAnother?: () => void }) {
  const tr = useT();
  const outcomeId = useId();
  const balance = usePlatformAddresses(flow.walletId);
  const activity = usePlatformActivity(flow.walletId);
  // The balance shows once read after the apply came back, never a read from before it.
  const appliedAt = useRef<number | null>(null);
  const steps = flow.moveSteps;
  const stage = steps.find((step) => step.state === "current")?.stage;
  const progress = <MoveSteps steps={steps} testId="platform-fund-progress" />;
  if (flow.step === "running") {
    return <TransferOutcome
      kind={network.kind} prefix="platform-fund" title={C.running.title}
      detailsOpen
      currentStep={stage && tr(`transfer.shielded.progress.stage.${stage}`)}
      text={flow.preparing.shown && !steps.length ? preparingText() : C.running.text}
      details={progress}
    />;
  }
  const o = flow.outcome;
  if (!o) return null;
  const s = o.state;
  if (s.kind === "proofWaiting") return null;
  if (s.kind === "applied") {
    appliedAt.current ??= Date.now();
    const applied = activity.data?.find((row) => row.id === `fund-${o.txid}` && row.state === "done" && !row.estimated);
    const fresh = !balance.isFetching && balance.dataUpdatedAt >= appliedAt.current ? balance.data : null;
    return <TransferOutcome
      success kind={network.kind} prefix="platform-fund"
      title={applied ? tr.rich("transfer.outcome.addedPlatform", { amount: <bdi dir="ltr">{fmt.credits(applied.credits)}</bdi> }) : C.done.applied.title}
      text={applied ? undefined : C.done.applied.text(fmt.credits(s.credits))}
      balance={fresh ? fmt.credits(fresh.credits) : undefined}
      details={progress} identifiers={[{ value: o.txid, transaction: true }]}
      onDone={() => flow.close()} onAnother={onAnother}
    />;
  }
  const r = flow.request;
  // A Max's lock is what the drain credited, known from its pending row; an amount's is the amount.
  const duffs = r?.kind === "add" && !r.all ? r.duffs : pending?.find((p) => p.txid === o.txid)?.duffs;
  const ended = s.kind === "notApplied" ? endedBeforeApply(s.error, duffs === undefined ? null : fmt.duffs(duffs)) : null;
  const { title, text } = s.kind === "consumptionUnknown"
    ? C.done.checking
    : { title: C.done.notApplied.title, text: ended ?? C.done.notApplied.text(s.error) };
  const failed = steps.some((stage) => stage.state === "failed");
  return (
    <div>
      <div role="status">
        <p className="topup-title" id={`${outcomeId}-title`} data-testid="platform-fund-outcome-title">{title}</p>
        {!failed && <p className="sheet-text" id={`${outcomeId}-text`} data-testid="platform-fund-outcome-text">{text}</p>}
      </div>
      <MoveSteps steps={steps} testId="platform-fund-progress" refusal={failed ? { text, testId: "platform-fund-outcome-text", id: `${outcomeId}-text` } : undefined} />
      <div className="sheet-actions">
        {ended && (
          <DashButton variant="filledBlue" size="large" data-testid="platform-fund-outcome-finish" onClick={() => void flow.resume(o.txid)}>
            {C.approvalEnded.finish}
          </DashButton>
        )}
        <DashButton variant={ended ? "tintedGray" : "filledBlue"} size="large" data-testid="platform-fund-done" data-result-action={!ended ? "" : undefined} aria-describedby={`${outcomeId}-title ${outcomeId}-text`} onClick={() => flow.close()}>
          {C.close}
        </DashButton>
      </div>
    </div>
  );
}

/** The steps of an add after its form (Transfer's, TransferSheet.tsx): the quote's confirmation,
 * progress and outcome, and Finish for a lock its approval left unapplied. */
export function FundBody({ flow, walletId, network, onAnother }: { flow: PlatformFundFlow; walletId: string; network: NetworkInfo; onAnother?: () => void }) {
  useModel(flow);
  const fmt = useFormats(network);
  const pending = usePendingPlatformFunds(walletId).data;
  const { step } = flow;
  const ctx = { request: flow.request, pending };
  const retry = step === "refused" ? finishAfter(flow.error, ctx) : null;
  const steps = flow.moveSteps;
  const failed = steps.some((stage) => stage.state === "failed");
  const refusal = step === "refused" ? fundErrorText(flow.error, fmt.credits, fmt.duffs, ctx) : "";
  return (
    <div className="move-body" data-testid="platform-fund-body" data-step={step}>
      {step === "confirm" && <ConfirmStep flow={flow} walletId={walletId} fmt={fmt} />}
      {(step === "running" || step === "done") && <Outcome flow={flow} fmt={fmt} pending={pending} network={network} onAnother={onAnother} />}
      {step === "refused" && (
        <>
          <MoveSteps steps={steps} testId="platform-fund-progress" refusal={{ text: refusal, testId: "platform-fund-refusal" }} />
          {!failed && <p className="form-problem" role="alert" data-testid="platform-fund-refusal">{refusal}</p>}
          <div className="sheet-actions">
            {retry && (
              <DashButton variant="filledBlue" size="large" data-testid="platform-fund-refused-finish" onClick={() => void flow.resume(retry.txid)}>
                {retry.action === "finish" ? C.approvalEnded.finish : C.approvalEnded.checkAgain}
              </DashButton>
            )}
            {fundCanChange(flow.error) && flow.request?.kind !== "resume" && (
              <DashButton variant="tintedGray" size="large" data-testid="platform-fund-refused-back" onClick={() => flow.back()}>
                {C.back}
              </DashButton>
            )}
            <DashButton variant={retry ? "tintedGray" : "filledBlue"} size="large" data-testid="platform-fund-close" onClick={() => flow.close()}>
              {C.close}
            </DashButton>
          </div>
        </>
      )}
    </div>
  );
}
