interface WalletNameSource {
  name: string;
  customName?: string | null;
  dpnsUsername?: string | null;
}

export function walletDisplayName({ name, customName, dpnsUsername }: WalletNameSource): string {
  const username = dpnsUsername?.trim().replace(/^@+/, "").replace(/\.dash$/i, "");
  return customName?.trim() || (username ? `${username}.dash` : name);
}

/** Control characters and bidi formatting characters (U+061C, U+200E/U+200F, U+202A–U+202E,
 * U+2066–U+2069), which the engine refuses in a wallet name: a direction control can reorder the
 * text a name is shown in. */
const REFUSED_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export const hasRefusedNameCharacter = (text: string) => REFUSED_IN_NAME.test(text);

/** `text` without the characters the engine refuses in a name. */
export const withoutRefusedNameCharacters = (text: string) => text.replace(new RegExp(REFUSED_IN_NAME.source, "g"), "");

/** Single-character fallback avatar label derived from a wallet's display name. */
export function walletAvatarLetter(displayName: string): string {
  const clean = displayName.trim().replace(/^@+/, "");
  return (Array.from(clean)[0] ?? "?").toUpperCase();
}
