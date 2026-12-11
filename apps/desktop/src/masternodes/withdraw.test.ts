import { describe, expect, it } from "vitest";
import type { AppError } from "../api/generated/types";
import { destinationNote, ownerPayoutUnknownNote, ownerPayoutAcknowledged, payoutUnconfirmedRefusal, withdrawDestinationText, withdrawUnverifiedText, type WithdrawDestination } from "./withdraw";

const err = (code: AppError["code"]): AppError => ({ code, message: code, data: null });
const UNVERIFIED = "DashPay Desktop can't check this masternode's details yet. Try again in a few minutes.";
const fixed: WithdrawDestination = { kind: "fixed", address: "yPay8vK2Lw2dCsWHrPJeS4tYGmEGQnWm4c" };
const checking = (reason: Extract<WithdrawDestination, { kind: "checking" }>["reason"]): WithdrawDestination => ({ kind: "checking", reason });

describe("the evonode withdrawal over unverified data (H-09)", () => {
  it("shows the address once fixed, Checking… while it is not", () => {
    expect(withdrawDestinationText(fixed)).toBe(fixed.address);
    expect(withdrawDestinationText(checking("unverified"))).toBe("Checking…");
    expect(withdrawDestinationText(checking("spv_unsynced"))).toBe("Checking…");
  });

  it("says the masternode's details can't be checked yet under an unverified destination only", () => {
    expect(destinationNote(checking("unverified"))).toBe(UNVERIFIED);
    expect(destinationNote(checking("platform_behind"))).toBeNull();
    expect(destinationNote(fixed)).toBeNull();
    expect(destinationNote(null)).toBeNull();
  });

  it("maps withdrawal_unverified, and destination_checking whose destination is unverified", () => {
    expect(withdrawUnverifiedText(err("masternodes.withdrawal_unverified"))).toBe(UNVERIFIED);
    expect(withdrawUnverifiedText(err("masternodes.withdrawal_destination_checking"), checking("unverified"))).toBe(UNVERIFIED);
    expect(withdrawUnverifiedText(err("masternodes.withdrawal_destination_checking"), checking("payout_change_pending"))).toBeNull();
    expect(withdrawUnverifiedText(err("masternodes.withdrawal_destination_checking"), checking("payout_change_unconfirmed"))).toBeNull();
    expect(withdrawUnverifiedText(err("masternodes.withdrawal_destination_checking"))).toBeNull();
    expect(withdrawUnverifiedText(err("platform.context_unavailable"))).toBeNull();
  });
});

describe("the evonode withdrawal held by an unconfirmed payout change", () => {
  const LINE = "A payout change hasn't confirmed yet. You can withdraw once it does, so rewards go to the new address.";
  const WAIT = "This evonode's payout is changing. Withdraw once the change confirms, so rewards go to the new address.";
  const ABANDON =
    "If the change will never confirm, abandon it in History and withdraw then. Don't abandon one that may still confirm, or rewards can go to the old address.";

  it("says under the destination that the change hasn't confirmed", () => {
    expect(destinationNote(checking("payout_change_unconfirmed"))).toBe(LINE);
    expect(destinationNote(checking("payout_change_pending"))).toBeNull();
  });

  it("says under the destination that an abandoned payout change holds withdrawals (P16)", () => {
    expect(destinationNote(checking("payout_change_abandoned"))).toBe(
      "An abandoned payout change may still confirm, so withdrawals wait. Send one of its coins to yourself to end the wait.",
    );
  });

  it("refuses with waiting first, then when abandoning is safe", () => {
    const e = err("masternodes.withdrawal_destination_checking");
    expect(payoutUnconfirmedRefusal(e, checking("payout_change_unconfirmed"))).toEqual([WAIT, ABANDON]);
    expect(payoutUnconfirmedRefusal(e, checking("payout_change_pending"))).toBeNull();
    expect(payoutUnconfirmedRefusal(e, fixed)).toBeNull();
    expect(payoutUnconfirmedRefusal(e)).toBeNull();
    expect(payoutUnconfirmedRefusal(err("masternodes.withdrawal_unverified"), checking("payout_change_unconfirmed"))).toBeNull();
  });
});

describe("the owner-key withdrawal of an evonode whose payout is P2SH", () => {
  it("says why the owner key can't withdraw and what to do", () => {
    expect(destinationNote(checking("owner_payout_p2sh"))).toBe(
      "The owner key can't withdraw to this P2SH payout address: the rewards would be lost. Change the payout to a regular address first.",
    );
    expect(payoutUnconfirmedRefusal(err("masternodes.withdrawal_destination_checking"), checking("owner_payout_p2sh"))).toBeNull();
  });
});

describe("the owner-key withdrawal of an evonode whose payout the wallet can't see", () => {
  const NOTE =
    "Can't check this evonode's payout address. If it's a P2SH address, don't withdraw with the owner key: the rewards would be lost.";
  const CONFIRM = "I checked that this evonode's payout address isn't a P2SH address";
  const unknown = { owner_destination: fixed, owner_payout_unknown: true };
  const p2pkh = { owner_destination: fixed, owner_payout_unknown: false };
  const p2sh = { owner_destination: checking("owner_payout_p2sh"), owner_payout_unknown: false };

  it("warns under a fixed destination while the payout is unknown, and waits for the checkbox", () => {
    expect(ownerPayoutUnknownNote(unknown)).toEqual({ note: NOTE, confirm: CONFIRM });
    expect(ownerPayoutAcknowledged(unknown, false)).toBe(false);
    expect(ownerPayoutAcknowledged(unknown, true)).toBe(true);
  });

  it("changes nothing for a known P2PKH payout", () => {
    expect(ownerPayoutUnknownNote(p2pkh)).toBeNull();
    expect(ownerPayoutAcknowledged(p2pkh, false)).toBe(true);
    expect(destinationNote(p2pkh.owner_destination)).toBeNull();
  });

  it("keeps the P2SH refusal for a known P2SH payout", () => {
    expect(ownerPayoutUnknownNote(p2sh)).toBeNull();
    expect(destinationNote(p2sh.owner_destination)).toMatch(/^The owner key can't withdraw to this P2SH/);
  });

  it("says nothing while the destination still checks or there is no owner key", () => {
    expect(ownerPayoutUnknownNote({ owner_destination: checking("platform_behind"), owner_payout_unknown: true })).toBeNull();
    expect(ownerPayoutUnknownNote({ owner_destination: null, owner_payout_unknown: true })).toBeNull();
  });
});
