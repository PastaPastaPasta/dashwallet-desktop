// Coins held until a rescan: after a chain reorganization whose given-back coins the engine cannot
// check, it keeps every coin of the wallet out of spending. Its coin list, Max and every spend are
// refused with `rescanFirst` until a rescan from the wallet's birth covers the fork.

import { isAppError } from "../api/backend";
import { messageTable } from "../i18n";
import { navigate } from "./ui";

export const RESCAN_HOLD_TEXT = messageTable("app.rescanHold", ["text", "action"] as const);

/** A read or spend refused until a rescan covers a chain reorganization. */
export function isRescanFirst(e: unknown): boolean {
  return isAppError(e) && e.data?.kind === "txAction" && e.data.refusal === "rescanFirst";
}

/** Any of `errors` (failed reads of the wallet's coins) is that refusal. */
export const heldForRescan = (...errors: unknown[]): boolean => errors.some(isRescanFirst);

/** Repair ▸ Rescan. */
export function openRescan(): void {
  navigate("tools", { toolsTab: "repair" });
}
