// Activity rows of the other balances: Platform-address activity (lane E2's `platform_activity`) and
// the shielded account's (lane E1's `shielded_history`). The engine's history knows Core
// transactions only, so these are synthetic `TxRow`s, told apart by their `platform:` or
// `shielded:` txid (`<source>:<kind>:<id>`), shown in List mode among the Core rows by date with a
// source tag. They open their own details sheet, built from the activity record (they have no Core
// transaction), and CSV export stays the Core history.

import { createElement } from "react";
import type { DexOrder } from "../api/generated/DexOrder";
import type { TxRow } from "../api/generated/TxRow";
import type { PendingDispatch } from "../api/generated/PendingDispatch";
import type { PlatformActivity } from "../api/generated/PlatformActivity";
import type { ShieldedActivity } from "../api/generated/ShieldedActivity";
import type { ShieldedStatus } from "../api/generated/ShieldedStatus";
import { creditsToDuffs } from "../api/pending";
import type { RowDecor } from "../components/history";
import { AssetIcon } from "../dex/AssetIcon";
import { dexOrderRowTitle, normalizeDexTxid } from "../dex/link";
import { contactName, isProblem, TxTitle } from "../format/tx";
import { t } from "../i18n";
import { pendingDispatchLabel } from "../transfer/dispatch";

export type RowSource = "platform" | "shielded";
export type ActivityRow = TxRow & { pendingDispatch?: PendingDispatch };

export const SOURCE_TAG: Record<RowSource, string> = { platform: "Platform", shielded: "Shielded" };

export const SourceRowText = {
  platformIncoming: "Received on Platform",
  platformOutgoing: "Sent from Platform",
  moveToCore: "Moved to Dash wallet",
  platformSend: "Sent to a Platform address",
  /** A top-up of the wallet's own identity paid from the Platform addresses. */
  toIdentity: "Identity balance top-up",
  /** "Add from Dash wallet": the lock of the Core coins and what Platform added for it. */
  fromCore: "Moved from Dash wallet",
  /** An unshield to this wallet's own Platform address, seen from the address (C-routes D-C1). */
  fromShielded: "From Shielded",
  /** The value left on a transfer to Shielded that Platform refused, recovered to the Platform balance. */
  recovered: "Recovered from an unfinished transfer",
  /** What Platform returned to this wallet's Platform address when it could not create the
   * identity a username paid from Shielded (C-funding F12). */
  registrationRefund: "Username payment refund",
  /** A move the engine superseded with a retry: neither a loss nor a completed move. */
  replaced: "Replaced by a retry",
  /** A move, send or top-up that failed by height but may still execute: not "Not accepted". */
  mayLand: "May still go through",
  shieldedAdd: "Added to Shielded",
  shieldedToPlatform: "Moved to Platform",
  shieldedSentToPlatform: "Sent to Platform",
  shieldedReceived: "Received in Shielded",
  shieldedSent: "Sent from Shielded",
  shieldedPaid: "Paid from Shielded",
  /** The Core side of a withdrawal from Shielded, as the engine labels its address. */
  unshield: "Unshield",
  /** A payment to a DashPay contact from the Platform balance (C-funding P10). */
  contactPayment: "Paid from Platform",
  /** The cancel of a held move to the Dash wallet: a send to the wallet's own Platform address. */
  cancelMove: "Cancel of an earlier move",
  /** The cancel of a held contact payment from Platform. */
  cancelPayment: "Cancel of an earlier payment",
};

const REPLACED = ":replaced";
const MAY_LAND = ":mayland";
const SETTLED_UNKNOWN = ":unknown";

/** A Platform move the engine replaced with a retry: it carries no amount and is never a loss. */
export const isReplacedRow = (row: Pick<TxRow, "txid">): boolean => row.txid.endsWith(REPLACED);

/** A failed Platform move or send, or a Shielded spend Platform refused whose funds stay held, that
 * may still execute: shown as unconfirmed, never as a problem. */
export const isMayLandRow = (row: Pick<TxRow, "txid">): boolean => row.txid.endsWith(MAY_LAND);

/** A row of a group that settled with no evidence of which member went through: only the newest
 * (done) carries the group's debit, so Activity never counts it twice. */
export const isSettledUnknownRow = (row: Pick<TxRow, "txid">): boolean => row.txid.endsWith(SETTLED_UNKNOWN);

const SETTLED_KEYS = {
  transfer: { title: "transfer.status.settledUnknown.title", text: "transfer.status.settledUnknown.text" },
  pay: { title: "pay.status.settledUnknown.title", text: "pay.status.settledUnknown.text" },
  topUp: { title: "dashpay.topUp.status.settledUnknown.title", text: "dashpay.topUp.status.settledUnknown.text" },
} as const;

/** A settled-unknown row's title and text, by its kind: a payment, a top-up, else a move. */
export function settledUnknownText(row: Pick<TxRow, "txid">): { title: string; text: string } {
  const kind = row.txid.split(":")[1];
  const keys = kind === "send" || kind === "contactPayment" ? SETTLED_KEYS.pay : kind === "toIdentity" ? SETTLED_KEYS.topUp : SETTLED_KEYS.transfer;
  return { title: t(keys.title), text: t(keys.text) };
}

/** The source of a synthetic row; `null` for a Core transaction. */
export function rowSource(row: Pick<TxRow, "txid">): RowSource | null {
  return row.txid.startsWith("platform:") ? "platform" : row.txid.startsWith("shielded:") ? "shielded" : null;
}

const statusOf = (kind: TxRow["status"]["kind"]): TxRow["status"] => ({ kind, confirmations: kind === "confirmed" ? 1 : 0, instantLocked: false, chainLocked: false, maturesIn: null });

const base = (txid: string, status: TxRow["status"], timestamp: number | null, amount: number): TxRow => ({
  txid,
  recordIndex: 0,
  txType: "other",
  category: "other",
  status,
  timestamp,
  blockHeight: null,
  amount,
  fee: null,
  address: null,
  label: null,
  countsTowardBalance: false,
  involvesWatchOnly: false,
});

/** The kind a row's txid carries: a cancel's names what it cancels (`all`: the activity it is in;
 * a cancel of a row no longer listed reads as a move's). */
function rowKind(a: PlatformActivity, all: readonly PlatformActivity[] | null | undefined): string {
  if (!a.cancels) return a.kind;
  return all?.find((b) => b.id === a.cancels)?.kind === "contactPayment" ? "cancelPayment" : "cancelMove";
}

/** A Platform-address activity row as a history row. A move shows what arrives in the Dash wallet
 * (an internal move: no sign); a send pays its recipient (`to`); a failed one is the "not accepted"
 * problem row, unless it may still execute (`mayLand`): that one is unconfirmed, with its amount. A
 * cancel is a send to the wallet's own address: its amount out, what arrives an incoming row. `all`:
 * the activity the row is in, which names what a cancel cancels. */
export function platformRow(a: PlatformActivity, all?: readonly PlatformActivity[] | null): ActivityRow {
  const move = a.kind === "moveToCore";
  const unknown = a.winnerKnown === false;
  const replaced = a.state === "replaced" && !unknown;
  // What a fund, an unshield, a recover or a registration refund adds to the Platform addresses reads as a receipt there.
  const received = a.kind === "incoming" || a.kind === "fromCore" || a.kind === "fromShielded" || a.kind === "recovered" || a.kind === "registrationRefund";
  // A move with no proved arrival shows what left (`credits`), never an amount that "arrives".
  const amount = replaced || (unknown && a.state !== "done") ? 0 : move ? (a.expectedDuffs ?? creditsToDuffs(a.credits)) : creditsToDuffs(a.credits);
  const topUp = a.kind === "toIdentity";
  const paid = a.kind === "outgoing" || a.kind === "send" || a.kind === "contactPayment" || topUp;
  const mayLand = !unknown && a.state === "failed" && a.mayLand && (move || a.kind === "send" || a.kind === "contactPayment" || topUp);
  const kind = a.state === "done" || replaced || unknown ? "confirmed" : a.state === "pending" || mayLand ? "unconfirmed" : "notAccepted";
  return {
    ...base(`platform:${rowKind(a, all)}:${a.id}${unknown ? SETTLED_UNKNOWN : replaced ? REPLACED : mayLand ? MAY_LAND : ""}`, statusOf(kind), a.at, paid && amount !== 0 ? -amount : amount),
    txType: move ? "platformTransfer" : received ? "recvWithAddress" : "sendToAddress",
    category: move ? "platform" : received ? "received" : "sent",
    address: move || a.kind === "send" || a.kind === "contactPayment" ? a.to : a.address,
    ...(a.state === "pending" && !unknown && (move || a.kind === "fromCore" || a.kind === "fromShielded") ? { pendingDispatch: a.pendingDispatch ?? "queued" } : {}),
    ...(a.contact ? { counterparty: a.contact } : {}),
  };
}

/** A shielded activity row as a history row. Adding to the pool and a withdrawal to the Dash wallet
 * are internal moves (no sign); an `unshield` pays a Platform address (E1's contract), so it is
 * a payment out unless the engine says it is a self-transfer; the rest are received or paid. A
 * spend the engine holds open (`refusal: held`: refused, or its outcome not known yet), or with no refusal whose
 * notes are held (`held`, the status's `heldSpends`), may still go through: unconfirmed, with its
 * amount, never "Not accepted". A released refusal reads as released whatever `held` says. A payment out that was not refused
 * shows what left the balance, its fee included, as a Core payment does (#1725). */
export function shieldedRow(a: ShieldedActivity, held?: ReadonlySet<string>): ActivityRow {
  const internal = a.kind === "shield" || a.kind === "shieldFromCore" || a.kind === "withdrawal" || a.direction === "selfTransfer";
  const received = a.direction === "in";
  // The engine's refusal reads the library's holds with the journal, and a release is final: it
  // outranks the status's `heldSpends`, which may be from an earlier read.
  const failedSpend = a.status === "failed" && a.direction !== "in" && a.kind !== "shield" && a.kind !== "shieldFromCore";
  const mayLand = a.status !== "confirmed" && (a.refusal ? a.refusal === "held" : (held?.has(a.id) ?? failedSpend));
  const kind = a.status === "confirmed" ? "confirmed" : a.status === "failed" && !mayLand ? "notAccepted" : "unconfirmed";
  const withFee = a.direction === "out" && !internal && kind !== "notAccepted" && a.feeCredits !== null;
  const amount = creditsToDuffs((withFee ? BigInt(a.credits) + BigInt(a.feeCredits!) : BigInt(a.credits)).toString());
  return {
    ...base(`shielded:${a.kind}:${a.id}${mayLand ? MAY_LAND : ""}`, statusOf(kind), a.createdAt, a.direction === "out" ? -amount : amount),
    blockHeight: a.blockHeight,
    txType: internal ? "platformTransfer" : received ? "recvWithAddress" : "sendToAddress",
    category: internal ? "platform" : received ? "received" : "sent",
    address: a.counterparty,
    label: a.memo,
    ...(a.status === "pending" && !mayLand && (internal || a.kind === "sent" || a.kind === "unshield") ? { pendingDispatch: a.pendingDispatch ?? "queued" } : {}),
  };
}

/** The held history ids, or `undefined` while Shielded status is unread. */
export const heldActivities = (status: ShieldedStatus | null | undefined): ReadonlySet<string> | undefined =>
  status ? new Set(status.heldSpends.map((h) => h.activityId)) : undefined;

export type SourceRecord =
  | { source: "platform"; row: ActivityRow; record: PlatformActivity }
  | { source: "shielded"; row: ActivityRow; record: ShieldedActivity };

/** A row's txid without its state suffix: a move that is replaced or may still land while its
 * details are open is still the same record. */
const recordKey = (txid: string) => txid.replace(/:(replaced|mayland|unknown)$/, "");

/** The activity record a synthetic row was made from, by its txid; `null` for a Core txid or a
 * record no longer in the read. `held`: the Shielded spends whose notes are held. */
export function findSourceRecord(txid: string, platform: readonly PlatformActivity[] | null | undefined, shielded: readonly ShieldedActivity[] | null | undefined, held?: ReadonlySet<string>): SourceRecord | null {
  const key = recordKey(txid);
  const source = rowSource({ txid });
  if (source === "platform") {
    const record = platform?.find((a) => recordKey(platformRow(a, platform).txid) === key);
    return record ? { source, row: platformRow(record, platform), record } : null;
  }
  if (source === "shielded") {
    const record = shielded?.find((a) => recordKey(shieldedRow(a).txid) === key);
    return record ? { source, row: shieldedRow(record, held), record } : null;
  }
  return null;
}

export function activityRowTitle(row: ActivityRow): string {
  return row.pendingDispatch ? pendingDispatchLabel(row.pendingDispatch) : sourceRowTitle(row);
}

export function sourceRowTitle(row: TxRow): string {
  const kind = row.txid.split(":")[1];
  if (rowSource(row) === "platform")
    return isSettledUnknownRow(row) ? settledUnknownText(row).title : kind === "moveToCore" ? SourceRowText.moveToCore : kind === "contactPayment" ? SourceRowText.contactPayment : kind === "cancelMove" ? SourceRowText.cancelMove : kind === "cancelPayment" ? SourceRowText.cancelPayment : kind === "send" ? SourceRowText.platformSend : kind === "toIdentity" ? SourceRowText.toIdentity : kind === "fromCore" ? SourceRowText.fromCore : kind === "recovered" ? SourceRowText.recovered : kind === "fromShielded" ? SourceRowText.fromShielded : kind === "registrationRefund" ? SourceRowText.registrationRefund : kind === "incoming" ? SourceRowText.platformIncoming : SourceRowText.platformOutgoing;
  switch (kind) {
    case "shield":
    case "shieldFromCore":
      return SourceRowText.shieldedAdd;
    case "unshield":
      return row.category === "platform" ? SourceRowText.shieldedToPlatform : SourceRowText.shieldedSentToPlatform;
    case "withdrawal":
      return SourceRowText.moveToCore;
    case "received":
      return SourceRowText.shieldedReceived;
    case "sent":
      return SourceRowText.shieldedSent;
    default:
      return SourceRowText.shieldedPaid;
  }
}

export interface SourceFilter {
  dateFrom?: number;
  /** Exclusive. */
  dateTo?: number;
  minAmount?: number;
}

/** The `extra` rows the date range and minimum amount keep, as the engine applies them to Core
 * rows (a row without a time is the newest: a date range drops it, as it does Core's). */
export function filterExtra(extra: TxRow[], filter: SourceFilter): TxRow[] {
  const dated = filter.dateFrom !== undefined || filter.dateTo !== undefined;
  return extra.filter(
    (r) =>
      (r.timestamp === null ? !dated : (filter.dateFrom === undefined || r.timestamp >= filter.dateFrom) && (filter.dateTo === undefined || r.timestamp < filter.dateTo)) &&
      (filter.minAmount === undefined || Math.abs(r.amount) >= filter.minAmount),
  );
}

/** Newest first; a row without a time (a fresh arrival) is the newest, as the engine sorts it. */
const at = (r: TxRow) => r.timestamp ?? Number.POSITIVE_INFINITY;
const newestFirst = (a: TxRow, b: TxRow) => (at(a) === at(b) ? 0 : at(b) > at(a) ? 1 : -1);

const isSyntheticWithdrawal = (r: TxRow): boolean =>
  r.txid.startsWith("shielded:withdrawal:") || r.txid.startsWith("platform:moveToCore:");

/** Suppresses synthetic Shielded/Platform withdrawal rows, pending or confirmed, whose matching Core
 * `platformTransfer` payout is already present in `coreRows`, so one unshield/withdrawal renders
 * as a single activity entry whose status is the payout's; and confirmed Shielded adds from Core
 * whose Core asset lock is there (`dedupeCoreShields`). */
export function dedupeCoreWithdrawals(coreRows: readonly TxRow[], extra: TxRow[]): TxRow[] {
  return dedupeCoreShields(coreRows, dedupePayouts(coreRows, extra));
}

type Pair = { extraIdx: number; coreIdx: number; delta: number };

/** One closest-in-time pairing of `extra` rows with Core rows: the indexes paired on each side. */
function pairClosest(pairs: Pair[]): { extra: Set<number>; core: Set<number> } {
  pairs.sort((a, b) => a.delta - b.delta || a.extraIdx - b.extraIdx || a.coreIdx - b.coreIdx);
  const extra = new Set<number>();
  const core = new Set<number>();
  for (const p of pairs) {
    if (extra.has(p.extraIdx) || core.has(p.coreIdx)) continue;
    extra.add(p.extraIdx);
    core.add(p.coreIdx);
  }
  return { extra, core };
}

const dropIndexes = (rows: TxRow[], drop: ReadonlySet<number>): TxRow[] => (drop.size === 0 ? rows : rows.filter((_, idx) => !drop.has(idx)));

/** One closest-in-time pairing of `extra` rows with Core rows: drops each paired extra row. */
function dropPaired(extra: TxRow[], pairs: Pair[]): TxRow[] {
  return pairs.length === 0 ? extra : dropIndexes(extra, pairClosest(pairs).extra);
}

/** The most a Shielded add's Core asset lock pays beyond the amount added: the fixed pool fee and the lock's own fee. */
const SHIELD_FEES_MAX = 1_000_000;
/** How long before and after its lock an add may be recorded (a lock can be finished later). */
const SHIELD_BEFORE_LOCK_SECS = 600;
const SHIELD_AFTER_LOCK_SECS = 86_400;
/** A pairing with no time on either side goes after every timed one. */
const UNTIMED = Number.MAX_SAFE_INTEGER;

/** Drops confirmed Shielded adds from Core whose Core asset lock is listed: the lock covers the
 * amount added plus at most `SHIELD_FEES_MAX`, and the add was recorded in the lock's window;
 * closest in time first (#1718). */
function dedupeCoreShields(coreRows: readonly TxRow[], extra: TxRow[]): TxRow[] {
  if (extra.length === 0) return extra;
  const locks = coreRows.flatMap((r, idx) => (r.txType === "assetLock" && r.purpose?.kind === "shield" && r.amount < 0 ? [{ idx, locked: -r.amount, timestamp: r.timestamp }] : []));
  if (locks.length === 0) return extra;
  const pairs: { extraIdx: number; coreIdx: number; delta: number }[] = [];
  extra.forEach((r, extraIdx) => {
    if (!r.txid.startsWith("shielded:shieldFromCore:") || r.status.kind !== "confirmed" || r.amount <= 0) return;
    for (const lock of locks) {
      const fees = lock.locked - r.amount;
      if (fees < 0 || fees > SHIELD_FEES_MAX) continue;
      const timed = lock.timestamp !== null && r.timestamp !== null;
      if (timed && (r.timestamp! < lock.timestamp! - SHIELD_BEFORE_LOCK_SECS || r.timestamp! > lock.timestamp! + SHIELD_AFTER_LOCK_SECS)) continue;
      pairs.push({ extraIdx, coreIdx: lock.idx, delta: timed ? Math.abs(r.timestamp! - lock.timestamp!) : UNTIMED });
    }
  });
  return dropPaired(extra, pairs);
}

/** The most a withdrawal's Core payout carries less than the amount withdrawn: the asset unlock's fee. */
const PAYOUT_FEE_MAX = 1_000;
/** A pending move's payout comes after it: at most this much earlier by the clocks. */
const PENDING_PAYOUT_SKEW_SECS = 60;

/** Drops each synthetic withdrawal row whose Core payout is listed. A confirmed move pairs with the
 * closest payout at its address worth 90% to 100% of it. A move whose outcome is not known yet
 * (pending, or held as "may still go through") folds only on evidence tight to it: exactly one payout
 * at its address is within the withdrawal fee of its amount and not older than it, no confirmed move
 * lists that payout as a candidate (taken or not), and no other such move claims it. Otherwise it
 * keeps its own row. */
function dedupePayouts(coreRows: readonly TxRow[], extra: TxRow[]): TxRow[] {
  if (extra.length === 0 || coreRows.length === 0) return extra;
  const byAddress = new Map<string, { idx: number; amount: number; timestamp: number | null }[]>();
  for (let i = 0; i < coreRows.length; i++) {
    const r = coreRows[i];
    if (r.txType === "platformTransfer" && r.amount > 0 && r.address) {
      const list = byAddress.get(r.address) ?? [];
      list.push({ idx: i, amount: r.amount, timestamp: r.timestamp });
      byAddress.set(r.address, list);
    }
  }
  if (byAddress.size === 0) return extra;
  const payoutsOf = (r: TxRow) => (isSyntheticWithdrawal(r) && r.address ? byAddress.get(r.address) : undefined);
  const confirmed: Pair[] = [];
  extra.forEach((r, extraIdx) => {
    const candidates = r.status.kind === "confirmed" ? payoutsOf(r) : undefined;
    if (!candidates) return;
    const expected = Math.abs(r.amount);
    const min = Math.min(Math.floor(expected * 0.9), Math.max(0, expected - 20_000));
    for (const c of candidates) {
      if (c.amount > expected || c.amount < min) continue;
      if (c.timestamp !== null && r.timestamp !== null && c.timestamp < r.timestamp - 600) continue;
      const delta = c.timestamp !== null && r.timestamp !== null ? Math.abs(c.timestamp - r.timestamp) : 0;
      confirmed.push({ extraIdx, coreIdx: c.idx, delta });
    }
  });
  const paired = pairClosest(confirmed);
  // Platform has not confirmed it, or its outcome is held: only a payout that can be no other move's
  // may stand for it.
  const confirmedCandidates = new Set(confirmed.map((p) => p.coreIdx));
  const claims = new Map<number, number[]>();
  const claimants = new Map<number, number>();
  extra.forEach((r, extraIdx) => {
    const candidates = r.status.kind === "unconfirmed" ? payoutsOf(r) : undefined;
    if (!candidates) return;
    const expected = Math.abs(r.amount);
    const own = candidates.filter(
      (c) =>
        c.amount <= expected &&
        c.amount >= expected - PAYOUT_FEE_MAX &&
        !(c.timestamp !== null && r.timestamp !== null && c.timestamp < r.timestamp - PENDING_PAYOUT_SKEW_SECS),
    );
    claims.set(extraIdx, own.map((c) => c.idx));
    for (const c of own) claimants.set(c.idx, (claimants.get(c.idx) ?? 0) + 1);
  });
  for (const [extraIdx, own] of claims) {
    if (own.length === 1 && !confirmedCandidates.has(own[0]) && claimants.get(own[0]) === 1) paired.extra.add(extraIdx);
  }
  return dropIndexes(extra, paired.extra);
}

/** `extra` paired with `coreRows`' payouts and locks, then filtered: a move outside the filter still
 * claims its own payout, so no other move takes it. */
export function pairedExtra(coreRows: readonly TxRow[], extra: TxRow[], filter: Parameters<typeof filterExtra>[1]): TxRow[] {
  return filterExtra(dedupeCoreWithdrawals(coreRows, extra), filter);
}

/** Core's `rows` (newest first, `more`: further pages exist) with the other sources' `extra` rows
 * (already filtered: `filterExtra`) among them by date. While Core has further pages, extra rows
 * older than the oldest loaded Core row wait for them, so a row never appears above where a later
 * page puts the Core rows. Pass `dedupeWithdrawals = false` when `extra` has already passed through
 * `dedupeCoreWithdrawals` for the same `rows`. */
export function mergeActivity(rows: TxRow[], more: boolean, extra: TxRow[], dedupeWithdrawals = true): TxRow[] {
  const oldest = more ? (rows.at(-1)?.timestamp ?? null) : null;
  // Paired before the page cut: a move past it still claims its own payout.
  const paired = dedupeWithdrawals ? dedupeCoreWithdrawals(rows, extra) : extra;
  const shown = oldest === null ? paired : paired.filter((r) => at(r) >= oldest);
  // Stable: on a tie the Core row stays first.
  return shown.length === 0 ? rows : [...rows, ...shown].sort(newestFirst);
}

const decorateSource = (row: ActivityRow): RowDecor => {
  const source = rowSource(row);
  if (!source) return {};
  const replaced = isReplacedRow(row);
  const party = contactName(row.counterparty);
  return {
    title: activityRowTitle(row),
    ...(party ? { party } : {}),
    tag: SOURCE_TAG[source],
    ...(replaced ? { note: SourceRowText.replaced, hideAmount: true } : isSettledUnknownRow(row) ? (row.amount === 0 ? { hideAmount: true } : {}) : isMayLandRow(row) ? { note: SourceRowText.mayLand } : {}),
  };
};

/** Core `rows` with what a rescanned Shielded history says of them (issue 283): the asset lock
 * of a shield reads as the shield, the asset unlock of a withdrawal as the unshield, as on the
 * device that made them, whose records a restore or a restart does not carry. */
export function withShieldedLegs(rows: TxRow[], shielded: readonly ShieldedActivity[] | null | undefined): TxRow[] {
  const shields = new Set<string>();
  const unlocks = new Set<string>();
  for (const a of shielded ?? []) {
    if (!a.coreTxid) continue;
    if (a.kind === "shieldFromCore") shields.add(a.coreTxid);
    else if (a.kind === "withdrawal") unlocks.add(a.coreTxid);
  }
  if (shields.size === 0 && unlocks.size === 0) return rows;
  return rows.map((r) => {
    if (r.txType === "assetLock" && !r.purpose && shields.has(r.txid)) return { ...r, purpose: { kind: "shield" } };
    if (r.txType === "platformTransfer" && r.amount > 0 && !r.label && unlocks.has(r.txid)) return { ...r, label: SourceRowText.unshield };
    return r;
  });
}

export function pendingShieldDispatches(status: ShieldedStatus | null | undefined, isError: boolean): Map<string, PendingDispatch> {
  if (isError || !status) return new Map();
  return new Map(status.pendingShields.map((lock) => [lock.txid, lock.pendingDispatch ?? "queued"]));
}

export function decorateActivityRow(
  row: ActivityRow,
  pendingShields: ReadonlyMap<string, PendingDispatch>,
  dexOrders?: ReadonlyMap<string, DexOrder>,
): RowDecor {
  const dispatch = pendingShields.get(row.txid);
  if (row.txType === "assetLock" && dispatch !== undefined && !isProblem(row.status)) {
    return { title: pendingDispatchLabel(dispatch), note: TxTitle.chipPending };
  }
  if (row.txType === "assetLock" && row.purpose?.kind === "shield") {
    return { tag: SOURCE_TAG.shielded };
  }
  if (!rowSource(row) && row.txType === "platformTransfer" && row.amount > 0 && row.label === SourceRowText.unshield) {
    return { tag: SOURCE_TAG.shielded };
  }
  if (!rowSource(row) && dexOrders && dexOrders.size > 0) {
    const swap = dexOrders.get(normalizeDexTxid(row.txid));
    if (swap) {
      const hasCustomLabel = !!row.label && row.label !== "Dash DEX";
      return {
        ...(hasCustomLabel ? {} : { title: dexOrderRowTitle(swap) }),
        ...(isProblem(row.status) ? {} : { leading: createElement(AssetIcon, { symbol: swap.symbol, chain: swap.chain, size: 30 }) }),
        tag: t("dex.history.tag"),
      };
    }
  }
  return decorateSource(row);
}
