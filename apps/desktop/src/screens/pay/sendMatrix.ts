// Pay ▸ every source to every destination. The sources are the Dash wallet (Core), Mixed,
// Shielded and Platform; a typed address is a Dash (Core), a Shielded or a Platform one. Every pair
// is selectable in From and says how it pays:
// - `direct`: this form sends it (Core and Mixed to a Dash address, Shielded to a Shielded address,
//   Platform to a Platform address, and Shielded to a Dash address once the warning was read);
// - `twoStep`: Shielded or Platform to a Dash address. Many merchants and exchanges don't recognize
//   a payment that arrives as a withdrawal from Platform, so the form warns and offers the two-step
//   route: move the funds to the user's own Dash wallet, then pay from there as an ordinary Dash
//   payment (the engine's durable route, `sendRouteStart`/`sendRouteFinish`). Shielded can still be
//   sent directly as a second choice; the engine pays a Platform balance's withdrawal only to the
//   wallet's own addresses, so Platform has the route alone;
// - `moveFirst`: the destination's own balance pays it, so the next step is Transfer's move into
//   that balance, after which the user sends from it (the engine sends to a Shielded or Platform
//   address only from that balance);
// - `mixedToPlatform`: no command moves mixed coins into the Platform balance: the next step is to
//   move them to Shielded (private) or pay from the Dash wallet.

import { t } from "../../i18n";
import type { RouteId } from "../../transfer/model";
import type { PaySource } from "./fromBalance";

export type SendDest = "core" | "shielded" | "platform";

export type PairRoute =
  | { kind: "direct" }
  | { kind: "twoStep"; direct: boolean }
  | { kind: "moveFirst"; via: "shielded" | "platform"; move: RouteId | "mixedToShielded" }
  | { kind: "mixedToPlatform" };

export const SOURCES: readonly PaySource[] = ["core", "mixed", "shielded", "platform"];
export const DESTS: readonly SendDest[] = ["core", "shielded", "platform"];

/** How `source` pays an address of `dest`. */
export function pairRoute(source: PaySource, dest: SendDest): PairRoute {
  if (dest === "core") {
    if (source === "core" || source === "mixed") return { kind: "direct" };
    return { kind: "twoStep", direct: source === "shielded" };
  }
  if (source === dest) return { kind: "direct" };
  if (source === "mixed") return dest === "shielded" ? { kind: "moveFirst", via: "shielded", move: "mixedToShielded" } : { kind: "mixedToPlatform" };
  const move: RouteId = source === "core" ? (dest === "shielded" ? "coreToShielded" : "coreToPlatform") : source === "shielded" ? "shieldedToPlatform" : "platformToShielded";
  return { kind: "moveFirst", via: dest, move };
}

/** The Transfer move that comes first for `route`, or `null`. Mixed to Platform takes Mixed into Shielded. */
export function nextMove(route: PairRoute): RouteId | "mixedToShielded" | null {
  if (route.kind === "moveFirst") return route.move;
  if (route.kind === "mixedToPlatform") return "mixedToShielded";
  return null;
}

/** What From says of a pair this form does not send itself, or `null`. `source` is a row's label. */
export function pairNote(route: PairRoute, source: string): string | null {
  switch (route.kind) {
    case "direct":
    case "twoStep":
      return null;
    case "moveFirst":
      return route.via === "shielded" ? t("pay.route.moveFirst.toShielded", { source }) : t("pay.route.moveFirst.toPlatform", { source });
    case "mixedToPlatform":
      return t("pay.route.moveFirst.mixedToPlatform");
  }
}

/** The label of the button that opens `move`. */
export function nextMoveText(move: NonNullable<ReturnType<typeof nextMove>>): string {
  return move === "mixedToShielded" || move === "coreToShielded" || move === "platformToShielded" ? t("pay.route.moveFirst.actionShielded") : t("pay.route.moveFirst.actionPlatform");
}
