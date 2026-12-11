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

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type Ref } from "react";
import { createPortal } from "react-dom";
import { device } from "../app/device";
import { setKeypadInset, useCompact } from "../app/layout";
import { useT } from "../i18n";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "inputMode" | "type"> & {
  value: string;
  onValue: (text: string) => void;
  inputRef?: Ref<HTMLInputElement>;
};

/** What a key press makes of `text` with `selected` of it chosen: a whole selection is replaced. */
export function keyed(text: string, key: string, selected: boolean): string {
  const base = selected ? "" : text;
  if (key === "delete") return base === text ? text.slice(0, -1) : "";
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

/** Whether the app's keypad stands in for the OS keyboard: a phone, in the phone layout. */
export function useKeypad(): boolean {
  return useCompact() && device.info.mobile;
}

export function AmountInput({ value, onValue, inputRef, onFocus, onBlur, disabled, ...rest }: Props) {
  const keypad = useKeypad();
  const own = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const bind = useCallback(
    (el: HTMLInputElement | null) => {
      own.current = el;
      assign(inputRef, el);
    },
    [inputRef],
  );
  const shown = keypad && open && !disabled;
  const press = (key: string) => {
    const el = own.current;
    if (!el) return;
    const selected = el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value !== "";
    const next = keyed(value, key, selected);
    if (next !== value) onValue(next);
    device.haptic("selection");
    requestAnimationFrame(() => {
      const at = el.value.length;
      el.setSelectionRange?.(at, at);
    });
  };
  return (
    <>
      <input
        {...rest}
        ref={bind}
        value={value}
        disabled={disabled}
        inputMode={keypad ? "none" : "decimal"}
        onChange={(e) => onValue(e.target.value)}
        onFocus={(e) => {
          setOpen(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          closeAfterPress(() => setOpen(false));
          onBlur?.(e);
        }}
      />
      {shown && <Keypad onKey={press} />}
    </>
  );
}

// A blur from a press elsewhere closes the keypad only once that press is over: closing it at
// pointerdown would move the page under the finger, and the press would land on something else.
let pointerDown = false;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", () => (pointerDown = true), true);
  document.addEventListener("pointerup", () => setTimeout(() => (pointerDown = false), 0), true);
  document.addEventListener("pointercancel", () => (pointerDown = false), true);
}

function closeAfterPress(close: () => void) {
  if (!pointerDown) return close();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.removeEventListener("click", finish);
    close();
  };
  window.addEventListener("click", finish);
  setTimeout(finish, 450);
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "delete"] as const;

function Keypad({ onKey }: { onKey: (key: string) => void }) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const repeat = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const measure = () => setKeypadInset(el.getBoundingClientRect().height);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => {
      watch.disconnect();
      setKeypadInset(0);
    };
  }, []);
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
    document.body,
  );
}
