// The evonode credit withdrawal's destination row and its unverified refusals (MG-13, H-09), for
// the withdraw sheet MG-10 S4 builds on `mn_withdrawal_quote`.

import { hasCode } from "../api/backend";
import { t } from "../i18n";

/** Why a destination still reads `checking` (MG-13 `WithdrawalCheckingReason`). */
export type WithdrawCheckingReason = "platform_behind" | "payout_change_pending" | "payout_change_abandoned" | "payout_change_unconfirmed" | "owner_payout_p2sh" | "unverified" | "spv_unsynced";

/** Where a withdrawal by one key pays (MG-13 `WithdrawalDestinationCheck`), as the quote's
 * `owner_destination` and `payout_destination` carry it. */
export type WithdrawDestination = { kind: "fixed"; address: string } | { kind: "checking"; reason: WithdrawCheckingReason };

/** The destination row: the address once fixed, "Checking…" while it is not. */
export function withdrawDestinationText(d: WithdrawDestination): string {
  return d.kind === "fixed" ? d.address : t("masternodes.withdraw.checking");
}

/** What the sheet says under a destination that still checks; `null` for one that is fixed or
 * checks for a reason other than unverified data, an unconfirmed payout change, an abandoned one
 * that may still confirm, or a P2SH payout. */
export function destinationNote(d: WithdrawDestination | null | undefined): string | null {
  if (d?.kind !== "checking") return null;
  if (d.reason === "unverified") return t("masternodes.withdraw.unverified");
  if (d.reason === "payout_change_unconfirmed") return t("masternodes.withdraw.payoutUnconfirmed");
  if (d.reason === "payout_change_abandoned") return t("masternodes.withdraw.heldAbandonedChange");
  if (d.reason === "owner_payout_p2sh") return t("masternodes.withdraw.ownerPayoutP2sh");
  return null;
}

/** The quote's owner-key side (MG-13 `WithdrawalQuote`): its destination, and whether the wallets'
 * history can't confirm the evonode's current payout. */
export type OwnerWithdrawQuote = { owner_destination?: WithdrawDestination | null; owner_payout_unknown: boolean };

/** The note and checkbox under the owner key's fixed destination while the wallet can't see whether
 * the payout is P2SH; `null` once the payout is known, or while the destination still checks. */
export function ownerPayoutUnknownNote(q: OwnerWithdrawQuote): { note: string; confirm: string } | null {
  if (!q.owner_payout_unknown || q.owner_destination?.kind !== "fixed") return null;
  return { note: t("masternodes.withdraw.ownerPayoutUnknown"), confirm: t("masternodes.withdraw.ownerPayoutUnknownConfirm") };
}

/** Whether the unknown-payout acknowledgement is satisfied: with no note to acknowledge, or once the
 * user ticked its checkbox. The destination's own checks still gate the withdrawal. */
export function ownerPayoutAcknowledged(q: OwnerWithdrawQuote, ticked: boolean): boolean {
  return ownerPayoutUnknownNote(q) === null || ticked;
}

/** The refusal of a withdrawal held by an unconfirmed payout change, as its two paragraphs; `null`
 * for any other error or destination. */
export function payoutUnconfirmedRefusal(e: unknown, destination?: WithdrawDestination | null): [string, string] | null {
  const held = destination?.kind === "checking" && destination.reason === "payout_change_unconfirmed";
  if (!held || !hasCode(e, "masternodes.withdrawal_destination_checking")) return null;
  return [t("masternodes.withdraw.payoutUnconfirmedWait"), t("masternodes.withdraw.payoutUnconfirmedAbandon")];
}

/** The withdrawal's refusals over unverified identity data; `null` for any other. `destination`:
 * the quote's destination for the chosen key, which says why `withdrawal_destination_checking`
 * still checks (its error carries no reason). */
export function withdrawUnverifiedText(e: unknown, destination?: WithdrawDestination | null): string | null {
  if (hasCode(e, "masternodes.withdrawal_unverified")) return t("masternodes.withdraw.unverified");
  if (hasCode(e, "masternodes.withdrawal_destination_checking") && destination?.kind === "checking" && destination.reason === "unverified")
    return t("masternodes.withdraw.unverified");
  return null;
}
