import { describe, expect, it } from "vitest";
import type { AppError, MnWithdrawalQuote } from "../api/generated/types";
import { destinationNote, expectedDuffs, ownerPayoutUnknownNote, ownerPayoutAcknowledged, payoutUnconfirmedRefusal, withdrawalRequest, withdrawDestinationText, withdrawUnverifiedText, type WithdrawDestination } from "./withdraw";

const err = (code: AppError["code"]): AppError => ({ code, message: code, data: null });
const UNVERIFIED = "DashPay Desktop can't check this masternode's details yet. Try again in a few minutes.";
const fixed: WithdrawDestination = { kind: "fixed", address: "yPay8vK2Lw2dCsWHrPJeS4tYGmEGQnWm4c" };
const checking = (reason: Extract<WithdrawDestination, { kind: "checking" }>["reason"]): WithdrawDestination => ({ kind: "checking", reason });

describe("reviewing a reward withdrawal", () => {
  const quote: MnWithdrawalQuote = {
    proTxHash: "de".repeat(32), claimableCredits: "9007199254741000", minCredits: "2000000", feeCredits: "11000",
    expectedDuffs: 9007199253741, open: null, ownerPayoutUnknown: true, ownerDestination: fixed, payoutDestination: fixed,
    ownerKey: { source: { kind: "attached_owner" }, identityKeyId: 0 }, payoutKey: { source: { kind: "attached_payout" }, identityKeyId: 1 },
  };

  it("keeps the exact cap, never an editable destination, for an acknowledged owner payout", () => {
    const owner = (ack: boolean) => withdrawalRequest(quote, "owner", quote.claimableCredits, "ignored", ack);
    expect(owner(false)).toBeNull();
    expect(owner(true)).toEqual({ proTxHash: quote.proTxHash, credits: quote.claimableCredits, feeCredits: quote.feeCredits,
      target: { key: "owner", reviewedAddress: fixed.address, confirmedNotP2sh: true } });
    expect(withdrawalRequest({ ...quote, ownerDestination: checking("owner_payout_p2sh") }, "owner", "2000000", "", true)).toBeNull();
  });

  it("requires a held payout key, verified quote, recipient and in-range amount", () => {
    const payout = (patch: Partial<MnWithdrawalQuote>, credits = "2000000", to = " other ") => withdrawalRequest({ ...quote, ...patch }, "payout", credits, to, false);
    expect(payout({ payoutKey: null })).toBeNull();
    expect(payout({ payoutDestination: checking("unverified") })).toBeNull();
    expect(payout({}, "2000000", " ")).toBeNull();
    expect(payout({}, "1999999")).toBeNull();
    expect(payout({}, "9007199254741001")).toBeNull();
    expect(payout({})?.target).toEqual({ key: "payout", destination: "other" });
    expect(expectedDuffs(quote, "2000000")).toBe(1000);
  });
});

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
  const LINE = "A payout change for this evonode hasn't confirmed yet. You can withdraw once it confirms, so the rewards go to the new payout address.";
  const WAIT = "This evonode's payout is changing, and the change hasn't confirmed yet. Withdraw once it confirms, so the rewards go to the new payout address.";
  const ABANDON =
    "If the change will never confirm, because it was replaced or dropped from the network, you can abandon it in History and withdraw then. Don't abandon a change that may still be on the network: if it confirms after you withdraw, the rewards can go to the old payout address.";

  it("says under the destination that the change hasn't confirmed", () => {
    expect(destinationNote(checking("payout_change_unconfirmed"))).toBe(LINE);
    expect(destinationNote(checking("payout_change_pending"))).toBeNull();
  });

  it("says under the destination that an abandoned payout change holds withdrawals (P16)", () => {
    expect(destinationNote(checking("payout_change_abandoned"))).toBe(
      "An abandoned change to this masternode's payout address may still confirm, so withdrawals wait. To end the wait, send one of that change's coins to yourself. Withdrawals resume once that payment is in a block.",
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
      "Owner-key withdrawals don't work with this evonode's payout address, because it's a P2SH address: Platform would send the rewards to an address nobody can spend. To withdraw with the owner key, change the payout to a regular address first. You can withdraw once that change confirms.",
    );
    expect(payoutUnconfirmedRefusal(err("masternodes.withdrawal_destination_checking"), checking("owner_payout_p2sh"))).toBeNull();
  });
});

describe("the owner-key withdrawal of an evonode whose payout the wallet can't see", () => {
  const NOTE =
    "DashPay Desktop can't confirm this evonode's current payout address, so it can't tell whether it's a P2SH address. If it is, don't withdraw with the owner key: Platform would send the rewards to an address nobody can spend. You can check the payout address in the wallet that registered the evonode.";
  const CONFIRM = "I checked that this evonode's payout address isn't a P2SH address";
  const unknown = { ownerDestination: fixed, ownerPayoutUnknown: true };
  const p2pkh = { ownerDestination: fixed, ownerPayoutUnknown: false };
  const p2sh = { ownerDestination: checking("owner_payout_p2sh"), ownerPayoutUnknown: false };

  it("warns under a fixed destination while the payout is unknown, and waits for the checkbox", () => {
    expect(ownerPayoutUnknownNote(unknown)).toEqual({ note: NOTE, confirm: CONFIRM });
    expect(ownerPayoutAcknowledged(unknown, false)).toBe(false);
    expect(ownerPayoutAcknowledged(unknown, true)).toBe(true);
  });

  it("changes nothing for a known P2PKH payout", () => {
    expect(ownerPayoutUnknownNote(p2pkh)).toBeNull();
    expect(ownerPayoutAcknowledged(p2pkh, false)).toBe(true);
    expect(destinationNote(p2pkh.ownerDestination)).toBeNull();
  });

  it("keeps the P2SH refusal for a known P2SH payout", () => {
    expect(ownerPayoutUnknownNote(p2sh)).toBeNull();
    expect(destinationNote(p2sh.ownerDestination)).toMatch(/^Owner-key withdrawals don't work/);
  });

  it("says nothing while the destination still checks or there is no owner key", () => {
    expect(ownerPayoutUnknownNote({ ownerDestination: checking("platform_behind"), ownerPayoutUnknown: true })).toBeNull();
    expect(ownerPayoutUnknownNote({ ownerDestination: null, ownerPayoutUnknown: true })).toBeNull();
  });
});
