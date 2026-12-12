// List-mode transaction presentation (UX-SPEC §4.9, §5.4, §5.5, §5.7), ported from
// Sources/WalletFeatures/Common/Presentation.swift so both stacks title, chip and group
// transactions the same way.

import type { TxCategoryName, TxCounterparty, TxPurpose, TxRow, TxStatusInfo, TxTypeName } from "../api/generated/types";
import { initials } from "../contacts/model";
import { t } from "../i18n";

export const TxTitle = {
  received: "Received",
  sent: "Sent",
  sentToYourself: "Sent to yourself",
  internalTransfer: "Internal transfer",
  mixing: "Mixing",
  coinJoinSend: "CoinJoin Send",
  masternodeReward: "Masternode reward",
  mined: "Mined",
  providerTransaction: "Provider transaction (ProTx)",
  /** A lock whose purpose the engine has not said yet: Dash moved to the wallet's Platform side. */
  assetLock: "Moved to Platform",
  shield: "Added to Shielded",
  platformTopUp: "Moved to Platform",
  identityRegistration: "Identity created",
  identityTopUp: "Identity balance top-up",
  invitation: "Invitation",
  fromPlatform: "From Platform",
  fromShielded: "From Shielded",
  chipPending: "Pending",
  chipInstantSend: "InstantSend",
  chipConflicted: "Conflicted",
  chipAbandoned: "Abandoned",
  chipNotAccepted: "Not accepted",
  locked: "Locked",
  today: "Today",
  yesterday: "Yesterday",
} as const;

export type MixingGroup = { kind: "mixingGroup"; rows: TxRow[] };

const MIXING: TxTypeName[] = [
  "recvWithCoinJoin",
  "coinJoinMixing",
  "coinJoinCollateralPayment",
  "coinJoinMakeCollaterals",
  "coinJoinCreateDenominations",
];

export function typeTitle(type: TxTypeName, category: TxCategoryName | null, amount: number): string {
  if (category === "reward" && type !== "generated") return TxTitle.masternodeReward;
  switch (type) {
    case "recvWithAddress":
    case "recvFromOther":
    case "dustReceive":
      return TxTitle.received;
    case "sendToAddress":
    case "sendToOther":
      return TxTitle.sent;
    case "sendToSelf":
      return TxTitle.sentToYourself;
    case "coinJoinSend":
      return TxTitle.coinJoinSend;
    case "generated":
      return TxTitle.mined;
    case "masternodeRegistration":
    case "masternodeUpdate":
      return TxTitle.providerTransaction;
    case "assetLock":
      return TxTitle.assetLock;
    case "platformTransfer":
      return TxTitle.internalTransfer;
    default:
      return MIXING.includes(type) ? TxTitle.mixing : amount >= 0 ? TxTitle.received : TxTitle.sent;
  }
}

/** What a Platform funding paid for, when the engine's registration or shield records say. */
export function purposeTitle(purpose: TxPurpose | undefined): string | null {
  if (!purpose) return null;
  switch (purpose.kind) {
    case "usernameRegistration":
      return `Username @${purpose.username.replace(/^@/, "")}`;
    case "shield":
      return TxTitle.shield;
    case "shieldPayment":
      return t("pay.route.sentToShielded");
    case "platformTopUp":
      return TxTitle.platformTopUp;
    case "identityRegistration":
      return TxTitle.identityRegistration;
    case "identityTopUp":
      return TxTitle.identityTopUp;
    case "invitation":
      return TxTitle.invitation;
    case "fromPlatform":
      return TxTitle.fromPlatform;
    case "fromShielded":
      return TxTitle.fromShielded;
    default:
      return null;
  }
}

/** How a DashPay counterparty (DP3-02) is named: its display name (trimmed; the contact chose
 * it), else `@username`; `null` while neither is known (the username lands later), never the
 * identity id. */
export function contactName(c: TxCounterparty | undefined): string | null {
  if (!c) return null;
  return c.displayName?.trim() || (c.username ? `@${c.username}` : null);
}

/** The initials avatar's letters for a counterparty (DP3-07 D1): those of the name `contactName`
 * shows; `null` while it has none, or a name with no letter, so the row keeps its type icon. */
export function contactLetters(c: TxCounterparty | undefined): string | null {
  const name = contactName(c);
  const letters = name === null ? null : initials(name);
  return letters === "?" ? null : letters;
}

/** Label first, then the DashPay contact's name (DP3-02), then the type title. Never the raw
 * address. A row's title comes only from here (U-03 D14). */
export function txTitle(row: Pick<TxRow, "txType" | "category" | "amount" | "label" | "counterparty" | "purpose">): string {
  return row.label || contactName(row.counterparty) || purposeTitle(row.purpose) || typeTitle(row.txType, row.category, row.amount);
}

/** Who a payment is with, in the activity row's words: the DashPay contact (`contactName`),
 * else the address label, else a shortened address. */
export function detailWho(row: Pick<TxRow, "label" | "address" | "counterparty">): string | null {
  const label = row.label?.trim() || null;
  return contactName(row.counterparty) ?? label ?? (row.address ? shortAddress(row.address) : null);
}

/** What happened, in the activity row's words: a username registration's purpose, else the type
 * title (`Sent`, `Received`, `Mixing`, …). */
export function detailWhat(row: Pick<TxRow, "txType" | "category" | "amount" | "purpose">): string {
  return purposeTitle(row.purpose) ?? typeTitle(row.txType, row.category, row.amount);
}

/** What a row says aloud about its contact when the title is something else, a label
 * (DP3-07 D13): the avatar is decoration, so "from Bob Builder" / "to Bob Builder"; `null` when the
 * title already names the contact or the row has no named contact. */
export function contactAside(row: Pick<TxRow, "amount" | "counterparty">, title: string): string | null {
  const name = contactName(row.counterparty);
  if (name === null || title === name) return null;
  return `${row.amount < 0 ? "to" : "from"} ${name}`;
}

/** dash-qt `TransactionTableModel::formatTxType`: the Type column of table mode. */
export function tableTypeTitle(type: TxTypeName): string {
  switch (type) {
    case "recvWithAddress":
      return "Received with";
    case "recvFromOther":
      return "Received from";
    case "recvWithCoinJoin":
      return "Received via CoinJoin";
    case "sendToAddress":
    case "sendToOther":
      return "Sent to";
    case "sendToSelf":
      return "Payment to yourself";
    case "generated":
      return "Mined";
    case "coinJoinMixing":
      return "CoinJoin Mixing";
    case "coinJoinCollateralPayment":
      return "CoinJoin Collateral Payment";
    case "coinJoinMakeCollaterals":
      return "CoinJoin Make Collateral Inputs";
    case "coinJoinCreateDenominations":
      return "CoinJoin Create Denominations";
    case "coinJoinSend":
      return "CoinJoin Send";
    case "platformTransfer":
      return "Platform Transfer";
    case "dustReceive":
      return "Dust Receive";
    case "dataTransaction":
      return "Data";
    case "masternodeRegistration":
      return "Masternode Registration";
    case "masternodeUpdate":
      return "Masternode Update";
    case "assetLock":
      return "Asset Lock";
    case "other":
      return "Other";
  }
}

/** Table mode's Address / Label column (dash-qt): the label, else the DashPay contact's name
 * (DP3-02, U-03 D14), else the address, else "(n/a)". */
export function rowParty(row: Pick<TxRow, "address" | "label" | "counterparty">): string {
  return row.label || contactName(row.counterparty) || row.address || "(n/a)";
}

// ---------------------------------------------------------------- filters

/** dash-qt's date filter, without Range (U-03 D12). */
export type DateChoice = "all" | "today" | "thisWeek" | "thisMonth" | "lastMonth" | "thisYear";

export const DATE_CHOICES: { id: DateChoice; title: string }[] = [
  { id: "all", title: "All" },
  { id: "today", title: "Today" },
  { id: "thisWeek", title: "This week" },
  { id: "thisMonth", title: "This month" },
  { id: "lastMonth", title: "Last month" },
  { id: "thisYear", title: "This year" },
];

/** The UNIX-second bounds of a date choice in local time (weeks start on Monday, as dash-qt's);
 * `dateTo` is exclusive, as the engine's `date_to`. */
export function dateRange(choice: DateChoice, now: Date): { dateFrom?: number; dateTo?: number } {
  const s = (d: Date) => Math.floor(d.getTime() / 1000);
  const y = now.getFullYear();
  const m = now.getMonth();
  switch (choice) {
    case "all":
      return {};
    case "today":
      return { dateFrom: s(startOfDay(now)) };
    case "thisWeek":
      return { dateFrom: s(new Date(y, m, now.getDate() - ((now.getDay() + 6) % 7))) };
    case "thisMonth":
      return { dateFrom: s(new Date(y, m, 1)) };
    case "lastMonth":
      return { dateFrom: s(new Date(y, m - 1, 1)), dateTo: s(new Date(y, m, 1)) };
    case "thisYear":
      return { dateFrom: s(new Date(y, 0, 1)) };
  }
}

export type TxIcon = "received" | "sent" | "internalTransfer" | "mixing" | "mining" | "error";

export function txIcon(type: TxTypeName, status: TxStatusInfo, amount: number, purpose?: TxPurpose): TxIcon {
  if (isProblem(status)) return "error";
  if (type === "generated") return "mining";
  if (isInternal(type) || (type === "assetLock" && purpose?.kind === "shield")) return "internalTransfer";
  if (MIXING.includes(type)) return "mixing";
  return amount < 0 || (amount === 0 && type === "sendToAddress") ? "sent" : "received";
}

/** One status chip, or null when the transaction is settled ("quiet when fine"). */
export function txChip(status: TxStatusInfo): string | null {
  if (status.dropped) return t("activity.status.droppedLabel");
  switch (status.kind) {
    case "conflicted":
      return TxTitle.chipConflicted;
    case "abandoned":
      return TxTitle.chipAbandoned;
    case "notAccepted":
      return TxTitle.chipNotAccepted;
    case "immature":
    case "confirmed":
      return null;
    case "unconfirmed":
      return status.instantLocked ? TxTitle.chipInstantSend : TxTitle.chipPending;
    case "confirming":
      return status.instantLocked && !status.chainLocked ? TxTitle.chipInstantSend : null;
  }
}

/** A collapsed mixing group's chip: Pending if any row is, else InstantSend if any row is. */
export function groupChip(rows: TxRow[]): string | null {
  const chips = rows.map((row) => txChip(row.status));
  return chips.find((chip) => chip === TxTitle.chipPending) ?? chips.find((chip) => chip !== null) ?? null;
}

/** A group's total in duffs, added exactly; `null` when a member or the total is past what a
 * number holds exactly, so the group shows no total rather than a rounded one. */
export function groupAmount(rows: TxRow[]): number | null {
  if (!rows.every((row) => Number.isSafeInteger(row.amount))) return null;
  const sum = rows.reduce((total, row) => total + BigInt(row.amount), 0n);
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return sum <= max && sum >= -max ? Number(sum) : null;
}

/** The transaction failed: the chip is in the danger tone, the title secondary, the icon an error. */
export function isProblem(status: TxStatusInfo): boolean {
  return status.kind === "conflicted" || status.kind === "abandoned" || status.kind === "notAccepted";
}

export function trailingStatus(status: TxStatusInfo): string | null {
  return status.kind === "immature" ? TxTitle.locked : null;
}

/** A payment to yourself or an internal move (the icon and chip). */
export function isInternal(type: TxTypeName): boolean {
  return type === "sendToSelf" || type === "platformTransfer";
}

/** The amount a row or detail shows. A self-send shows its fee as money that left; only a pool move
 * between the wallet's own pools is shown unsigned. */
export function shownAmount(amount: number, type: TxTypeName): { duffs: number; signed: boolean } {
  return type === "platformTransfer" ? { duffs: Math.abs(amount), signed: false } : { duffs: amount, signed: true };
}

export function isMixing(type: TxTypeName): boolean {
  return MIXING.includes(type);
}

/** Collapses adjacent CoinJoin rows in a day card; callers keep table/CSV rows unchanged. A
 * conflicted, abandoned or refused row stays on its own so its warning is never folded away. */
export function groupConsecutiveMixing(rows: TxRow[]): (TxRow | MixingGroup)[] {
  const grouped: (TxRow | MixingGroup)[] = [];
  let run: TxRow[] = [];
  const flush = () => {
    if (run.length === 1) grouped.push(run[0]);
    else if (run.length > 1) grouped.push({ kind: "mixingGroup", rows: run });
    run = [];
  };
  for (const row of rows) {
    if (isMixing(row.txType) && !isProblem(row.status)) run.push(row);
    else {
      flush();
      grouped.push(row);
    }
  }
  flush();
  return grouped;
}

/** First and last twelve characters around an ellipsis when longer than 24 characters. */
export function shortAddress(address: string): string {
  return address.length > 24 ? `${address.slice(0, 12)}…${address.slice(-12)}` : address;
}

// ---------------------------------------------------------------- dates

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** Today or Yesterday: a day whose title names it without a date (and needs no weekday beside it). */
export function relativeDay(day: Date, now: Date): "today" | "yesterday" | null {
  const that = startOfDay(day).getTime();
  if (that === startOfDay(now).getTime()) return "today";
  if (that === startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)).getTime()) return "yesterday";
  return null;
}

export function dayTitle(day: Date, now: Date, locale?: string): string {
  const relative = relativeDay(day, now);
  if (relative) return TxTitle[relative];
  return day.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" });
}

export const weekday = (day: Date, locale?: string) => day.toLocaleDateString(locale, { weekday: "long" });

export const timeOfDay = (d: Date, locale?: string) => d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });

/** A notification row's one value, never a date its heading already says: the time today or under a
 * day's heading (`timeOnly`), else the day alone ("Oct 5", with the year only when it isn't this one). */
export function rowWhen(at: Date, now: Date, locale: string | undefined, timeOnly = false): string {
  if (timeOnly || at.toDateString() === now.toDateString()) return timeOfDay(at, locale);
  return at.toLocaleDateString(locale, { month: "short", day: "numeric", year: at.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

/** "Oct 6, 2026 at 1:39 AM" (UX-SPEC §5.7 detail style). */
export function detailDate(d: Date, locale?: string): string {
  const date = d.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  return t("components.date.at", { date, time: timeOfDay(d, locale) });
}

export interface DayBucket<T> {
  /** Local midnight, or null for undated items (they go last). */
  day: Date | null;
  items: T[];
}

/** Optional chronological bounds (UNIX seconds) attached to an undated Shielded row. */
export interface TimeBounded {
  timestamp: number | null;
  notBefore?: number;
  notAfter?: number;
}

export type HistoryBucket<T> =
  | { kind: "day"; day: Date; items: T[] }
  | { kind: "after"; fromDay: Date; items: T[] }
  | { kind: "before"; toDay: Date; items: T[] }
  | { kind: "between"; fromDay: Date; toDay: Date; items: T[] }
  | { kind: "undated"; items: T[] };

/** Groups by calendar day, newest day first, keeping the order inside a day. */
export function groupByDay<T>(items: T[], date: (item: T) => Date | null): DayBucket<T>[] {
  const order: (number | null)[] = [];
  const byDay = new Map<number | null, T[]>();
  for (const item of items) {
    const d = date(item);
    const key = d ? startOfDay(d).getTime() : null;
    if (!byDay.has(key)) {
      order.push(key);
      byDay.set(key, []);
    }
    byDay.get(key)!.push(item);
  }
  order.sort((a, b) => (a === null ? 1 : b === null ? -1 : b - a));
  return order.map((k) => ({ day: k === null ? null : new Date(k), items: byDay.get(k)! }));
}

const longDate = (d: Date, locale?: string) => d.toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric" });
const shortDate = (d: Date, locale?: string) => d.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });

/** Groups history rows by calendar day or chronological bound window, newest first, with completely
 * unbounded rows last. Same-day bounds (and `after` starting today) join that calendar day's card. */
export function groupHistoryRows<T extends TimeBounded>(items: T[], now?: Date): HistoryBucket<T>[] {
  type Entry = { bucket: HistoryBucket<T>; dayMs: number; rank: number; tieMs: number };
  const todayMs = now ? startOfDay(now).getTime() : null;
  const entries = new Map<string, Entry>();
  const add = (key: string, make: () => Entry, item: T) => {
    let entry = entries.get(key);
    if (!entry) {
      entry = make();
      entries.set(key, entry);
    }
    entry.bucket.items.push(item);
  };
  for (const item of items) {
    if (item.timestamp !== null && item.timestamp !== 0) {
      const day = startOfDay(new Date(item.timestamp * 1000));
      const ms = day.getTime();
      add(`day:${ms}`, () => ({ bucket: { kind: "day", day, items: [] }, dayMs: ms, rank: 0, tieMs: 0 }), item);
      continue;
    }
    const fromDay = item.notBefore ? startOfDay(new Date(item.notBefore * 1000)) : null;
    const toDay = item.notAfter ? startOfDay(new Date(item.notAfter * 1000)) : null;
    if (fromDay && toDay) {
      const fMs = fromDay.getTime();
      const tMs = toDay.getTime();
      if (fMs === tMs) {
        add(`day:${fMs}`, () => ({ bucket: { kind: "day", day: fromDay, items: [] }, dayMs: fMs, rank: 0, tieMs: 0 }), item);
      } else {
        const lo = fMs < tMs ? fromDay : toDay;
        const hi = fMs < tMs ? toDay : fromDay;
        add(
          `between:${lo.getTime()}:${hi.getTime()}`,
          () => ({ bucket: { kind: "between", fromDay: lo, toDay: hi, items: [] }, dayMs: hi.getTime(), rank: -1, tieMs: lo.getTime() }),
          item,
        );
      }
    } else if (fromDay) {
      const ms = fromDay.getTime();
      if (todayMs !== null && ms >= todayMs) {
        add(`day:${ms}`, () => ({ bucket: { kind: "day", day: fromDay, items: [] }, dayMs: ms, rank: 0, tieMs: 0 }), item);
      } else {
        add(`after:${ms}`, () => ({ bucket: { kind: "after", fromDay, items: [] }, dayMs: ms, rank: 1, tieMs: 0 }), item);
      }
    } else if (toDay) {
      const ms = toDay.getTime();
      add(`before:${ms}`, () => ({ bucket: { kind: "before", toDay, items: [] }, dayMs: ms, rank: -2, tieMs: 0 }), item);
    } else {
      add("undated", () => ({ bucket: { kind: "undated", items: [] }, dayMs: Number.NEGATIVE_INFINITY, rank: 0, tieMs: 0 }), item);
    }
  }
  return [...entries.values()]
    .sort((a, b) => (b.dayMs !== a.dayMs ? b.dayMs - a.dayMs : b.rank !== a.rank ? b.rank - a.rank : b.tieMs - a.tieMs))
    .map((e) => e.bucket);
}

/** Stable React key for a history group card. */
export function historyBucketKey(b: HistoryBucket<unknown>): string {
  switch (b.kind) {
    case "day":
      return `day:${b.day.getTime()}`;
    case "after":
      return `after:${b.fromDay.getTime()}`;
    case "before":
      return `before:${b.toDay.getTime()}`;
    case "between":
      return `between:${b.fromDay.getTime()}:${b.toDay.getTime()}`;
    case "undated":
      return "undated";
  }
}

/** Heading text for a history group card. */
export function historyBucketTitle(b: HistoryBucket<unknown>, now: Date, locale?: string): string {
  switch (b.kind) {
    case "day":
      return dayTitle(b.day, now, locale);
    case "after":
      return t("components.date.onOrAfter", { date: longDate(b.fromDay, locale) });
    case "before":
      return t("components.date.onOrBefore", { date: longDate(b.toDay, locale) });
    case "between": {
      const from =
        b.fromDay.getFullYear() === b.toDay.getFullYear()
          ? b.fromDay.toLocaleDateString(locale, { month: "long", day: "numeric" })
          : longDate(b.fromDay, locale);
      return t("components.date.between", { from, to: longDate(b.toDay, locale) });
    }
    case "undated":
      return t("components.history.undated");
  }
}

/** Honest time-window caption for an undated row in its details sheet, or `null` when unbounded. */
export function detailBoundDate(row: Pick<TimeBounded, "notBefore" | "notAfter">, locale?: string): string | null {
  const from = row.notBefore ? new Date(row.notBefore * 1000) : null;
  const to = row.notAfter ? new Date(row.notAfter * 1000) : null;
  if (from && to) {
    if (startOfDay(from).getTime() === startOfDay(to).getTime()) {
      const fromTime = timeOfDay(from, locale);
      const toTime = timeOfDay(to, locale);
      return fromTime === toTime ? detailDate(from, locale) : t("components.date.betweenOnDay", { date: shortDate(from, locale), from: fromTime, to: toTime });
    }
    return t("components.date.between", { from: detailDate(from, locale), to: detailDate(to, locale) });
  }
  if (from) return t("components.date.after", { date: detailDate(from, locale) });
  if (to) return t("components.date.before", { date: detailDate(to, locale) });
  return null;
}

export const rowDate = (row: Pick<TxRow, "timestamp">) => (row.timestamp ? new Date(row.timestamp * 1000) : null);

/** The newest rows whose day cards show at most `count` items, a run of adjacent mixing rows
 * counting as one item: Home's recent list fills its rows after grouping, not before. Unbounded
 * undated (in-flight) rows sort as the newest, so they are taken first though their card shows last. */
export function firstShownRows<T extends TxRow & TimeBounded>(rows: T[], count: number, now?: Date): T[] {
  const shown: T[] = [];
  let items = 0;
  const buckets = groupHistoryRows(rows, now);
  for (const bucket of [...buckets.filter((b) => b.kind === "undated"), ...buckets.filter((b) => b.kind !== "undated")])
    for (const item of groupConsecutiveMixing(bucket.items)) {
      if (items === count) return shown;
      shown.push(...("kind" in item ? (item.rows as T[]) : [item as T]));
      items += 1;
    }
  return shown;
}
