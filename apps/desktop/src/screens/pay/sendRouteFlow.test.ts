// Pay ▸ the two-step payment's words and model: what each state says, how a refusal reads, the
// step-2 grant's room, and that the flow runs one call at a time.

import { describe, expect, it, vi } from "vitest";
import type { SendRouteView } from "../../api/generated/types";
import { appError } from "../../onboarding/testWorld";
import { autoRefusalText, confirmNote, finishCap, routeErrorText, routeOpen, routeText, SendRouteFlow, type SendRouteApi } from "./sendRouteFlow";

const view = (state: SendRouteView["state"], source: SendRouteView["source"] = "platform"): SendRouteView => ({
  id: "r1",
  source,
  recipient: "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf",
  amountDuffs: 25_000_000,
  step1Credits: "25001500000",
  step1FeeCredits: "1500000",
  step1ExpectedDuffs: 25_001_000,
  step2FeeDuffs: 1_000,
  ownAddress: "yOwn",
  createdAt: 0,
  state,
  arrivedDuffs: 0,
  step1Known: true,
  auto: { kind: "off" },
});
const amount = (d: number) => `${d / 1e8} tDASH`;
const refused = (reason: string) => appError("send.route_refused", { kind: "reason", reason });

describe("two-step payment words", () => {
  it("says each state, and that a cancel keeps moved funds in the Dash wallet", () => {
    expect(routeText(view({ kind: "moving" }), amount)).toEqual({ title: "0.25 tDASH from your Platform balance", text: "Step 1: moving the funds to your Dash wallet. This can take a few minutes." });
    expect(routeText(view({ kind: "ready" }, "shielded"), amount).title).toBe("0.25 tDASH from your Shielded balance");
    expect(routeText({ ...view({ kind: "ready" }), arrivedDuffs: 25_001_000 }, amount).text).toBe("The funds are in your Dash wallet. Finish to send them to the recipient.");
    expect(routeText(view({ kind: "sent", txid: "ab" }), amount).text).toBe("Sent. The recipient was paid from your Dash wallet.");
    expect(routeText(view({ kind: "notMoved" }), amount).text).toBe("Step 1 didn't go through. Nothing was sent, and the funds stayed where they were.");
    expect(routeText(view({ kind: "cancelled", moved: true }), amount).text).toBe("Cancelled. Nothing was sent to the recipient. What step 1 moved goes to your Dash wallet.");
    expect(routeText(view({ kind: "cancelled", moved: false }), amount).text).toBe("Cancelled. Nothing was moved or sent.");
  });

  it("says the funds are in the Dash wallet only while enough of them is at the route's address", () => {
    const ready = (arrivedDuffs: number) => routeText({ ...view({ kind: "ready" }), arrivedDuffs }, amount).text;
    const short =
      "Step 1's funds reached your Dash wallet, but less is left at their address than this payment needs: they were spent, or arrived short. Finish can still pay exactly 0.25 tDASH if other funds in your Dash wallet cover the rest.";
    // The amount and step 2's fee: enough; the amount alone too (a delivery a little under the
    // quote leaves only the fee to other coins).
    expect(ready(25_001_000)).toBe("The funds are in your Dash wallet. Finish to send them to the recipient.");
    expect(ready(25_000_000)).toBe("The funds are in your Dash wallet. Finish to send them to the recipient.");
    // Spent since they arrived, or arrived short: step 2 draws on other coins.
    expect(ready(24_999_999)).toBe(short);
    expect(ready(0)).toBe(short);
  });

  it("says only what is known of step 1 while its source can't be read or held no record", () => {
    const unknown = (state: SendRouteView["state"], arrivedDuffs = 0) => routeText({ ...view(state, "shielded"), step1Known: false, arrivedDuffs }, amount).text;
    expect(unknown({ kind: "cancelled", moved: true })).toBe("Cancelled. Nothing was sent to the recipient. It isn't known yet whether step 1 moved anything; if it did, the funds go to your Dash wallet.");
    expect(unknown({ kind: "cancelled", moved: false })).toBe("Cancelled. Nothing was sent to the recipient. Your Shielded balance shows no record of step 1; anything from it that does reach your Dash wallet stays there.");
    expect(unknown({ kind: "notMoved" })).toBe(
      "Nothing was sent to the recipient. Your Shielded balance shows no record of step 1, so nothing is known to have moved. Anything from it that does reach your Dash wallet stays there.",
    );
    // Coins at the route's address after all: they are in the Dash wallet.
    expect(unknown({ kind: "notMoved" }, 5_000)).toBe("Nothing was sent to the recipient. Funds from step 1 did reach your Dash wallet, and they stay there.");
    expect(routeText({ ...view({ kind: "notMoved" }), arrivedDuffs: 5_000 }, amount).text).toBe("Nothing was sent to the recipient. Funds from step 1 did reach your Dash wallet, and they stay there.");
    // Known: the plain words.
    expect(routeText(view({ kind: "cancelled", moved: false }), amount).text).toBe("Cancelled. Nothing was moved or sent.");
    expect(routeText(view({ kind: "notMoved" }), amount).text).toBe("Step 1 didn't go through. Nothing was sent, and the funds stayed where they were.");
  });

  it("never says credits", () => {
    const states: SendRouteView["state"][] = [{ kind: "moving" }, { kind: "ready" }, { kind: "sent", txid: "ab" }, { kind: "notMoved" }, { kind: "cancelled", moved: true }, { kind: "cancelled", moved: false }];
    for (const s of states) {
      for (const v of [view(s), { ...view(s), step1Known: false }, { ...view(s), arrivedDuffs: 1 }]) expect(Object.values(routeText(v, amount)).join(" ")).not.toMatch(/credit/i);
    }
  });

  const fmt = { credits: (c: string) => c, chain: "test" as const, unit: "DASH" as const };

  it("reads each refusal", () => {
    expect(routeErrorText(refused("open"), "start", fmt)).toBe("Another two-step payment is still open. Finish or cancel it first.");
    expect(routeErrorText(refused("changed"), "start", fmt)).toBe("The fees changed. Check the amounts and start again.");
    expect(routeErrorText(refused("moving"), "finish", fmt)).toBe("Step 1: moving the funds to your Dash wallet. This can take a few minutes.");
    expect(routeErrorText(refused("sent"), "cancel", fmt)).toBe("Sent. The recipient was paid from your Dash wallet.");
    expect(routeErrorText(refused("whatever"), "finish", fmt)).toBe("This step can't run now. Try again in a moment.");
  });

  it("reads a start refused for an ordinary send reason in the Send screen's words", () => {
    expect(routeErrorText(appError("send.dust_amount"), "start", fmt)).toBe("The amount is too small to send: it is below the dust threshold.");
    expect(routeErrorText(appError("send.invalid_address"), "start", fmt)).toBe("The recipient address is not valid. Please recheck.");
  });

  it("reads a Finish that fails for an ordinary send reason in plain words, never as a code", () => {
    const short = "Your Dash wallet doesn't have enough to pay the recipient: the moved funds were spent or arrived short. Add funds to your Dash wallet and Finish again, or Cancel.";
    expect(routeErrorText(appError("send.amount_exceeds_balance", { kind: "duffs", needed: null, available: 10 }), "finish", fmt)).toBe(short);
    expect(routeErrorText(appError("send.amount_with_fee_exceeds_balance", { kind: "fee", fee: 1_000, available: 10 }), "finish", fmt)).toBe(short);
    expect(routeErrorText(appError("send.no_peers"), "finish", fmt)).toBe("No connection to the Dash network. The payment was not sent.");
    expect(routeErrorText(appError("send.vault_locked"), "finish", fmt)).toBe("The wallet is locked. Unlock it to send.");
    // A code with no words of its own, a bare error: still words.
    for (const e of [appError("send.something_new" as never), appError("internal" as never), new Error("boom")]) {
      const text = routeErrorText(e, "finish", fmt);
      expect(text).toBe("Step 2 didn't go through. Finish to try again, or Cancel.");
    }
    for (const code of ["send.amount_exceeds_balance", "send.no_peers", "send.tx_too_large", "send.grant_exceeded", "send.something_new", "storage"]) {
      expect(routeErrorText(appError(code as never), "finish", fmt)).not.toMatch(/send\.|_|stopped with/);
    }
  });

  it("says step 2 runs on its own on the confirm sheet only once every read it rests on said so", () => {
    const q = { amountDuffs: 25_000_000, step2FeeDuffs: 1_000 };
    const ok = <T,>(data: T) => ({ data, isError: false });
    const loading = { data: undefined, isError: false };
    const failed = { data: undefined, isError: true };
    const encrypted = ok({ encrypted: true });
    const limit = ok({ spendLimitDuffs: finishCap(q) });
    expect(confirmNote(q, ok({ encrypted: false }), loading, loading)).toBe("autoOpen");
    expect(confirmNote(q, encrypted, ok(false), limit)).toBe("auto");
    // Still loading: Start waits, nothing is promised either way.
    expect(confirmNote(q, loading, loading, loading)).toBe("checking");
    expect(confirmNote(q, encrypted, loading, limit)).toBe("checking");
    expect(confirmNote(q, encrypted, ok(false), loading)).toBe("checking");
    // A failed read: Finish sends step 2, never automatic.
    expect(confirmNote(q, failed, loading, loading)).toBe("unknown");
    expect(confirmNote(q, encrypted, failed, limit)).toBe("unknown");
    expect(confirmNote(q, encrypted, ok(false), failed)).toBe("unknown");
    // A failed read wins over a cached value from before.
    expect(confirmNote(q, encrypted, { data: false, isError: true }, limit)).toBe("unknown");
    // Asks every payment, or a limit below step 2's cap: Finish.
    expect(confirmNote(q, encrypted, ok(true), limit)).toBe("finish");
    expect(confirmNote(q, encrypted, ok(false), ok({ spendLimitDuffs: finishCap(q) - 1 }))).toBe("finish");
  });

  it("says step 2 sends on its own while it is armed, and Finish otherwise", () => {
    const armed = (state: SendRouteView["state"], arrivedDuffs = 25_001_000, encrypted = true) => routeText({ ...view(state), arrivedDuffs, auto: { kind: "armed" } }, amount, encrypted).text;
    expect(armed({ kind: "moving" }, 0)).toBe("Step 1: moving the funds to your Dash wallet. Sends automatically when the funds arrive.");
    // Still armed once ready: an encrypted wallet's signing window didn't cover it, so the next unlock sends it.
    expect(armed({ kind: "ready" })).toBe("The funds are in your Dash wallet. They're sent to the recipient on their own when you next unlock, or Finish to send them now.");
    expect(armed({ kind: "ready" }, 25_001_000, false)).toBe("The funds are in your Dash wallet. They're sent to the recipient on their own once your wallet reaches the Dash network, or Finish to send them now.");
    // Short of the amount: never sent on its own, Finish asks.
    expect(armed({ kind: "ready" }, 1_000)).toMatch(/^Step 1's funds reached your Dash wallet, but less is left/);
    // After a restart (nothing armed before the unlock), or a wallet that asks every payment: Finish.
    expect(routeText({ ...view({ kind: "moving" }) }, amount).text).toBe("Step 1: moving the funds to your Dash wallet. This can take a few minutes.");
    expect(routeText({ ...view({ kind: "ready" }), arrivedDuffs: 25_001_000 }, amount).text).toBe("The funds are in your Dash wallet. Finish to send them to the recipient.");
  });

  it("gives a refused automatic step 2's reason in Finish's plain words, only while Finish is offered", () => {
    const refusedAuto = (state: SendRouteView["state"], code: string): SendRouteView => ({ ...view(state), auto: { kind: "refused", error: appError(code as never) } });
    expect(autoRefusalText(refusedAuto({ kind: "ready" }, "send.amount_with_fee_exceeds_balance"), fmt)).toBe(
      "Couldn't send automatically. Your Dash wallet doesn't have enough to pay the recipient: the moved funds were spent or arrived short. Add funds to your Dash wallet and Finish again, or Cancel.",
    );
    expect(autoRefusalText(refusedAuto({ kind: "ready" }, "send.no_peers"), fmt)).toBe("Couldn't send automatically. No connection to the Dash network. The payment was not sent.");
    expect(autoRefusalText(refusedAuto({ kind: "ready" }, "vault.credential_required"), fmt)).toBe("Couldn't send automatically. Step 2 needs your passphrase. Finish to send it, or Cancel.");
    expect(autoRefusalText(refusedAuto({ kind: "sent", txid: "a" }, "send.no_peers"), fmt)).toBeNull();
    expect(autoRefusalText({ ...view({ kind: "ready" }), auto: { kind: "armed" } }, fmt)).toBeNull();
  });

  it("is open while moving or ready only", () => {
    expect([routeOpen(view({ kind: "moving" })), routeOpen(view({ kind: "ready" })), routeOpen(view({ kind: "sent", txid: "a" })), routeOpen(view({ kind: "cancelled", moved: true }))]).toEqual([true, true, false, false]);
  });

  it("grants step 2 the confirmed amount and room for its fee, never the moved total", () => {
    expect(finishCap(view({ kind: "ready" }))).toBe(25_000_000 + 10_000);
    expect(finishCap({ amountDuffs: 1_000, step2FeeDuffs: 5_000 })).toBe(1_000 + 50_000);
  });
});

describe("SendRouteFlow", () => {
  it("runs one call at a time and keeps a refusal for its route", async () => {
    let release: () => void = () => {};
    const api = {
      sendRouteCancel: vi.fn(() => new Promise((resolve) => { release = () => resolve(view({ kind: "cancelled", moved: true })); })),
      sendRouteDismiss: vi.fn(() => Promise.reject(refused("open"))),
    } as unknown as SendRouteApi;
    const flow = new SendRouteFlow(api, "w");
    const first = flow.cancel(view({ kind: "ready" }));
    expect(flow.busy).toBe("cancel");
    expect(await flow.dismiss(view({ kind: "ready" }))).toBeNull();
    expect(api.sendRouteDismiss).not.toHaveBeenCalled();
    release();
    expect((await first)?.state).toEqual({ kind: "cancelled", moved: true });
    expect(await flow.dismiss(view({ kind: "ready" }))).toBeNull();
    expect(flow.error).toEqual({ id: "r1", call: "dismiss", error: refused("open") });
    flow.clearError();
    expect(flow.error).toBeNull();
  });
});
