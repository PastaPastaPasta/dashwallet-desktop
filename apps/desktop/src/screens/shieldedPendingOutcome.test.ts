// A Shielded spend that comes back pending while an earlier move's Shielded estimate is still live: the
// result says so, never "Added to Shielded".

import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { NetworkInfo, ShieldedSpendOutcome } from "../api/generated/types";
import { ShieldedFlow, type ShieldedApi, type ShieldedKind } from "../shielded/flow";
import { ShieldedBody } from "./ShieldedSheet";
import { inSheet, renderWith } from "./testMarkup";

const estimate = vi.hoisted(() => ({ live: true }));
vi.mock("../api/queries", async (original) => ({
  ...(await original<typeof import("../api/queries")>()),
  useShieldedEstimate: () => (estimate.live ? { duffs: 50_000_000, settledAt: 0 } : null),
}));

const WALLET = "w";
const network = { kind: "testnet", dirName: "testnet", unitName: "tDASH" } as NetworkInfo;
const backend = new Proxy({}, { get: () => () => new Promise<never>(() => undefined) }) as Backend;
const pending: ShieldedSpendOutcome = { credits: "20000000000", balance: "0", to: "tdash1to", state: "pending", unresolved: null, pendingReason: { kind: "poolTooSmall", notes: 1, required: 10 } };

function result(kind: ShieldedKind, outcome: ShieldedSpendOutcome) {
  const flow = new ShieldedFlow(backend as unknown as ShieldedApi, WALLET);
  flow.open = true;
  flow.kind = kind;
  flow.request = kind === "send" ? { kind: "send", credits: "20000000000", to: "tdash1to", memo: null } : { kind: "out", credits: "20000000000" };
  flow.quotedAmountCredits = "20000000000";
  flow.step = "done";
  flow.result = { kind: "spend", outcome };
  return renderWith(backend, inSheet(createElement(ShieldedBody, { flow, walletId: WALLET, network, status: null })));
}

describe("a pending Shielded spend while an earlier move's estimate is live", () => {
  for (const kind of ["send", "out"] as const)
    it(`${kind}: shows the pending copy, not an arrival`, () => {
      estimate.live = true;
      const html = result(kind, pending);
      expect(html).toContain("Shielded pool too small");
      expect(html).not.toContain("Added to Shielded");
      expect(html).not.toContain("was added to Shielded");
      expect(html).not.toContain("On its way");
      expect(html).not.toContain("will arrive");
    });

  it("a done send still reads as sent", () => {
    estimate.live = true;
    const html = result("send", { ...pending, state: "done", pendingReason: null });
    expect(html).not.toContain("Shielded pool too small");
    expect(html).not.toContain("Added to Shielded");
  });
});
