// The app PIN's pad (briefs/pin-unlock.md): six dots and a numeric pad drawn as the money keypad's,
// the phone's own (iOS: borderless digits; Android: Material tonal keys). No text field, so no caret
// and no system keyboard; a hardware keyboard types into it too. The digits live in a ref, never in
// React state or the DOM, and are handed over once, when the last one is entered.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { device } from "../app/device";
import { PIN_LENGTH } from "../app/pin";
import { useT, type Translate } from "../i18n";

/** `false`: the PIN was wrong (the dots shake). */
export type PinSubmit = (pin: string) => boolean | void | Promise<boolean | void>;

export interface PinEntry {
  /** Digits entered so far. */
  count: number;
  /** Bumped by each refusal; the dots shake when it changes. */
  shake: number;
  /** The last entry was refused, until the next one goes or `reset`: "Wrong PIN" under the dots. */
  refused: boolean;
  /** Refused and no key pressed since: the dots leave the saying to the status line. */
  quiet: boolean;
  busy: boolean;
  press(digit: string): void;
  remove(): void;
  /** Shakes the dots and clears them (a refusal the submit did not return). */
  refuse(): void;
  /** Clears the dots and a refusal without a shake (a held PIN the caller used or dropped, the biometric asked instead). */
  reset(): void;
}

/** The entry behind a pad: `active` takes a hardware keyboard's digits (one pad at a time). */
export function usePinEntry({
  onComplete,
  disabled = false,
  active = true,
  hold = false,
  onClear,
}: {
  onComplete: PinSubmit;
  disabled?: boolean;
  active?: boolean;
  /** The PIN is a field's value: the dots stay full after the last digit until Delete or `reset`. */
  hold?: boolean;
  /** Delete on a held PIN: the caller drops it. */
  onClear?: () => void;
}): PinEntry {
  const digits = useRef("");
  const [count, setCount] = useState(0);
  const [shake, setShake] = useState(0);
  const [refused, setRefused] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      digits.current = "";
    };
  }, []);
  const complete = useRef(onComplete);
  complete.current = onComplete;
  const cleared = useRef(onClear);
  cleared.current = onClear;
  const held = useRef(false);
  const blocked = disabled || busy;

  const reset = useCallback(() => {
    digits.current = "";
    held.current = false;
    setCount(0);
    setRefused(false);
    setQuiet(false);
  }, []);

  const refuse = useCallback(() => {
    digits.current = "";
    held.current = false;
    setCount(0);
    setShake((n) => n + 1);
    setRefused(true);
    setQuiet(true);
    device.haptic("error");
  }, []);

  const press = useCallback(
    (digit: string) => {
      if (blocked || held.current || !/^\d$/.test(digit) || digits.current.length >= PIN_LENGTH) return;
      setQuiet(false);
      digits.current += digit;
      device.haptic("selection");
      if (digits.current.length < PIN_LENGTH) return setCount(digits.current.length);
      const pin = digits.current;
      digits.current = "";
      setRefused(false);
      setCount(PIN_LENGTH);
      if (hold) {
        held.current = true;
        void complete.current(pin);
        return;
      }
      setBusy(true);
      void Promise.resolve(complete.current(pin))
        .catch(() => false)
        .then((ok) => {
          if (!mounted.current) return;
          setBusy(false);
          setCount(0);
          if (ok === false) refuse();
        });
    },
    [blocked, hold, refuse],
  );

  const remove = useCallback(() => {
    if (blocked) return;
    if (held.current) {
      reset();
      cleared.current?.();
      return;
    }
    if (digits.current.length === 0) return;
    digits.current = digits.current.slice(0, -1);
    device.haptic("selection");
    setCount(digits.current.length);
  }, [blocked, reset]);

  useEffect(() => {
    if (!active || blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") remove();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, blocked, press, remove]);

  // A wait or a lockout clears what was typed (a held PIN stays: the caller is about to use it).
  useEffect(() => {
    if (!disabled || held.current) return;
    digits.current = "";
    setCount(0);
  }, [disabled]);

  return { count, shake, refused, quiet, busy, press, remove, refuse, reset };
}

/** The dots; a screen reader hears how many are entered, never which digits. Right after a refusal
 * the status line under them says it, so they say nothing until a key is pressed. */
export function PinDots({ entry, testId }: { entry: Pick<PinEntry, "count" | "shake" | "quiet">; testId: string }) {
  const t = useT();
  return (
    <div className="pin-dots-wrap">
      <div key={entry.shake} className={`pin-dots${entry.shake > 0 ? " is-shaking" : ""}`} data-testid={`${testId}-dots`} data-count={entry.count} aria-hidden="true">
        {Array.from({ length: PIN_LENGTH }, (_, i) => (
          <span key={i} className={`pin-dot${i < entry.count ? " is-filled" : ""}`} />
        ))}
      </div>
      <span className="sr-only" role="status" aria-live="polite" data-testid={`${testId}-said`}>
        {entry.quiet ? "" : t("components.pin.entered", { count: entry.count, total: PIN_LENGTH })}
      </span>
    </div>
  );
}

/** The bottom-left key: the phone's biometric, when the wallet can use it. */
export interface PinBiometricKey {
  label: string;
  kind: "face" | "fingerprint";
  onPress: () => void;
}

/** The pad's keys, drawn as the phone's own. */
export function PinKeys({ entry, disabled = false, biometric, testId }: { entry: PinEntry; disabled?: boolean; biometric?: PinBiometricKey | null; testId: string }) {
  const t = useT();
  const off = disabled || entry.busy;
  const key = (d: string) => (
    <button key={d} type="button" className="pin-key" data-testid={`${testId}-key-${d}`} disabled={off} onClick={() => entry.press(d)}>
      {d}
    </button>
  );
  return (
    <div className="pin-keys" data-os={device.info.os === "ios" ? "ios" : "android"} data-testid={`${testId}-keys`} role="group" aria-label={t("components.pin.pad")}>
      {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(key)}
      {biometric ? (
        <button
          type="button"
          className="pin-key pin-key-icon"
          data-testid={`${testId}-biometric`}
          aria-label={biometric.label}
          disabled={entry.busy}
          onClick={() => {
            // The answer is the biometric's now: a wrong PIN before it is no longer the news.
            entry.reset();
            biometric.onPress();
          }}
        >
          <BiometricGlyph kind={biometric.kind} />
        </button>
      ) : (
        <span className="pin-key-blank" aria-hidden="true" />
      )}
      {key("0")}
      <button type="button" className="pin-key pin-key-icon" data-testid={`${testId}-delete`} aria-label={t("components.pin.delete")} disabled={off || entry.count === 0} onClick={entry.remove}>
        <svg viewBox="0 0 24 24" aria-hidden="true" className="pin-glyph">
          <path d="M8.5 5.5h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-10L3 12Z" />
          <path d="m11 9.5 5 5m0-5-5 5" />
        </svg>
      </button>
    </div>
  );
}

/** Dots over keys, for a sheet or a step: `title` names what the PIN is for. */
export function PinPad({
  title,
  testId,
  onComplete,
  disabled = false,
  active = true,
  biometric,
  status,
  waitSecs,
}: {
  title: ReactNode;
  testId: string;
  onComplete: PinSubmit;
  disabled?: boolean;
  active?: boolean;
  biometric?: PinBiometricKey | null;
  /** One line under the dots (the attempts left after a wrong PIN); its height is kept when empty. */
  status?: string | null;
  /** A wait's seconds left, shown in that line in place of `status`. */
  waitSecs?: number | null;
}) {
  const entry = usePinEntry({ onComplete, disabled, active });
  return <PinPadView title={title} testId={testId} entry={entry} disabled={disabled} biometric={biometric} status={status} waitSecs={waitSecs} />;
}

/** `PinPad`'s drawing, for a caller that keeps the entry itself. */
export function PinPadView({
  title,
  testId,
  entry,
  disabled = false,
  biometric,
  status,
  attemptsLeft,
  waitSecs,
  verifying = false,
}: {
  /** The pad checks a PIN: a refusal shows "Wrong PIN". */
  verifying?: boolean;
  /** The pad's own heading; leave it out where the screen's title says it. */
  title?: ReactNode;
  testId: string;
  entry: PinEntry;
  disabled?: boolean;
  biometric?: PinBiometricKey | null;
  status?: string | null;
  /** The phone's attempts left once few remain: said in the line when `status` says nothing. */
  attemptsLeft?: number | null;
  /** A wait's seconds left: in the status line, said at its start and at coarse steps. */
  waitSecs?: number | null;
}) {
  return (
    <div className="pin-pad" data-testid={testId}>
      {title !== undefined && <h2 className="pin-title">{title}</h2>}
      <PinDots entry={entry} testId={testId} />
      <PinStatus testId={`${testId}-status`} status={status} attemptsLeft={attemptsLeft} waitSecs={waitSecs} wrong={verifying && entry.refused} />
      <PinKeys entry={entry} disabled={disabled} biometric={biometric} testId={testId} />
    </div>
  );
}

/** A new PIN entered twice. A mismatch says so and asks for the confirmation again; a second one
 * starts over from the first entry, so no Back is needed. The first entry is a ref, dropped on use. */
export function useNewPin({ disabled, onPin }: { disabled?: boolean; onPin: (pin: string) => unknown }) {
  const first = useRef<string | null>(null);
  const misses = useRef(0);
  const [confirming, setConfirming] = useState(false);
  const [mismatch, setMismatch] = useState(false);
  useEffect(() => () => void (first.current = null), []);
  const entry = usePinEntry({
    disabled,
    onComplete: async (pin) => {
      if (first.current === null) {
        first.current = pin;
        misses.current = 0;
        setMismatch(false);
        setConfirming(true);
        return true;
      }
      if (pin !== first.current) {
        setMismatch(true);
        if (++misses.current >= 2) {
          first.current = null;
          setConfirming(false);
        }
        return false;
      }
      first.current = null;
      setMismatch(false);
      await onPin(pin);
      return true;
    },
  });
  return { entry, confirming, mismatch };
}

/** A new PIN in a sheet: Set a PIN, then Confirm PIN; `onPin` gets the PIN once both agree. */
export function NewPin({ testId, error, busy = false, onPin }: { testId: string; error?: string | null; busy?: boolean; onPin: (pin: string) => void | Promise<void> }) {
  const t = useT();
  const { entry, confirming, mismatch } = useNewPin({ disabled: busy, onPin });
  return (
    <PinPadView
      title={confirming ? t("lock.pin.confirm") : t("lock.pin.set")}
      testId={testId}
      entry={entry}
      disabled={busy}
      status={mismatch ? t("lock.pin.mismatch") : error}
    />
  );
}

/** The line under the dots, where the eye is after the dots shake: "Wrong PIN", another refusal, or
 * a wait ("Try again in 5:59"); either with the attempts left once few remain (`status`, else the
 * phone's `attemptsLeft`, so the warning is there before the last attempt too). The wait
 * is a timer a screen reader does not read out each second: the same words are said when it starts
 * and again at coarse steps (each minute; each ten minutes above an hour). Its height is kept. */
export function PinStatus({
  testId,
  status: given,
  attemptsLeft,
  waitSecs,
  wrong = false,
}: {
  testId: string;
  status?: string | null;
  attemptsLeft?: number | null;
  waitSecs?: number | null;
  wrong?: boolean;
}) {
  const t = useT();
  const status = given ?? (attemptsLeft != null ? t("lock.pin.attemptsLeft", { count: attemptsLeft }) : null);
  const wait = waitSecs ? t("lock.pin.wait", { wait: waitText(t, waitSecs) }) : null;
  const shown = wait && status ? t("lock.pin.waitAnd", { wait, left: status }) : wait;
  const said = useRef<{ step: number; text: string } | null>(null);
  if (!waitSecs || !shown) said.current = null;
  else {
    const step = waitSecs >= 3600 ? Math.floor(waitSecs / 600) : Math.floor(waitSecs / 60);
    if (said.current?.step !== step) said.current = { step, text: shown };
  }
  const line = wrong ? (status ? t("components.pin.wrongLeft", { left: status }) : t("components.pin.wrong")) : status;
  return (
    <>
      {shown ? (
        <p className="pin-status" role="timer" data-testid={testId}>
          {shown}
        </p>
      ) : (
        <p className={`pin-status${line ? " is-problem" : ""}`} role="alert" data-testid={testId} data-wrong={wrong || undefined}>
          {line}
        </p>
      )}
      <span className="sr-only" role="status" data-testid={`${testId}-wait-said`}>
        {said.current?.text}
      </span>
    </>
  );
}

/** Seconds left until `retryAt` (ms since the epoch), ticking each second; `null` once it is over. */
export function useCountdown(retryAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (retryAt === null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [retryAt]);
  if (retryAt === null) return null;
  const left = Math.ceil((retryAt - now) / 1000);
  return left > 0 ? left : null;
}

/** A wait as a person reads it: "0:59", "5:59" below an hour, "21 h 35 min" above. */
export function waitText(t: Translate, secs: number): string {
  if (secs >= 3600) return t("lock.pin.waitHours", { hours: String(Math.floor(secs / 3600)), minutes: String(Math.floor((secs % 3600) / 60)) });
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

/** Face ID's frame or a fingerprint, as the OS draws its key. */
export function BiometricGlyph({ kind }: { kind: "face" | "fingerprint" }) {
  return kind === "face" ? (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="pin-glyph">
      <path d="M3.5 8V6a2.5 2.5 0 0 1 2.5-2.5h2M16 3.5h2A2.5 2.5 0 0 1 20.5 6v2M20.5 16v2a2.5 2.5 0 0 1-2.5 2.5h-2M8 20.5H6A2.5 2.5 0 0 1 3.5 18v-2" />
      <path d="M8.5 9v1.5M15.5 9v1.5M12 9v4h-1M9 15.5c1.7 1.3 4.3 1.3 6 0" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="pin-glyph">
      <path d="M6 7a8 8 0 0 1 12 0M4.5 12a7.5 7.5 0 0 1 15 0v1.5M7.5 19a12 12 0 0 0 1-4.5V12a3.5 3.5 0 0 1 7 0v2M12 12v2.5a10 10 0 0 1-2 6M15.5 16.5a15 15 0 0 1-1 4M19.5 16a13 13 0 0 1-.5 2.5" />
    </svg>
  );
}
