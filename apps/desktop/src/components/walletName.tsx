import { balanced } from "../i18n/core";

/** A wallet name in other text, isolated with its own isolates paired, so bidi controls in a name an
 * older build stored cannot reorder the text around it. */
export function WalletName({ name, className }: { name: string; className?: string }) {
  return <bdi className={className}>{balanced(name)}</bdi>;
}

/** The same for a `t.rich` placeholder, which puts an element in a `<bdi>` of its own. */
export const walletNamePart = (name: string) => <>{balanced(name)}</>;
