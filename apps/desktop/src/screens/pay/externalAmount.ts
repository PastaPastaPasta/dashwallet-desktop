import type { DexAsset } from "../../api/generated/DexAsset";
import type { DexCatalog } from "../../api/generated/DexCatalog";
import type { DisplayUnit } from "../../api/generated/DisplayUnit";
import type { Fiat } from "../../fiat/rates";
import { unitDecimals } from "../../format/amount";
import { UNIT_OF, type Display } from "../../format/display";
import { duffsToMinor, fiatText, formatMinor, minorToDuffs, minorToPlain, minorUnits, parseFiat, parsePrice } from "../../format/fiat";

export type ExternalUnit = "dash" | "fiat" | "asset";

export type ParsedDuffs =
  | { kind: "empty" }
  | { kind: "zero" }
  | { kind: "invalid" }
  | { kind: "ok"; duffs: number };

export function parseDisplayUnitAmount(text: string, unit: DisplayUnit): ParsedDuffs {
  const clean = text.replace(/[\s\u2009]/g, "");
  if (clean === "") return { kind: "empty" };
  const maxFrac = unitDecimals(UNIT_OF[unit]);
  const m = maxFrac === 0 ? /^([0-9]+)$/.exec(clean) : /^([0-9]*)(?:\.([0-9]*))?$/.exec(clean);
  if (!m || clean === "." || m[1].length > 15) return { kind: "invalid" };
  const frac = m[2] ?? "";
  if (frac.length > maxFrac) return { kind: "invalid" };
  const scale = 10n ** BigInt(maxFrac);
  const whole = BigInt(m[1] || "0");
  const fracVal = BigInt(frac.padEnd(maxFrac, "0") || "0");
  const duffs = whole * scale + fracVal;
  if (duffs === 0n) return { kind: "zero" };
  if (duffs > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "invalid" };
  return { kind: "ok", duffs: Number(duffs) };
}

export interface ExternalPricing {
  fiatCurrency: string;
  fiatPrice: string | null;
  dashPriceUsd: number | null;
  assetPriceUsd: number | null;
  assetSymbol: string;
  assetDecimals: number;
}

const DUFFS_PER_DASH = 100_000_000n;
const MAX_ASSET_DECIMALS = 18;

export function numberToPriceString(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  const fixed = n >= 1 ? n.toFixed(8) : n.toFixed(12);
  const trimmed = fixed.replace(/\.?0+$/, "");
  return parsePrice(trimmed) !== null ? trimmed : null;
}

export function buildExternalPricing({
  fiat,
  catalog,
  asset,
  assetSymbol,
  discreet,
}: {
  fiat: Fiat;
  catalog: DexCatalog | undefined;
  asset: DexAsset | null;
  assetSymbol: string;
  discreet: boolean;
}): ExternalPricing {
  const fresh = fiat.view?.state.kind === "fresh" && fiat.view.rate ? fiat.view.rate : null;
  const catalogDashUsd = catalog && Number.isFinite(catalog.dashPriceUsd) && catalog.dashPriceUsd > 0 ? catalog.dashPriceUsd : null;

  const fiatCurrency = !discreet && fresh
    ? fresh.currency
    : !discreet && catalogDashUsd !== null
      ? "USD"
      : fiat.view?.rate?.currency ?? fiat.view?.settings.currency ?? "USD";

  const fiatPrice = discreet
    ? null
    : fresh
      ? fresh.price
      : catalogDashUsd !== null
        ? numberToPriceString(catalogDashUsd)
        : null;

  const dashPriceUsd = catalogDashUsd !== null
    ? catalogDashUsd
    : fresh?.currency === "USD" && Number(fresh.price) > 0
      ? Number(fresh.price)
      : null;

  const assetPriceUsd = asset && Number.isFinite(asset.priceUsd) && asset.priceUsd > 0 ? asset.priceUsd : null;

  return {
    fiatCurrency,
    fiatPrice,
    dashPriceUsd,
    assetPriceUsd,
    assetSymbol,
    assetDecimals: asset?.decimals ?? 8,
  };
}

export type ParsedAsset =
  | { kind: "empty" }
  | { kind: "ok"; value: number; normalized: string }
  | { kind: "zero" }
  | { kind: "invalid" };

export function parseAssetAmount(text: string, assetDecimals: number): ParsedAsset {
  const clean = text.replace(/[\s\u2009]/g, "");
  if (clean === "") return { kind: "empty" };
  const m = /^([0-9]*)(?:\.([0-9]*))?$/.exec(clean);
  if (!m || clean === "." || m[1].length > 15) return { kind: "invalid" };
  const maxFrac = Math.max(0, Math.min(assetDecimals, MAX_ASSET_DECIMALS));
  const frac = m[2] ?? "";
  if (frac.length > maxFrac) return { kind: "invalid" };
  const value = Number(clean);
  if (!Number.isFinite(value)) return { kind: "invalid" };
  if (value === 0) return { kind: "zero" };
  const whole = m[1].replace(/^0+(?=\d)/, "") || "0";
  const trimmedFrac = frac.replace(/0+$/, "");
  return { kind: "ok", value, normalized: trimmedFrac ? `${whole}.${trimmedFrac}` : whole };
}

export type ConvertedDuffs =
  | { kind: "ok"; duffs: number }
  | { kind: "tooSmall" }
  | { kind: "tooLarge" };

function toScaledDecimal(value: string | number): { mantissa: bigint; scale: number } | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
  }
  const raw = (typeof value === "number" ? String(value) : value).trim();
  const m = /^([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
  if (!m) return null;
  const whole = m[1] ?? "";
  const frac = m[2] ?? "";
  if (whole === "" && frac === "") return null;
  const exp = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 100) return null;
  const digits = `${whole}${frac}`.replace(/^0+/, "");
  if (digits === "") return null;
  const netScale = frac.length - exp;
  if (netScale >= 0) {
    return { mantissa: BigInt(digits), scale: netScale };
  }
  return { mantissa: BigInt(digits) * 10n ** BigInt(-netScale), scale: 0 };
}

export function assetAmountToDuffs(amount: string | number, assetPriceUsd: number, dashPriceUsd: number): ConvertedDuffs {
  const a = toScaledDecimal(amount);
  const pAsset = toScaledDecimal(assetPriceUsd);
  const pDash = toScaledDecimal(dashPriceUsd);
  if (!a || !pAsset || !pDash) return { kind: "tooSmall" };
  let num = a.mantissa * pAsset.mantissa * DUFFS_PER_DASH;
  let den = pDash.mantissa;
  const scaleDiff = a.scale + pAsset.scale - pDash.scale;
  if (scaleDiff > 0) den *= 10n ** BigInt(scaleDiff);
  else if (scaleDiff < 0) num *= 10n ** BigInt(-scaleDiff);
  const rounded = (num + den / 2n) / den;
  if (rounded < 1n) return { kind: "tooSmall" };
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "tooLarge" };
  return { kind: "ok", duffs: Number(rounded) };
}

export function fiatAmountToDuffs(text: string, price: string, currency: string): { kind: "empty" } | { kind: "invalid" } | { kind: "zero" } | { kind: "tooSmall" } | { kind: "tooLarge" } | { kind: "ok"; duffs: number } {
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "empty" };
  const minor = parseFiat(trimmed, currency);
  if (minor === null) return { kind: "invalid" };
  if (minor === 0n) return { kind: "zero" };
  const duffs = minorToDuffs(minor, price, currency);
  if (duffs === null || duffs > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: "tooLarge" };
  if (duffs === 0n) return { kind: "tooSmall" };
  return { kind: "ok", duffs: Number(duffs) };
}

function assetDisplayDecimals(raw: number, assetPriceUsd: number, assetDecimals: number): number {
  const cap = Math.max(0, Math.min(assetDecimals, 8));
  const base = assetPriceUsd >= 1000 ? Math.min(cap, 8) : assetPriceUsd >= 10 ? Math.min(cap, 6) : Math.min(cap, 2);
  let d = base;
  while (raw > 0 && raw < 10 ** -d && d < cap) d += 1;
  if (d > base && d < cap) d += 1;
  return d;
}

export function duffsToAssetText(
  duffs: number,
  dashPriceUsd: number,
  assetPriceUsd: number,
  assetDecimals: number,
  mode: "round" | "floor" = "round",
  keepTwoDecimals = false,
): string {
  if (!Number.isFinite(duffs) || duffs <= 0 || !Number.isFinite(dashPriceUsd) || dashPriceUsd <= 0 || !Number.isFinite(assetPriceUsd) || assetPriceUsd <= 0) {
    return "";
  }
  const raw = (duffs / 100_000_000) * (dashPriceUsd / assetPriceUsd);
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const d = assetDisplayDecimals(raw, assetPriceUsd, assetDecimals);
  const scale = 10 ** d;
  const adjusted = mode === "floor" ? Math.floor(raw * scale + 1e-12) / scale : Math.round(raw * scale) / scale;
  if (adjusted <= 0) return "";
  const fixed = adjusted.toFixed(d);
  if (keepTwoDecimals && d === 2) return fixed;
  return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
}

export function duffsToFiatFloorMinor(duffs: number, price: string, currency: string): bigint | null {
  const p = parsePrice(price);
  if (p === null || !Number.isSafeInteger(duffs) || duffs < 0) return null;
  const e = minorUnits(currency);
  return (BigInt(duffs) * p.mantissa * 10n ** BigInt(e)) / (DUFFS_PER_DASH * 10n ** BigInt(p.scale));
}

export function duffsToUnitInput(
  duffs: number,
  unit: ExternalUnit,
  shown: Display,
  pricing: ExternalPricing,
  mode: "round" | "floor" = "round",
): string {
  if (!Number.isSafeInteger(duffs) || duffs <= 0) return "";
  if (unit === "dash") return shown.full(duffs);
  if (unit === "fiat") {
    if (!pricing.fiatPrice) return "";
    const minor = mode === "floor"
      ? duffsToFiatFloorMinor(duffs, pricing.fiatPrice, pricing.fiatCurrency)
      : duffsToMinor(duffs, pricing.fiatPrice, pricing.fiatCurrency);
    return minor !== null && minor > 0n ? minorToPlain(minor, pricing.fiatCurrency) : "";
  }
  if (pricing.dashPriceUsd === null || pricing.assetPriceUsd === null) return "";
  return duffsToAssetText(duffs, pricing.dashPriceUsd, pricing.assetPriceUsd, pricing.assetDecimals, mode, false);
}

export function formatExternalAvailable(
  availableDuffs: number,
  unit: ExternalUnit,
  shown: Display,
  pricing: ExternalPricing,
  locale?: string,
): string {
  const dashPart = `${shown.full(availableDuffs)} ${shown.name}`;
  if (unit === "dash" || availableDuffs <= 0) return dashPart;
  if (unit === "fiat" && pricing.fiatPrice) {
    const minor = duffsToFiatFloorMinor(availableDuffs, pricing.fiatPrice, pricing.fiatCurrency);
    if (minor !== null) {
      const fiatStr = minor === 0n
        ? `< ${formatMinor(1n, pricing.fiatCurrency, locale)}`
        : formatMinor(minor, pricing.fiatCurrency, locale);
      return `${fiatStr} (${dashPart})`;
    }
  }
  if (unit === "asset" && pricing.dashPriceUsd !== null && pricing.assetPriceUsd !== null) {
    const assetStr = duffsToAssetText(
      availableDuffs,
      pricing.dashPriceUsd,
      pricing.assetPriceUsd,
      pricing.assetDecimals,
      "floor",
      true,
    );
    if (assetStr) return `≈ ${assetStr} ${pricing.assetSymbol} (${dashPart})`;
  }
  return dashPart;
}

export function formatExternalSecondary(
  duffs: number | null | undefined,
  unit: ExternalUnit,
  shown: Display,
  pricing: ExternalPricing,
  locale?: string,
): string | null {
  if (typeof duffs !== "number" || !Number.isSafeInteger(duffs) || duffs <= 0) return null;
  const parts: string[] = [];
  if (unit !== "dash") {
    parts.push(`≈ ${shown.full(duffs)} ${shown.name}`);
  }
  if (unit !== "fiat" && pricing.fiatPrice) {
    const ft = fiatText(duffs, pricing.fiatPrice, pricing.fiatCurrency, locale);
    if (ft) parts.push(ft);
  }
  if (unit !== "asset" && pricing.dashPriceUsd !== null && pricing.assetPriceUsd !== null) {
    const at = duffsToAssetText(duffs, pricing.dashPriceUsd, pricing.assetPriceUsd, pricing.assetDecimals, "round", true);
    if (at) parts.push(`≈ ${at} ${pricing.assetSymbol}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
