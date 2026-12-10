import { useEffect, useId, useRef, useState, type ReactNode } from "react";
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
export const payoutFeeCredits = (credits: string, expectedDuffs: number): bigint =>
  BigInt(credits) - BigInt(expectedDuffs) * CREDITS_PER_DUFF;

export type FeeBound = "exact" | "about" | "atMost";
/** One fee of a review. `bound`: the fee is an estimate, or a limit the charge stays within. */
export type ReviewFee = { label: string; credits: bigint; testId?: string; bound?: FeeBound };
export type ReviewSource = "core" | "platform" | "shielded" | "mixed" | "identity";
type Bound = "exact" | "about" | "atLeast";

const duffsOf = (credits: bigint) => credits / CREDITS_PER_DUFF;

/** The review's figures in whole duffs, so what is shown adds up: what leaves less the fees is what
 * arrives, to the duff. What leaves and what arrives are rounded down, and the fees are their
 * difference. Each fee of the breakdown is rounded down too; when the fees make up the difference
 * exactly in credits, the last fee with part of a duff takes the rounding, so the breakdown adds up to
 * the fees. Fees that do not make up the difference are shown as they are, never bent to fit. */
export function reviewDuffs(taken: bigint, fees: readonly bigint[], received: bigint): { taken: bigint; fees: bigint[]; feesTotal: bigint; received: bigint } {
  const d = { taken: duffsOf(taken), fees: fees.map(duffsOf), feesTotal: 0n, received: duffsOf(received) };
  d.feesTotal = d.taken - d.received;
  const exact = fees.every((f) => f >= 0n) && received >= 0n && fees.reduce((a, f) => a + f, 0n) === taken - received;
  let part = -1;
  fees.forEach((f, i) => {
    if (f % CREDITS_PER_DUFF !== 0n) part = i;
  });
  if (exact && part >= 0) {
    const fee = d.feesTotal - d.fees.reduce((a, f, i) => (i === part ? a : a + f), 0n);
    if (fee >= 0n) d.fees[part] = fee;
  }
  return d;
}

/** The fees' bound: an estimate if any fee is one (their sum is then no limit), else a limit if any fee is one. */
export const feesBound = (fees: readonly ReviewFee[]): FeeBound =>
  fees.some((f) => f.bound === "about") ? "about" : fees.some((f) => f.bound === "atMost") ? "atMost" : "exact";

/** A fees line as shown: its label, every fee in whole duffs, and the breakdown when there is more than one. */
export interface FeeLineData {
  label: string;
  total: bigint;
  parts: readonly { label: string; duffs: bigint; testId?: string }[];
}

/** A fee that was paid, in duffs, as a fees line. */
export const paidFee = (label: string, duffs: number, testId?: string): FeeLineData =>
  ({ label, total: BigInt(duffs), parts: [{ label, duffs: BigInt(duffs), testId }] });

const confirmedLines = new WeakMap<object, { key: unknown; line: FeeLineData }>();

/** The fees line the review of `owner`'s `key` (its request) last showed: what its result repeats. */
export function confirmedFees(owner: object, key: unknown): FeeLineData | null {
  const kept = confirmedLines.get(owner);
  return kept && kept.key === key ? kept.line : null;
}

/** One line with every fee: a single fee under its own label; more than one under "Fees", the breakdown a
 * click (or Enter or Space) away. The breakdown opens over the rows above the line, so nothing moves: Escape
 * (wherever focus is), a press outside or focus leaving closes it, and Escape gives focus back to the line. */
export function FeeLine({ line, duffs, testId }: { line: FeeLineData; duffs: (duffs: number) => string; testId: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const shown = (v: bigint) => duffs(Number(v));
  const single = line.parts.length === 1 ? line.parts[0] : null;
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) setOpen(false);
    };
    // Captured before the sheet's own Escape: a clicked button keeps no focus in WebKit, so focus may be anywhere.
    const escape = (e: KeyboardEvent) => {
      if (e.isComposing || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      toggle.current?.focus();
    };
    popover.current?.scrollIntoView?.({ block: "nearest" });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return (
    <div className="detail-row review-summary-fees" data-testid={`${testId}-fees`}>
      <dt className="detail-label">{line.label}</dt>
      <dd
        className="detail-value"
        ref={anchor}
        onBlur={(e) => {
          if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
        }}
      >
        {single ? (
          <bdi dir="ltr" data-testid={single.testId}>{shown(line.total)}</bdi>
        ) : (
          <>
            <button ref={toggle} type="button" className="review-fee-toggle" data-testid={`${testId}-fees-toggle`} aria-expanded={open} aria-controls={`${id}-parts`} aria-label={`${line.label}: ${shown(line.total)}`} onClick={() => setOpen(!open)}>
              <bdi dir="ltr" data-testid={`${testId}-fees-total`}>{shown(line.total)}</bdi>
            </button>
            <div ref={popover} id={`${id}-parts`} className="review-fee-popover" role="group" aria-label={line.label} tabIndex={-1} hidden={!open} data-testid={`${testId}-fees-parts`}>
              <dl className="review-fee-parts">
                {line.parts.map((part) => (
                  <div key={part.label} className="detail-row review-fee-part">
                    <dt className="detail-label">{part.label}</dt>
                    <dd className="detail-value"><bdi dir="ltr" data-testid={part.testId}>{shown(part.duffs)}</bdi></dd>
                  </div>
                ))}
              </dl>
            </div>
          </>
        )}
      </dd>
    </div>
  );
}

/** A move's or a send's review: what arrives as its one headline, then From and To, one line with every
 * fee (its breakdown a click away when there is more than one), and the total that leaves From. Total less
 * the fees is what arrives, to the duff. */
export function ReviewSummary({
  testId, source, destination, destinationId, address, addressId, received, receivedId, receivedBound = "exact",
  recipient = false, fees, taken, takenId, takenBound = "exact", duffs, details, remember,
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
  fees: readonly ReviewFee[];
  /** What leaves `source`, fees included, in credits. */
  taken: bigint;
  takenId?: string;
  takenBound?: FeeBound;
  /** Duffs as shown (the display unit, or masked). */
  duffs: (duffs: number) => string;
  /** Rows under To (a memo). */
  details?: ReactNode;
  /** Keep the fees line for the result of `owner`'s `key` (`confirmedFees`). */
  remember?: { owner: object; key: unknown };
}) {
  const t = useT();
  const d = reviewDuffs(taken, fees.map((f) => f.credits), received);
  const shown = (v: bigint) => duffs(Number(v));
  const who = recipient ? "recipient" : "you";
  const line: FeeLineData = {
    label: fees.length === 1 ? fees[0].label : t(`transfer.review.rows.fees.${feesBound(fees)}`),
    total: d.feesTotal,
    parts: fees.map((f, i) => ({ label: f.label, duffs: d.fees[i], testId: f.testId })),
  };
  const lineKey = `${line.label}|${line.total}|${line.parts.map((p) => `${p.label}:${p.duffs}`).join(",")}`;
  useEffect(() => {
    if (remember) confirmedLines.set(remember.owner, { key: remember.key, line });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remember?.owner, remember?.key, lineKey]);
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
        {fees.length > 0 && <FeeLine line={line} duffs={duffs} testId={testId} />}
        <div className="detail-row review-summary-total">
          <dt className="detail-label">{t(takenBound === "about" ? "transfer.review.rows.totalAbout" : takenBound === "atMost" ? "transfer.review.rows.totalAtMost" : "transfer.review.rows.total")}</dt>
          <dd className="detail-value"><bdi dir="ltr" data-testid={takenId}>{shown(d.taken)}</bdi></dd>
        </div>
      </dl>
    </section>
  );
}
