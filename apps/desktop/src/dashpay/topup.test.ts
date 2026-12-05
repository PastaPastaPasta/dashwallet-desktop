// The top-up flow (DP1-10), by parity ID: IOS-069 (the top-up sheet: DASHPAY F8's IOS-131
// presets, confirm, outcome; Android's AND-078 confirm copy; pending top-ups: Finish, "Credits
// arrived").

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformAddressBalance } from "../api/generated/PlatformAddressBalance";
import type { PlatformAddressRow } from "../api/generated/PlatformAddressRow";
import type { ShieldedSpendOutcome } from "../api/generated/ShieldedSpendOutcome";
import type { TopUpFromPlatformOutcome } from "../api/generated/TopUpFromPlatformOutcome";
import type { TopUpOutcome } from "../api/generated/TopUpOutcome";
import type { WithdrawAmount } from "../api/generated/WithdrawAmount";
import { appError, WALLET_A } from "../onboarding/testWorld";
import { fakeVault } from "../tools/testApi";
import { amountCanChange, FINISH_GRANT, identityShortfall, minTopUp, onTopUpSettled, outcomeText, resetTopUps, routesToRepair, topUpCredits, topUpDuffs, topUpErrorText, topUpFor, TopUpFlow, unshieldCreditsFor } from "./topup";
import { fromPlatformErrorText } from "./topupSource";
import { outsideShieldedSpend, resetShielded, shieldedEstimate, shieldedFor } from "../shielded/flow";

it("prefills enough to cover a proved shortfall and the Platform fee, rounded up", () => {
  const costs = { creditsPerDuff: 1_000, topUpFee: "50000000", topUpMinDuffs: 1_000_000 };
  const data = { kind: "credits", needed: "2000000001", available: "4000000" } as const;
  expect(identityShortfall(appError("connect.credits", data))).toBe(1_996_000_001n);
  expect(identityShortfall(appError("platform.insufficient_credits", data))).toBe(1_996_000_001n);
  expect(identityShortfall(appError("platform.insufficient_credits"))).toBeNull();
  expect(identityShortfall(appError("platform.grant_exceeded", data))).toBeNull();
  expect(topUpDuffs(1_996_000_001n, costs)).toBe(2_046_001);
  expect(topUpDuffs(1n, costs)).toBe(1_000_000);
});

const amount = (duffs: number) => `${duffs / 1e8} tDASH`;

function setup(lock = { encrypted: false }) {
  const vault = fakeVault(lock);
  const calls: string[] = [];
  let resolveTopUp: ((o: TopUpOutcome) => void) | null = null;
  const unshieldOutcome: ShieldedSpendOutcome = { credits: "9004000000", balance: "115996000000", to: "tdash1recv", state: "done", unresolved: null, pendingReason: null };
  const api = {
    ...vault.api,
    creditsTopUp: vi.fn(
      (_walletId: string, identity: string, duffs: number, grant: string) =>
        new Promise<TopUpOutcome>((resolve) => {
          calls.push(`topUp ${identity} ${duffs} ${grant}`);
          resolveTopUp = resolve;
        }),
    ),
    creditsResumeTopUp: vi.fn(async (_walletId: string, txid: string, grant: string): Promise<TopUpOutcome> => {
      calls.push(`resume ${txid} ${grant}`);
      return { txid, state: { kind: "applied", creditsAdded: "5", balance: "10" } };
    }),
    creditsResolveTopUp: vi.fn(async (_walletId: string, txid: string) => (calls.push(`resolve ${txid}`), null)),
    creditsTopUpFromPlatform: vi.fn(async (_walletId: string, identity: string, amount: WithdrawAmount, feeInput: PlatformAddressRow | null, grant: string): Promise<TopUpFromPlatformOutcome> => {
      calls.push(`fromPlatform ${identity} ${JSON.stringify(amount)} fee ${feeInput?.address}:${feeInput?.credits} ${grant}`);
      return { id: "ti-1", credits: amount.kind === "all" ? "9" : amount.credits, feeCredits: "1000000", state: "done", mayLand: false, balance: "10" };
    }),
    unshieldToPlatformQuote: vi.fn(async () => ({ credits: "9004000000", feeCredits: "500000", totalCredits: "9004500000", expectedDuffs: null, grant: { maxDuffs: 0, maxCredits: "9004500000" } })),
    unshieldToPlatform: vi.fn(async (_walletId: string, _credits: string, _to: string | null, grant: string): Promise<ShieldedSpendOutcome> => {
      calls.push(`unshield ${grant}`);
      return unshieldOutcome;
    }),
    platformAddressesSync: vi.fn(async (): Promise<PlatformAddressBalance> => ({ credits: "9004000000", movableCredits: "9004000000", duffs: 9_004_000, addresses: [{ address: "tdash1recv", credits: "9004000000" }], syncedAt: null, syncing: false, sendsActive: true, sendsOff: null })),
  };
  const flow = new TopUpFlow(api, WALLET_A);
  return { flow, api, vault, calls, finishTopUp: (o: TopUpOutcome) => resolveTopUp!(o) };
}

const applied: TopUpOutcome = { txid: "aa", state: { kind: "applied", creditsAdded: "4950000000", balance: "189450000000" } };
const pending = { txid: "bb", identity: "A", identityIndex: 0, duffs: 5_000_000, proved: true, consumptionUnknown: false };

const INPUT_0 = { address: "tdash1a", credits: "4999999999" };

afterEach(() => resetTopUps());

describe("the top-up sheet (IOS-069, AND-078)", () => {
  it("D5: the presets and the floor; what a top-up buys", () => {
    expect(minTopUp(undefined)).toBe(1_000_000);
    expect(minTopUp({ topUpMinDuffs: 2_000_000 })).toBe(2_000_000);
    expect(topUpCredits(5_000_000, { creditsPerDuff: 1000, topUpFee: "50000000" })).toBe(4_950_000_000n);
    expect(topUpCredits(10, { creditsPerDuff: 1000, topUpFee: "50000000" })).toBe(0n);
  });

  it("T1 → T2 → T3 → T4: pays under the quote's platformOp grant; one call at a time (D14)", async () => {
    const { flow, vault, calls, finishTopUp } = setup();
    flow.begin("A");
    expect([flow.open, flow.step]).toEqual([true, "amount"]);
    flow.next(5_000_000);
    expect(flow.step).toBe("confirm");
    const paying = flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    await vi.waitFor(() => expect(flow.step).toBe("running"));
    expect(vault.calls.authorize[0]).toMatchObject({ purpose: { kind: "platformOp", maxDuffs: 5_002_260, maxCredits: "0" }, walletId: WALLET_A });
    // A second Confirm while it runs does nothing.
    await flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    expect(calls).toEqual(["topUp A 5000000 grant-1"]);
    // Closed while it runs, reopened to its result, which the page offers meanwhile.
    flow.close();
    expect([flow.open, flow.unseenFor("A")]).toEqual([false, false]);
    finishTopUp(applied);
    await paying;
    expect(flow.unseenFor("A")).toBe(true);
    flow.begin("A");
    expect(flow.unseenFor("A")).toBe(false);
    expect([flow.open, flow.step, flow.outcome]).toEqual([true, "done", applied]);
    flow.close();
    flow.begin("A");
    expect(flow.step).toBe("amount");
  });

  it("T8: a refusal keeps its error; Back when another amount may pass, Repair for an unknown funding", async () => {
    const { flow, api } = setup();
    api.creditsTopUp.mockRejectedValueOnce(appError("platform.broadcast_unknown", { kind: "artifact", artifact: "topup/0-1/funding" }));
    flow.begin("A");
    flow.next(5_000_000);
    await flow.pay({ maxDuffs: 1, maxCredits: "0" });
    expect(flow.step).toBe("refused");
    expect(routesToRepair(flow.error)).toBe(true);
    expect(amountCanChange(flow.error)).toBe(false);
    expect(amountCanChange(appError("credits.funding_insufficient", { kind: "duffs", needed: 2, available: 1 }))).toBe(true);
    flow.back();
    expect([flow.step, flow.error]).toEqual(["amount", null]);
  });

  it("a cancelled passphrase returns to the confirm step and pays nothing", async () => {
    const { flow, calls } = setup({ encrypted: true });
    const settled = vi.fn();
    const stop = onTopUpSettled(settled);
    flow.begin("A");
    flow.next(5_000_000);
    const paying = flow.pay({ maxDuffs: 1, maxCredits: "0" });
    await vi.waitFor(() => expect(flow.grants.pending).not.toBeNull());
    flow.grants.cancel();
    await paying;
    await Promise.resolve();
    expect([flow.step, calls]).toEqual(["confirm", []]);
    // Nothing ran, so nothing is read again.
    expect(settled).not.toHaveBeenCalled();
    stop();
  });

  it("T4–T7: the outcome screens", () => {
    const balance = (c: string) => `${c} cr`;
    expect(outcomeText(applied, balance)).toEqual({ title: "Funds added", text: "+4950000. Your balance is 189450000000 cr." });
    expect(outcomeText({ txid: "a", state: { kind: "proofWaiting" } }, balance).title).toBe("Payment sent");
    expect(outcomeText({ txid: "a", state: { kind: "notApplied", error: "x" } }, balance).title).toBe("The funds were not added yet");
    expect(outcomeText({ txid: "a", state: { kind: "consumptionUnknown", balance: null } }, balance).title).toBe("Check your identity balance");
  });

  it("D17: refusal copy by code, DP3-04's gate codes included; discreet hides what is available", () => {
    const insufficient = appError("credits.funding_insufficient", { kind: "duffs", needed: 5_002_260, available: 1_000_000 });
    expect(topUpErrorText(insufficient, amount)).toBe("Not enough Dash: 0.0500226 tDASH needed, 0.01 tDASH available.");
    expect(topUpErrorText(insufficient, amount, true)).toBe("Not enough Dash: 0.0500226 tDASH needed.");
    expect(topUpErrorText(appError("credits.below_minimum", { kind: "limit", duffs: 1_000_000 }), amount)).toBe("The smallest top-up is 0.01 tDASH.");
    expect(topUpErrorText(appError("platform.context_unavailable"), amount)).toBe("Waiting for the network to sync and verify this identity. Try again shortly.");
    expect(topUpErrorText(appError("platform.trust_mismatch"), amount)).toBe("This identity's data could not be verified against the network. Nothing was paid.");
    expect(topUpErrorText(appError("platform.will_be_sent"), amount)).toBe("The payment is still being sent. Try again in a minute.");
    expect(topUpErrorText(appError("rescan_interrupted"), amount)).toBe("The last rescan was interrupted. Finish it in Repair ▸ Rescan before sending.");
  });

  it("review r3 R3-m2: a refusal with a detail shows the detail (the 50-coin bound and its advice)", () => {
    // The engine's message for 51 coins, as lock_inputs_tests.rs pins it.
    const tooMany = appError(
      "invalid_argument",
      null,
      "invalid argument: this payment would use 51 coins and at most 50 can be used: send Dash to your own wallet first to combine them, then try again",
    );
    expect(topUpErrorText(tooMany, amount)).toBe(
      "This payment would use 51 coins and at most 50 can be used: send Dash to your own wallet first to combine them, then try again.",
    );
    expect(topUpErrorText(appError("invalid_argument"), amount)).toBe("It stopped with invalid_argument.");
  });

  it("D14: an unseen result is dropped once a row's call or Repair overtakes it", async () => {
    const { flow, finishTopUp } = setup();
    flow.begin("A");
    flow.next(5_000_000);
    const paying = flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    await vi.waitFor(() => expect(flow.step).toBe("running"));
    flow.close();
    finishTopUp({ txid: "bb", state: { kind: "proofWaiting" } });
    await paying;
    expect(flow.unseenFor("A")).toBe(true);
    await flow.finish(pending);
    expect(flow.unseenFor("A")).toBe(false);
    flow.begin("A");
    expect(flow.step).toBe("amount");
    flow.close();
    // Repair's resolution (`forget`) drops one too; an open sheet keeps what it shows.
    flow.step = "refused";
    flow.forget();
    expect(flow.step).toBe("amount");
    flow.open = true;
    flow.step = "done";
    flow.forget();
    expect(flow.step).toBe("done");
  });

  it("D31: a result is offered only on the page of the identity it belongs to", async () => {
    const { flow, finishTopUp } = setup();
    flow.begin("A");
    flow.next(5_000_000);
    const paying = flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    await vi.waitFor(() => expect(flow.step).toBe("running"));
    flow.close();
    finishTopUp(applied);
    await paying;
    // The main identity changes to B while the sheet is closed: B's page does not offer A's result.
    expect([flow.unseenFor("A"), flow.unseenFor("B")]).toEqual([true, false]);
    // B's Top up starts afresh (and drops A's result, which B's page never offered).
    flow.begin("B");
    expect([flow.identity, flow.step]).toEqual(["B", "amount"]);
    flow.close();
    expect(flow.unseenFor("A")).toBe(false);
  });

  it("D22: every call that ends tells the settle listeners", async () => {
    const { flow, finishTopUp } = setup();
    const settled = vi.fn();
    const stop = onTopUpSettled(settled);
    flow.begin("A");
    flow.next(5_000_000);
    const paying = flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    await vi.waitFor(() => expect(flow.step).toBe("running"));
    expect(settled).not.toHaveBeenCalled();
    finishTopUp(applied);
    await paying;
    await flow.finish(pending);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    stop();
    await flow.finish(pending);
    await Promise.resolve();
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it("D14: one flow per wallet, kept while the app runs", () => {
    const { api } = setup();
    expect(topUpFor(api, WALLET_A)).toBe(topUpFor(api, WALLET_A));
    expect(topUpFor(api, WALLET_A)).not.toBe(topUpFor(api, "other"));
  });
});

describe("pending top-ups (IOS-069, D15)", () => {
  it("Finish resumes under a one-duff funding grant; Credits arrived resolves a proved lock only", async () => {
    const { flow, vault, calls } = setup();
    await flow.finish(pending);
    expect(vault.calls.authorize[0].purpose).toEqual({ kind: "platformOp", ...FINISH_GRANT });
    expect(flow.rowResult).toMatchObject({ txid: "bb", error: null, outcome: { state: { kind: "applied" } } });
    await flow.creditsArrived({ ...pending, proved: false });
    await flow.creditsArrived(pending);
    expect(calls).toEqual(["resume bb grant-1", "resolve bb"]);
  });

  it("D15: a call answered consumptionUnknown is remembered until Credits arrived resolves it", async () => {
    const { flow, api } = setup();
    api.creditsResumeTopUp.mockResolvedValueOnce({ txid: "bb", state: { kind: "consumptionUnknown", balance: null } });
    await flow.finish(pending);
    expect(flow.answeredUnknown.has("bb")).toBe(true);
    await flow.creditsArrived(pending);
    expect(flow.answeredUnknown.has("bb")).toBe(false);
  });

  it("a row's refusal shows under the row", async () => {
    const { flow, api } = setup();
    api.creditsResolveTopUp.mockRejectedValueOnce(appError("invalid_argument"));
    await flow.creditsArrived(pending);
    expect(flow.rowResult).toMatchObject({ txid: "bb", outcome: null });
    expect(flow.rowRunning).toBeNull();
  });
});

describe("the top-up from Platform (C-routes D-C3, C3-8)", () => {
  it("Pay with is the Dash wallet every time the sheet opens; Max is Platform's alone", () => {
    const { flow } = setup();
    flow.begin("A");
    expect(flow.source).toBe("core");
    flow.chooseSource("platform");
    flow.choose({ kind: "max" });
    flow.chooseSource("core");
    expect(flow.choice).toEqual({ kind: "preset", duffs: 5_000_000 });
    flow.chooseSource("platform");
    flow.close();
    flow.begin("A");
    expect(flow.source).toBe("core");
  });

  it("pays from Platform under the quote's grant, the quoted credits, Max included, with the quote's input 0", async () => {
    const { flow, vault, calls } = setup();
    flow.begin("A");
    flow.chooseSource("platform");
    flow.next(5_000_000);
    await flow.payFromPlatform({ credits: "5000000000", grant: { maxDuffs: 0, maxCredits: "5003000000" }, inputs: [INPUT_0, { address: "tdash1b", credits: "1" }] });
    expect(vault.calls.authorize[0]).toMatchObject({ purpose: { kind: "platformOp", maxDuffs: 0, maxCredits: "5003000000" } });
    expect(calls).toEqual(['fromPlatform A {"kind":"credits","credits":"5000000000"} fee tdash1a:4999999999 grant-1']);
    expect([flow.step, flow.platformOutcome?.state, flow.outcome]).toEqual(["done", "done", null]);
    flow.close();
    flow.begin("A");
    flow.chooseSource("platform");
    flow.next(null);
    // Max: what Confirm showed, never "everything" read again after the click.
    await flow.payFromPlatform({ credits: "39997000000", grant: { maxDuffs: 0, maxCredits: "40000000000" }, inputs: [INPUT_0] });
    expect(calls[1]).toBe('fromPlatform A {"kind":"credits","credits":"39997000000"} fee tdash1a:4999999999 grant-2');
  });

  it("Confirm & pay of the Dash wallet never pays from Platform, nor the reverse", async () => {
    const { flow, calls } = setup();
    flow.begin("A");
    flow.chooseSource("platform");
    flow.next(5_000_000);
    await flow.pay({ maxDuffs: 5_002_260, maxCredits: "0" });
    flow.chooseSource("core");
    await flow.payFromPlatform({ credits: "5000000000", grant: { maxDuffs: 0, maxCredits: "1" }, inputs: [INPUT_0] });
    expect(calls).toEqual([]);
  });

  it("a refusal from Platform is the sheet's refused step, with the grant asked once", async () => {
    const { flow, api } = setup();
    api.creditsTopUpFromPlatform.mockRejectedValueOnce(appError("credits.move_pending", { kind: "artifact", artifact: "ti-1" }));
    flow.begin("A");
    flow.chooseSource("platform");
    flow.next(5_000_000);
    await flow.payFromPlatform({ credits: "5000000000", grant: { maxDuffs: 0, maxCredits: "1" }, inputs: [INPUT_0] });
    expect(flow.step).toBe("refused");
    expect(api.creditsTopUpFromPlatform).toHaveBeenCalledTimes(1);
  });

  it("a top-up whose fee input changed since its quote says so and offers Back to a new quote", async () => {
    const { flow, api } = setup();
    api.creditsTopUpFromPlatform.mockRejectedValueOnce(appError("credits.quote_changed"));
    flow.begin("A");
    flow.chooseSource("platform");
    flow.next(5_000_000);
    await flow.payFromPlatform({ credits: "5000000000", grant: { maxDuffs: 0, maxCredits: "5003000000" }, inputs: [INPUT_0] });
    expect([flow.step, amountCanChange(flow.error)]).toEqual(["refused", true]);
    expect(fromPlatformErrorText(flow.error, (d) => `${d}`)).toBe("What you can pay from your Platform addresses changed since you reviewed this top-up. Review it again.");
    flow.back();
    expect([flow.step, flow.error]).toEqual(["amount", null]);
  });
});

describe("the top-up from Shielded (#735)", () => {
  it("unshieldCreditsFor adds the Platform overhead to the duffs-to-credits conversion", () => {
    expect(unshieldCreditsFor(5_000_000)).toBe("5004000000");
  });

  it("step 1 unshields to Platform, step 2 tops up from Platform, with separate grants", async () => {
    const { flow, calls, api } = setup();
    flow.begin("A");
    flow.chooseSource("shielded");
    expect([flow.source, flow.shieldedPhase]).toEqual(["shielded", null]);
    flow.next(5_000_000);
    expect(flow.step).toBe("confirm");
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "9004500000" });
    expect(calls).toEqual(["unshield grant-1"]);
    expect(api.unshieldToPlatform).toHaveBeenCalledWith(WALLET_A, "5004000000", null, "grant-1", false);
    expect(api.platformAddressesSync).toHaveBeenCalled();
    expect([flow.shieldedPhase, flow.step]).toEqual(["platformTopUp", "confirm"]);
    await flow.payFromPlatform({ credits: "5000000000", grant: { maxDuffs: 0, maxCredits: "5003000000" }, inputs: [INPUT_0] });
    expect(calls[1]).toMatch(/^fromPlatform A/);
    expect([flow.step, flow.shieldedPhase, flow.platformOutcome?.state]).toEqual(["done", null, "done"]);
  });

  it("the sheet can close between steps and reopen at step 2", async () => {
    const { flow } = setup();
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(5_000_000);
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "9004500000" });
    expect(flow.shieldedPhase).toBe("platformTopUp");
    flow.close();
    expect(flow.open).toBe(false);
    expect(flow.shieldedPhase).toBe("platformTopUp");
    expect(flow.unseenFor("A")).toBe(true);
    flow.begin("A");
    expect([flow.open, flow.shieldedPhase, flow.step]).toEqual([true, "platformTopUp", "confirm"]);
  });

  it("Back from step 2 goes to the amount step and clears the shielded state", async () => {
    const { flow } = setup();
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(5_000_000);
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "9004500000" });
    expect(flow.shieldedPhase).toBe("platformTopUp");
    flow.back();
    expect([flow.step, flow.shieldedPhase, flow.unshieldOutcome]).toEqual(["amount", null, null]);
  });

  it("a cancelled passphrase on the unshield stays at step 1 confirm", async () => {
    const { flow, calls } = setup({ encrypted: true });
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(5_000_000);
    const paying = flow.payFromShielded({ maxDuffs: 0, maxCredits: "9004500000" });
    await vi.waitFor(() => expect(flow.grants.pending).not.toBeNull());
    flow.grants.cancel();
    await paying;
    expect([flow.step, flow.shieldedPhase, calls.length]).toEqual(["confirm", "unshield", 0]);
  });

  it("an unshield refusal shows the refused step", async () => {
    const { flow, api } = setup();
    api.unshieldToPlatform.mockRejectedValueOnce(appError("shielded.insufficient_funds", { kind: "credits", needed: "10000", available: "1000" }));
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(5_000_000);
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "9004500000" });
    expect(flow.step).toBe("refused");
  });

  it("Confirm & pay from Shielded does nothing when source is not shielded", async () => {
    const { flow, calls } = setup();
    flow.begin("A");
    flow.chooseSource("core");
    flow.next(5_000_000);
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "1" });
    expect(calls).toEqual([]);
  });

  it("chooseSource clears the shielded state", () => {
    const { flow } = setup();
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.shieldedPhase = "platformTopUp";
    flow.chooseSource("core");
    expect([flow.shieldedPhase, flow.unshieldOutcome]).toEqual([null, null]);
  });
});

describe("the Shielded estimate beside a top-up from Shielded", () => {
  afterEach(() => resetShielded());

  /** A sheet move of `kind` from a baseline of 1.0 (the engine's figure) whose call waits until `answer`. */
  function heldSheetMove(api: ReturnType<typeof setup>["api"], kind: "send" | "add", baselineReadAt?: number) {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const sheetApi = {
      ...api,
      shieldedSend: vi.fn(async (): Promise<ShieldedSpendOutcome> => (await answered, { credits: "20000000000", balance: "0", to: "tdash1to", state: "done", unresolved: null, pendingReason: null })),
      shieldFromCore: vi.fn(async () => (await answered, { txid: "lock", state: { kind: "applied" as const, balance: "0" } })),
    };
    const sheet = shieldedFor(sheetApi as never, WALLET_A);
    sheet.begin(kind);
    if (kind === "send") sheet.next({ kind: "send", credits: "20000000000", to: "tdash1to", memo: null });
    else sheet.next({ kind: "add", duffs: 50_000_000 });
    const delta = kind === "send" ? -20_000_000 : 50_000_000;
    const going = sheet.run({ maxDuffs: kind === "add" ? 50_100_000 : 0, maxCredits: kind === "send" ? "20000000000" : "0" }, false, undefined, { deltaDuffs: delta, amountCredits: String(Math.abs(delta) * 1000), baselineDuffs: 100_000_000, baselineReadAt });
    const call = kind === "send" ? sheetApi.shieldedSend : sheetApi.shieldFromCore;
    return { call, finish: async () => (answer(), await going) };
  }

  async function topUp(api: ReturnType<typeof setup>["api"], flow: TopUpFlow) {
    api.unshieldToPlatform.mockResolvedValueOnce({ credits: "30004000000", balance: "0", to: "tdash1recv", state: "done", unresolved: null, pendingReason: null });
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(30_000_000);
    await flow.payFromShielded({ maxDuffs: 0, maxCredits: "30004500000" });
    expect(api.unshieldToPlatform).toHaveBeenCalledTimes(1);
  }

  for (const kind of ["send", "add"] as const) {
    it(`a sheet ${kind} that confirms after a top-up from Shielded began does not rebuild the estimate`, async () => {
      // 1.0 Shielded; a sheet ${kind} is running (hidden) when a 0.3 top-up from Shielded starts.
      const { flow, api } = setup();
      const sheet = heldSheetMove(api, kind);
      await vi.waitFor(() => expect(sheet.call).toHaveBeenCalledTimes(1));
      await topUp(api, flow);
      await sheet.finish();
      // Stacked on its 1.0 baseline it would read 0.8 (or 1.5) with the top-up's 0.3 already gone.
      expect(shieldedEstimate(WALLET_A)).toBeNull();
    });
  }

  it("a sheet move that starts while a top-up from Shielded runs drops instead of stacking; one after it stacks", async () => {
    const { flow, api } = setup();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    api.unshieldToPlatform.mockImplementationOnce(async () => (await answered, { credits: "30004000000", balance: "0", to: "tdash1recv", state: "done", unresolved: null, pendingReason: null }));
    flow.begin("A");
    flow.chooseSource("shielded");
    flow.next(30_000_000);
    const paying = flow.payFromShielded({ maxDuffs: 0, maxCredits: "30004500000" });
    await vi.waitFor(() => expect(api.unshieldToPlatform).toHaveBeenCalledTimes(1));
    const during = heldSheetMove(api, "send");
    await vi.waitFor(() => expect(during.call).toHaveBeenCalledTimes(1));
    answer();
    await paying;
    await during.finish();
    expect(shieldedEstimate(WALLET_A)).toBeNull();
    // A status read taken after the top-up ended counts its spend: a move on it stacks.
    await new Promise((r) => setTimeout(r, 2));
    const after = heldSheetMove(api, "send", Date.now());
    await after.finish();
    expect(shieldedEstimate(WALLET_A)?.duffs).toBe(80_000_000);
  });

  const tick = () => new Promise((r) => setTimeout(r, 2));

  it("a sheet move on a status read before a top-up from Shielded ended drops instead of stacking", async () => {
    const { flow, api } = setup();
    const readAt = Date.now();
    await tick();
    await topUp(api, flow);
    // Go pressed on the cached status from before the top-up: its 1.0 still counts the 0.3 spent.
    await heldSheetMove(api, "send", readAt).finish();
    expect(shieldedEstimate(WALLET_A)).toBeNull();
  });

  it("a sheet move on a status read after a top-up from Shielded ended stacks", async () => {
    const { flow, api } = setup();
    await topUp(api, flow);
    await tick();
    await heldSheetMove(api, "send", Date.now()).finish();
    expect(shieldedEstimate(WALLET_A)?.duffs).toBe(80_000_000);
  });

  it("an outside spend that throws at once still ends: a later sheet move stacks", async () => {
    const { api } = setup();
    await expect((async () => outsideShieldedSpend(WALLET_A, () => {
      throw new Error("refused before any call");
    }))()).rejects.toThrow("refused before any call");
    await tick();
    await heldSheetMove(api, "send", Date.now()).finish();
    expect(shieldedEstimate(WALLET_A)?.duffs).toBe(80_000_000);
  });

  for (const state of ["done", "pending"] as const) {
    it(`drops the estimate once a top-up from Shielded runs, ending ${state}`, async () => {
      const { flow, api } = setup();
      // 1.0 in Shielded, then 0.5 added and confirmed: the estimate reads 1.5 until a pass ends.
      const sheetApi = { ...api, shieldedSend: vi.fn(async (): Promise<ShieldedSpendOutcome> => ({ credits: "50000000000", balance: "0", to: "tdash1to", state: "done", unresolved: null, pendingReason: null })) };
      const sheet = shieldedFor(sheetApi as never, WALLET_A);
      sheet.begin("send");
      sheet.next({ kind: "send", credits: "50000000000", to: "tdash1to", memo: null });
      await sheet.run({ maxDuffs: 0, maxCredits: "50000000000" }, false, undefined, { deltaDuffs: 50_000_000, amountCredits: "50000000000", baselineDuffs: 100_000_000 });
      expect(shieldedEstimate(WALLET_A)?.duffs).toBe(150_000_000);
      // A 0.3 top-up from Shielded is in no estimate: Home must not keep showing 1.5.
      api.unshieldToPlatform.mockResolvedValueOnce({ credits: "30004000000", balance: "70000000000", to: "tdash1recv", state, unresolved: null, pendingReason: null });
      flow.begin("A");
      flow.chooseSource("shielded");
      flow.next(30_000_000);
      await flow.payFromShielded({ maxDuffs: 0, maxCredits: "30004500000" });
      expect(api.unshieldToPlatform).toHaveBeenCalledTimes(1);
      expect(shieldedEstimate(WALLET_A)).toBeNull();
    });
  }
});
