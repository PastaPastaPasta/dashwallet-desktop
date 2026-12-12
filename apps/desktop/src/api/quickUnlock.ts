import type { GrantPurposeSpec } from "./generated/types";
import { CREDITS_PER_DUFF } from "./pending";

export function quickValue(purpose: GrantPurposeSpec & { spendDuffs?: number }): bigint | null {
  switch (purpose.kind) {
    case "spend":
    case "shieldPayment":
    case "masternodeOp":
      return BigInt(purpose.maxDuffs);
    case "platformOp":
      return BigInt(purpose.maxDuffs) + BigInt(purpose.spendDuffs ?? 0) + (BigInt(purpose.maxCredits) + CREDITS_PER_DUFF - 1n) / CREDITS_PER_DUFF;
    case "masternodeWithdraw":
      return (BigInt(purpose.maxCredits) + CREDITS_PER_DUFF - 1n) / CREDITS_PER_DUFF;
    case "signMessage":
    case "governance":
      return 0n;
    default:
      return null;
  }
}
