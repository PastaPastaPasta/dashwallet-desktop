// Platform → Shielded's steps after the form (platform/shield.ts): the review of the quoted amount, the
// move while Dash Platform confirms it, and its outcome. One step, from the Platform balance.

import type { NetworkInfo } from "../api/generated/NetworkInfo";
import { creditsToDuffs } from "../api/pending";
import { usePlatformActivity } from "../api/queries";
import { useUi } from "../app/ui";
import { DashButton } from "../components/basics";
import { ReviewSummary } from "../components/ReviewSummary";
import { TransferOutcome } from "../components/TransferOutcome";
import { useDisplay } from "../format/display";
import { useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { moveCanRetry } from "../platform/move";
import { PLATFORM_SHIELD_COPY as C, platformShieldErrorText, type PlatformShieldFlow } from "../platform/shield";
import { reviewFigures } from "../transfer/review";

export function PlatformShieldBody({ flow, walletId, network, onAnother }: { flow: PlatformShieldFlow; walletId: string; network: NetworkInfo; onAnother?: () => void }) {
  useModel(flow);
  const tr = useT();
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const activity = usePlatformActivity(walletId);
  const amount = (duffs: number) => (discreet ? shown.masked() : `${shown.full(duffs)} ${shown.name}`);
  const credits = (c: string | bigint) => amount(creditsToDuffs(String(c)));
  const { step, quote: q } = flow;
  const row = activity.data?.find((a) => a.id === flow.outcome?.id);
  const pending = flow.outcome?.state === "pending" && row?.state !== "done";
  const figures = q ? reviewFigures({ route: "platformToShielded", quote: q }) : null;
  return (
    <div data-testid="platform-shield-body" data-step={step}>
      {step === "confirm" && (
        <>
          {flow.quoteError ? (
            <p className="form-problem" role="alert" data-testid="platform-shield-quote-error">
              {platformShieldErrorText(flow.quoteError, credits, activity.data)}
            </p>
          ) : !figures ? (
            <p className="sheet-text" role="status">
              {C.quoting}
            </p>
          ) : (
            <ReviewSummary
              testId="platform-shield-quote"
              receive={tr.rich("transfer.review.receive.shieldedExact", { amount: <bdi dir="ltr" data-testid="platform-shield-quote-receive">{credits(figures.received)}</bdi> })}
              source="platform"
              total={credits(figures.taken)}
              totalId="platform-shield-quote-taken"
              destination={tr("transfer.pools.shielded")}
              destinationId="platform-shield-quote-to"
              feeTotal={credits(figures.fees)}
              feeBound="about"
              fees={[{ label: tr("transfer.review.platformFeeAbout"), value: credits(figures.fees), testId: "platform-shield-quote-fee" }]}
              note={<p className="field-hint" data-testid="platform-shield-fee-note">{C.feeNote}</p>}
            />
          )}
          <div className="sheet-actions">
            <DashButton variant="tintedGray" size="large" data-testid="platform-shield-back" disabled={flow.running} onClick={() => flow.back()}>
              {C.back}
            </DashButton>
            <DashButton variant="filledBlue" size="large" data-testid="platform-shield-go" disabled={!q || flow.running} why={flow.running ? C.running.title : !q && !flow.quoteError ? C.quoting : null} onClick={() => void flow.confirm()}>
              {C.go}
            </DashButton>
          </div>
        </>
      )}
      {(step === "running" || (step === "done" && flow.outcome)) && (
        <TransferOutcome
          kind={network.kind}
          prefix="platform-shield"
          success={step === "done" && !pending}
          title={step === "running" ? C.running.title : pending ? C.pending.title : C.done.title}
          text={step === "running" ? C.running.text : pending ? C.pending.text : C.done.text(credits(flow.outcome!.credits))}
          identifiers={step === "done" && flow.outcome ? [{ value: flow.outcome.id }] : undefined}
          onDone={step === "done" ? () => flow.close() : undefined}
          onAnother={onAnother}
        />
      )}
      {step === "refused" && (
        <div className="topup-outcome">
          <p className="form-problem" role="alert" data-testid="platform-shield-refusal">
            {platformShieldErrorText(flow.error, credits, activity.data)} {C.refused}
          </p>
          <div className="sheet-actions">
            {moveCanRetry(flow.error) && (
              <DashButton variant="tintedGray" size="large" data-testid="platform-shield-refused-back" onClick={() => flow.back()}>
                {C.back}
              </DashButton>
            )}
            <DashButton variant="filledBlue" size="large" data-testid="platform-shield-close" onClick={() => flow.close()}>
              {C.close}
            </DashButton>
          </div>
        </div>
      )}
    </div>
  );
}
