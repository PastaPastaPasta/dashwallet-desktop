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

export type ReviewFee = { label: string; credits: bigint; testId?: string };
export type ReviewSource = "core" | "platform" | "shielded" | "mixed" | "identity";
/** The fees that come out of the amount rather than on top of it. */
export type FromAmount = "network" | "platform" | "pool" | "networkPlatform" | "networkPool";
type Bound = "exact" | "about" | "atLeast";

const duffsOf = (credits: bigint) => credits / CREDITS_PER_DUFF;

/** The review's figures in whole duffs, so the rows add up as shown: what arrives and every fee make what
 * leaves. Each is rounded down; when the fees reconcile exactly in credits, the last fee with part of a
 * duff takes the rounding, so its row is at most a duff per fee above its own. Whole-duff fees need none. */
export function reviewDuffs(taken: bigint, fees: readonly bigint[], received: bigint): { taken: bigint; fees: bigint[]; received: bigint } {
  const d = { taken: duffsOf(taken), fees: fees.map(duffsOf), received: duffsOf(received) };
  const exact = fees.every((f) => f >= 0n) && received >= 0n && fees.reduce((a, f) => a + f, 0n) === taken - received;
  let part = -1;
  fees.forEach((f, i) => {
    if (f % CREDITS_PER_DUFF !== 0n) part = i;
  });
  if (exact && part >= 0) {
    const fee = d.taken - d.received - d.fees.reduce((a, f, i) => (i === part ? a : a + f), 0n);
    if (fee >= 0n) d.fees[part] = fee;
  }
  return d;
}

/** A move's or a send's review, as Pay's Confirm: what arrives first, then From and To, and the rows
 * that make what leaves, each fee on its own line. */
export function ReviewSummary({
  testId, source, destination, destinationId, address, addressId, received, receivedId, receivedBound = "exact",
  recipient = false, amount, fees, fromAmount, taken, takenId, takenBound = "exact", duffs, details, rows, note,
}: {
  testId: string;
  source: ReviewSource;
  /** To's name. Without one (a payout or send to an outside address) To is the address alone, shown in full. */
  destination?: string;
  destinationId?: string;
  address?: string;
  addressId?: string;
  /** What arrives, in credits. */
  received: bigint;
  receivedId?: string;
  receivedBound?: Bound;
  /** A send: someone else receives. */
  recipient?: boolean;
  /** The amount asked for, in credits, where a fee comes out of it (so it differs from both what arrives and the total). */
  amount?: { credits: bigint; testId?: string };
  fees: readonly ReviewFee[];
  fromAmount?: FromAmount;
  /** What leaves `source`, fees included, in credits. */
  taken: bigint;
  takenId?: string;
  takenBound?: "exact" | "about" | "atMost";
  /** Duffs as shown (the display unit, or masked). */
  duffs: (duffs: number) => string;
  /** Rows under To (a memo). */
  details?: ReactNode;
  /** Rows under the total (what it is made of). */
  rows?: ReactNode;
  /** A line under the rows. */
  note?: ReactNode;
}) {
  const t = useT();
  const d = reviewDuffs(taken, fees.map((f) => f.credits), received);
  const shown = (v: bigint) => duffs(Number(v));
  const who = recipient ? "recipient" : "you";
  return (
    <section className="review-summary" data-testid={testId}>
      <div className="review-summary-hero">
        <p className="review-summary-caption">{t(`transfer.review.hero.${who}.${receivedBound}`)}</p>
        <p className="review-summary-amount">
          <bdi dir="ltr" data-testid={receivedId}>{shown(d.received)}</bdi>
        </p>
      </div>
      <dl className="detail-list card-l1 review-summary-rows" data-testid={`${testId}-rows`}>
        <DetailRow label={t("transfer.review.rows.from")}>{source === "mixed" || source === "identity" ? t(`transfer.review.sources.${source}`) : t(`transfer.pools.${source}`)}</DetailRow>
        <DetailRow label={t("transfer.review.rows.to")}>
          <span className="review-summary-to">
            {destination && <span data-testid={destinationId}>{destination}</span>}
            {address && <span className={`verbatim${destination ? " review-summary-address" : ""}`} data-testid={addressId}><CopyValue value={address} action={t("components.review.copyAddress")} truncate={!!destination} mono /></span>}
          </span>
        </DetailRow>
        {details}
        {amount && (
          <DetailRow label={t("transfer.review.rows.amount")}>
            <bdi dir="ltr" data-testid={amount.testId}>{shown(duffsOf(amount.credits))}</bdi>
          </DetailRow>
        )}
        <DetailRow label={t(`transfer.review.rows.${who}.${receivedBound}`)}>
          <bdi dir="ltr">{shown(d.received)}</bdi>
        </DetailRow>
        {fees.map((fee, i) => (
          <DetailRow key={fee.label} label={fee.label}>
            <bdi dir="ltr" data-testid={fee.testId}>{shown(d.fees[i])}</bdi>
          </DetailRow>
        ))}
        <div className="detail-row review-summary-total">
          <dt className="detail-label">{t(takenBound === "about" ? "transfer.review.rows.totalAbout" : takenBound === "atMost" ? "transfer.review.rows.totalAtMost" : "transfer.review.rows.total")}</dt>
          <dd className="detail-value"><bdi dir="ltr" data-testid={takenId}>{shown(d.taken)}</bdi></dd>
        </div>
        {rows}
      </dl>
      {fromAmount && <p className="field-hint review-summary-note" data-testid={`${testId}-from-amount`}>{t(`transfer.review.fromAmount.${fromAmount}`)}</p>}
      {note}
    </section>
  );
}
