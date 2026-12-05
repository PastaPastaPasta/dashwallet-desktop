import type { ReactNode } from "react";
import { CREDITS_PER_DUFF } from "../api/pending";
import { useT } from "../i18n";
import { CopyValue, DetailRow } from "./detail";
import "./transfer-summary.css";

export function SummaryDisclosure({ summary, children, testId, open }: { summary: ReactNode; children: ReactNode; testId?: string; open?: boolean }) {
  return (
    <details open={open || undefined} className="disclosure card-l1 transfer-summary-disclosure" data-testid={testId}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** The Core fee a Platform withdrawal's payout pays out of `credits`: what is left of them after `expectedDuffs` arrive. */
export const payoutFeeCredits = (credits: string, expectedDuffs: number): string => String(BigInt(credits) - BigInt(expectedDuffs) * CREDITS_PER_DUFF);

type Fee = { label: string; value: string; fromAmount?: boolean; testId?: string };

export function ReviewSummary({
  receive, source, total, fees, feeTotal, feeBound = "exact", destination, address, testId,
  totalId, destinationId, addressId, children, note, rows,
}: {
  receive: ReactNode;
  source: "core" | "platform" | "shielded" | "mixed";
  total: string;
  fees: readonly Fee[];
  feeTotal: string;
  /** The fees are an estimate (`about`) or an upper bound (`atMost`). */
  feeBound?: "exact" | "about" | "atMost";
  destination: string;
  address?: string;
  testId: string;
  totalId?: string;
  destinationId?: string;
  addressId?: string;
  children?: ReactNode;
  /** A line under the fee rows, inside Fees. */
  note?: ReactNode;
  /** Rows that stay in view under the destination (a memo). */
  rows?: ReactNode;
}) {
  const t = useT();
  return (
    <section className="review-summary" data-testid={testId}>
      <div className="review-summary-hero">
        <p className="review-summary-receive">{receive}</p>
        <p className="review-summary-source">
          {t.rich(`transfer.review.leaves.${source}`, { amount: <bdi dir="ltr" data-testid={totalId}>{total}</bdi> })}
        </p>
      </div>
      <SummaryDisclosure
        testId={`${testId}-fees`}
        summary={<>{t(feeBound === "about" ? "components.review.feesAbout" : feeBound === "atMost" ? "components.review.feesAtMost" : "components.review.fees")} <bdi dir="ltr">{feeTotal}</bdi></>}
      >
        <dl className="detail-list">
          {fees.map((fee) => (
            <DetailRow key={fee.label} label={fee.fromAmount ? t("transfer.review.takenFromAmount", { fee: fee.label }) : fee.label}>
              <bdi dir="ltr" data-testid={fee.testId}>{fee.value}</bdi>
            </DetailRow>
          ))}
          {children}
        </dl>
        {note}
      </SummaryDisclosure>
      <div className="review-summary-destination">
        <span className="detail-label">{t("components.review.destination")}</span>
        <div className="review-summary-destination-value">
          <strong data-testid={destinationId}>{destination}</strong>
          {address && <span className="verbatim" data-testid={addressId}><CopyValue value={address} action={t("components.review.copyAddress")} truncate mono /></span>}
        </div>
      </div>
      {rows && <dl className="detail-list">{rows}</dl>}
    </section>
  );
}
