import { useId, type ButtonHTMLAttributes, type Ref } from "react";

// The styles and sizes the gate screens use; the rest of DashUIKit's catalogue comes with the screens that need it.
export type ButtonStyle = "plainBlue" | "plainRed" | "plainWhite" | "filledWhiteBlue" | "filledBlue" | "tintedBlue" | "tintedGray" | "tintedWhite";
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
