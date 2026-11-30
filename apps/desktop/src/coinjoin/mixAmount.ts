// "Mix an amount": an internal move from the Dash wallet (Core) to
// Mixing for an amount the user enters. It raises the network's
// CoinJoin target balance so it covers what is already Mixed and
// Mixing plus this amount, then starts the mixer if it is off. The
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

export type MixAmountApi = Pick<Backend, "coinjoinSettings" | "coinjoinLimits" | "coinjoinStatus" | "setCoinjoinSettings" | "startMixing">;

const DUFFS_PER_DASH = 100_000_000;

export interface MixAmountPlan {
  /** The target balance to set (whole Dash): the current one, or raised to cover the amount. */
  targetDash: number;
  /** Mixed plus Mixing plus the entered amount, in duffs: what the target covers. */
  coverDuffs: number;
  /** The target above the cover, in duffs: whole-Dash rounding (or an already higher target). */
  roundedUpDuffs: number;
}

/** The entered amount checked plainly before the move starts. */
export function mixAmountCheck(
  amountDuffs: number,
  coreDuffs: number,
  status: CoinJoinStatus,
  settings: CoinJoinSettings,
  limits: CoinJoinLimits,
  fmt: (duffs: number) => string,
): { ok: MixAmountPlan } | { text: string } {
  if (status.unavailable?.kind === "disabled") return { text: t("coinjoin.disabled") };
  if (status.unavailable?.kind === "watchOnly") return { text: t("coinjoin.watchOnly") };
  if (coreDuffs <= 0) return { text: t("coinjoin.mixAmount.noCore") };
  if (amountDuffs > coreDuffs) return { text: t("coinjoin.mixAmount.aboveCore", { amount: fmt(coreDuffs) }) };
  if (amountDuffs < limits.minMixingBalance) return { text: t("coinjoin.mixAmount.belowMinimum", { amount: fmt(limits.minMixingBalance) }) };
  const coverDuffs = status.balances.mixedBalance + status.balances.mixingBalance + amountDuffs;
  const coverDash = Math.ceil(coverDuffs / DUFFS_PER_DASH);
  const targetDash = Math.max(settings.targetAmountDash, limits.minAmountDash, coverDash);
  if (coverDash > limits.maxAmountDash) {
    const most = limits.maxAmountDash * DUFFS_PER_DASH - status.balances.mixedBalance - status.balances.mixingBalance;
    return { text: t("coinjoin.mixAmount.aboveMaximum", { amount: fmt(Math.max(0, most)) }) };
  }
  return { ok: { targetDash, coverDuffs, roundedUpDuffs: targetDash * DUFFS_PER_DASH - coverDuffs } };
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
  wholeDash: (amount: string) => t("coinjoin.mixAmount.wholeDash", { amount }),
};

/** One wallet's mix-an-amount move: the typed amount, and Start mixing. */
export class MixAmountFlow extends Model {
  text = "";
  busy = false;
  problem: string | null = null;
  started = false;

  constructor(
    private readonly api: MixAmountApi,
    private readonly walletId: string,
  ) {
    super();
  }

  setText(text: string) {
    this.text = text;
    this.problem = null;
    this.started = false;
    this.changed();
  }

  /** Raises the target to cover `amountDuffs` and starts the mixer if it is off. `true` once mixing runs. */
  async start(amountDuffs: number, coreDuffs: number, fmt: (duffs: number) => string): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    this.problem = null;
    this.started = false;
    this.changed();
    try {
      const [settings, limits, status] = await Promise.all([this.api.coinjoinSettings(), this.api.coinjoinLimits(), this.api.coinjoinStatus(this.walletId)]);
      const check = mixAmountCheck(amountDuffs, coreDuffs, status, settings, limits, fmt);
      if (!("ok" in check)) {
        this.problem = check.text;
        return false;
      }
      if (check.ok.targetDash !== settings.targetAmountDash) {
        try {
          await this.api.setCoinjoinSettings({ ...settings, targetAmountDash: check.ok.targetDash });
        } catch (e) {
          this.problem = settingsFailureText(e);
          return false;
        }
      }
      if (status.state === "idle") await this.api.startMixing(this.walletId);
      this.started = true;
      return true;
    } catch (e) {
      this.problem = actionFailureText(e, fmt);
      return false;
    } finally {
      this.busy = false;
      this.changed();
    }
  }
}

const flows = new Map<string, MixAmountFlow>();

export function mixAmountFor(api: MixAmountApi, walletId: string): MixAmountFlow {
  let flow = flows.get(walletId);
  if (!flow) {
    flow = new MixAmountFlow(api, walletId);
    flows.set(walletId, flow);
  }
  return flow;
}

/** Tests: forget every flow (a fresh app). */
export function resetMixAmounts() {
  flows.clear();
}
