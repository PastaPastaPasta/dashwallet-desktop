// The fixture's stopped-mixing and Mixing card scenarios read as Home's Mixing tile, its info sheet
// and the Mixing card should show them: Resume mixing or why not, the masternode's line, and a
// percentage that is the amount mixed of the target.

import { describe, expect, it } from "vitest";
import { coinjoinView, resumeView } from "../coinjoin/model";
import { corePools } from "../format/homeBalance";
import { coinjoinStatusOf } from "./coinjoin";
import { buildWorld, type ScenarioName } from "./scenarios";

const amount = (duffs: number) => `${(duffs / 1e8).toFixed(8)} tDASH`;

function read(name: ScenarioName) {
  const world = buildWorld(name);
  const wallet = world.wallets[0];
  const status = coinjoinStatusOf(world, wallet);
  const balances = wallet.summary.balances!;
  const view = coinjoinView({ status, readFailed: false, amount, masked: null, now: 0 });
  const resume = resumeView(status, { lock: world.lock.state, syncing: balances.catchingUp, amount, masked: null });
  return { status, view, resume, mixingTile: corePools(balances, status).mixing };
}

describe("stopped-mixing scenarios: Home's Mixing tile is there, and says Resume mixing or why not", () => {
  it.each([
    ["coinjoin-resume", "resume", null],
    ["coinjoin-resume-syncing", "resume", "The wallet is still syncing. Mixing resumes now and takes its next step once syncing finishes."],
    ["coinjoin-resume-disabled", "settings", "CoinJoin is turned off in Settings ▸ CoinJoin."],
    ["coinjoin-resume-too-little", "tooLittle", "CoinJoin requires at least 0.00140001 tDASH to use."],
    [
      "coinjoin-resume-held",
      "held",
      "0.20000200 tDASH is still held from an earlier mixing round, and there is nothing else to mix. Return it to Core on the CoinJoin page, then resume mixing.",
    ],
  ] as const)("%s: %s", (name, kind, reason) => {
    const r = read(name);
    expect(r.status.state).toBe("idle");
    expect(r.mixingTile).toBeGreaterThan(0);
    expect(r.resume).toMatchObject({ kind, reason });
  });

  it("held coins beside coins mixing can use still resume (the Return to Core scenario)", () => {
    const r = read("coinjoin-held");
    expect(r.status.balances.heldFromMixing).toBeGreaterThan(0);
    expect(r.resume?.kind).toBe("resume");
  });
});

describe("the Mixing card's line and percentage", () => {
  it("no error from the masternode: no line", () => {
    expect(read("coinjoin-pool-ok").view).toMatchObject({ state: "mixing", line: null });
  });

  it("a session that ended unfinished: plain words, not Core's text", () => {
    expect(read("coinjoin-pool-problem").view.line).toBe("A mixing session ended before it finished. Mixing tries again on its own.");
  });

  it("partly mixed coins and none fully mixed: 0 %, as the amount says, while dash-qt's completion is 14 %", () => {
    const r = read("coinjoin-partly-mixed");
    expect(r.status.progress.overallPercent).toBeCloseTo(14.3);
    expect(r.status.balances.fullyMixed).toBe(0);
    expect(r.view).toMatchObject({ state: "mixing", percent: 0, progressed: true });
    expect(r.view.mixed).toMatch(/^0\.00000000 tDASH of /);
  });

  it("partly and fully mixed: the percentage is the mixed amount of the target", () => {
    for (const name of ["coinjoin-mixing", "coinjoin-finished"] as const) {
      const { view, status } = read(name);
      const target = status.amountAndRounds.amount;
      expect(view.percent, name).toBe(Math.floor((Math.min(status.balances.fullyMixed, target) * 100) / target));
    }
    expect(read("coinjoin-finished").view.percent).toBe(100);
  });
});
