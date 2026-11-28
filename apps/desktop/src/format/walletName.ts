// Shared wallet display name (header, wallet switcher, settings):
// user-set wallet name if there is one, else the wallet's DPNS username (main name)
// if it has one, else the existing default ("Wallet N").

/** Engine default names: "Wallet 1", "Wallet 2", …, fallback "Wallet" or "Wallet <8-hex>". */
const DEFAULT_WALLET_NAME = /^Wallet(?: [1-9]\d*| [0-9a-f]{8})?$/;

/** True when `name` is blank or matches the engine's generated default ("Wallet N"). */
export function isDefaultWalletName(name: string | null | undefined): boolean {
  const trimmed = name?.trim() ?? "";
  return trimmed === "" || DEFAULT_WALLET_NAME.test(trimmed);
}

/**
 * Display name for a wallet across the app (header, wallet switcher, settings):
 * 1. The user-set wallet name if one is set (non-empty and not a default "Wallet N");
 * 2. Else the wallet's DPNS main username formatted as `@name`;
 * 3. Else the stored default ("Wallet N").
 */
export function walletDisplayName(storedName: string | null | undefined, mainName?: string | null): string {
  const name = storedName?.trim() ?? "";
  if (name !== "" && !DEFAULT_WALLET_NAME.test(name)) return name;
  const dpns = mainName?.trim().replace(/^@+/, "") ?? "";
  if (dpns !== "") return `@${dpns}`;
  return name;
}

/** Single-character fallback avatar label derived from a wallet's display name. */
export function walletAvatarLetter(displayName: string): string {
  const clean = displayName.trim().replace(/^@+/, "");
  return (Array.from(clean)[0] ?? "?").toUpperCase();
}
