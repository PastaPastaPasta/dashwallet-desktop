import { describe, expect, it } from "vitest";
import type { SendRouteView } from "../api/generated/types";
import { isRouteLeg, isRouteRow, ROUTE_LATE_MS, routeAttention, routeIdOf, routeNeedsUser, routeRows } from "./routePending";

const NOW = 1_800_000_000_000;
const route = (o: Partial<SendRouteView> = {}): SendRouteView => ({
  id: "r1",
  source: "platform",
  recipient: "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf",
  amountDuffs: 25_000_000,
  step1Credits: "25100000000",
  step1FeeCredits: "100000000",
  step1ExpectedDuffs: 25_090_000,
  step2FeeDuffs: 226,
  ownAddress: "yOwn",
  createdAt: NOW / 1000 - 60,
  state: { kind: "ready" },
  arrivedDuffs: 25_090_000,
  step1Known: true,
  auto: { kind: "off" },
  ...o,
});

describe("a two-step payment is one pending payment", () => {
  it("is a history row while its legs run, To the recipient, for what the recipient gets", () => {
    const rows = routeRows([route(), route({ id: "r2", state: { kind: "moving" } }), route({ id: "r3", state: { kind: "sent", txid: "t" } }), route({ id: "r4", state: { kind: "cancelled", moved: true } })]);
    expect(rows.map((r) => r.txid)).toEqual(["route:r1", "route:r2"]);
    expect(rows[0]).toMatchObject({ amount: -25_000_000, address: "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf", status: { kind: "unconfirmed" }, timestamp: NOW / 1000 - 60 });
    expect(isRouteRow(rows[0])).toBe(true);
    expect(routeIdOf(rows[0])).toBe("r1");
  });

  it("hides step 1's own move while the payment is open: it is part of the one payment", () => {
    const routes = [route()];
    expect(isRouteLeg({ txid: "platform:moveToCore:a", address: "yOwn" }, routes)).toBe(true);
    expect(isRouteLeg({ txid: "platform:moveToCore:a", address: "yOther" }, routes)).toBe(false);
    expect(isRouteLeg({ txid: "platform:moveToCore:a", address: "yOwn" }, [route({ state: { kind: "sent", txid: "t" } })])).toBe(false);
    // A Core row at the route's address (the funds arriving) is the wallet's own history.
    expect(isRouteLeg({ txid: "ab".repeat(32), address: "yOwn" }, routes)).toBe(false);
  });
});

describe("only the user can finish what their Start didn't consent to", () => {
  it("needs the user only for a ready route the engine won't send itself", () => {
    expect(routeNeedsUser(route(), NOW, false)).toBe(true);
    expect(routeNeedsUser(route({ auto: { kind: "armed" } }), NOW, false)).toBe(false);
    expect(routeNeedsUser(route({ state: { kind: "moving" } }), NOW, false)).toBe(false);
  });
});

describe("Home asks for attention only for a payment in trouble", () => {
  it("never for one on its way, armed or waiting for the user", () => {
    for (const v of [route(), route({ auto: { kind: "armed" } }), route({ state: { kind: "moving" } })]) expect(routeAttention(v, NOW, false)).toBeNull();
  });

  it("step 1 didn't go through", () => {
    expect(routeAttention(route({ state: { kind: "notMoved" } }), NOW, false)).toBe("notMoved");
  });

  it("step 2 refused, by its own try or the user's Finish: never hidden as pending", () => {
    expect(routeAttention(route({ auto: { kind: "refused", error: { code: "send.broadcast_rejected", message: "fixture: no", data: null } as never } }), NOW, false)).toBe("refused");
    expect(routeAttention(route(), NOW, true)).toBe("refused");
    expect(routeNeedsUser(route(), NOW, true)).toBe(false);
  });

  it("less arrived than it pays", () => {
    expect(routeAttention(route({ arrivedDuffs: 0 }), NOW, false)).toBe("short");
  });

  it("taking far longer than it should, counted from its Start (it survives a restart)", () => {
    expect(routeAttention(route({ state: { kind: "moving" }, createdAt: (NOW - ROUTE_LATE_MS) / 1000 }), NOW, false)).toBe("late");
    expect(routeAttention(route({ createdAt: (NOW - ROUTE_LATE_MS) / 1000 }), NOW, false)).toBe("late");
  });

  it("nothing once it ended well or was cancelled", () => {
    expect(routeAttention(route({ state: { kind: "sent", txid: "t" } }), NOW, true)).toBeNull();
    expect(routeAttention(route({ state: { kind: "cancelled", moved: true } }), NOW, false)).toBeNull();
  });
});
