interface WalletNameSource {
  name: string;
  customName?: string | null;
  dpnsUsername?: string | null;
}

export function walletDisplayName({ name, customName, dpnsUsername }: WalletNameSource): string {
  const username = dpnsUsername?.trim().replace(/^@+/, "").replace(/\.dash$/i, "");
  return customName?.trim() || (username ? `${username}.dash` : name);
}

/** Single-character fallback avatar label derived from a wallet's display name. */
export function walletAvatarLetter(displayName: string): string {
  const clean = displayName.trim().replace(/^@+/, "");
  return (Array.from(clean)[0] ?? "?").toUpperCase();
}
