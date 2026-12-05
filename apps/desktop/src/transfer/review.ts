// What every Transfer direction's review shows, from its quote: what leaves the source, what arrives,
// and every fee between them, all in credits. The fees are what leaves less what arrives, so the three
// always reconcile exactly; each route says only what leaves and what arrives.

import type { MoveToCoreQuote } from "../api/generated/MoveToCoreQuote";
import type { PlatformFundQuote } from "../api/generated/PlatformFundQuote";
import type { PlatformShieldQuote } from "../api/generated/PlatformShieldQuote";
import type { ShieldedSpendQuote } from "../api/generated/ShieldedSpendQuote";
import type { ShieldQuote } from "../api/generated/ShieldQuote";
import { CREDITS_PER_DUFF } from "../api/pending";

export interface ReviewFigures {
  /** What leaves the source, fees included. */
  taken: bigint;
  /** Every fee: what leaves less what arrives. */
  fees: bigint;
  /** What arrives. */
  received: bigint;
}

/** The quote each direction's review reads. */
export type ReviewQuote =
  | { route: "coreToShielded"; quote: ShieldQuote }
  | { route: "coreToPlatform"; quote: PlatformFundQuote }
  | { route: "shieldedToCore" | "shieldedToPlatform"; quote: ShieldedSpendQuote }
  | { route: "platformToCore"; quote: MoveToCoreQuote }
  | { route: "platformToShielded"; quote: PlatformShieldQuote }
  | { route: "coreToMixing"; duffs: number };

const duffsAsCredits = (duffs: number | bigint) => BigInt(duffs) * CREDITS_PER_DUFF;

function ends(r: ReviewQuote): { taken: bigint; received: bigint } {
  switch (r.route) {
    case "coreToShielded":
      // The lock and its Core fee leave the Dash wallet; the pool's fee comes out of the lock.
      return { taken: duffsAsCredits(r.quote.totalDuffs), received: BigInt(r.quote.credits) };
    case "coreToPlatform":
      return { taken: duffsAsCredits(r.quote.totalDuffs), received: BigInt(r.quote.credits) };
    case "shieldedToCore":
    case "shieldedToPlatform":
      // An unshield to Core pays out in duffs, less the payout's own Core fee.
      return { taken: BigInt(r.quote.totalCredits), received: r.quote.expectedDuffs === null ? BigInt(r.quote.credits) : duffsAsCredits(r.quote.expectedDuffs) };
    case "platformToCore":
      // `credits` is the withdrawal and the fee estimate kept for it; the payout is less its Core fee.
      return { taken: BigInt(r.quote.credits), received: duffsAsCredits(r.quote.expectedDuffs) };
    case "platformToShielded":
      // Platform debits the note's value and the fee it meters, about the pool fee.
      return { taken: BigInt(r.quote.credits) + BigInt(r.quote.poolFeeCredits), received: BigInt(r.quote.credits) };
    case "coreToMixing":
      // The coins stay in the wallet while they mix: nothing is taken but the amount itself.
      return { taken: duffsAsCredits(r.duffs), received: duffsAsCredits(r.duffs) };
  }
}

/** The review's three figures of `r`. */
export function reviewFigures(r: ReviewQuote): ReviewFigures {
  const { taken, received } = ends(r);
  return { taken, fees: taken - received, received };
}
