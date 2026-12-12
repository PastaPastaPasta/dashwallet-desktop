// A two-step payment (Pay ▸ from the Shielded or Platform balance to a Dash address; dw-engine
// `send::route`) is one payment to the user: pending in history while its legs run, its step 2 sent by
// the engine on its own wherever the user's Start consented (`auto: armed`). Only the user can finish
// one whose Start did not consent (every payment asks, or the spending limit doesn't cover step 2):
// its Finish lives in the Dash balance's sheet and the payment's own sheet. Home asks for attention
// only when a leg failed, was refused, came up short, or is taking far longer than it should.

import type { SendRouteView } from "../api/generated/types";
import type { ActivityRow } from "../history/sourceRows";
import { routeOpen } from "../screens/pay/sendRouteFlow";

/** An open route older than this (from its Start) asks for attention. Step 1 takes a few minutes. */
export const ROUTE_LATE_MS = 30 * 60_000;

/** A history row standing for a route: its txid is `route:<id>`. */
export const ROUTE_ROW = "route:";

export const isRouteRow = (row: { txid: string }): boolean => row.txid.startsWith(ROUTE_ROW);

export const routeIdOf = (row: { txid: string }): string | null => (isRouteRow(row) ? row.txid.slice(ROUTE_ROW.length) : null);

/** Why a route asks for attention: step 1 didn't go through (`notMoved`), step 2 was refused (its own
 * try, or the user's Finish), less arrived than it pays (`short`), or it is taking far too long. */
export type RouteAttention = "notMoved" | "refused" | "short" | "late";

/** `refused`: the user's last Finish of this route was refused. `now`: ms, the backend's clock. */
export function routeAttention(v: SendRouteView, now: number, refused: boolean): RouteAttention | null {
  if (v.state.kind === "notMoved") return "notMoved";
  if (!routeOpen(v)) return null;
  if (refused || v.auto.kind === "refused") return "refused";
  if (v.state.kind === "ready" && v.arrivedDuffs < v.amountDuffs) return "short";
  if (now - v.createdAt * 1000 >= ROUTE_LATE_MS) return "late";
  return null;
}

/** A ready route only the user can finish: its Start did not consent to step 2 running on its own.
 * Never one the engine will send itself (armed), nor one that asks for attention. */
export const routeNeedsUser = (v: SendRouteView, now: number, refused: boolean): boolean =>
  v.state.kind === "ready" && v.auto.kind === "off" && routeAttention(v, now, refused) === null;

/** An open route as one pending history row: what the recipient gets, from when the user started it. */
export function routeRow(v: SendRouteView): ActivityRow {
  return {
    txid: `${ROUTE_ROW}${v.id}`,
    recordIndex: 0,
    txType: "sendToAddress",
    category: "sent",
    status: { kind: "unconfirmed", confirmations: 0, instantLocked: false, chainLocked: false, maturesIn: null },
    timestamp: v.createdAt,
    blockHeight: null,
    amount: -v.amountDuffs,
    fee: null,
    address: v.recipient,
    label: null,
    countsTowardBalance: false,
    involvesWatchOnly: false,
  };
}

/** The history rows of the routes still on their way. */
export function routeRows(routes: readonly SendRouteView[] | null | undefined): ActivityRow[] {
  return (routes ?? []).filter(routeOpen).map(routeRow);
}

/** `extra` (Platform and Shielded rows) with each open route as one row, its step 1 move folded in. */
export function withRoutes(extra: ActivityRow[], routes: readonly SendRouteView[] | null | undefined): ActivityRow[] {
  if (!routes || routes.length === 0) return extra;
  return [...extra.filter((r) => !isRouteLeg(r, routes)), ...routeRows(routes)];
}

/** Step 1 of an open route lands at the route's own address: its move is part of the one pending
 * payment, not a row of its own. */
export function isRouteLeg(row: Pick<ActivityRow, "txid" | "address">, routes: readonly SendRouteView[] | null | undefined): boolean {
  if (isRouteRow(row) || row.address === null) return false;
  return (routes ?? []).some((v) => routeOpen(v) && v.ownAddress === row.address && (row.txid.startsWith("platform:") || row.txid.startsWith("shielded:")));
}
