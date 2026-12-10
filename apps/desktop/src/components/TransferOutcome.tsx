import { useId, useState, type ReactNode } from "react";
import type { NetworkKind } from "../api/generated/types";
import { useBackend } from "../api/queries";
import { explorerUrl } from "../format/explorer";
import { useT } from "../i18n";
import { DashButton } from "./basics";
import { CopyValue } from "./detail";
import { FeeLine, SummaryDisclosure, type FeeLineData } from "./ReviewSummary";

export function TransferOutcome({
  title, text, balance, refreshing, success = false, details, identifiers = [],
  kind, prefix, onDone, focusDone = true, doneId, progressTextId, currentStep, detailsOpen = false, fees,
}: {
  title: ReactNode;
  text?: ReactNode;
  balance?: string;
  /** The balance refreshes in the background; a string says what was moved meanwhile. */
  refreshing?: boolean | string;
  success?: boolean;
  details?: ReactNode;
  identifiers?: readonly { value: string; transaction?: boolean }[];
  kind: NetworkKind;
  prefix: string;
  focusDone?: boolean;
  doneId?: string;
  progressTextId?: string;
  currentStep?: string;
  detailsOpen?: boolean;
  /** The fees, on one line under what was moved: the line the confirmation showed, or what was paid. */
  fees?: { line: FeeLineData; duffs: (duffs: number) => string } | null;
  onDone?: () => void;
}) {
  const t = useT();
  const id = useId();
  const backend = useBackend();
  const [explorerFailed, setExplorerFailed] = useState<string | null>(null);

  return (
    <section className="transfer-outcome" data-result-success={success || undefined}>
      <div className="transfer-outcome-hero" role="status">
        <div className="transfer-outcome-mark" data-success={success} aria-hidden="true">
          {success ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="m5 12 4 4 10-9" /></svg> : <span className="spinner" />}
        </div>
        <p className="transfer-outcome-title" id={`${id}-title`} data-testid={success ? `${prefix}-outcome-title` : undefined}>{title}</p>
        <div className="transfer-outcome-secondary" id={`${id}-text`}>
          {currentStep && <p>{currentStep}</p>}
          {text && <p data-testid={success ? `${prefix}-outcome-text` : progressTextId}>{text}</p>}
        </div>
      </div>
      {success && fees && (
        <dl className="detail-list card-l1 review-summary-rows transfer-outcome-fees" data-testid={`${prefix}-outcome-fee-line`}>
          <FeeLine line={fees.line} duffs={fees.duffs} testId={`${prefix}-outcome`} />
        </dl>
      )}
      {detailsOpen ? details : details || balance || refreshing || identifiers.length > 0 ? (
        <SummaryDisclosure testId={`${prefix}-details`} summary={t("transfer.outcome.details")}>
          <div className="transfer-outcome-details">
            <div role="status">
              {balance && <p>{t.rich("transfer.outcome.balance", { balance: <bdi dir="ltr">{balance}</bdi> })}</p>}
              {refreshing && <p data-testid={`${prefix}-refreshing`}>{typeof refreshing === "string" ? refreshing : t("transfer.outcome.refreshing")}</p>}
            </div>
            {details}
            {identifiers.map(({ value, transaction }, i) => {
              const explorerTestId = identifiers.length === 1 ? "transfer-outcome-explorer" : `transfer-outcome-explorer-${i}`;
              return (
              <div className="transfer-outcome-id" key={value}>
                <span className="detail-label">{t(transaction ? "transfer.outcome.txid" : "transfer.outcome.reference")}</span>
                <CopyValue value={value} action={t(transaction ? "transfer.outcome.copyTxid" : "transfer.outcome.copyReference")} truncate mono />
                {transaction && explorerUrl(kind, value) && (
                  <DashButton variant="plainBlue" size="small" data-testid={explorerTestId} onClick={() => {
                    setExplorerFailed(null);
                    void backend.openTxInExplorer(value).catch(() => setExplorerFailed(value));
                  }}>{t("transfer.outcome.explorer")}</DashButton>
                )}
                {explorerFailed === value && <p className="form-problem" role="alert">{t("transfer.outcome.explorerFailed")}</p>}
              </div>
              );
            })}
          </div>
        </SummaryDisclosure>
      ) : null}
      <div className="sheet-actions sheet-actions-fit transfer-outcome-actions" aria-hidden={!onDone || undefined}>
        {onDone && (
          <>
            <DashButton variant="filledBlue" size="medium" data-testid={doneId ?? `${prefix}-done`} data-result-action={focusDone ? "" : undefined} aria-describedby={`${id}-title ${id}-text`} onClick={onDone}>{t("transfer.outcome.done")}</DashButton>
          </>
        )}
      </div>
    </section>
  );
}
