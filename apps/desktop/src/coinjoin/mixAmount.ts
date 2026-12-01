// "Mix an amount": an internal move from the Dash wallet (Core) to
// Mixing for an amount the user enters. It sets the network's CoinJoin
// target balance to cover the fully mixed balance, unfinished mixable
// denominations and the entered amount, then starts the mixer if it is off. With the mixer off the
// target is set to that cover even when a higher one is stored, so the
// move mixes the amount and not the whole wallet; only a running mix
// keeps a higher target, whose earmark Mixing already counts. The
// target is one setting for every wallet on the network: while
// another wallet mixes, a move that would change it is refused. The
// amount shows as Mixing until its coins are fully mixed, then as
// Mixed (format/homeBalance.ts). The bounds are the settings check's
// (model.ts `checkSettings`: the target is a whole number of Dash in
// the engine's range), plus the spendable Core balance and the
// mixer's minimum balance; each refusal says plainly, before
// anything starts, what the mixer cannot take.

import type { Backend } from "../api/backend";
import type { CoinJoinLimits } from "../api/generated/CoinJoinLimits";
import type { CoinJoinSettings } from "../api/generated/CoinJoinSettings";
import type { CoinJoinStatus } from "../api/generated/CoinJoinStatus";
import { t } from "../i18n";
import { Model } from "../onboarding/model";
import { actionFailureText, settingsFailureText } from "./model";

export type MixAmountApi = Pick<Backend, "coinjoinSettings" | "coinjoinLimits" | "coinjoinStatus" | "setCoinjoinSettings" | "startMixing" | "listWallets">;

const DUFFS_PER_DASH = 100_000_000;

export interface MixAmountPlan {
  /** The target balance to set (whole Dash): the cover, or a running mix's higher one. */
  targetDash: number;
  /** Fully mixed plus unfinished mixable denominations plus the entered amount, in duffs. */
  coverDuffs: number;
  /** Upper bound on the amount moved from Core when creating denominations and collateral. */
  maxCoreDuffs: number;
}

/** The entered amount checked plainly before the move starts. `othersMixing`: another wallet on
 * the network mixes, so the shared target must not change. */
export function mixAmountCheck(
  amountDuffs: number,
  coreDuffs: number,
  status: CoinJoinStatus,
  settings: CoinJoinSettings,
  limits: CoinJoinLimits,
  fmt: (duffs: number) => string,
  othersMixing = false,
): { ok: MixAmountPlan } | { text: string } {
  if (status.unavailable?.kind === "disabled") return { text: t("coinjoin.disabled") };
  if (status.unavailable?.kind === "watchOnly") return { text: t("coinjoin.watchOnly") };
  if (status.state === "stopping") return { text: t("coinjoin.mixAmount.stopping") };
  if (coreDuffs <= 0) return { text: t("coinjoin.mixAmount.noCore") };
  if (amountDuffs > coreDuffs) return { text: t("coinjoin.mixAmount.aboveCore", { amount: fmt(coreDuffs) }) };
  if (amountDuffs < limits.minMixingBalance) return { text: t("coinjoin.mixAmount.belowMinimum", { amount: fmt(limits.minMixingBalance) }) };
  const stock = status.balances.fullyMixed + status.balances.mixableUnfinished;
  const poolRest = Math.max(0, status.balances.poolBalance - status.balances.mixedBalance);
  const plainEarmark = status.state === "mixing" ? Math.max(0, status.balances.mixingBalance - poolRest) : 0;
  const coverDuffs = stock + plainEarmark + amountDuffs;
  const coverDash = Math.ceil(coverDuffs / DUFFS_PER_DASH);
  if (coverDash > limits.maxAmountDash) {
    const most = limits.maxAmountDash * DUFFS_PER_DASH - stock - plainEarmark;
    return { text: t("coinjoin.mixAmount.aboveMaximum", { amount: fmt(Math.max(0, most)) }) };
  }
  const fitted = Math.max(limits.minAmountDash, coverDash);
  const targetDash = status.state === "mixing" ? Math.max(settings.targetAmountDash, fitted) : fitted;
  if (othersMixing && targetDash !== settings.targetAmountDash) return { text: t("coinjoin.mixAmount.otherWalletMixing", { target: fmt(settings.targetAmountDash * DUFFS_PER_DASH) }) };
  const toDenominate = targetDash * DUFFS_PER_DASH - stock;
  const largestDenomination = Math.max(...limits.denominations);
  const maxCoreDuffs = Math.min(coreDuffs, toDenominate + largestDenomination + limits.maxCollateralAmount);
  return { ok: { targetDash, coverDuffs, maxCoreDuffs } };
}

/** Whether another open wallet on the network mixes (the target is shared by them all). */
export async function otherWalletsMixing(api: Pick<Backend, "listWallets" | "coinjoinStatus">, walletId: string): Promise<boolean> {
  const others = (await api.listWallets()).filter((w) => w.walletId !== walletId && !w.watchOnly);
  const states = await Promise.all(others.map((w) => api.coinjoinStatus(w.walletId)));
  return states.some((s) => s.state !== "idle");
}

export const MIX_AMOUNT_COPY = {
  get title() {
    return t("coinjoin.mixAmount.title");
  },
  get intro() {
    return t("coinjoin.mixAmount.intro");
  },
  get introTransfer() {
    return t("coinjoin.mixAmount.introTransfer");
  },
  get start() {
    return t("coinjoin.mixAmount.start");
  },
  get started() {
    return t("coinjoin.mixAmount.started");
  },
  targetLine: (target: string) => t("coinjoin.mixAmount.targetLine", { target }),
  maxCore: (amount: string) => t("coinjoin.mixAmount.maxCore", { amount }),
};

/** One wallet's mix-an-amount move in one place: the typed amount, and Start mixing. */
export class MixAmountFlow extends Model {
  text = "";
  busy = false;
  problem: string | null = null;
  started = false;
  /** The text Max last filled: discreet mode masks it while the field still holds it. */
  maxText: string | null = null;
  /** Bumped by `reset`: a start still running when the form was left says nothing there. */
  private generation = 0;

  constructor(
    private readonly api: MixAmountApi,
    private readonly walletId: string,
  ) {
    super();
  }

  setText(text: string, fromMax = false) {
    this.text = text;
    this.maxText = fromMax ? text : null;
    this.problem = null;
    this.started = false;
    this.changed();
  }

  /** A fresh form: the amount, its line and the last start's result are gone. */
  reset() {
    this.generation += 1;
    this.text = "";
    this.maxText = null;
    this.problem = null;
    this.started = false;
    this.changed();
  }

  /** Sets the target to cover `amountDuffs` and starts the mixer if it is off. `true` once mixing
   * runs and the form was not reset meanwhile; the amount is cleared then, so another start needs a
   * fresh entry. A failed start puts the target back. */
  async start(amountDuffs: number, coreDuffs: number, fmt: (duffs: number) => string): Promise<boolean> {
    if (this.busy || this.text.trim() === "") return false;
    const generation = this.generation;
    const here = () => generation === this.generation;
    this.busy = true;
    this.problem = null;
    this.started = false;
    this.changed();
    try {
      const [settings, limits, status, othersMixing] = await Promise.all([
        this.api.coinjoinSettings(),
        this.api.coinjoinLimits(),
        this.api.coinjoinStatus(this.walletId),
        otherWalletsMixing(this.api, this.walletId),
      ]);
      const check = mixAmountCheck(amountDuffs, coreDuffs, status, settings, limits, fmt, othersMixing);
      if (!("ok" in check)) {
        if (here()) this.problem = check.text;
        return false;
      }
      const target = check.ok.targetDash;
      if (target !== settings.targetAmountDash) {
        try {
          await this.api.setCoinjoinSettings({ ...settings, targetAmountDash: target });
        } catch (e) {
          if (here()) this.problem = settingsFailureText(e);
          return false;
        }
      }
      if (status.state === "idle") {
        try {
          await this.api.startMixing(this.walletId);
        } catch (e) {
          const restored = target === settings.targetAmountDash || (await restore(this.api, target, settings.targetAmountDash));
          const text = actionFailureText(e, fmt);
          if (here()) this.problem = restored ? text : `${text} ${t("coinjoin.mixAmount.targetKept", { target: fmt(target * DUFFS_PER_DASH) })}`;
          return false;
        }
      }
      if (!here()) return false;
      this.text = "";
      this.maxText = null;
      this.started = true;
      return true;
    } catch (e) {
      if (here()) this.problem = actionFailureText(e, fmt);
      return false;
    } finally {
      this.busy = false;
      this.changed();
    }
  }
}

/** Where the form is: Transfer's Dash wallet → Mixing, or the CoinJoin page. Each keeps its own amount. */
export type MixAmountPlace = "transfer" | "coinjoin";

/** Puts the target back to `before` on a fresh read, so a settings edit made meanwhile stays; `true` once it is back. */
async function restore(api: MixAmountApi, set: number, before: number): Promise<boolean> {
  try {
    const now = await api.coinjoinSettings();
    if (now.targetAmountDash === set) await api.setCoinjoinSettings({ ...now, targetAmountDash: before });
    return true;
  } catch {
    return false;
  }
}

const flows = new Map<string, MixAmountFlow>();

export function mixAmountFor(api: MixAmountApi, walletId: string, place: MixAmountPlace): MixAmountFlow {
  const key = `${place}:${walletId}`;
  let flow = flows.get(key);
  if (!flow) {
    flow = new MixAmountFlow(api, walletId);
    flows.set(key, flow);
  }
  return flow;
}

/** Tests: forget every flow (a fresh app). */
export function resetMixAmounts() {
  flows.clear();
}
