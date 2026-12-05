// Platform → Shielded's steps after the form (platform/shield.ts): the review of the quoted amount, the
// move while Dash Platform confirms it, and its outcome. One step, from the Platform balance.

import { useId } from "react";
import type { NetworkInfo } from "../api/generated/NetworkInfo";
import { creditsToDuffs } from "../api/pending";
import { usePlatformActivity } from "../api/queries";
import { useUi } from "../app/ui";
import { DashButton } from "../components/basics";
import { useDisplay } from "../format/display";
import { useModel } from "../onboarding/model";
import { moveCanRetry } from "../platform/move";
import { PLATFORM_SHIELD_COPY as C, platformShieldErrorText, type PlatformShieldFlow } from "../platform/shield";
import { reviewFigures } from "../transfer/review";

function Row({ label, value, testId, total }: { label: string; value: string; testId: string; total?: boolean }) {
  return (
    <div className={total ? "detail-row topup-total" : "detail-row"}>
      <dt className="detail-label">{label}</dt>
      <dd className="detail-value detail-amount" data-testid={testId}>
        <bdi dir="ltr">{value}</bdi>
      </dd>
    </div>
  );
}

export function PlatformShieldBody({ flow, walletId, network }: { flow: PlatformShieldFlow; walletId: string; network: NetworkInfo }) {
  useModel(flow);
  const shown = useDisplay(network);
  const discreet = useUi((s) => s.discreet);
  const activity = usePlatformActivity(walletId);
  const amount = (duffs: number) => (discreet ? shown.masked() : `${shown.full(duffs)} ${shown.name}`);
  const credits = (c: string | bigint) => amount(creditsToDuffs(String(c)));
  const outcomeId = useId();
  const { step, quote: q } = flow;
  const row = activity.data?.find((a) => a.id === flow.outcome?.id);
  const pending = flow.outcome?.state === "pending" && row?.state !== "done";
  const figures = q ? reviewFigures({ route: "platformToShielded", quote: q }) : null;
  return (
    <div data-testid="platform-shield-body" data-step={step}>
      {step === "confirm" && (
        <div className="topup-outcome">
          {flow.quoteError ? (
            <p className="form-problem" role="alert" data-testid="platform-shield-quote-error">
              {platformShieldErrorText(flow.quoteError, credits, activity.data)}
            </p>
          ) : !figures ? (
            <p className="sheet-text" role="status">
              {C.quoting}
            </p>
          ) : (
            <>
              <dl className="detail-list topup-quote" data-testid="platform-shield-quote">
                <Row label={C.rows.taken} value={credits(figures.taken)} testId="platform-shield-quote-taken" />
                <Row label={C.rows.fee} value={credits(figures.fees)} testId="platform-shield-quote-fee" />
                <Row label={C.rows.receive} value={credits(figures.received)} testId="platform-shield-quote-receive" total />
                <div className="detail-row">
                  <dt className="detail-label">{C.rows.to}</dt>
                  <dd className="detail-value" data-testid="platform-shield-quote-to">
                    {C.rows.toValue}
                  </dd>
                </div>
              </dl>
              <p className="field-hint" data-testid="platform-shield-fee-note">
                {C.feeNote}
              </p>
            </>
          )}
          <div className="sheet-actions">
            <DashButton variant="tintedGray" size="large" data-testid="platform-shield-back" disabled={flow.running} onClick={() => flow.back()}>
              {C.back}
            </DashButton>
            <DashButton variant="filledBlue" size="large" data-testid="platform-shield-go" disabled={!q || flow.running} why={flow.running ? C.running.title : !q && !flow.quoteError ? C.quoting : null} onClick={() => void flow.confirm()}>
              {C.go}
            </DashButton>
          </div>
        </div>
      )}
      {step === "running" && (
        <div className="topup-running" role="status">
          <p className="topup-title">
            {C.running.title}
            <span className="spinner" aria-hidden="true" />
          </p>
          <p className="sheet-text">{C.running.text}</p>
        </div>
      )}
      {step === "done" && flow.outcome && (
        <div className="topup-outcome">
          <div role="status">
            <p className="topup-title" id={`${outcomeId}-title`} data-testid="platform-shield-outcome-title">
              {pending ? C.pending.title : C.done.title}
            </p>
            <p className="sheet-text" id={`${outcomeId}-text`} data-testid="platform-shield-outcome-text">
              {pending ? C.pending.text : C.done.text(credits(flow.outcome.credits))}
            </p>
          </div>
          <div className="sheet-actions">
            <DashButton variant="filledBlue" size="large" data-testid="platform-shield-done" data-result-action="" aria-describedby={`${outcomeId}-title ${outcomeId}-text`} onClick={() => flow.close()}>
              {C.close}
            </DashButton>
          </div>
        </div>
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
