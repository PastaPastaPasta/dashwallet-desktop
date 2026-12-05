// The Swap token picker: which catalog assets it lists, in what order, and which it marks as not canonical.

import type { DexAsset } from "../api/generated/DexAsset";
import { EVM_CHOICES, SPL_TOKENS } from "./address";

/** Assets priced below this show as "$0.0000" and are hidden until the user asks for every asset. */
export const MIN_LISTED_PRICE_USD = 0.00005;

/** A chain's own coin where its symbol is not the chain code (`BTC.BTC`, `SOL.SOL` need no entry). */
const NATIVE_SYMBOL: Readonly<Record<string, string>> = {
  ARB: "ETH",
  BASE: "ETH",
  OP: "ETH",
  BSC: "BNB",
  TRON: "TRX",
  THOR: "RUNE",
  MAYA: "CACAO",
  GNO: "XDAI",
};

/** A catalog id as its chain compares it: an EVM hex contract in any case, any other contract (base58) exactly. */
function idKey(id: string): string {
  const contract = assetContract(id);
  if (contract === null || /^0x/i.test(contract)) return id.toUpperCase();
  return id.slice(0, id.length - contract.length).toUpperCase() + contract;
}

/** Token contracts this wallet already knows (Pay's EVM choices and Solana mints). */
const KNOWN_TOKEN_IDS: ReadonlySet<string> = new Set(
  [...EVM_CHOICES.map((c) => c.assetId), ...Object.values(SPL_TOKENS).map((s) => s.assetId)].map(idKey),
);

export function sameAssetId(a: string | null | undefined, b: string | null | undefined): boolean {
  return a != null && b != null && a.toUpperCase() === b.toUpperCase();
}

/** The token contract in a catalog id (`ETH.USDC-0xa0b8…` → `0xa0b8…`), or null for a chain's own coin. */
export function assetContract(id: string): string | null {
  const dot = id.indexOf(".");
  if (dot < 0) return null;
  const dash = id.indexOf("-", dot + 1);
  return dash < 0 ? null : id.slice(dash + 1);
}

/**
 * Canonical: a token whose contract is on the wallet's known list, or a chain's own coin (no contract, and the
 * symbol is that chain's coin). Everything else, including any token with the same symbol on another contract, is not.
 */
export function isCanonicalAsset(asset: Pick<DexAsset, "id" | "chain" | "symbol">): boolean {
  const id = asset.id.toUpperCase();
  const chain = asset.chain.toUpperCase();
  const symbol = asset.symbol.toUpperCase();
  const head = `${chain}.${symbol}`;
  if (id !== head && !id.startsWith(`${head}-`)) return false;
  if (KNOWN_TOKEN_IDS.has(idKey(asset.id))) return true;
  return id === head && symbol === (NATIVE_SYMBOL[chain] ?? chain);
}

export function isPricedAsset(asset: DexAsset): boolean {
  return Number.isFinite(asset.priceUsd) && asset.priceUsd >= MIN_LISTED_PRICE_USD;
}

/** Canonical assets first; the catalog's own order within each group. */
export function rankAssets(assets: readonly DexAsset[]): DexAsset[] {
  return [...assets.filter(isCanonicalAsset), ...assets.filter((a) => !isCanonicalAsset(a))];
}

function matchesSearch(asset: DexAsset, query: string): boolean {
  if (!query) return true;
  return [asset.symbol, asset.name, asset.chainName, assetContract(asset.id) ?? ""].some((s) => s.toLowerCase().includes(query));
}

/**
 * The rows the picker lists for `search`: unpriced assets stay hidden unless `showAll` (the selected one always shows),
 * ranked canonical first. `hidden` counts the matches left out.
 */
export function pickerRows(
  assets: readonly DexAsset[],
  { search, showAll, selectedId }: { search: string; showAll: boolean; selectedId: string },
): { rows: DexAsset[]; hidden: number } {
  const query = search.trim().toLowerCase();
  const matches = assets.filter((a) => matchesSearch(a, query));
  const rows = matches.filter((a) => showAll || isPricedAsset(a) || sameAssetId(a.id, selectedId));
  return { rows: rankAssets(rows), hidden: matches.length - rows.length };
}

/** The asset Buy starts on: the first canonical asset that can buy Dash, priced if one is. Never a lookalike. */
export function defaultBuyAsset(assets: readonly DexAsset[]): DexAsset | null {
  const canonical = assets.filter((a) => a.supportsBuy && !a.halted && isCanonicalAsset(a));
  return canonical.find(isPricedAsset) ?? canonical[0] ?? null;
}

/**
 * The amount to keep when the user picks another token. Buy's amount is in the token it pays with, so a new token
 * clears it; Sell's amount is DASH, so it stays and its estimate is quoted again for the new token.
 */
export function amountAfterAssetChange(direction: "buy" | "sell", fromId: string, toId: string, amount: string): string {
  if (sameAssetId(fromId, toId)) return amount;
  return direction === "buy" ? "" : amount;
}
