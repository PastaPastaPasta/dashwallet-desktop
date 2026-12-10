// Pay ▸ the two-step payment's words and model: what each state says, how a refusal reads, the
// step-2 grant's room, and that the flow runs one call at a time.

import { describe, expect, it, vi } from "vitest";
import type { SendRouteView } from "../../api/generated/types";
import { appError } from "../../onboarding/testWorld";
import { finishCap, routeErrorText, routeOpen, routeText, SendRouteFlow, type SendRouteApi } from "./sendRouteFlow";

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
});
const amount = (d: number) => `${d / 1e8} tDASH`;
const refused = (reason: string) => appError("send.route_refused", { kind: "reason", reason });

describe("two-step payment words", () => {
  it("says each state, and that a cancel keeps moved funds in the Dash wallet", () => {
    expect(routeText(view({ kind: "moving" }), amount)).toEqual({ title: "0.25 tDASH from your Platform balance", text: "Step 1: moving the funds to your Dash wallet. This can take a few minutes." });
    expect(routeText(view({ kind: "ready" }, "shielded"), amount).title).toBe("0.25 tDASH from your Shielded balance");
    expect(routeText(view({ kind: "ready" }), amount).text).toBe("The funds are in your Dash wallet. Finish to send them to the recipient.");
    expect(routeText(view({ kind: "sent", txid: "ab" }), amount).text).toBe("Sent. The recipient was paid from your Dash wallet.");
    expect(routeText(view({ kind: "notMoved" }), amount).text).toBe("Step 1 didn't go through. Nothing was sent, and the funds stayed where they were.");
    expect(routeText(view({ kind: "cancelled", moved: true }), amount).text).toBe("Cancelled. The funds stay in your Dash wallet; nothing was sent to the recipient.");
    expect(routeText(view({ kind: "cancelled", moved: false }), amount).text).toBe("Cancelled. Nothing was moved or sent.");
  });

  it("never says credits", () => {
    const states: SendRouteView["state"][] = [{ kind: "moving" }, { kind: "ready" }, { kind: "sent", txid: "ab" }, { kind: "notMoved" }, { kind: "cancelled", moved: true }, { kind: "cancelled", moved: false }];
    for (const s of states) expect(Object.values(routeText(view(s), amount)).join(" ")).not.toMatch(/credit/i);
  });

  it("reads each refusal", () => {
    const credits = (c: string) => c;
    expect(routeErrorText(refused("open"), credits)).toBe("Another two-step payment is still open. Finish or cancel it first.");
    expect(routeErrorText(refused("changed"), credits)).toBe("The fees changed. Check the amounts and start again.");
    expect(routeErrorText(refused("moving"), credits)).toBe("Step 1: moving the funds to your Dash wallet. This can take a few minutes.");
    expect(routeErrorText(refused("sent"), credits)).toBe("Sent. The recipient was paid from your Dash wallet.");
    expect(routeErrorText(refused("whatever"), credits)).toBe("This step can't run now. Try again in a moment.");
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
    expect(flow.error).toEqual({ id: "r1", error: refused("open") });
    flow.clearError();
    expect(flow.error).toBeNull();
  });
});
