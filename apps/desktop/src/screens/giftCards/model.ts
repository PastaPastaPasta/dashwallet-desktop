import type { QueryClient } from "@tanstack/react-query";
import type { CtxMerchant } from "../../api/generated/CtxMerchant";
import type { CtxOrder } from "../../api/generated/CtxOrder";
import type { CtxOrderDetails } from "../../api/generated/CtxOrderDetails";
import type { GiftBrand } from "../../api/generated/GiftBrand";
import type { GiftBrandSummary } from "../../api/generated/GiftBrandSummary";
import type { GiftCardProduct } from "../../api/generated/GiftCardProduct";
import type { GiftOrder } from "../../api/generated/GiftOrder";
import type { GiftOrderDetails } from "../../api/generated/GiftOrderDetails";
import type { Outcome } from "../pay/model";

export type ProviderId = "ctx" | "piggy";

export interface UnifiedMerchant {
  key: string;
  name: string;
  bestDiscountBps: number;
  minCents: number | null;
  maxCents: number | null;
  hasFixed: boolean;
  hasRange: boolean;
  ctx: CtxMerchant | null;
  ctxOffers: CtxMerchant[];
  piggy: {
    brand: GiftBrand;
    summary: GiftBrandSummary | null;
  } | null;
}

export interface MerchantAmountOptions {
  fixedValues: number[];
  range: {
    min: number;
    max: number;
    wholeDollarsOnly: boolean;
  } | null;
  bestDiscountBps: number;
}

export type ProviderOffer =
  | {
      provider: "ctx";
      merchantId: string;
      discountBps: number;
      instantDelivery: boolean;
      signedIn: boolean;
    }
  | {
      provider: "piggy";
      brandId: string;
      productId: number;
      productName: string;
      discountBps: number;
      instantDelivery: boolean;
      signedIn: boolean;
    };

export interface UnifiedOrder {
  key: string;
  provider: ProviderId;
  id: string;
  merchantName: string;
  cents: number | null;
  expiresAt: number;
  createdAt: number;
  hasTxid: boolean;
  paymentUnknown: boolean;
  statusHint: "awaitingPayment" | "paymentSubmitted" | "processing" | "complete" | "cancelled" | "unknown" | null;
}

const MANUAL_ALIASES: Record<string, string> = {
  "dominos pizza": "dominos",
  "the home depot": "home depot",
  tjx: "tj maxx",
  "t j maxx": "tj maxx",
  "tj maxx": "tj maxx",
};

export function cleanMerchantName(raw: string): string {
  let name = raw
    .replace(/&amp;/gi, "&")
    .replace(/[\u2018\u2019]/g, "'")
    .trim();
  for (;;) {
    const next = name
      .replace(/\s*\((?:same day|instant) delivery\)\s*$/i, "")
      .replace(/\s*(?:\busd\b|\busa\b|\bus\b)\s*$/i, "")
      .replace(/-usa$/i, "")
      .replace(/[®™]+$/g, "")
      .trim();
    if (next === name) break;
    name = next;
  }
  return name || raw.trim();
}

export function cleanOrderMerchantName(raw: string): string {
  let name = cleanMerchantName(raw);
  for (;;) {
    const next = name
      .replace(/\s+(?:e-?gift|digital\s+gift|gift)\s+cards?(?:\s+\$?\d+(?:\.\d{1,2})?(?:\s*[-–]\s*\$?\d+(?:\.\d{1,2})?)?)?$/i, "")
      .replace(/\s+\$?\d+(?:\.\d{1,2})?\s*[-–]\s*\$?\d+(?:\.\d{1,2})?$/i, "")
      .replace(/\s+\$\d+(?:\.\d{1,2})?$/i, "")
      .trim();
    if (next === name) break;
    name = next;
  }
  return name || cleanMerchantName(raw);
}

export function findMerchantForOrder(
  orderName: string,
  merchants: readonly UnifiedMerchant[],
): UnifiedMerchant | null {
  const cleaned = cleanOrderMerchantName(orderName);
  const key = merchantMatchKey(cleaned);
  if (!key) return null;
  const exact = merchants.find((m) => m.key === key);
  if (exact) return exact;
  let best: UnifiedMerchant | null = null;
  for (const m of merchants) {
    if (key.startsWith(`${m.key} `) && (!best || m.key.length > best.key.length)) {
      best = m;
    }
  }
  return best;
}

export function merchantMatchKey(raw: string): string {
  const cleaned = cleanMerchantName(raw)
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return Object.hasOwn(MANUAL_ALIASES, cleaned) ? MANUAL_ALIASES[cleaned] : cleaned;
}

export function merchantInitials(name: string): string {
  const words = name
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function minOpt(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxOpt(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export function mergeMerchants(
  ctxMerchants: readonly CtxMerchant[],
  piggyBrands: readonly GiftBrand[],
  piggySummaries: readonly GiftBrandSummary[],
): UnifiedMerchant[] {
  const summaryByBrand = new Map<string, GiftBrandSummary>();
  for (const s of piggySummaries) {
    summaryByBrand.set(s.brandId, s);
  }

  const byKey = new Map<string, UnifiedMerchant>();

  for (const m of ctxMerchants) {
    const cleaned = cleanMerchantName(m.name);
    const key = merchantMatchKey(cleaned);
    if (!key) continue;
    const hasRange = m.min !== null && m.max !== null;
    const hasFixed = m.values.length > 0;
    const minCents = hasRange ? m.min : m.values.length > 0 ? m.values[0] : null;
    const maxCents = hasRange ? m.max : m.values.length > 0 ? m.values[m.values.length - 1] : null;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        name: cleaned,
        bestDiscountBps: m.discountBps,
        minCents,
        maxCents,
        hasFixed,
        hasRange,
        ctx: m,
        ctxOffers: [m],
        piggy: null,
      });
      continue;
    }
    existing.ctxOffers.push(m);
    if (m.discountBps > existing.bestDiscountBps) {
      existing.name = cleaned;
      existing.bestDiscountBps = m.discountBps;
      existing.ctx = m;
    }
    existing.hasFixed = existing.hasFixed || hasFixed;
    existing.hasRange = existing.hasRange || hasRange;
    existing.minCents = minOpt(existing.minCents, minCents);
    existing.maxCents = maxOpt(existing.maxCents, maxCents);
  }

  for (const brand of piggyBrands) {
    const cleaned = cleanMerchantName(brand.name);
    const key = merchantMatchKey(cleaned);
    if (!key) continue;
    const summary = summaryByBrand.get(brand.id) ?? null;
    const existing = byKey.get(key);
    if (existing && !existing.piggy) {
      existing.piggy = { brand, summary };
      if (summary !== null) existing.bestDiscountBps = Math.max(existing.bestDiscountBps, summary.discountBps);
      existing.hasFixed = existing.hasFixed || (summary?.hasFixed ?? false);
      existing.hasRange = existing.hasRange || (summary?.hasRange ?? false);
      existing.minCents = minOpt(existing.minCents, summary?.minCents ?? null);
      existing.maxCents = maxOpt(existing.maxCents, summary?.maxCents ?? null);
    } else {
      const rowKey = existing ? `${key}#piggy:${brand.id}` : key;
      byKey.set(rowKey, {
        key: rowKey,
        name: existing ? brand.name.trim() || cleaned : cleaned,
        bestDiscountBps: summary?.discountBps ?? 0,
        minCents: summary?.minCents ?? null,
        maxCents: summary?.maxCents ?? null,
        hasFixed: summary?.hasFixed ?? false,
        hasRange: summary?.hasRange ?? false,
        ctx: null,
        ctxOffers: [],
        piggy: { brand, summary },
      });
    }
  }

  return Array.from(byKey.values());
}

type CtxOffers = CtxMerchant | readonly CtxMerchant[] | null;

function ctxList(ctx: CtxOffers): readonly CtxMerchant[] {
  if (ctx === null) return [];
  return Array.isArray(ctx) ? (ctx as readonly CtxMerchant[]) : [ctx as CtxMerchant];
}

export function resolveAmountOptions(
  ctxOffers: CtxOffers,
  piggyProducts: readonly GiftCardProduct[] | null,
): MerchantAmountOptions {
  const fixedSet = new Set<number>();
  let rangeMin: number | null = null;
  let rangeMax: number | null = null;
  let anyFractionalRange = false;
  let anyWholeRange = false;
  let bestDiscountBps = 0;

  for (const ctx of ctxList(ctxOffers)) {
    bestDiscountBps = Math.max(bestDiscountBps, ctx.discountBps);
    for (const v of ctx.values) fixedSet.add(v);
    if (ctx.min !== null && ctx.max !== null) {
      rangeMin = minOpt(rangeMin, ctx.min);
      rangeMax = maxOpt(rangeMax, ctx.max);
      if (ctx.wholeDollarsOnly) anyWholeRange = true;
      else anyFractionalRange = true;
    }
  }

  for (const p of piggyProducts ?? []) {
    bestDiscountBps = Math.max(bestDiscountBps, p.discountBps);
    for (const v of p.values) fixedSet.add(v);
    if (p.min !== null && p.max !== null) {
      rangeMin = minOpt(rangeMin, p.min);
      rangeMax = maxOpt(rangeMax, p.max);
      anyFractionalRange = true;
    }
  }

  const fixedValues = Array.from(fixedSet).sort((a, b) => a - b);
  const range =
    rangeMin !== null && rangeMax !== null
      ? { min: rangeMin, max: rangeMax, wholeDollarsOnly: anyWholeRange && !anyFractionalRange }
      : null;

  return { fixedValues, range, bestDiscountBps };
}

function piggyProductPriority(p: GiftCardProduct): number {
  const isRange = p.min !== null && p.max !== null;
  if (!isRange && p.values.length === 1 && p.instantDelivery) return 4;
  if (!isRange && p.values.length === 1) return 3;
  if (isRange) return 2;
  return 1;
}

export function pickOffersForAmount(
  cents: number,
  ctxOffers: CtxOffers,
  piggyBrandId: string | null,
  piggyProducts: readonly GiftCardProduct[] | null,
  signedIn: { ctx: boolean; piggy: boolean },
): ProviderOffer[] {
  const offers: ProviderOffer[] = [];

  for (const ctx of ctxList(ctxOffers)) {
    const fixedMatch = ctx.values.includes(cents);
    const rangeMatch =
      ctx.min !== null &&
      ctx.max !== null &&
      cents >= ctx.min &&
      cents <= ctx.max &&
      (!ctx.wholeDollarsOnly || cents % 100 === 0);
    if (fixedMatch || rangeMatch) {
      offers.push({
        provider: "ctx",
        merchantId: ctx.id,
        discountBps: ctx.discountBps,
        instantDelivery: true,
        signedIn: signedIn.ctx,
      });
    }
  }

  if (piggyBrandId && piggyProducts && piggyProducts.length > 0) {
    const matching = piggyProducts.filter((p) => {
      if (p.min !== null && p.max !== null) return cents >= p.min && cents <= p.max;
      return p.values.includes(cents);
    });
    if (matching.length > 0) {
      matching.sort((a, b) => {
        if (b.discountBps !== a.discountBps) return b.discountBps - a.discountBps;
        return piggyProductPriority(b) - piggyProductPriority(a);
      });
      const best = matching[0];
      offers.push({
        provider: "piggy",
        brandId: piggyBrandId,
        productId: best.id,
        productName: best.name,
        discountBps: best.discountBps,
        instantDelivery: best.instantDelivery,
        signedIn: signedIn.piggy,
      });
    }
  }

  offers.sort((a, b) => {
    if (b.discountBps !== a.discountBps) return b.discountBps - a.discountBps;
    if (a.signedIn !== b.signedIn) return a.signedIn ? -1 : 1;
    if (a.instantDelivery !== b.instantDelivery) return a.instantDelivery ? -1 : 1;
    if (a.provider !== b.provider) return a.provider === "ctx" ? -1 : 1;
    return 0;
  });

  return offers;
}

export function formatDiscountBps(bps: number): string {
  const pct = bps / 100;
  if (Number.isInteger(pct)) return `${pct}%`;
  return `${pct.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`;
}

export function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function chipDollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

export function parseCents(text: string): number | null {
  const trimmed = text.trim().replace(/^\$/, "");
  return /^\d{1,4}(\.\d{1,2})?$/.test(trimmed) ? Math.round(Number(trimmed) * 100) : null;
}

export function discountedCents(cents: number, discountBps: number): number {
  const clamped = Math.max(-9_999, Math.min(9_999, Math.round(discountBps)));
  if (clamped === 0) return cents;
  return Math.round((cents * (10_000 - clamped)) / 10_000);
}

export function savingsCents(cents: number, discountBps: number): number {
  return Math.max(0, cents - discountedCents(cents, discountBps));
}

export function presetAmountsForRange(min: number, max: number): number[] {
  const candidates = [1000, 2500, 5000, 10000, 20000, 50000];
  return candidates.filter((c) => c >= min && c <= max).slice(0, 5);
}

/** Only a payment the network accepted moves on to fulfillment; an unknown or failed outcome keeps the result sheet for retry or recovery. */
export function paymentSent(outcome: Outcome): outcome is Extract<Outcome, { kind: "sent" }> {
  return outcome.kind === "sent";
}

/** Grace window after a successful payment broadcast before showing delayed-payment follow-ups. */
export const FULFILLMENT_GRACE_MS = 30_000;

/**
 * Exponential progress curve (6% → 98%) tuned so 7 seconds after send reaches 90%,
 * then asymptotically glides out through the 30-second grace window.
 */
const FULFILLMENT_TAU_SECS = 7 / Math.log(92 / 8);

export function fulfillmentProgressPercent(elapsedMs: number): number {
  const secs = Math.max(0, elapsedMs / 1000);
  return 6 + 92 * (1 - Math.exp(-secs / FULFILLMENT_TAU_SECS));
}

export interface DiscountBreakdown {
  fixedMaxBps: number;
  rangeMaxBps: number;
  modeDiscountsVary: boolean;
  fixedBps: Map<number, number>;
  fixedDiscountsVary: boolean;
  presetBps: Map<number, number>;
  presetDiscountsVary: boolean;
}

interface RangeBand {
  min: number;
  max: number;
  bps: number;
}

class RangeMaxHeap {
  private readonly items: RangeBand[] = [];

  push(item: RangeBand): void {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].bps >= a[i].bps) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }

  bestAt(cents: number): number | undefined {
    const a = this.items;
    while (a.length > 0 && a[0].max < cents) {
      const last = a.pop()!;
      if (a.length === 0) break;
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let top = i;
        if (l < n && a[l].bps > a[top].bps) top = l;
        if (r < n && a[r].bps > a[top].bps) top = r;
        if (top === i) break;
        [a[i], a[top]] = [a[top], a[i]];
        i = top;
      }
    }
    return a.length > 0 ? a[0].bps : undefined;
  }
}

function sweepBestRates(
  sortedAmounts: readonly number[],
  fixedIndex: Map<number, number>,
  anyRanges: readonly RangeBand[],
  wholeRanges: readonly RangeBand[],
): Map<number, number> {
  const result = new Map<number, number>();
  const anyHeap = new RangeMaxHeap();
  const wholeHeap = new RangeMaxHeap();
  let ai = 0;
  let wi = 0;
  for (const c of sortedAmounts) {
    while (ai < anyRanges.length && anyRanges[ai].min <= c) {
      if (anyRanges[ai].max >= c) anyHeap.push(anyRanges[ai]);
      ai++;
    }
    while (wi < wholeRanges.length && wholeRanges[wi].min <= c) {
      if (wholeRanges[wi].max >= c) wholeHeap.push(wholeRanges[wi]);
      wi++;
    }
    let best = fixedIndex.get(c);
    const anyBest = anyHeap.bestAt(c);
    if (anyBest !== undefined && (best === undefined || anyBest > best)) best = anyBest;
    if (c % 100 === 0) {
      const wholeBest = wholeHeap.bestAt(c);
      if (wholeBest !== undefined && (best === undefined || wholeBest > best)) best = wholeBest;
    }
    result.set(c, best ?? 0);
  }
  return result;
}

export function computeDiscountBreakdown(
  options: MerchantAmountOptions,
  presets: readonly number[],
  ctx: CtxOffers,
  piggyBrandId: string | null,
  piggyProducts: readonly GiftCardProduct[] | null,
  signedIn: { ctx: boolean; piggy: boolean },
): DiscountBreakdown {
  const fixedIndex = new Map<number, number>();
  const recordFixed = (cents: number, bps: number) => {
    const prev = fixedIndex.get(cents);
    if (prev === undefined || bps > prev) fixedIndex.set(cents, bps);
  };
  const anyRanges: RangeBand[] = [];
  const wholeRanges: RangeBand[] = [];
  let rangeMaxOpt: number | null = null;

  for (const m of ctxList(ctx)) {
    for (const v of m.values) recordFixed(v, m.discountBps);
    if (m.min !== null && m.max !== null) {
      const band = { min: m.min, max: m.max, bps: m.discountBps };
      if (m.wholeDollarsOnly) wholeRanges.push(band);
      else anyRanges.push(band);
      if (rangeMaxOpt === null || m.discountBps > rangeMaxOpt) rangeMaxOpt = m.discountBps;
    }
  }
  if (piggyBrandId && piggyProducts) {
    for (const p of piggyProducts) {
      for (const v of p.values) recordFixed(v, p.discountBps);
      if (p.min !== null && p.max !== null) {
        anyRanges.push({ min: p.min, max: p.max, bps: p.discountBps });
        if (rangeMaxOpt === null || p.discountBps > rangeMaxOpt) rangeMaxOpt = p.discountBps;
      }
    }
  }
  const rangeMaxBps = rangeMaxOpt ?? 0;
  anyRanges.sort((a, b) => a.min - b.min);
  wholeRanges.sort((a, b) => a.min - b.min);
  void signedIn;

  const fixedBps = sweepBestRates(options.fixedValues, fixedIndex, anyRanges, wholeRanges);
  let fixedMaxOpt: number | null = null;
  for (const bps of fixedBps.values()) {
    if (fixedMaxOpt === null || bps > fixedMaxOpt) fixedMaxOpt = bps;
  }
  const fixedMaxBps = fixedMaxOpt ?? 0;

  const sortedPresets = [...presets].sort((a, b) => a - b);
  const presetBps = sweepBestRates(sortedPresets, fixedIndex, anyRanges, wholeRanges);

  const hasFixed = options.fixedValues.length > 0;
  const hasRange = options.range !== null;
  const modeDiscountsVary = hasFixed && hasRange && fixedMaxBps !== rangeMaxBps;
  const fixedDiscountsVary = options.fixedValues.length > 1 && new Set(fixedBps.values()).size > 1;
  const presetValues = Array.from(presetBps.values());
  const presetDiscountsVary =
    presetValues.length > 0 &&
    (new Set(presetValues).size > 1 || presetValues.some((b) => b !== rangeMaxBps));

  return {
    fixedMaxBps,
    rangeMaxBps,
    modeDiscountsVary,
    fixedBps,
    fixedDiscountsVary,
    presetBps,
    presetDiscountsVary,
  };
}

/** A listed order shown until its first read returns; Pay waits for that read to confirm the invoice. */
export function piggyPlaceholder(order: GiftOrder): GiftOrderDetails {
  return { order, invoiceVerifiable: false, status: "awaitingPayment", cards: [] };
}

/** A listed CTX order shown until its first read returns; Pay and Delete wait for that read. */
export function ctxPlaceholder(order: CtxOrder): CtxOrderDetails {
  return { order, invoiceVerifiable: false, finished: false, cardNumber: null, cardPin: null, redeemUrl: null };
}

/** Delete is hidden while a recorded payment's order is unfinished: the provider still owes its card or a refund. */
export function deleteOffered(paymentRecorded: boolean, finished: boolean): boolean {
  return !paymentRecorded || finished;
}

const QUERY_ROOT: Record<ProviderId, string> = { piggy: "giftCards", ctx: "ctxGiftCards" };

/** Drops the cached order details, codes and PINs included, of each provider the wallet is signed out of; true when the open order is one of theirs. */
export function forgetSignedOutOrders(
  client: QueryClient,
  walletId: string,
  signedIn: Record<ProviderId, boolean>,
  openProvider: ProviderId | null,
): boolean {
  for (const provider of ["piggy", "ctx"] as const) {
    if (!signedIn[provider]) client.removeQueries({ queryKey: [QUERY_ROOT[provider], walletId, "detail"] });
  }
  return openProvider !== null && !signedIn[openProvider];
}

export function combineOrders(
  piggyOrders: readonly GiftOrder[],
  ctxOrders: readonly CtxOrder[],
): UnifiedOrder[] {
  const out: UnifiedOrder[] = [];
  for (const o of piggyOrders) {
    out.push({
      key: `piggy:${o.id}`,
      provider: "piggy",
      id: o.id,
      merchantName: cleanOrderMerchantName(o.name),
      cents: o.cents,
      expiresAt: o.expiresAt,
      createdAt: o.expiresAt > 0 ? Math.max(0, o.expiresAt - 120) : 0,
      hasTxid: o.txid !== null,
      paymentUnknown: o.paymentUnknown,
      statusHint: o.txid !== null ? "paymentSubmitted" : null,
    });
  }
  for (const o of ctxOrders) {
    const statusHint =
      o.status === "unpaid"
        ? o.txid !== null
          ? "paymentSubmitted"
          : o.paymentUnknown
            ? "unknown"
            : "awaitingPayment"
        : o.status === "paid"
          ? "processing"
          : o.status === "fulfilled"
            ? "complete"
            : o.status === "rejected"
              ? "cancelled"
              : "unknown";
    out.push({
      key: `ctx:${o.id}`,
      provider: "ctx",
      id: o.id,
      merchantName: cleanOrderMerchantName(o.merchantName || o.id),
      cents: o.cents,
      expiresAt: o.expiresAt,
      createdAt: o.createdAt,
      hasTxid: o.txid !== null,
      paymentUnknown: o.paymentUnknown,
      statusHint,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}
