// Small building blocks (UX-SPEC §3.1): icons, the Dash glyph and wordmark, AmountText (C10),
// chips and the network capsule (C20) and DashButton (C14). Styles are in styles/app.css and read only --dw-* tokens.

import { useId, type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type Ref } from "react";
import { useAppearance } from "../app/theme";
import type { NetworkInfo } from "../api/generated/NetworkInfo";
import { useT } from "../i18n";
import { iconFiles, type IconFiles, type UsedIcon } from "./icons";

export function Icon({ id, size, className }: { id: UsedIcon; size: number; className?: string }) {
  const appearance = useAppearance();
  const files: IconFiles = iconFiles[id];
  const src = appearance === "dark" && files.dark ? files.dark : files.light;
  return <img className={className} src={src} width={size} height={size} alt="" aria-hidden="true" draggable={false} />;
}

/** The Dash wordmark as a template, tinted by the `.dash-logo` rule's colour. */
export function DashLogo({ className }: { className: string }) {
  const style = { "--logo-url": `url("${iconFiles.dashLogo.light}")` } as CSSProperties;
  return <span className={`dash-logo ${className}`} style={style} role="img" aria-label="Dash" />;
}

/** The orange capsule naming a non-mainnet network (Overview hero, lock screen). */
export function NetworkCapsule({ network, testId }: { network: NetworkInfo; testId?: string }) {
  const t = useT();
  if (network.kind === "mainnet") return null;
  return (
    <span className="network-capsule" data-testid={testId}>
      {(network.kind === "devnet" ? network.dirName : t(`network.${network.kind}`)).toLocaleUpperCase(t.language.tag)}
    </span>
  );
}

export function EyeIcon({ hidden }: { hidden: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="toolbar-icon">
      <path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10Z" />
      <circle cx="10" cy="10" r="2.5" />
      {hidden && <path d="M3 17 17 3" />}
    </svg>
  );
}

/** "Experimental", beside the name of a feature that is not release quality yet (CoinJoin in 0.1). */
export function ExperimentalBadge({ testId }: { testId?: string }) {
  const t = useT();
  return (
    <span className="experimental-badge" data-testid={testId}>
      {t("shell.experimental")}
    </span>
  );
}

/** The Dash currency glyph, a template image tinted with the text colour. */
export function Glyph({ factor = 1 }: { factor?: number }) {
  const style = { "--glyph-url": `url("${iconFiles.dashCurrency.light}")`, "--glyph-factor": factor } as CSSProperties;
  return <span className="glyph" style={style} aria-hidden="true" />;
}

export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <span className="sr-only">{children}</span>;
}

/**
 * `[sign][number]` then the Dash glyph (DASH/tDASH) or a space and the unit name. The view
 * never formats numbers; callers pass the formatted string. The unit name is always spoken
 * and copied, so testnet units stay visible to assistive technology (UX-SPEC §5.1). The amount
 * is a left-to-right isolate, so a right-to-left window keeps its sign before the digits.
 */
export function AmountText({
  text,
  unitName,
  glyph = true,
  glyphFactor = 0.7,
  className,
  title,
  minor = "",
  testId,
}: {
  text: string;
  unitName: string;
  glyph?: boolean;
  glyphFactor?: number;
  className?: string;
  title?: string;
  /** Digits that follow `text`, drawn smaller (the hero's decimals past the second). */
  minor?: string;
  testId?: string;
}) {
  return (
    <span className={`amount ${className ?? ""}`} dir="ltr" title={title} data-testid={testId}>
      <span className="amount-number">
        {text}
        {minor && <span className="amount-minor">{minor}</span>}
      </span>
      {glyph ? (
        <>
          <Glyph factor={glyphFactor} />
          <VisuallyHidden> {unitName}</VisuallyHidden>
        </>
      ) : (
        <span className="amount-unit"> {unitName}</span>
      )}
    </span>
  );
}

export type Tone = "info" | "warning" | "danger";

export function Chip({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`chip chip-${tone}`}>{children}</span>;
}

// The styles and sizes the gate screens use; the rest of DashUIKit's catalogue comes with the screens that need it.
export type ButtonStyle = "plainBlue" | "plainRed" | "plainWhite" | "filledWhiteBlue" | "filledBlue" | "tintedBlue" | "tintedGray";
export type ButtonSize = "large" | "medium" | "small";

export function DashButton({
  variant,
  size = "medium",
  fill = false,
  className,
  children,
  why,
  whyId,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant: ButtonStyle;
  size?: ButtonSize;
  fill?: boolean;
  ref?: Ref<HTMLButtonElement>;
  /** Why the button is disabled (DEC-1058): shown as a line beside it, described to a screen reader
   * and in the tooltip. Nothing shows while it is enabled. */
  why?: string | null;
  /** The id of a visible line the screen already shows for the reason (a card that explains several
   * buttons at once): the button is described by it, and no line of its own is added. */
  whyId?: string;
}) {
  const ownId = useId();
  const reason = rest.disabled ? why : null;
  const ownLine = !!reason && !whyId;
  const describedBy = reason ? (whyId ?? ownId) : rest["aria-describedby"];
  return (
    <>
      <button
        type="button"
        {...rest}
        title={reason || rest.title}
        aria-describedby={describedBy}
        className={`dash-button dash-button-${variant} dash-button-${size} ${fill ? "dash-button-fill" : ""} ${className ?? ""}`}
      >
        {children}
      </button>
      {ownLine && (
        <span id={ownId} className="dash-button-why">
          {reason}
        </span>
      )}
    </>
  );
}
