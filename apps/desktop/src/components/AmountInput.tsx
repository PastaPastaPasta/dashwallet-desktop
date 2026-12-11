// The one field every amount is typed into (Send, a contact's payment, Transfer, Receive's request).
// In a window it is a plain decimal <input>, exactly what the forms drew before. On a phone it is
// the same input with the app's own keypad in place of the OS keyboard: digits, the decimal point
// and delete, always in the same place, under the thumb, with the amount and its Review above it.
// The OS decimal pad varies by OS and locale (a comma on some, no point at all on others), covers
// the pinned action on iOS and has no Done key; the keypad avoids all three.
//
//   <AmountInput value={text} onValue={setText} inputRef={ref} data-testid="pay-amount" … />
//
// `onValue` gets the new text, typed or keyed. Every other prop is the <input>'s own.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type InputHTMLAttributes, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { device } from "../app/device";
import { clearKeypadInset, setKeypadInset, useCompact } from "../app/layout";
import { useT } from "../i18n";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "inputMode" | "type"> & {
  value: string;
  onValue: (text: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  /** On a phone, the keypad comes up by itself when this turns true (Send, once a recipient is set);
   * a window ignores it. */
  dock?: boolean;
  /** On a phone the amount is a display, not a box: this follows the digits (the Dash glyph, or the
   * code of the currency being typed). A window ignores it. */
  unit?: ReactNode;
};

/** How large a phone draws an amount of `chars` characters, so a long one still fits its row. */
export function amountSize(chars: number): "l" | "m" | "s" {
  return chars > 10 ? "s" : chars > 7 ? "m" : "l";
}

/** What a key press makes of `text` with `selected` of it chosen: a whole selection is replaced. */
export function keyed(text: string, key: string, selected: boolean): string {
  if (key === "delete") return selected ? "" : text.slice(0, -1);
  const base = selected ? "" : text;
  if (key === ".") {
    if (base.includes(".")) return base;
    return base === "" ? "0." : `${base}.`;
  }
  // No leading zeros: "0" then "5" is "5", not "05".
  return base === "0" ? key : base + key;
}

function assign<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

// One keypad at a time: the field focused last owns it, so moving from one amount to the next
// swaps what the keypad types into without a second keypad, or a gap, in between.
let activeField: string | null = null;
const activeWatchers = new Set<() => void>();
function activate(field: string | null) {
  activeField = field;
  for (const w of activeWatchers) w();
}
const subscribeActive = (w: () => void) => {
  activeWatchers.add(w);
  return () => void activeWatchers.delete(w);
};

/** Whether the app's keypad stands in for the OS keyboard: a phone, in the phone layout. */
export function useKeypad(): boolean {
  return useCompact() && device.info.mobile;
}

type Press = (e: { preventDefault: () => void }) => void;

/** Props for a button beside an amount field (Max, the unit switch): with the keypad up, a press on
 * it keeps the focus, and so the keypad, on the field. A window's button behaves as before. */
export function useKeepsKeypad(): { onPointerDown?: Press; onMouseDown?: Press } {
  const keypad = useKeypad();
  if (!keypad) return {};
  const keep: Press = (e) => {
    if (activeField !== null) e.preventDefault();
  };
  return { onPointerDown: keep, onMouseDown: keep };
}

export function AmountInput({ value, onValue, inputRef, onFocus, onBlur, disabled, dock = false, unit, ...rest }: Props) {
  const keypad = useKeypad();
  const field = useId();
  const active = useSyncExternalStore(subscribeActive, () => activeField === field, () => false);
  const own = useRef<HTMLInputElement | null>(null);
  // Where the keypad draws: the sheet the field is in (so a screen reader inside the sheet reaches
  // it), else the page. `null` while closed.
  const [host, setHost] = useState<HTMLElement | null>(null);
  // A held delete repeats on the newest text, not the text its press began on.
  const current = useRef(value);
  current.current = value;
  const bind = useCallback(
    (el: HTMLInputElement | null) => {
      own.current = el;
      assign(inputRef, el);
    },
    [inputRef],
  );
  const shown = keypad && active && host !== null && !disabled;
  useEffect(() => () => {
    if (activeField === field) activate(null);
  }, [field]);
  useEffect(() => {
    if (dock && keypad && !disabled) own.current?.focus({ preventScroll: true });
  }, [dock, keypad, disabled]);
  const press = (key: string) => {
    const el = own.current;
    if (!el) return;
    const selected = el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value !== "";
    const next = keyed(current.current, key, selected);
    if (next !== current.current) onValue(next);
    device.haptic("selection");
    requestAnimationFrame(() => {
      const at = el.value.length;
      el.setSelectionRange?.(at, at);
    });
  };
  const input = (
      <input
        {...rest}
        ref={bind}
        value={value}
        disabled={disabled}
        inputMode={keypad ? "none" : "decimal"}
        // The phone's display sizes the field to its text (`.amount-sizer`), not to a default width.
        size={keypad ? 1 : undefined}
        onChange={(e) => onValue(e.target.value)}
        onFocus={(e) => {
          setHost(e.currentTarget.closest<HTMLElement>('[aria-modal="true"]') ?? document.body);
          activate(field);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          const el = e.currentTarget;
          closeAfterPress(() => {
            if (document.activeElement === el) return;
            setHost(null);
            if (activeField === field) activate(null);
          });
          onBlur?.(e);
        }}
      />
  );
  // A phone sizes the field to its text, so the unit sits right after the digits.
  const sized = value || (typeof rest.placeholder === "string" ? rest.placeholder : "");
  return (
    <>
      {keypad ? (
        <span className="amount-display" data-size={amountSize(sized.length)}>
          <span className="amount-sizer" data-value={sized}>
            {input}
          </span>
          {unit && (
            <span className="amount-unit" aria-hidden="true">
              {unit}
            </span>
          )}
        </span>
      ) : (
        input
      )}
      {shown && <Keypad host={host} onKey={press} />}
    </>
  );
}

// A blur closes the keypad only once the press that moved focus is over: closing it at once would
// move the page under the finger between press and release (a tap's focus change lands between
// them on Android), and the press would land on something else, or nowhere.
function closeAfterPress(close: () => void) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.removeEventListener("click", after, true);
    close();
  };
  const after = () => setTimeout(finish, 0);
  window.addEventListener("click", after, true);
  setTimeout(finish, 350);
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "delete"] as const;

function Keypad({ host, onKey }: { host: HTMLElement; onKey: (key: string) => void }) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const repeat = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A sheet still sliding in moves what it holds: the keypad waits for it to settle.
  const [settled, setSettled] = useState(() => host.getAnimations().length === 0);
  useEffect(() => {
    if (settled) return;
    let live = true;
    void Promise.all(host.getAnimations().map((a) => a.finished.catch(() => undefined))).then(() => live && setSettled(true));
    return () => void (live = false);
  }, [host, settled]);
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const owner = {};
    const measure = () => setKeypadInset(owner, el.getBoundingClientRect().height);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => {
      watch.disconnect();
      clearKeypadInset(owner);
    };
  }, [settled]);
  useEffect(() => () => {
    if (repeat.current) clearTimeout(repeat.current);
  }, []);
  const keep = (e: { preventDefault: () => void }) => e.preventDefault();
  // Held, delete repeats as the OS keyboard's does.
  const hold = (key: string) => {
    if (key !== "delete") return;
    const again = (wait: number) => {
      repeat.current = setTimeout(() => {
        onKey("delete");
        again(80);
      }, wait);
    };
    again(420);
  };
  const release = () => {
    if (repeat.current) clearTimeout(repeat.current);
    repeat.current = null;
  };
  if (!settled) return null;
  return createPortal(
    <div ref={panel} className="amount-keypad" role="group" aria-label={t("components.keypad.label")} data-testid="amount-keypad" onPointerDown={keep} onMouseDown={keep}>
      {KEYS.map((key) => (
        <button
          key={key}
          type="button"
          tabIndex={-1}
          className={`amount-key${key === "delete" ? " is-delete" : ""}`}
          data-testid={`amount-key-${key === "." ? "point" : key}`}
          aria-label={key === "delete" ? t("components.keypad.delete") : key === "." ? t("components.keypad.point") : undefined}
          onPointerDown={() => hold(key)}
          onPointerUp={release}
          onPointerLeave={release}
          onPointerCancel={release}
          onClick={() => onKey(key)}
        >
          {key === "delete" ? (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 5h10.5A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5H9l-6-7 6-7Z" />
              <path d="m12.5 9.5 5 5m0-5-5 5" />
            </svg>
          ) : (
            key
          )}
        </button>
      ))}
    </div>,
    host,
  );
}
