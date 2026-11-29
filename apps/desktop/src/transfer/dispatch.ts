import type { PendingDispatch } from "../api/generated/PendingDispatch";
import { showToast } from "../components/toast";
import { t } from "../i18n";

export function pendingDispatchLabel(state: PendingDispatch): string {
  return t(state === "broadcast" ? "transfer.status.sent" : "transfer.status.sending");
}

export function toastPendingTransfer(state: PendingDispatch | undefined, close: () => void) {
  close();
  showToast(pendingDispatchLabel(state ?? "queued"));
}

export function pendingShieldedSpendToast(state: PendingDispatch | undefined): string {
  return t(state === "broadcast" ? "transfer.shielded.done.pendingToast.sent" : "transfer.shielded.done.pendingToast.sending");
}

export function toastPendingShieldedSpend(state: PendingDispatch | undefined, close: () => void) {
  close();
  showToast(pendingShieldedSpendToast(state));
}

export function toastTransferFailure() {
  showToast(t("transfer.status.failed"));
}
