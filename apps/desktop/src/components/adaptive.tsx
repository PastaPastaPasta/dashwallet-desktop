// Small adaptive pieces for the phone layout, so screens state what changes on a phone once,
// declaratively, instead of branching on the layout themselves.
//
//   <FoldOnPhone title="From" value={<>Dash wallet</>} testId="pay-from-fold">…</FoldOnPhone>
//     In a window: its children, in place, exactly as before. On a phone: one row (title, value,
//     chevron) that opens its children in a bottom sheet. Children may be a function of `close`,
//     for a pick that ends the choice.
//   <CompactOnly>…</CompactOnly>
//     Only in the compact layout: an affordance it adds (Paste beside a field, Share). A regular
//     window renders nothing of it, so its layout stays exactly as is.

import { useState, type ComponentProps, type ReactNode } from "react";
import { device } from "../app/device";
import { useCompact } from "../app/layout";
import { useT } from "../i18n";
import { DashButton } from "./button";
import { VectorIcon, type VectorName } from "./icons/vector";
import { Sheet } from "./sheet";

export function CompactOnly({ children }: { children: ReactNode }) {
  return useCompact() ? children : null;
}

/** Only in a regular window: what makes no sense on a phone (a sidebar's wording, a data
 * directory, a "coming soon" row). A phone renders nothing of it. */
export function RegularOnly({ children }: { children: ReactNode }) {
  return useCompact() ? null : children;
}

export const Chevron = ({ className }: { className: string }) => (
  <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
    <path d="m7.5 4 6 6-6 6" />
  </svg>
);

export type RowTone = "blue" | "green" | "orange" | "deep" | "gray";

/** A grouped row's glyph tile, the one More's rows carry. */
export function RowIcon({ name, tone = "blue" }: { name: VectorName; tone?: RowTone }) {
  return (
    <span className={`more-row-icon is-${tone}`} aria-hidden="true">
      <VectorIcon name={name} size={20} />
    </span>
  );
}

/** A row's glyph on a phone only (a switch's label), nothing in a window. */
export function PhoneRowIcon(props: { name: VectorName; tone?: RowTone }) {
  return useCompact() ? <RowIcon {...props} /> : null;
}

/**
 * A button that is a grouped-list row on a phone.
 *
 *   <ActionOnPhone icon="key" variant="tintedBlue" data-testid="…" onClick={…}>Show recovery phrase</ActionOnPhone>
 *
 * In a window: the DashButton it is given, exactly as before. On a phone: one row with the glyph
 * tile, its name (`label` where the window's words do not suit a row, an ellipsis say), the value
 * and a chevron. A plainRed button is a destructive row: red, with no glyph and no chevron.
 */
export function ActionOnPhone({
  icon,
  tone,
  label,
  value,
  chevron = true,
  ...button
}: Omit<ComponentProps<typeof DashButton>, "value"> & {
  icon?: VectorName;
  tone?: RowTone;
  label?: ReactNode;
  value?: ReactNode;
  /** False for a row whose action is done in place. */
  chevron?: boolean;
}) {
  if (!useCompact()) return <DashButton {...button} />;
  const { variant, size: _size, fill: _fill, why: _why, whyId: _whyId, className: _className, children, ...rest } = button;
  const destructive = variant === "plainRed";
  return (
    <button type="button" {...rest} className={destructive ? "settings-row choice-row settings-action is-destructive" : "settings-row choice-row settings-action"}>
      {icon && !destructive && <RowIcon name={icon} tone={tone} />}
      <span className="choice-row-title">{label ?? children}</span>
      {value !== undefined && value !== null && <span className="choice-row-value">{value}</span>}
      {chevron && !destructive && <Chevron className="choice-row-chevron" />}
    </button>
  );
}

export interface Choice<T> {
  value: T;
  label: string;
  testId?: string;
  lang?: string;
  dir?: "ltr" | "rtl";
}

/**
 * A setting with a few named values.
 *
 *   <ChoiceOnPhone title="Appearance" choices={…} current={theme} onPick={…} testId="settings-theme-row">
 *     {the window's control: a segmented row, a select}
 *   </ChoiceOnPhone>
 *
 * In a window: its children, exactly as before. On a phone: one grouped-list row (name, current
 * value, chevron) that opens a sheet of the values, the chosen one checked, and `note` (what the
 * setting does, in full) under them; a pick saves and closes.
 */
export function ChoiceOnPhone<T>({
  title,
  choices,
  current,
  onPick,
  testId,
  value,
  note,
  disabled = false,
  icon,
  tone,
  searchable = false,
  children,
}: {
  title: string;
  choices: readonly Choice<T>[];
  current: T;
  onPick: (value: T) => void;
  testId: string;
  /** What the row shows for the current value, when it is not the choice's own label. */
  value?: string;
  note?: ReactNode;
  disabled?: boolean;
  /** The row's glyph tile, where its group's rows carry one. */
  icon?: VectorName;
  tone?: RowTone;
  /** A long list: the sheet takes the whole height, with a search at its top. */
  searchable?: boolean;
  children: ReactNode;
}) {
  const compact = useCompact();
  const [open, setOpen] = useState(false);
  if (!compact) return <>{children}</>;
  const chosen = choices.find((c) => Object.is(c.value, current));
  return (
    <>
      <button
        type="button"
        className="settings-row choice-row"
        data-testid={testId}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          device.haptic("selection");
          setOpen(true);
        }}
      >
        {icon && <RowIcon name={icon} tone={tone} />}
        <span className="choice-row-title">{title}</span>
        <span className="choice-row-value">{value ?? chosen?.label}</span>
        <Chevron className="choice-row-chevron" />
      </button>
      {open && <ChoiceSheet title={title} choices={choices} current={current} onPick={onPick} note={note} searchable={searchable} testId={`${testId}-sheet`} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The sheet of a choice's values: the chosen one checked; a pick closes it, then saves a new value. */
export function ChoiceSheet<T>({
  title,
  choices,
  current,
  onPick,
  note,
  searchable = false,
  testId,
  onClose,
}: {
  title: string;
  choices: readonly Choice<T>[];
  current: T;
  onPick: (value: T) => void;
  note?: ReactNode;
  /** The whole height, with a search at the top: the chosen value first, the rest as they come. */
  searchable?: boolean;
  testId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const q = query.trim().toLocaleLowerCase();
  const chosen = choices.filter((c) => Object.is(c.value, current));
  const listed = searchable ? [...chosen, ...choices.filter((c) => !Object.is(c.value, current))] : choices;
  const shown = q ? listed.filter((c) => c.label.toLocaleLowerCase().includes(q) || (typeof c.value === "string" && c.value.toLocaleLowerCase().includes(q))) : listed;
  return (
    <Sheet title={title} width="small" testId={testId} onClose={onClose}>
      {searchable && <SheetSearch value={query} onChange={setQuery} testId={`${testId}-search`} />}
      {searchable && (
        <p className="choice-empty" role="status">
          {shown.length === 0 ? t("components.choices.noMatch") : ""}
        </p>
      )}
      <div className={searchable ? "choice-list sheet-fill" : "choice-list"} role="radiogroup" aria-label={title}>
        {shown.map((c) => {
          const on = Object.is(c.value, current);
          return (
            <button
              key={String(c.value)}
              type="button"
              role="radio"
              aria-checked={on}
              className="choice-option"
              data-testid={c.testId}
              data-autofocus={on || undefined}
              onClick={() => {
                device.haptic("selection");
                onClose();
                if (!on) onPick(c.value);
              }}
            >
              <span className="choice-option-label" lang={c.lang} dir={c.dir}>
                {c.label}
              </span>
              <svg className="choice-option-check" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M4.5 10.5 8 14l7.5-8" />
              </svg>
            </button>
          );
        })}
      </div>
      {note && <p className="choice-note">{note}</p>}
    </Sheet>
  );
}

/** The search at the top of a full-height sheet of choices: it stays put while the list scrolls. */
export function SheetSearch({ value, onChange, testId }: { value: string; onChange: (value: string) => void; testId: string }) {
  const t = useT();
  return (
    <div className="sheet-search">
      <VectorIcon name="search" size={18} className="sheet-search-icon" />
      <input
        type="search"
        className="sheet-search-field"
        data-testid={testId}
        placeholder={t("components.choices.search")}
        aria-label={t("components.choices.search")}
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/**
 * A whole number in a small range. In a window: its children (the text field), exactly as before.
 * On a phone: a row with its name, one line of `note`, and − value + buttons of at least 44 pt.
 */
export function StepperOnPhone({
  title,
  note,
  value,
  min,
  max,
  onChange,
  testId,
  disabled = false,
  children,
}: {
  title: string;
  note?: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  testId: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const compact = useCompact();
  if (!compact) return <>{children}</>;
  const shown = Number.isFinite(value) ? value : min;
  const move = (by: number) => {
    device.haptic("selection");
    onChange(Math.min(max, Math.max(min, shown + by)));
  };
  return (
    <div className="settings-row stepper-row" data-testid={testId} role="group" aria-label={title}>
      <span className="stepper-row-text">
        <span className="stepper-row-title">{title}</span>
        {note && <span className="stepper-row-note">{note}</span>}
      </span>
      <span className="stepper">
        <button type="button" className="stepper-button" data-testid={`${testId}-less`} aria-label={t("components.stepper.less", { name: title })} disabled={disabled || shown <= min} onClick={() => move(-1)}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5 10h10" />
          </svg>
        </button>
        <output className="stepper-value" data-testid={`${testId}-value`} aria-live="polite">
          {shown.toLocaleString()}
        </output>
        <button type="button" className="stepper-button" data-testid={`${testId}-more`} aria-label={t("components.stepper.more", { name: title })} disabled={disabled || shown >= max} onClick={() => move(1)}>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5 10h10M10 5v10" />
          </svg>
        </button>
      </span>
    </div>
  );
}

export function FoldOnPhone({
  title,
  value,
  note,
  testId,
  disabled = false,
  icon,
  tone,
  children,
}: {
  title: string;
  /** What is chosen now, on the row's end. */
  value?: ReactNode;
  /** A line under the row's title (what the options hold). */
  note?: ReactNode;
  testId: string;
  disabled?: boolean;
  /** The row's glyph tile, where its group's rows carry one. */
  icon?: VectorName;
  tone?: RowTone;
  /** Or a function of `close`, for a child that ends the choice. */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const compact = useCompact();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const body = typeof children === "function" ? children(close) : children;
  if (!compact) return <>{body}</>;
  return (
    <>
      <button
        type="button"
        className="fold-row"
        data-testid={testId}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          device.haptic("selection");
          setOpen(true);
        }}
      >
        {icon && <RowIcon name={icon} tone={tone} />}
        <span className="fold-row-text">
          <span className="fold-row-title">{title}</span>
          {note && <span className="fold-row-note">{note}</span>}
        </span>
        {value && <span className="fold-row-value">{value}</span>}
        <Chevron className="fold-row-chevron" />
      </button>
      {open && (
        <Sheet title={title} width="small" testId={`${testId}-sheet`} onClose={close}>
          <div className="fold-sheet">{body}</div>
        </Sheet>
      )}
    </>
  );
}
