// "Return to Core": an explicit, fee-confirmed self-payment that returns CoinJoin-account coins
// held after a mixing session (legacy or hand-off) to fresh Core receive addresses of this wallet.

import { useId } from "react";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import { DashButton } from "../../components/basics";
import { ReviewSummary } from "../../components/ReviewSummary";
import { TransferOutcome } from "../../components/TransferOutcome";
import { useBalance } from "../../api/queries";
import { Sheet } from "../../components/sheet";
import {
  canRetry,
  MOVE_COPY,
  planFee,
  planReceives,
  RETURN_COPY,
  returnRefusalText,
  returnResultText,
  type ReturnToCoreFlow,
} from "../../coinjoin/move";
import { useCoinJoinAmount, useMaskedAmount } from "../../coinjoin/queries";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { GrantSheet } from "../tools/common";

export function ReturnToCoreSheet({ flow, network, onAnother }: { flow: ReturnToCoreFlow; network: NetworkInfo; onAnother?: () => void }) {
  const t = useT();
  const balance = useBalance(flow.walletId);
  useModel(flow);
  const plain = useCoinJoinAmount(network);
  const masked = useMaskedAmount(network);
  const amount = (duffs: number) => masked ?? plain(duffs);
  const outcomeId = useId();
  if (!flow.open) return <GrantSheet grants={flow.grants} />;
  const { step, plan, result } = flow;
  const outcome = step === "done" && result ? returnResultText(result, amount) : null;
  const close = (
    <DashButton variant="filledBlue" size="large" data-testid="return-to-core-close" data-result-action={outcome?.kind === "unknown" && flow.resent === "resolved" ? "" : undefined} aria-describedby={outcome ? `${outcomeId}-title ${outcomeId}-text` : undefined} onClick={() => flow.close()}>
      {MOVE_COPY.close}
    </DashButton>
  );
  return (
    <>
      <Sheet title={RETURN_COPY.title} width="small" testId="return-to-core-sheet" onClose={() => flow.close()}>
        <div className="coinjoin-move-body" data-testid="return-to-core-body" data-step={step} data-outcome={outcome?.kind}>
          {step === "plan" && (
            <p className="sheet-text" role="status">
              {RETURN_COPY.planning}
              <span className="spinner" aria-hidden="true" />
            </p>
          )}
          {step === "confirm" && plan && (
            <>
              {flow.replanned && (
                <p className="form-problem" role="alert" data-testid="return-to-core-replanned">
                  {RETURN_COPY.planChanged}
                </p>
              )}
              <p className="sheet-text">{RETURN_COPY.confirm.message}</p>
              <ReviewSummary
                testId="return-to-core-plan"
                receive={t.rich("transfer.review.receive.core", { amount: <bdi dir="ltr" data-testid="return-to-core-receive">{amount(planReceives(plan))}</bdi> })}
                source="mixed"
                total={amount(plan.total)}
                totalId="return-to-core-amount"
                destination={RETURN_COPY.confirm.destinationCore}
                destinationId="return-to-core-destination"
                feeTotal={amount(planFee(plan))}
                fees={[{ label: MOVE_COPY.confirm.fee, value: amount(planFee(plan)), fromAmount: true, testId: "return-to-core-fee" }]}
              />
              {plan.fullyMixed > 0 && (
                <p className="sheet-text" data-testid="return-to-core-combined">
                  {MOVE_COPY.confirm.combined}
                </p>
              )}
              <p className="sheet-text" data-testid="return-to-core-transactions">
                {MOVE_COPY.confirm.transactions(plan.chunks.length)}
              </p>
              {plan.unconfirmed > 0 && (
                <p className="sheet-text" data-testid="return-to-core-waiting">
                  {MOVE_COPY.confirm.waiting(plan.unconfirmed)}
                </p>
              )}
              <div className="sheet-actions">
                <DashButton variant="tintedGray" size="large" data-testid="return-to-core-cancel" disabled={flow.running} onClick={() => flow.close()}>
                  {MOVE_COPY.confirm.cancel}
                </DashButton>
                <DashButton variant="filledBlue" size="large" data-testid="return-to-core-confirm" disabled={flow.running} onClick={() => void flow.returnNow()}>
                  {RETURN_COPY.confirm.action}
                </DashButton>
              </div>
            </>
          )}
          {step === "mixing" && (
            <>
              <p className="sheet-text" role="alert" data-testid="return-to-core-mixing">
                {RETURN_COPY.mixing.text}
              </p>
              <div className="sheet-actions">
                <DashButton variant="tintedGray" size="large" data-testid="return-to-core-cancel" disabled={flow.running} onClick={() => flow.close()}>
                  {MOVE_COPY.confirm.cancel}
                </DashButton>
                <DashButton variant="filledBlue" size="large" data-testid="return-to-core-stop" disabled={flow.running} onClick={() => void flow.stopMixing()}>
                  {MOVE_COPY.mixing.stop}
                </DashButton>
              </div>
            </>
          )}
          {(step === "running" || outcome?.kind === "done") && (
            <TransferOutcome kind={network.kind} prefix="return-to-core" detailsOpen={step === "running"} success={outcome?.kind === "done"}
              title={result && outcome?.kind === "done"
                ? t.rich("transfer.outcome.toWallet", { amount: <bdi dir="ltr">{amount(result.received)}</bdi> })
                : RETURN_COPY.running.title}
              text={outcome?.text ?? MOVE_COPY.running.text}
              balance={outcome?.kind === "done" && balance.data && !balance.isFetching && !balance.data.catchingUp ? amount(balance.data.total) : undefined}
              identifiers={result?.txids.map((value) => ({ value, transaction: true }))}
              doneId="return-to-core-close" onDone={outcome?.kind === "done" ? () => flow.close() : undefined} onAnother={onAnother && (() => { flow.close(); onAnother(); })}
            />
          )}
          {outcome && outcome.kind !== "done" && (
            <div role="status" className="coinjoin-move-outcome">
              <p className="topup-title" id={`${outcomeId}-title`} data-testid="return-to-core-outcome-title">
                {outcome.title}
              </p>
              <p className="sheet-text" id={`${outcomeId}-text`} data-testid="return-to-core-outcome-text">
                {outcome.text}
              </p>
              {outcome.kind === "unknown" && flow.resent && (
                <p className="sheet-text" data-testid="return-to-core-resent" data-state={flow.resent}>
                  {MOVE_COPY.resent[flow.resent]}
                </p>
              )}
              <div className="sheet-actions">
                {outcome.kind === "unknown" && flow.resent !== "resolved" && (
                  <DashButton variant="tintedGray" size="large" data-testid="return-to-core-resend" disabled={flow.running} onClick={() => void flow.resend()}>
                    {MOVE_COPY.again}
                  </DashButton>
                )}
                {outcome.kind === "partial" && (
                  <DashButton variant="tintedGray" size="large" data-testid="return-to-core-again" onClick={() => flow.again()}>
                    {MOVE_COPY.again}
                  </DashButton>
                )}
                {close}
              </div>
            </div>
          )}
          {step === "refused" && (
            <>
              <p className="form-problem" role="alert" data-testid="return-to-core-refusal">
                {returnRefusalText(flow)}
              </p>
              <div className="sheet-actions">
                {canRetry(flow.error) && (
                  <DashButton variant="tintedGray" size="large" data-testid="return-to-core-again" onClick={() => flow.again()}>
                    {MOVE_COPY.again}
                  </DashButton>
                )}
                {close}
              </div>
            </>
          )}
        </div>
      </Sheet>
      <GrantSheet grants={flow.grants} />
    </>
  );
}
