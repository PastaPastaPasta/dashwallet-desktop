// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
// Pay ▸ the two-step payment (dw-app `send_route_*`): Shielded or Platform to a Dash address,
// step 1 moving the funds to the wallet's own Dash address, step 2 paying the recipient from
// there. Step 1 runs the fixture's own move (`platform_move_to_core`, `unshield_to_core`), so its
// balances, grants and refusals are theirs. The route's record is `World.sendRoutes`; a scenario
// seeds it in any state. Not modelled: the funds' arrival, which a scenario or test sets
// (`state: ready`) as the engine derives it from the coins at the route's address.

import type { AppError, MoveToCoreQuote, SendRouteQuote, SendRouteSource, SendRouteView, ShieldedSpendQuote } from "../api/generated/types";
import { CREDITS_PER_DUFF } from "../api/pending";
import { checkGrant, HANDLERS, useGrant, wallet, type Ctx } from "./handlers";
import { PENDING_HANDLERS } from "./pending";
import { FIXTURE_NOW } from "./wallet";

/** dw-engine `route_step2_fee`: the minimum relay fee for a 1,000-byte payment. */
export const ROUTE_STEP2_FEE = 1_000;
const NOW = Math.floor(FIXTURE_NOW.getTime() / 1000);

const fail = (code: string, message: string, data: unknown = null): AppError => ({ code, message, data }) as AppError;
const refused = (reason: string) => fail("send.route_refused", `the two-step payment cannot do this now: ${reason}`, { kind: "reason", reason });

const routesOf = (ctx: Ctx, walletId: string): SendRouteView[] => {
  wallet(ctx.world, walletId);
  const all = (ctx.world.sendRoutes ??= {});
  return (all[walletId] ??= []);
};

/** A fixture command by name: dw-app's (HANDLERS) or one of those pending.ts keeps. */
const call = (cmd: string, args: unknown, ctx: Ctx): unknown => {
  const handler = ((HANDLERS as Record<string, unknown>)[cmd] ?? PENDING_HANDLERS[cmd]) as (a: unknown, c: Ctx) => unknown;
  return handler(args, ctx);
};

const open = (v: SendRouteView) => v.state.kind === "moving" || v.state.kind === "ready";

/** Step 1's quote for `withdraw` duffs reaching the Dash wallet. */
function step1(ctx: Ctx, walletId: string, source: SendRouteSource, withdraw: number): { credits: string; feeCredits: string; expectedDuffs: number; to: string | null } {
  const credits = String(BigInt(withdraw) * CREDITS_PER_DUFF);
  if (source === "platform") {
    const q = call("platform_move_to_core_quote", { walletId, amount: { kind: "credits", credits } }, ctx) as MoveToCoreQuote;
    return { credits: q.credits, feeCredits: q.feeCredits, expectedDuffs: q.expectedDuffs, to: q.to };
  }
  let q: ShieldedSpendQuote;
  try {
    q = call("unshield_quote", { walletId, credits, to: null }, ctx) as ShieldedSpendQuote;
  } catch (error) {
    const refusal = error as AppError;
    if (refusal.code !== "shielded.too_many_notes" || refusal.data?.kind !== "spendNotes") throw error;
    const duffs = BigInt(refusal.data.most) / CREDITS_PER_DUFF - BigInt(ROUTE_STEP2_FEE);
    throw { ...refusal, data: { ...refusal.data, most: String(duffs > 0n ? duffs * CREDITS_PER_DUFF : 0n) } };
  }
  return { credits: q.totalCredits, feeCredits: q.feeCredits, expectedDuffs: q.expectedDuffs ?? withdraw, to: null };
}

function quote(ctx: Ctx, walletId: string, source: SendRouteSource, recipient: string, amountDuffs: number): SendRouteQuote {
  if (!Number.isSafeInteger(amountDuffs) || amountDuffs <= 0) throw fail("send.invalid_amount", "invalid amount", { kind: "index", index: 0 });
  const withdraw = amountDuffs + ROUTE_STEP2_FEE;
  const q = step1(ctx, walletId, source, withdraw);
  return {
    source,
    recipient,
    amountDuffs,
    step1Credits: q.credits,
    step1FeeCredits: q.feeCredits,
    step1ExpectedDuffs: q.expectedDuffs,
    step2FeeDuffs: ROUTE_STEP2_FEE,
    leftOverDuffs: Math.max(0, q.expectedDuffs - amountDuffs - ROUTE_STEP2_FEE),
    grant: { maxDuffs: 0, maxCredits: q.credits },
  };
}

export const SEND_ROUTE_HANDLERS: Record<string, (args: never, ctx: Ctx) => unknown> = {
  send_route_quote: ({ walletId, source, recipient, amountDuffs }: { walletId: string; source: SendRouteSource; recipient: string; amountDuffs: number }, ctx: Ctx) =>
    quote(ctx, walletId, source, recipient, amountDuffs),
  send_route_start: (
    { walletId, source, recipient, amountDuffs, step1Credits, spendGrant, grant, confirmUnrecorded }: { walletId: string; source: SendRouteSource; recipient: string; amountDuffs: number; step1Credits: string; spendGrant: string; grant: string; confirmUnrecorded: boolean },
    ctx: Ctx,
  ): SendRouteView => {
    const routes = routesOf(ctx, walletId);
    if (routes.some(open)) throw refused("open");
    const q = quote(ctx, walletId, source, recipient, amountDuffs);
    if (BigInt(q.step1Credits) > BigInt(step1Credits)) throw refused("changed");
    const spend = checkGrant(ctx.world, spendGrant, walletId, ["spend"]);
    if (spend?.grant.purpose.kind !== "spend" || spend.grant.purpose.maxDuffs !== amountDuffs + ROUTE_STEP2_FEE) throw fail("send.grant_invalid", "grant invalid");
    useGrant(ctx.world, spendGrant);
    const withdraw = String(BigInt(amountDuffs + ROUTE_STEP2_FEE) * CREDITS_PER_DUFF);
    let own: string;
    if (source === "platform") {
      own = step1(ctx, walletId, source, amountDuffs + ROUTE_STEP2_FEE).to!;
      call("platform_move_to_core", { walletId, amount: { kind: "credits", credits: withdraw }, to: own, exitOf: null, grant, progressId: null }, ctx);
    } else {
      own = HANDLERS.current_receive_address!({ walletId }, ctx).address;
      call("unshield_to_core", { walletId, credits: withdraw, to: own, grant, confirmUnrecorded, progressId: null }, ctx);
    }
    const view: SendRouteView = {
      id: `route-${routes.length + 1}`,
      source,
      recipient,
      amountDuffs,
      step1Credits: q.step1Credits,
      step1FeeCredits: q.step1FeeCredits,
      step1ExpectedDuffs: q.step1ExpectedDuffs,
      step2FeeDuffs: ROUTE_STEP2_FEE,
      ownAddress: own,
      createdAt: NOW,
      state: { kind: "moving" },
      arrivedDuffs: 0,
      step1Known: true,
      auto: { kind: "armed" },
    };
    routes.unshift(view);
    return view;
  },
  send_routes: ({ walletId }: { walletId: string }, ctx: Ctx) => routesOf(ctx, walletId).map((route) =>
    route.auto.kind === "awaitingPassphrase" && !ctx.world.lock.deviceUnlocked
      ? { ...route, auto: { kind: "armed" as const } } : route),
  send_route_finish: ({ walletId, id, grant }: { walletId: string; id: string; grant: string }, ctx: Ctx): SendRouteView => {
    const v = routesOf(ctx, walletId).find((r) => r.id === id);
    if (!v) throw refused("notFound");
    if (v.state.kind !== "ready") throw refused(v.state.kind);
    const g = checkGrant(ctx.world, grant, walletId, ["spend"]);
    if (g?.grant.purpose.kind !== "spend") throw fail("send.grant_invalid", "grant invalid");
    const refusal = ctx.world.sendRouteFinishRefusal;
    if (refusal) throw refusal;
    useGrant(ctx.world, grant);
    v.state = { kind: "sent", txid: "5e".repeat(32) };
    v.auto = { kind: "off" };
    return v;
  },
  send_route_cancel: ({ walletId, id }: { walletId: string; id: string }, ctx: Ctx): SendRouteView => {
    const v = routesOf(ctx, walletId).find((r) => r.id === id);
    if (!v) throw refused("notFound");
    if (v.state.kind === "sent") throw refused("sent");
    if (open(v)) v.state = { kind: "cancelled", moved: true };
    v.auto = { kind: "off" };
    return v;
  },
  send_route_dismiss: ({ walletId, id }: { walletId: string; id: string }, ctx: Ctx) => {
    const routes = routesOf(ctx, walletId);
    const i = routes.findIndex((r) => r.id === id);
    if (i >= 0 && open(routes[i])) throw refused("open");
    if (i >= 0) routes.splice(i, 1);
    return null;
  },
};

/** A route in `state` paying the fixture's Dash payee, for scenarios. */
export function seededRoute(source: SendRouteSource, state: SendRouteView["state"], own: string): SendRouteView {
  return {
    id: "route-1",
    source,
    recipient: "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf",
    amountDuffs: 25_000_000,
    step1Credits: String(BigInt(25_000_000 + ROUTE_STEP2_FEE) * CREDITS_PER_DUFF + 1_500_000n),
    step1FeeCredits: "1500000",
    step1ExpectedDuffs: 25_000_000 + ROUTE_STEP2_FEE,
    step2FeeDuffs: ROUTE_STEP2_FEE,
    ownAddress: own,
    createdAt: NOW - 600,
    state,
    arrivedDuffs: state.kind === "ready" ? 25_000_000 + ROUTE_STEP2_FEE : 0,
    step1Known: true,
    // As a relaunch finds it: nothing armed before the user unlocks.
    auto: { kind: "off" },
  };
}
