// Platform tokens of the wallet's identities (read-only): the wallet's token list with each
// token's proved balance, a token's transfers, and adding or removing a token by its ID. Amounts
// arrive as decimal strings in the token's smallest unit; they are placed and grouped as text and
// BigInt, never as floating point.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { hasCode } from "../api/backend";
import type { TokenBalance } from "../api/generated/TokenBalance";
import type { TokenInfo } from "../api/generated/TokenInfo";
import { useBackend } from "../api/queries";
import { formatLocale, t } from "../i18n";

/** The engine's caps (tokens.rs `MAX_ADDED_TOKENS`, `MAX_TOKEN_TRANSFERS`). */
export const MAX_ADDED_TOKENS = 50;
export const MAX_TOKEN_TRANSFERS = 50;

const STALE_MS = 20_000;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Whether `text` (trimmed) can be a token ID: base58, the length of a 32-byte identifier. */
export function isTokenId(text: string): boolean {
  return BASE58.test(text.trim());
}

function separators(locale: string | undefined): { group: string; decimal: string } {
  const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
  return {
    group: parts.find((p) => p.type === "group")?.value ?? ",",
    decimal: parts.find((p) => p.type === "decimal")?.value ?? ".",
  };
}

/** `raw` (whole units of the token's smallest denomination, as text) with the point `decimals`
 * places from the right, the whole part grouped and trailing fractional zeros dropped. Text that
 * is not a whole number comes back unchanged. */
export function formatTokenAmount(raw: string, decimals: number, locale: string | undefined = formatLocale(undefined)): string {
  if (!/^\d+$/.test(raw)) return raw;
  const digits = BigInt(raw).toString();
  const places = Math.max(0, Math.floor(decimals));
  const padded = digits.padStart(places + 1, "0");
  const whole = padded.slice(0, padded.length - places);
  const fraction = padded.slice(padded.length - places).replace(/0+$/, "");
  const { group, decimal } = separators(locale);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return fraction ? `${grouped}${decimal}${fraction}` : grouped;
}

/** A token's name as shown: its contract's, or a generic one when the contract has none. */
export function tokenName(token: Pick<TokenInfo, "name">): string {
  return token.name.trim() || t("tokens.unnamed");
}

/** A row's name: its token's, or "Unknown token" when Platform has no readable token with its ID. */
export function rowName(row: TokenBalance): string {
  return row.token ? tokenName(row.token) : t("tokens.unknownToken");
}

/** A balance as shown: "Can't read" for an unreadable token, masked in Discreet Mode, "Not checked"
 * without a proved answer. */
export function balanceText(row: TokenBalance, discreet: boolean, masked: string): string {
  if (row.token === null) return t("tokens.unreadable");
  if (discreet) return masked;
  if (row.balance === null) return t("tokens.unknownBalance");
  return formatTokenAmount(row.balance, row.token.decimals);
}

/** Why the add sheet refuses `text` before asking Platform, or `null`. */
export function addProblem(text: string, rows: readonly TokenBalance[]): string | null {
  const id = text.trim();
  if (id === "") return null;
  if (!isTokenId(id)) return t("tokens.addSheet.invalid");
  if (rows.some((r) => r.tokenId === id)) return t("tokens.addSheet.already");
  if (rows.filter((r) => r.source === "added").length >= MAX_ADDED_TOKENS) return t("tokens.addSheet.tooMany", { count: MAX_ADDED_TOKENS });
  return null;
}

/** What a failed add says: the engine refuses an unknown token, and one past the cap (a list read
 * before another window added tokens), with `invalid_argument`. */
export function addErrorText(e: unknown): string {
  if (!hasCode(e, "invalid_argument")) return t("tokens.addSheet.failed");
  return e.message.includes("at most") ? t("tokens.addSheet.tooMany", { count: MAX_ADDED_TOKENS }) : t("tokens.addSheet.notFound");
}

export const tokenKeys = {
  all: (walletId: string) => ["tokens", walletId] as const,
  balances: (walletId: string, identity: string) => ["tokens", walletId, "balances", identity] as const,
  history: (walletId: string, identity: string, token: string) => ["tokens", walletId, "history", identity, token] as const,
};

export function useTokenBalances(walletId: string, identity: string) {
  const b = useBackend();
  return useQuery({
    queryKey: tokenKeys.balances(walletId, identity),
    queryFn: () => b.tokenBalances(walletId, identity),
    staleTime: STALE_MS,
  });
}

export function useTokenHistory(walletId: string, identity: string, token: string | null) {
  const b = useBackend();
  return useQuery({
    queryKey: tokenKeys.history(walletId, identity, token ?? ""),
    queryFn: () => b.tokenHistory(walletId, identity, token!),
    enabled: token !== null,
    staleTime: STALE_MS,
  });
}

export function useAddToken(walletId: string) {
  const b = useBackend();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => b.tokenAdd(walletId, token.trim()),
    onSuccess: () => client.invalidateQueries({ queryKey: tokenKeys.all(walletId) }),
  });
}

export function useRemoveToken(walletId: string) {
  const b = useBackend();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => b.tokenRemove(walletId, token),
    onSuccess: () => client.invalidateQueries({ queryKey: tokenKeys.all(walletId) }),
  });
}
