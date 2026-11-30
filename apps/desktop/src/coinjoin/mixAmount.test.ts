import { describe, expect, it, vi } from "vitest";
import type { CoinJoinLimits } from "../api/generated/CoinJoinLimits";
import type { CoinJoinSettings } from "../api/generated/CoinJoinSettings";
import type { CoinJoinStatus } from "../api/generated/CoinJoinStatus";
import { MixAmountFlow, mixAmountCheck, type MixAmountApi } from "./mixAmount";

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

const status = (mixedBalance = 0, mixingBalance = 0, state: CoinJoinStatus["state"] = "idle", unavailable: CoinJoinStatus["unavailable"] = null): CoinJoinStatus =>
  ({
    walletId: "w",
    state,
    stopReason: null,
    unavailable,
    balances: {
      anonymizable: 0,
      denominated: mixedBalance + mixingBalance,
      normalizedAnonymized: mixedBalance,
      fullyMixed: mixedBalance,
      poolBalance: mixedBalance + mixingBalance,
      mixedBalance,
      mixingBalance,
      used: mixedBalance + mixingBalance > 0,
      mixableUnfinished: mixingBalance,
      coinjoinAccount: 0,
      heldFromMixing: 0,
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
  it("raises the target in whole Dash to cover Mixed plus Mixing plus the amount", () => {
    expect(mixAmountCheck(COIN / 2, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ ok: { targetDash: 2, coverDuffs: COIN / 2, roundedUpDuffs: 1.5 * COIN } });
    expect(mixAmountCheck(2.5 * COIN, 5 * COIN, status(COIN, COIN / 2), settings(), LIMITS, fmt)).toEqual({ ok: { targetDash: 4, coverDuffs: 4 * COIN, roundedUpDuffs: 0 } });
  });

  it("keeps an already higher target", () => {
    expect(mixAmountCheck(COIN, 5 * COIN, status(), settings(1000), LIMITS, fmt)).toMatchObject({ ok: { targetDash: 1000 } });
  });

  it("refuses above the spendable Core balance and below the mixer minimum", () => {
    expect(mixAmountCheck(6 * COIN, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `Not enough in your Dash wallet: ${fmt(5 * COIN)} available to mix.` });
    expect(mixAmountCheck(100_000, 5 * COIN, status(), settings(), LIMITS, fmt)).toEqual({ text: `CoinJoin requires at least ${fmt(140_001)} to use.` });
    expect(mixAmountCheck(COIN, 0, status(), settings(), LIMITS, fmt)).toEqual({ text: "Nothing in your Dash wallet to mix yet." });
  });

  it("refuses past CoinJoin's maximum target, naming how much more it can take", () => {
    const limits = { ...LIMITS, maxAmountDash: 3 };
    expect(mixAmountCheck(3 * COIN, 10 * COIN, status(COIN), settings(), limits, fmt)).toEqual({ text: `CoinJoin can mix at most ${fmt(2 * COIN)} more. Enter that much or less.` });
  });

  it("refuses while CoinJoin is off or the wallet is watch-only", () => {
    expect(mixAmountCheck(COIN, 5 * COIN, status(0, 0, "idle", { kind: "disabled" }), settings(), LIMITS, fmt)).toEqual({ text: "CoinJoin is turned off in Settings ▸ CoinJoin." });
    expect(mixAmountCheck(COIN, 5 * COIN, status(0, 0, "idle", { kind: "watchOnly" }), settings(), LIMITS, fmt)).toEqual({ text: "Watch-only wallets cannot mix." });
  });
});

describe("mix an amount: the move", () => {
  const api = (over: Partial<MixAmountApi> = {}): MixAmountApi => ({
    coinjoinSettings: vi.fn(async () => settings()),
    coinjoinLimits: vi.fn(async () => LIMITS),
    coinjoinStatus: vi.fn(async () => status()),
    setCoinjoinSettings: vi.fn(async () => null),
    startMixing: vi.fn(async () => null),
    ...over,
  });

  it("raises the target and starts the mixer when it is off", async () => {
    const a = api();
    const flow = new MixAmountFlow(a, "w");
    await expect(flow.start(2.5 * COIN, 5 * COIN, fmt)).resolves.toBe(true);
    expect(a.setCoinjoinSettings).toHaveBeenCalledWith({ ...settings(), targetAmountDash: 3 });
    expect(a.startMixing).toHaveBeenCalledWith("w");
    expect(flow.started).toBe(true);
  });

  it("extends a running session without starting it again, and does not lower its target", async () => {
    const a = api({
      coinjoinSettings: vi.fn(async () => settings(1000)),
      coinjoinStatus: vi.fn(async () => status(COIN, COIN, "mixing")),
    });
    const flow = new MixAmountFlow(a, "w");
    await expect(flow.start(COIN, 5 * COIN, fmt)).resolves.toBe(true);
    expect(a.setCoinjoinSettings).not.toHaveBeenCalled();
    expect(a.startMixing).not.toHaveBeenCalled();
  });

  it("says plainly why the mixer cannot take the amount and starts nothing", async () => {
    const a = api();
    const flow = new MixAmountFlow(a, "w");
    await expect(flow.start(9 * COIN, 5 * COIN, fmt)).resolves.toBe(false);
    expect(flow.problem).toBe(`Not enough in your Dash wallet: ${fmt(5 * COIN)} available to mix.`);
    expect(a.setCoinjoinSettings).not.toHaveBeenCalled();
    expect(a.startMixing).not.toHaveBeenCalled();
  });
});
