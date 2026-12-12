// Home totals confirmed and pending (unconfirmed) Core, spendable Shielded and movable Platform
// funds. The breakdown shows a pool while it holds funds, has something pending or held, or is
// loading or failed; an empty pool drops out. Pending Core funds stay out of spendable balances in
// `corePools`.

import type { PlatformActivity, Balances, CoinJoinStatus, SyncStatus } from "../api/generated/types";
import { CREDITS_PER_DUFF } from "../api/pending";
import type { ShieldedHold } from "../api/queries";
import type { ListArrival } from "../components/emptyStates";
import { messageTable, t } from "../i18n";
import { pendingCoreDuffs } from "./spendable";
import { hasPendingMove, isPendingPlatformCredit, type MoveBlock } from "../platform/move";

export type Pool = "core" | "mixing" | "mixed" | "shielded" | "platform";

/**
 * What Home knows of a Shielded or Platform balance: its duffs, or why there is no number.
 * `absent`: dw-app has no command for it or the network does not take it; `loading`: being read,
 * or not ready yet (a shielded account not scanned); `failed`: the read failed with none before it.
 */
export type PoolReading = number | "absent" | "loading" | "failed";

export interface HomeBalance {
  /** The hero: Core plus the pools whose balance is known, in duffs. */
  total: number;
  pools: { core: number; mixing: PoolReading; mixed: PoolReading; shielded: PoolReading; platform: PoolReading };
}

export const known = (r: PoolReading): r is number => typeof r === "number";

export const HERO_SYNC = messageTable("home.sync", ["syncing", "stopped", "notStarted", "unreadable", "unknownSyncing", "unknownNotSynced", "offline"] as const);

/** How long, from this wallet's Home mounting, its first scan-height read may be out before the
 * hero says the balance may change. */
export const HERO_FIRST_READ_QUIET_MS = 2_000;
/** How long, from a new block announced to a wallet that was at the tip, its scan may trail by up to
 * `HERO_NEW_BLOCK_BLOCKS` with the hero saying nothing. */
export const HERO_NEW_BLOCK_HOLD_MS = 30_000;
export const HERO_NEW_BLOCK_BLOCKS = 2;

/** One reading of this wallet's sync, as the hero needs it. */
export interface HeroReading {
  walletId: string;
  /** This wallet's catch-up, as its history reads it. */
  arrival: ListArrival;
  running: boolean;
  /** The status bar's caught-up reading. */
  networkCaughtUp: boolean;
  /** The engine's raw tip; 0 is unknown. */
  tip: number | null;
  /** This wallet's filter checkpoint; `undefined` until read. */
  scanHeight: number | null | undefined;
  /** No scan-height read has answered yet. */
  scanPending: boolean;
  /** The last sync-status or scan-height read failed, whatever is still cached. */
  readFailed: boolean;
  /** The device is offline, or SPV has had no peer for a while. */
  offline?: boolean;
}

/** How long Home's total waits, per wallet and run, for a Shielded or Platform balance still being read. */
export const HERO_SETTLE_MS = 30_000;

/** How long SPV may run with no peer before the hero says there is no connection. */
export const NO_PEERS_MS = 15_000;

/** When a run with no peers began, backdated by the engine's own time without progress; `null` while
 * there are peers or SPV is stopped. */
export function noPeersSince(sync: Pick<SyncStatus, "running" | "connectedPeers" | "secondsSinceProgress"> | null | undefined, prev: number | null, now: number): number | null {
  if (!sync?.running || sync.connectedPeers > 0) return null;
  return Math.min(prev ?? now, now - (sync.secondsSinceProgress ?? 0) * 1000);
}

/** What the hero remembers between readings of one wallet. */
export interface HeroWatch {
  walletId: string;
  mountedAt: number;
  /** The wallet was last seen scanned to this tip. */
  settled: { tip: number; height: number } | null;
  /** A new block after `settled`: the scan may trail it for a while. */
  hold: { since: number; tip: number; height: number } | null;
}

export interface HeroSync {
  arrival: ListArrival;
  running: boolean;
  readFailed: boolean;
  /** Scanned to a known tip, by this wallet's own checkpoint. */
  atTip: boolean;
  /** The first read or a new block: say nothing yet. */
  quiet: boolean;
  offline?: boolean;
}

const knownTip = (tip: number | null): number | null => (tip !== null && tip > 0 ? tip : null);

const atTip = (r: HeroReading): boolean => {
  const tip = knownTip(r.tip);
  return r.arrival === "settled" && !r.readFailed && !r.scanPending && tip !== null && r.scanHeight === tip;
};

export const newHeroWatch = (walletId: string, now: number = Date.now()): HeroWatch => ({ walletId, mountedAt: now, settled: null, hold: null });

/** A settled wallet may see a new target before the header tip advances. With no gap, hold only
 * while the status bar still considers the network caught up. */
export function watchHero(prev: HeroWatch, r: HeroReading, now: number = Date.now()): HeroWatch {
  if (prev.walletId !== r.walletId) return watchHero(newHeroWatch(r.walletId, now), r, now);
  const tip = knownTip(r.tip);
  const height = r.scanHeight ?? null;
  if (atTip(r)) return { ...prev, settled: { tip: tip!, height: height! }, hold: null };
  const ended = { ...prev, settled: null, hold: null };
  if (!r.running || r.readFailed || r.scanPending || tip === null || height === null || height > tip) return ended;
  if (tip - height > HERO_NEW_BLOCK_BLOCKS || (tip === height && !r.networkCaughtUp)) return ended;
  const hold = prev.hold;
  if (hold) {
    if (tip < hold.tip || height < hold.height || now - hold.since >= HERO_NEW_BLOCK_HOLD_MS) return ended;
    return { ...prev, hold: { ...hold, tip, height } };
  }
  if (prev.settled && tip >= prev.settled.tip && height >= prev.settled.height) return { ...prev, hold: { since: now, tip, height } };
  return ended;
}

/** Whether the hero says nothing yet: the first scan-height read for `HERO_FIRST_READ_QUIET_MS`
 * while sync runs and the network reads caught up, or a held new block. */
export function heroQuiet(w: HeroWatch, r: HeroReading, now: number = Date.now()): boolean {
  if (r.readFailed || !r.running) return false;
  if (r.scanPending) return r.networkCaughtUp && now - w.mountedAt < HERO_FIRST_READ_QUIET_MS;
  const tip = knownTip(r.tip);
  const height = r.scanHeight ?? null;
  if (!w.hold || tip === null || height === null) return false;
  const gap = tip - height;
  return gap >= 0 && gap <= HERO_NEW_BLOCK_BLOCKS && now - w.hold.since < HERO_NEW_BLOCK_HOLD_MS;
}

/** When the quiet of `w` runs out (ms), for a timer to read again; `null` if nothing is waiting. */
export function heroQuietEnds(w: HeroWatch, r: HeroReading): number | null {
  if (r.scanPending) return w.mountedAt + HERO_FIRST_READ_QUIET_MS;
  return w.hold ? w.hold.since + HERO_NEW_BLOCK_HOLD_MS : null;
}

export function heroSync(w: HeroWatch, r: HeroReading, now: number = Date.now()): HeroSync {
  return { arrival: r.arrival, running: r.running, readFailed: r.readFailed, atTip: atTip(r), quiet: heroQuiet(w, r, now), offline: !!r.offline };
}

/** The line above the hero amount, from this wallet's own catch-up: empty once the wallet is
 * scanned to a known tip, or while it is quiet; otherwise the balance may still move either way.
 * A failed read says so before anything else. */
export function heroSyncLine(balances: Balances | null, s: HeroSync): string {
  if (s.offline) return HERO_SYNC.offline;
  if (balances === null) {
    if (!s.readFailed && (s.quiet || s.arrival === "settled")) return "";
    return s.running ? HERO_SYNC.unknownSyncing : HERO_SYNC.unknownNotSynced;
  }
  if (s.readFailed || s.arrival === "unreadable") return HERO_SYNC.unreadable;
  if (!balances.catchingUp && (s.quiet || (s.arrival === "settled" && s.atTip))) return "";
  if (s.running) return HERO_SYNC.syncing;
  return s.arrival === "starting" ? HERO_SYNC.notStarted : HERO_SYNC.stopped;
}

/**
 * The Core-chain split: Mixed is the pool's fully mixed denominations
 * only, Mixing is the rest of the pool plus, while the mixer runs,
 * the plain funds earmarked for it, and Core is what is left. A
 * Mixing amount is never in Core and never in Mixed; the three sum
 * to the confirmed balance (Core capped at what a plain spend can
 * take, where that is known). Without a status nothing is known to be
 * fully mixed: the CoinJoin accounts' balance shows as Mixing.
 * `spendablePending`: the unconfirmed Dash `plainSpendable` may count (a normal payment's, with
 * "Spend unconfirmed funds" on): Pay's Dash wallet then offers up to it on top of the confirmed.
 */
export function corePools(balance: Balances, status?: CoinJoinStatus, plainSpendable?: number, spendablePending = 0) {
  const mixed = status ? Math.min(balance.confirmed, Math.max(0, status.balances.mixedBalance)) : 0;
  const mixing = Math.min(Math.max(0, status ? status.balances.mixingBalance : balance.coinjoin), balance.confirmed - mixed);
  const used = !!status && (mixed > 0 || mixing > 0 || status.balances.used || status.state !== "idle");
  const core = Math.max(0, Math.min(balance.confirmed + spendablePending - mixed - mixing, plainSpendable ?? balance.confirmed));
  return { core, mixing: mixing > 0 ? mixing : ("absent" as const), mixed: used ? mixed : ("absent" as const) };
}

/** A phone's split: while the mixer runs, one Mixing row holds what CoinJoin has; otherwise none,
 * and that money is part of Dash. */
function foldedPools(split: ReturnType<typeof corePools>, status?: CoinJoinStatus): ReturnType<typeof corePools> {
  const cj = (split.mixing === "absent" ? 0 : split.mixing) + (split.mixed === "absent" ? 0 : split.mixed);
  if (status && status.state !== "idle") return { core: split.core, mixing: cj, mixed: "absent" };
  return { core: split.core + cj, mixing: "absent", mixed: "absent" };
}

/** Pending/held Core funds kept out of Home's balance (unproven withheld + restore-held). */
export function homeCoreExcludedPending(core: Balances): number {
  const restoreHeld = Math.min(Math.max(0, core.unconfirmed), Math.max(0, core.restoreHeld));
  return Math.max(0, core.withheld) + restoreHeld;
}

function homeCorePools(core: Balances, status?: CoinJoinStatus, hero?: HeroSync, fold = false): Pick<HomeBalance["pools"], "core" | "mixing" | "mixed"> {
  const pools = () => (fold ? foldedPools(corePools(core, status), status) : corePools(core, status));
  const scanning = core.catchingUp || (hero?.running && !hero.atTip && (!hero.quiet || hero.arrival === "starting"));
  if (!scanning) return pools();
  if (!status || (status.state === "idle" && !status.stopReason)) return { core: core.confirmed, mixing: "absent", mixed: "absent" };
  const split = pools();
  const partial = (amount: number | "absent") => amount === "absent" || amount === 0 ? "loading" : amount;
  // Folded (a phone), the mixed coins are part of Mixing or of Dash: there is no Mixed row to load.
  return { core: split.core, mixing: partial(split.mixing), mixed: fold ? split.mixed : partial(split.mixed) };
}

/** Home's balances and their total. `inFlight`: duffs on their way from one balance to another that neither
 * holds now (its source dropped, its destination shows it as pending), so the total keeps them. */
export function homeBalance(core: Balances, shielded: PoolReading, platform: PoolReading, status?: CoinJoinStatus, hero?: HeroSync, inFlight = 0, fold = false): HomeBalance {
  const split = homeCorePools(core, status, hero, fold);
  const pools = { ...split, core: split.core + pendingCoreDuffs(core), shielded, platform };
  return { total: pools.core + [pools.mixing, pools.mixed, shielded, platform].filter(known).reduce((sum, amount) => sum + amount, 0) + Math.max(0, inFlight), pools };
}

/** `arriving`: duffs on their way to the Dash wallet from another balance (`incoming_transfers`). */
export function corePending(core: Balances, fmt: (duffs: number) => string, arriving = 0): string {
  const included = pendingCoreDuffs(core) + arriving;
  const excluded = homeCoreExcludedPending(core);
  const parts: string[] = [];
  if (included > 0) parts.push(t("home.core.pending", { amount: fmt(included) }));
  if (excluded > 0) parts.push(t("home.core.pendingExcluded", { amount: fmt(excluded) }));
  return parts.join(t("home.core.separator"));
}

/** Details for Core's non-spendable buckets. */
export function coreSubtitle(core: Balances, fmt: (duffs: number) => string, fallback: string, arriving = 0): string {
  const parts = [corePending(core, fmt, arriving)].filter(Boolean);
  if (core.immature > 0) parts.push(t("home.core.immature", { amount: fmt(core.immature) }));
  if (core.locked > 0) parts.push(t("home.core.locked", { amount: fmt(core.locked) }));
  return parts.length > 0 ? parts.join(t("home.core.separator")) : fallback;
}

/** Details for Core's pending and non-spendable buckets. */
export function coreDetails(core: Balances, fmt: (duffs: number) => string): string {
  const parts: string[] = [];
  if (pendingCoreDuffs(core) > 0) parts.push(t("home.core.pendingDetail"));
  if (homeCoreExcludedPending(core) > 0) parts.push(t("home.core.pendingExcludedDetail"));
  if (core.immature > 0) parts.push(t("home.core.immature", { amount: fmt(core.immature) }));
  if (core.locked > 0) parts.push(t("home.core.locked", { amount: fmt(core.locked) }));
  return parts.join(t("home.core.separator"));
}

/** Use the display unit when it can represent the credits exactly. */
function exactCredits(value: string, fmt: (duffs: number) => string): string {
  const credits = BigInt(value);
  const duffs = Number(credits / CREDITS_PER_DUFF);
  return fmt(duffs);
}

export function shieldedDetails(hold: ShieldedHold | null, fmt: (duffs: number) => string, pendingCredits = "0"): string {
  const parts: string[] = [];
  if (BigInt(pendingCredits) > 0n) parts.push(t("home.shielded.pending", { amount: exactCredits(pendingCredits, fmt) }));
  if (hold) parts.push(t("home.shielded.held", { amount: exactCredits(hold.credits, fmt), count: hold.count }));
  return parts.join(t("home.core.separator"));
}

/** A Platform move in or out is still pending, or the activity read failed so one cannot be ruled out. */
export function platformBusy(activity: readonly PlatformActivity[] | null | undefined, block: MoveBlock | null): boolean {
  return block === "failed" || block === "pending" || hasPendingMove(activity) || !!activity?.some(isPendingPlatformCredit);
}

export function platformSubtitle(activity: readonly PlatformActivity[] | null | undefined, block: MoveBlock | null): string {
  if (block === "failed") return t("home.platform.unverified");
  const outgoing = block === "pending" || hasPendingMove(activity);
  const incoming = activity?.some(isPendingPlatformCredit);
  if (outgoing && incoming) return t("home.platform.bothPending");
  if (outgoing) return block === "pending" ? t("home.platform.outgoing") : t("home.platform.held");
  if (incoming) return t("home.platform.incoming");
  if (!activity || block) return t("home.platform.unverified");
  return "";
}

const poolRow = (pool: Pool) => ({
  pool,
  get title() {
    return t(`home.pools.${pool}.title`);
  },
  get subtitle() {
    return t(`home.pools.${pool}.subtitle`);
  },
});

export const POOL_ROWS: readonly { pool: Pool; readonly title: string; readonly subtitle: string }[] = [poolRow("core"), poolRow("mixing"), poolRow("mixed"), poolRow("shielded"), poolRow("platform")];

/** The pools Home's breakdown shows (UX-SPEC C5): none the wallet lacks, none at zero unless `busy`
 * says it has something pending or held, and no strip for Core alone with nothing to say. Discreet
 * mode shows every pool the wallet has. */
export function breakdownRows(pools: HomeBalance["pools"], busy: Partial<Record<Pool, boolean>> = {}, discreet = false) {
  const rows = POOL_ROWS.filter(({ pool }) => pools[pool] !== "absent");
  if (discreet) return rows;
  const shown = rows.filter(({ pool }) => pools[pool] !== 0 || !!busy[pool]);
  return shown.length === 1 && shown[0].pool === "core" && !busy.core ? [] : shown;
}

/**
 * The hero amount as the mobile wallets draw it: the whole part and the first two decimals at full
 * size, the remaining decimals smaller. Nothing is rounded; the text is split, not changed.
 */
export function heroDigits(text: string, major = 2): { major: string; minor: string } {
  const dot = text.indexOf(".");
  if (dot < 0) return { major: text, minor: "" };
  return { major: text.slice(0, dot + 1 + major), minor: text.slice(dot + 1 + major) };
}
