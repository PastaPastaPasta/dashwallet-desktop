// Activity rows of the other balances: Platform-address activity (lane E2's `platform_activity`) and
// the shielded account's (lane E1's `shielded_history`). The engine's history knows Core
// transactions only, so these are synthetic `TxRow`s, told apart by their `platform:` or
// `shielded:` txid (`<source>:<kind>:<id>`), shown in List mode among the Core rows by date with a
// source tag. They open their own details sheet, built from the activity record (they have no Core
// transaction), and CSV export stays the Core history.

import { createElement } from "react";
import type { DexOrder, TxRow, PendingDispatch, PendingPlatformFund, PlatformActivity, ShieldedActivity, ShieldedStatus } from "../api/generated/types";
import { creditsToDuffs } from "../api/pending";
import type { RowDecor } from "../components/history";
import { AssetIcon } from "../dex/AssetIcon";
import { dexOrderRowTitle, normalizeDexTxid } from "../dex/link";
import { contactName, isProblem, TxTitle } from "../format/tx";
import { t } from "../i18n";
import { pendingDispatchLabel } from "../transfer/dispatch";
import { finishableFunds } from "../transfer/pendingFinish";

export type RowSource = "platform" | "shielded";
export type ActivityRow = TxRow & {
  platformFund?: PlatformActivity;
  pendingDispatch?: PendingDispatch;
  /** Earliest possible time (UNIX seconds) for an undated Shielded row. */
  notBefore?: number;
  /** Latest possible time (UNIX seconds) for an undated Shielded row. */
  notAfter?: number;
};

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
  /** A move of the Platform addresses' credits into this wallet's own Shielded balance. */
  toShielded: "Moved to Shielded",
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
  /** What a scan rebuilt of a move's change, with only a time range (the engine's residual). */
  shieldedChange: "Shielded change",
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
  // A move into the wallet's own Shielded balance is internal too: no sign.
  const internal = move || a.kind === "toShielded";
  const unknown = a.winnerKnown === false;
  const replaced = a.state === "replaced" && !unknown;
  // What a fund, an unshield, a recover or a registration refund adds to the Platform addresses reads as a receipt there.
  const received = a.kind === "incoming" || a.kind === "fromCore" || a.kind === "fromShielded" || a.kind === "recovered" || a.kind === "registrationRefund";
  // A move with no proved arrival shows what left (`credits`), never an amount that "arrives".
  const amount = replaced || (unknown && a.state !== "done") ? 0 : move ? (a.expectedDuffs ?? creditsToDuffs(a.credits)) : creditsToDuffs(a.credits);
  const topUp = a.kind === "toIdentity";
  const paid = a.kind === "outgoing" || a.kind === "send" || a.kind === "contactPayment" || topUp;
  const mayLand = !unknown && a.state === "failed" && a.mayLand && (internal || a.kind === "send" || a.kind === "contactPayment" || topUp);
  const kind = a.state === "done" || replaced || unknown ? "confirmed" : a.state === "pending" || mayLand ? "unconfirmed" : "notAccepted";
  return {
    ...base(`platform:${rowKind(a, all)}:${a.id}${unknown ? SETTLED_UNKNOWN : replaced ? REPLACED : mayLand ? MAY_LAND : ""}`, statusOf(kind), a.at, paid && amount !== 0 ? -amount : amount),
    txType: internal ? "platformTransfer" : received ? "recvWithAddress" : "sendToAddress",
    category: internal ? "platform" : received ? "received" : "sent",
    ...(isPlatformFund(a) ? { platformFund: a } : {}),
    address: internal || a.kind === "send" || a.kind === "contactPayment" ? a.to : a.address,
    ...(a.state === "pending" && !unknown && (move || a.kind === "fromCore" || a.kind === "fromShielded") ? { pendingDispatch: a.pendingDispatch ?? "queued" } : {}),
    ...(a.contact ? { counterparty: a.contact } : {}),
  };
}

/** A shielded activity row as a history row. Adding to the pool is an internal move (no sign). An
 * `unshield` pays a Platform address and a `withdrawal` a Dash address (E1's contract): each is a
 * payment out unless the engine says it is a self-transfer (a withdrawal it can't name the address
 * of reads as the move to the Dash wallet it was before Pay could send one); the rest are received or paid. A
 * spend the engine holds open (`refusal: held`: refused, or its outcome not known yet), or with no refusal whose
 * notes are held (`held`, the status's `heldSpends`), may still go through: unconfirmed, with its
 * amount, never "Not accepted". A released refusal reads as released whatever `held` says. A payment out that was not refused
 * shows what left the balance, its fee included, as a Core payment does (issue 1725). */
export function shieldedRow(a: ShieldedActivity, held?: ReadonlySet<string>): ActivityRow {
  // A send to the wallet's own shielded address: only its fee left the balance (issue 1963).
  const toSelf = a.kind === "sent" && a.direction === "selfTransfer";
  const internal = !toSelf && (a.kind === "shield" || a.kind === "shieldFromCore" || (a.kind === "withdrawal" && a.counterparty === null) || a.direction === "selfTransfer");
  const received = a.direction === "in";
  // The engine's refusal reads the library's holds with the journal, and a release is final: it
  // outranks the status's `heldSpends`, which may be from an earlier read.
  const failedSpend = a.status === "failed" && a.direction !== "in" && a.kind !== "shield" && a.kind !== "shieldFromCore";
  const mayLand = a.status !== "confirmed" && (a.refusal ? a.refusal === "held" : (held?.has(a.id) ?? failedSpend));
  const kind = a.status === "confirmed" ? "confirmed" : a.status === "failed" && !mayLand ? "notAccepted" : "unconfirmed";
  const withFee = a.direction === "out" && !internal && kind !== "notAccepted" && a.feeCredits !== null;
  const amount = toSelf
    ? kind === "notAccepted" || a.feeCredits === null
      ? 0
      : creditsToDuffs(a.feeCredits)
    : creditsToDuffs((withFee ? BigInt(a.credits) + BigInt(a.feeCredits!) : BigInt(a.credits)).toString());
  return {
    ...base(`shielded:${a.kind}:${a.id}${mayLand ? MAY_LAND : ""}`, statusOf(kind), a.createdAt, a.direction === "out" ? -amount : toSelf ? -amount || 0 : amount),
    blockHeight: a.blockHeight,
    txType: toSelf ? "sendToSelf" : internal ? "platformTransfer" : received ? "recvWithAddress" : "sendToAddress",
    category: internal ? "platform" : received ? "received" : "sent",
    address: a.counterparty,
    label: a.memo,
    ...(a.status === "pending" && !mayLand && (internal || a.kind === "sent" || a.kind === "unshield" || a.kind === "withdrawal") ? { pendingDispatch: a.pendingDispatch ?? "queued" } : {}),
    ...(a.notBefore !== undefined ? { notBefore: a.notBefore } : {}),
    ...(a.notAfter !== undefined ? { notAfter: a.notAfter } : {}),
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
    return isSettledUnknownRow(row) ? settledUnknownText(row).title : kind === "moveToCore" ? SourceRowText.moveToCore : kind === "contactPayment" ? SourceRowText.contactPayment : kind === "cancelMove" ? SourceRowText.cancelMove : kind === "cancelPayment" ? SourceRowText.cancelPayment : kind === "send" ? SourceRowText.platformSend : kind === "toIdentity" ? SourceRowText.toIdentity : kind === "fromCore" ? SourceRowText.fromCore : kind === "recovered" ? SourceRowText.recovered : kind === "fromShielded" ? SourceRowText.fromShielded : kind === "toShielded" ? SourceRowText.toShielded : kind === "registrationRefund" ? SourceRowText.registrationRefund : kind === "incoming" ? SourceRowText.platformIncoming : SourceRowText.platformOutgoing;
  switch (kind) {
    case "shield":
    case "shieldFromCore":
      return SourceRowText.shieldedAdd;
    case "unshield":
      return row.category === "platform" ? SourceRowText.shieldedToPlatform : SourceRowText.shieldedSentToPlatform;
    case "withdrawal":
      return row.category === "platform" ? SourceRowText.moveToCore : SourceRowText.shieldedSent;
    case "received":
      return SourceRowText.shieldedReceived;
    case "sent":
      return row.txType === "sendToSelf" ? TxTitle.sentToYourself : SourceRowText.shieldedSent;
    case "identityTopUp":
      return SourceRowText.toIdentity;
    case "spend":
      // A spend to the wallet's own Shielded balance comes only from a scan's rebuilt residual: a move's change.
      if (row.category === "platform") return SourceRowText.shieldedChange;
      return row.amount > 0 ? SourceRowText.shieldedReceived : SourceRowText.shieldedPaid;
    default:
      // A spend a scan found reads by its direction: what came in is received, never "paid".
      return row.amount > 0 ? SourceRowText.shieldedReceived : SourceRowText.shieldedPaid;
  }
}

export interface SourceFilter {
  dateFrom?: number;
  /** Exclusive. */
  dateTo?: number;
  minAmount?: number;
}

/** The `extra` rows the date range and minimum amount keep, as the engine applies them to Core
 * rows (an unbounded row without a time is dropped by a date range; a row bounded on both ends
 * stays when its whole window lies inside the range). */
export function filterExtra(extra: ActivityRow[], filter: SourceFilter): ActivityRow[] {
  const dated = filter.dateFrom !== undefined || filter.dateTo !== undefined;
  return extra.filter((r) => {
    const inDate =
      r.timestamp !== null
        ? (filter.dateFrom === undefined || r.timestamp >= filter.dateFrom) && (filter.dateTo === undefined || r.timestamp < filter.dateTo)
        : !dated ||
          (r.notBefore !== undefined &&
            r.notAfter !== undefined &&
            (filter.dateFrom === undefined || r.notBefore >= filter.dateFrom) &&
            (filter.dateTo === undefined || r.notAfter < filter.dateTo));
    return inDate && (filter.minAmount === undefined || Math.abs(r.amount) >= filter.minAmount);
  });
}

const sameLocalDay = (a: number, b: number) => {
  const da = new Date(a * 1000);
  const db = new Date(b * 1000);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};

/** Newest first; a bounded undated row sorts in the same position its group card renders
 * (multi-day windows sit immediately below `notAfter`, same-day windows sit between their bounds
 * inside that day), and an unbounded row (a fresh arrival) is the newest, as the engine sorts it. */
const at = (r: ActivityRow) => {
  if (r.timestamp !== null) return r.timestamp;
  if (r.notBefore !== undefined && r.notAfter !== undefined) {
    return sameLocalDay(r.notBefore, r.notAfter) ? (r.notBefore + r.notAfter) / 2 : r.notAfter - 0.5;
  }
  if (r.notBefore !== undefined) return r.notBefore + 0.5;
  if (r.notAfter !== undefined) return r.notAfter - 0.5;
  return Number.POSITIVE_INFINITY;
};
const newestFirst = (a: ActivityRow, b: ActivityRow) => (at(a) === at(b) ? 0 : at(b) > at(a) ? 1 : -1);

const isSyntheticWithdrawal = (r: TxRow): boolean =>
  r.txid.startsWith("shielded:withdrawal:") || r.txid.startsWith("platform:moveToCore:");

export function platformFundId(row: TxRow): string | null {
  return row.txType === "assetLock" && !row.purpose && row.amount < 0 ? `fund-${row.txid}` : null;
}

export function isPlatformFund(record: PlatformActivity): boolean {
  return record.kind === "fromCore" && (record.state === "done" || record.state === "pending");
}

function pairPlatformFunds(rows: ActivityRow[], extra: ActivityRow[]) {
  const funds = new Map<string, PlatformActivity>();
  for (const row of extra) {
    if (row.platformFund) funds.set(row.platformFund.id, row.platformFund);
  }
  if (!funds.size) return { core: rows, extra };
  const core = rows.map((row) => {
    const id = platformFundId(row);
    const fund = id && funds.get(id);
    if (!fund) return row;
    funds.delete(fund.id);
    return { ...row, platformFund: fund };
  });
  return { core, extra: extra.filter((row) => !row.platformFund || funds.has(row.platformFund.id)) };
}

/** One closest-in-time pairing of `extra` rows with Core rows: drops each paired extra row. */
function dropPaired(extra: ActivityRow[], pairs: { extraIdx: number; coreIdx: number; delta: number }[]): ActivityRow[] {
  if (pairs.length === 0) return extra;
  pairs.sort((a, b) => a.delta - b.delta || a.extraIdx - b.extraIdx || a.coreIdx - b.coreIdx);
  const matchedExtra = new Set<number>();
  const matchedCore = new Set<number>();
  for (const p of pairs) {
    if (matchedExtra.has(p.extraIdx) || matchedCore.has(p.coreIdx)) continue;
    matchedExtra.add(p.extraIdx);
    matchedCore.add(p.coreIdx);
  }
  return matchedExtra.size === 0 ? extra : extra.filter((_, idx) => !matchedExtra.has(idx));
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
 * closest in time first (issue 1718). */
function dedupeCoreShields(coreRows: readonly TxRow[], extra: ActivityRow[]): ActivityRow[] {
  if (extra.length === 0) return extra;
  const payments = new Set(coreRows.flatMap((row) => row.txType === "assetLock" && row.purpose?.kind === "shieldPayment" && row.purpose.activityId ? [row.purpose.activityId] : []));
  if (payments.size) extra = extra.filter((row) => {
    const [source, kind, id] = row.txid.split(":");
    return source !== "shielded" || (kind !== "sent" && kind !== "shieldFromCore") || !payments.has(id);
  });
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

function dedupePayouts(coreRows: readonly TxRow[], extra: ActivityRow[]): ActivityRow[] {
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
  const pairs: { extraIdx: number; coreIdx: number; delta: number }[] = [];
  for (let ei = 0; ei < extra.length; ei++) {
    const r = extra[ei];
    if (!isSyntheticWithdrawal(r) || r.status.kind !== "confirmed" || !r.address) continue;
    const candidates = byAddress.get(r.address);
    if (!candidates) continue;
    const expected = Math.abs(r.amount);
    const min = Math.min(Math.floor(expected * 0.9), Math.max(0, expected - 20_000));
    for (const c of candidates) {
      if (c.amount > expected || c.amount < min) continue;
      if (c.timestamp !== null && r.timestamp !== null && c.timestamp < r.timestamp - 600) continue;
      const delta = c.timestamp !== null && r.timestamp !== null ? Math.abs(c.timestamp - r.timestamp) : 0;
      pairs.push({ extraIdx: ei, coreIdx: c.idx, delta });
    }
  }
  return dropPaired(extra, pairs);
}

export function activityList(rows: ActivityRow[], more: boolean, extra: ActivityRow[], filter?: SourceFilter) {
  const paired = pairPlatformFunds(rows, extra);
  const remaining = dedupeCoreShields(rows, dedupePayouts(rows, paired.extra));
  const extraShown = filter ? filterExtra(remaining, filter) : remaining;
  const oldest = more ? (rows.at(-1)?.timestamp ?? null) : null;
  const shown = oldest === null ? extraShown : extraShown.filter((row) => at(row) >= oldest);
  // Stable: on a tie the Core row stays first.
  const merged = shown.length === 0 ? paired.core : [...paired.core, ...shown].sort(newestFirst);
  return { rows: merged, extraShown };
}

export function mergeActivity(rows: ActivityRow[], more: boolean, extra: ActivityRow[]): ActivityRow[] {
  return activityList(rows, more, extra).rows;
}

const decorateSource = (row: ActivityRow): RowDecor => {
  const source = rowSource(row);
  if (!source) return {};
  const replaced = isReplacedRow(row);
  const party = contactName(row.counterparty);
  const title = activityRowTitle(row);
  const tag = SOURCE_TAG[source];
  return {
    title,
    ...(party ? { party } : {}),
    // "Received in Shielded" says it already: one statement, not the title and a chip.
    ...(title.includes(tag) ? {} : { tag }),
    ...(replaced ? { note: SourceRowText.replaced, hideAmount: true } : isSettledUnknownRow(row) ? (row.amount === 0 ? { hideAmount: true } : {}) : isMayLandRow(row) ? { note: SourceRowText.mayLand } : {}),
  };
};

/** Core `rows` with what a rescanned Shielded history says of them (issue 283): the asset lock
 * of a shield reads as the shield, the asset unlock of a withdrawal as the unshield, as on the
 * device that made them, whose records a restore or a restart does not carry. `pendingShields`:
 * the locks Shielded status lists as not applied yet (`ShieldedStatus.pendingShields`), which read
 * as the shield from the moment they exist, before the engine marks them settled. */
export function withShieldedLegs(rows: TxRow[], shielded: readonly ShieldedActivity[] | null | undefined, pendingShields: readonly { txid: string }[] = []): TxRow[] {
  const shields = new Set<string>(pendingShields.map((p) => p.txid));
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

/** The adds to Platform still on their way, by lock txid: none this version can't finish or Platform refused. */
export function pendingFundTxids(funds: readonly PendingPlatformFund[] | null | undefined, isError: boolean): ReadonlySet<string> {
  return new Set(isError ? [] : finishableFunds(funds).map((f) => f.txid));
}

export function decorateActivityRow(
  row: ActivityRow,
  pendingShields: ReadonlyMap<string, PendingDispatch>,
  dexOrders?: ReadonlyMap<string, DexOrder>,
  pendingFunds: ReadonlySet<string> = new Set(),
): RowDecor {
  // A transfer on its way is a transfer, pending: where it goes, never "Sent".
  if (row.txType === "assetLock" && !isProblem(row.status)) {
    if (pendingShields.has(row.txid)) return { title: t("transfer.status.toShielded"), note: TxTitle.chipPending };
    if (pendingFunds.has(row.txid)) return { title: t("transfer.status.toPlatform"), note: TxTitle.chipPending };
  }
  if (row.txType === "assetLock" && row.purpose?.kind === "shield") {
    return { tag: SOURCE_TAG.shielded };
  }
  if (row.txType === "assetLock" && row.platformFund) {
    const transfer = { internalTransfer: true, tag: SOURCE_TAG.platform };
    if (isProblem(row.status) || row.status.dropped) return transfer;
    if (row.platformFund.state === "pending") {
      return { ...transfer, title: pendingDispatchLabel(row.platformFund.pendingDispatch ?? "queued"), note: TxTitle.chipPending };
    }
    return row.label ? transfer : { ...transfer, title: t("transfer.outcome.movedToPlatform") };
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
