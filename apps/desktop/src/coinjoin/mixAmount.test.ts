import { describe, expect, it, vi } from "vitest";
import type { Balances, CoinJoinLimits, CoinJoinSettings, CoinJoinStatus, WalletSummary } from "../api/generated/types";
import { MixAmountFlow, mixableCore, mixAmountCheck, mixAmountMax, mixCore, type MixAmountApi } from "./mixAmount";
import { appError } from "../onboarding/testWorld";
import { actionFailureText, CoinJoinText } from "./model";

const COIN = 100_000_000;
const fmt = (duffs: number) => `${(duffs / COIN).toFixed(8)} tDASH`;

const LIMITS: CoinJoinLimits = {
  denominations: [1_000_010_000, 100_001_000, 10_000_100, 1_000_010, 100_001],
  minMixingBalance: 140_001,
  collateralAmount: 10_000,
  maxCollateralAmount: 40_000,
  minRounds: 2,
  maxRounds: 16,
  minSessions: 1,
  maxSessions: 10,
  minAmountDash: 2,
  maxAmountDash: 21_000_000,
  minDenoms: 10,
  maxDenoms: 100_000,
  defaults: { enabled: true, multiSession: false, maxSessions: 4, rounds: 4, targetAmountDash: 1000, denomsGoal: 50, denomsHardCap: 300 },
};

const settings = (targetAmountDash = 2): CoinJoinSettings => ({ enabled: true, multiSession: false, maxSessions: 4, rounds: 4, targetAmountDash, denomsGoal: 50, denomsHardCap: 300 });

const status = ({ fullyMixed = 0, mixingBalance = 0, mixableUnfinished = 0, plainMixable = 1000 * COIN, state = "idle", unavailable = null }: Partial<Pick<CoinJoinStatus["balances"], "fullyMixed" | "mixingBalance" | "mixableUnfinished" | "plainMixable"> & Pick<CoinJoinStatus, "state" | "unavailable">> = {}): CoinJoinStatus =>
  ({
    walletId: "w",
    state,
    stopReason: null,
    unavailable,
    balances: {
      anonymizable: 0,
      denominated: fullyMixed + mixableUnfinished,
      normalizedAnonymized: fullyMixed,
      fullyMixed,
      poolBalance: fullyMixed + mixingBalance,
      mixedBalance: fullyMixed,
      mixingBalance,
      used: fullyMixed + mixingBalance > 0,
      mixableUnfinished,
      coinjoinAccount: 0,
      heldFromMixing: 0,
      plainMixable,
    },
    progress: { overallPercent: 0, denominatedPercent: 0, partiallyMixedPercent: 0, mixedPercent: 0, averageRounds: 0 },
    amountAndRounds: { amount: 0, rounds: 4, insufficientInputs: false },
    submittedDenominations: [],
    sessions: [],
    status: { kind: "idle" },
    queueSize: 0,
    keysLeft: null,
  }) as CoinJoinStatus;

describe("mix an amount: the bounds said plainly before the move starts", () => {
  it("raises the target in whole Dash to cover fully mixed and mixable balances plus the amount", () => {
    expect(mixAmountCheck(2 * COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ ok: { targetDash: 2, coverDuffs: 2 * COIN, maxCoreDuffs: 5 * COIN } });
    expect(mixAmountCheck(3 * COIN, 5 * COIN, status({ fullyMixed: COIN, mixingBalance: COIN / 2, mixableUnfinished: COIN / 2 }), settings(), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 5, coverDuffs: 4.5 * COIN } });
  });

  it("with the mixer off, sets the default 1,000 DASH target down to the cover, so only the amount mixes", () => {
    expect(mixAmountCheck(5 * COIN, 50 * COIN, status(), settings(1000), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 5, coverDuffs: 5 * COIN } });
    expect(mixAmountCheck(4 * COIN, 50 * COIN, status({ fullyMixed: COIN, mixableUnfinished: COIN / 4 }), settings(1000), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 6, coverDuffs: 5.25 * COIN } });
  });

  it("keeps a higher target only while the mixer runs, whose earmark Mixing already counts", () => {
    const running = status({ fullyMixed: COIN, mixingBalance: COIN, mixableUnfinished: COIN, state: "mixing" });
    expect(mixAmountCheck(COIN, 5 * COIN, running, settings(1000), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 1000, coverDuffs: 3 * COIN } });
    expect(mixAmountCheck(COIN, 5 * COIN, running, settings(2), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 3, coverDuffs: 3 * COIN } });
  });

  it("counts plain funds already earmarked by a running target", () => {
    const running = status({ state: "mixing", mixingBalance: 10 * COIN, mixableUnfinished: 2 * COIN });
    running.balances.poolBalance = 2 * COIN;
    running.balances.mixedBalance = 0;
    expect(mixAmountCheck(3 * COIN, 12 * COIN, running, settings(10), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 13, coverDuffs: 13 * COIN } });
  });

  it("counts only fully mixed and mixable unfinished balances in the cover", () => {
    expect(mixAmountCheck(COIN, 10 * COIN, status({ fullyMixed: 2 * COIN, mixingBalance: 5 * COIN, mixableUnfinished: 3 * COIN }), settings(), LIMITS, fmt)).toMatchObject({
      ok: { targetDash: 6, coverDuffs: 6 * COIN },
    });
  });

  it("bounds the move using the rounded funding gap, one extra denomination and collateral", () => {
    const existing = status({ fullyMixed: COIN, mixableUnfinished: COIN / 2 });
    expect(mixAmountCheck(14 * COIN, 50 * COIN, existing, settings(), LIMITS, fmt)).toMatchObject({
      ok: { targetDash: 16, maxCoreDuffs: 2_450_050_000 },
    });
    expect(mixAmountCheck(14 * COIN, 20 * COIN, existing, settings(), LIMITS, fmt)).toMatchObject({
      ok: { maxCoreDuffs: 20 * COIN },
    });
  });

  it("refuses a change of the shared target while another wallet mixes, and allows the same target", () => {
    expect(mixAmountCheck(5 * COIN, 50 * COIN, status(), settings(1000), LIMITS, fmt, true)).toEqual({
      text: `Another wallet is mixing toward ${fmt(1000 * COIN)}. Stop mixing there first.`,
    });
    expect(mixAmountCheck(5 * COIN, 50 * COIN, status(), settings(5), LIMITS, fmt, true)).toMatchObject({ ok: { targetDash: 5 } });
  });

  it("takes whole Dash only, and no less than makes the engine's smallest target; each refusal names an amount it takes", () => {
    expect(mixAmountCheck(COIN / 100, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `Mix whole Dash, such as ${fmt(2 * COIN)}.` });
    expect(mixAmountCheck(30.5 * COIN, 30.19 * COIN, status({ plainMixable: 30.19 * COIN }), settings(), LIMITS, fmt)).toEqual({ text: `Mix whole Dash, such as ${fmt(30 * COIN)}.` });
    expect(mixAmountCheck(31 * COIN, 30.19 * COIN, status({ plainMixable: 30.19 * COIN }), settings(), LIMITS, fmt)).toEqual({ text: `Not enough Dash: ${fmt(30 * COIN)} available to mix.` });
    expect(mixAmountCheck(COIN / 2, 5 * COIN, status(), settings(), LIMITS, fmt, false, COIN)).toEqual({ text: `Mix whole Dash, such as ${fmt(2 * COIN)}.` });
    expect(mixAmountCheck(COIN / 2, 5 * COIN, status({ plainMixable: 0 }), settings(), LIMITS, fmt)).toEqual({ text: "No Dash to mix yet." });
    expect(mixAmountCheck(2.5 * COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `Mix whole Dash, such as ${fmt(3 * COIN)}.` });
    expect(mixAmountCheck(COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `You need at least ${fmt(2 * COIN)} to mix.` });
    // Coins already in CoinJoin count toward the smallest target.
    expect(mixAmountCheck(COIN, 5 * COIN, status({ fullyMixed: COIN }), settings(), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 2, coverDuffs: 2 * COIN } });
    expect(mixAmountMax(5.7 * COIN, status(), settings(), LIMITS, false)).toBe(5 * COIN);
  });

  it("refuses while mixing is stopping", () => {
    expect(mixAmountCheck(COIN, 5 * COIN, status({ state: "stopping" }), settings(), LIMITS, fmt)).toEqual({ text: "Mixing is stopping. Try again in a moment." });
  });

  it("refuses above the spendable Core balance and below the mixer minimum", () => {
    expect(mixAmountCheck(6 * COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `Not enough Dash: ${fmt(5 * COIN)} available to mix.` });
    expect(mixAmountCheck(COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `You need at least ${fmt(2 * COIN)} to mix.` });
    expect(mixAmountCheck(COIN, 0, status(), settings(), LIMITS, fmt)).toEqual({ text: "No Dash to mix yet." });
  });

  it("has no Core bound until the balance, the status and the plain spendable read are all in", () => {
    const balance: Balances = { confirmed: 5 * COIN, unconfirmed: 0, restoreHeld: 0, immature: 0, locked: 0, total: 5 * COIN, coinjoin: 0, withheld: 0, catchingUp: false, heldUnfinished: 0, heldUnvalued: 0, heldAwaiting: false };
    expect(mixCore(balance, status(), undefined)).toBeNull();
    expect(mixCore(undefined, status(), 5 * COIN)).toBeNull();
    expect(mixCore(balance, undefined, 5 * COIN)).toBeNull();
    expect(mixCore(balance, status(), 4 * COIN)).toBe(4 * COIN);
  });

  it("bounds the amount by the plain funds the mixer can fund from, not the whole Dash wallet", () => {
    const some = status({ plainMixable: 3 * COIN });
    expect(mixAmountCheck(4 * COIN, 5 * COIN, some, settings(), LIMITS, fmt)).toEqual({ text: `Not enough Dash: ${fmt(3 * COIN)} available to mix.` });
    expect(mixAmountCheck(3 * COIN, 5 * COIN, some, settings(), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 3 } });
    expect(mixAmountCheck(COIN, 5 * COIN, status({ plainMixable: 0 }), settings(), LIMITS, fmt)).toEqual({ text: "No Dash to mix yet." });
    expect(mixableCore(5 * COIN, some)).toBe(3 * COIN);
  });

  it("leaves out of the bound what a running target already sets aside", () => {
    const running = status({ state: "mixing", mixingBalance: 10 * COIN, mixableUnfinished: 2 * COIN, plainMixable: 10 * COIN });
    running.balances.poolBalance = 2 * COIN;
    running.balances.mixedBalance = 0;
    expect(mixableCore(12 * COIN, running)).toBe(2 * COIN);
    expect(mixAmountCheck(3 * COIN, 12 * COIN, running, settings(10), LIMITS, fmt)).toEqual({ text: `Not enough Dash: ${fmt(2 * COIN)} available to mix.` });
  });

  it("refuses past CoinJoin's maximum target, naming how much more it can take", () => {
    const limits = { ...LIMITS, maxAmountDash: 3 };
    expect(mixAmountCheck(3 * COIN, 10 * COIN, status({ fullyMixed: COIN, mixingBalance: 2 * COIN }), settings(), limits, fmt)).toEqual({ text: `You can mix at most ${fmt(2 * COIN)} more.` });
  });

  it("refuses while CoinJoin is off or the wallet is watch-only", () => {
    expect(mixAmountCheck(COIN, 5 * COIN, status({ unavailable: { kind: "disabled" } }), settings(), LIMITS, fmt)).toEqual({ text: "CoinJoin is turned off in Settings ▸ CoinJoin." });
    expect(mixAmountCheck(COIN, 5 * COIN, status({ unavailable: { kind: "watchOnly" } }), settings(), LIMITS, fmt)).toEqual({ text: "Watch-only wallets cannot mix." });
  });
});

describe("mix an amount: the move", () => {
  const wallets = (...ids: string[]) => ids.map((walletId) => ({ walletId, watchOnly: false }) as WalletSummary);
  const api = (over: Partial<MixAmountApi> = {}): MixAmountApi => {
    let stored = settings();
    return {
      coinjoinSettings: vi.fn(async () => stored),
      coinjoinLimits: vi.fn(async () => LIMITS),
      coinjoinStatus: vi.fn(async () => status()),
      setMixingTarget: vi.fn(async (_walletId: string, targetAmountDash: number) => {
        stored = { ...stored, targetAmountDash };
        return null;
      }),
      startMixing: vi.fn(async () => null),
      listWallets: vi.fn(async () => wallets("w")),
      ...over,
    };
  };
  const typed = (a: MixAmountApi, text: string) => {
    const flow = new MixAmountFlow(a, "w");
    flow.setText(text);
    return flow;
  };

  it("raises the target and starts the mixer when it is off", async () => {
    const a = api();
    const flow = typed(a, "3");
    await expect(flow.start(3 * COIN, 5 * COIN, fmt)).resolves.toBe(true);
    expect(a.setMixingTarget).toHaveBeenCalledWith("w", 3);
    expect(a.startMixing).toHaveBeenCalledWith("w");
    expect(flow.started).toBe(true);
  });

  it("extends a running session without starting it again, and does not lower its target", async () => {
    const a = api({
      coinjoinSettings: vi.fn(async () => settings(1000)),
      coinjoinStatus: vi.fn(async () => status({ fullyMixed: COIN, mixingBalance: COIN, mixableUnfinished: COIN, state: "mixing" })),
    });
    const flow = typed(a, "1");
    await expect(flow.start(COIN, 5 * COIN, fmt)).resolves.toBe(true);
    expect(a.setMixingTarget).not.toHaveBeenCalled();
    expect(a.startMixing).not.toHaveBeenCalled();
  });

  it("says plainly why the mixer cannot take the amount and starts nothing", async () => {
    const a = api();
    const flow = typed(a, "9");
    await expect(flow.start(9 * COIN, 5 * COIN, fmt)).resolves.toBe(false);
    expect(flow.problem).toBe(`Not enough Dash: ${fmt(5 * COIN)} available to mix.`);
    expect(a.setMixingTarget).not.toHaveBeenCalled();
    expect(a.startMixing).not.toHaveBeenCalled();
  });

  it("with the default 1,000 DASH target and the mixer off, sets the target to the amount's cover before starting", async () => {
    const a = api({ coinjoinSettings: vi.fn(async () => settings(1000)) });
    await expect(typed(a, "5").start(5 * COIN, 50 * COIN, fmt)).resolves.toBe(true);
    expect(a.setMixingTarget).toHaveBeenCalledWith("w", 5);
    expect(a.startMixing).toHaveBeenCalledWith("w");
  });

  it("clears the amount once mixing starts, and a second Start without a fresh entry changes nothing", async () => {
    const a = api();
    const flow = typed(a, "3");
    await flow.start(3 * COIN, 5 * COIN, fmt);
    expect([flow.text, flow.started, flow.problem]).toEqual(["", true, null]);
    await expect(flow.start(3 * COIN, 5 * COIN, fmt)).resolves.toBe(false);
    expect(a.setMixingTarget).toHaveBeenCalledTimes(1);
    expect(a.startMixing).toHaveBeenCalledTimes(1);
    expect(flow.started).toBe(true);
  });

  it("puts the target back when the mixer does not start", async () => {
    const locked = appError("coinjoin.vault_locked");
    const a = api({ startMixing: vi.fn(async () => Promise.reject(locked)) });
    const flow = typed(a, "3");
    await expect(flow.start(3 * COIN, 5 * COIN, fmt)).resolves.toBe(false);
    expect(a.setMixingTarget).toHaveBeenNthCalledWith(1, "w", 3);
    expect(a.setMixingTarget).toHaveBeenNthCalledWith(2, "w", 2);
    expect(flow.problem).toBe(CoinJoinText.vaultLocked);
    expect(actionFailureText(locked, fmt)).toBe(CoinJoinText.vaultLocked);
    expect([flow.text, flow.started]).toEqual(["3", false]);
  });

  it("leaves a target changed meanwhile by someone else", async () => {
    const a = api({
      coinjoinSettings: vi.fn().mockResolvedValueOnce(settings()).mockResolvedValueOnce(settings(7)),
      startMixing: vi.fn(async () => Promise.reject(new Error("boom"))),
    });
    await typed(a, "3").start(3 * COIN, 5 * COIN, fmt);
    expect(a.setMixingTarget).toHaveBeenCalledTimes(1);
  });

  it("says the target stayed changed when putting it back fails too", async () => {
    const a = api({
      coinjoinSettings: vi.fn().mockResolvedValueOnce(settings()).mockResolvedValueOnce(settings(3)),
      startMixing: vi.fn(async () => Promise.reject(new Error("boom"))),
      setMixingTarget: vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(appError("coinjoin.mixing_active")),
    });
    const flow = typed(a, "3");
    await flow.start(3 * COIN, 5 * COIN, fmt);
    expect(flow.problem).toContain(`Mixing target set to ${fmt(3 * COIN)}.`);
  });

  it("refuses before anything starts while another wallet mixes and the target would change", async () => {
    const a = api({
      coinjoinSettings: vi.fn(async () => settings(1000)),
      listWallets: vi.fn(async () => wallets("w", "other")),
      coinjoinStatus: vi.fn(async (id: string) => status({ state: id === "other" ? "mixing" : "idle" })),
    });
    const flow = typed(a, "5");
    await expect(flow.start(5 * COIN, 50 * COIN, fmt)).resolves.toBe(false);
    expect(flow.problem).toContain("Another wallet is mixing");
    expect(a.setMixingTarget).not.toHaveBeenCalled();
    expect(a.startMixing).not.toHaveBeenCalled();
  });

  it("says another wallet mixes when the engine refuses the target after the check, and starts nothing", async () => {
    const a = api({ setMixingTarget: vi.fn(async () => Promise.reject(appError("coinjoin.mixing_active"))) });
    const flow = typed(a, "3");
    await expect(flow.start(3 * COIN, 5 * COIN, fmt)).resolves.toBe(false);
    expect(flow.problem).toContain("Another wallet is mixing");
    expect(a.startMixing).not.toHaveBeenCalled();
  });

  it("a reset form says nothing of a start that was running when it was left", async () => {
    let release!: () => void;
    const a = api({ startMixing: vi.fn(() => new Promise<null>((r) => (release = () => r(null)))) });
    const flow = typed(a, "3");
    const run = flow.start(3 * COIN, 5 * COIN, fmt);
    await vi.waitFor(() => expect(a.startMixing).toHaveBeenCalled());
    flow.reset();
    release();
    await expect(run).resolves.toBe(false);
    expect([flow.text, flow.started, flow.problem, flow.busy]).toEqual(["", false, null, false]);
  });
});
