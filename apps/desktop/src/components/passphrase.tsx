// Passphrase inputs (QT-111, IOS-010, U-02 D12, D17, D18): the new passphrase twice with its
// strength meter, and the one-field prompt of the unlock sheet, Show Recovery Phrase and the
// onboarding unlock step. Each keeps the typed text only in its fields and clears them after
// every submit.

import { useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { passphraseStrength, STRENGTH_NAME, STRENGTHS, type Strength } from "../onboarding/passphrase";
import { useT } from "../i18n";
import { BIOMETRIC_CREDENTIAL, DEVICE_CREDENTIAL } from "../app/deviceUnlock";
import { biometricMethod, useDeviceProtected, useDeviceProtectedUnknown, useDeviceUnlock, useUnlockMethodName } from "../app/useDeviceUnlock";
import { isPinWallet, pinCredential } from "../app/pin";
import { device as host } from "../app/device";
import { ui } from "../app/ui";
import { DashButton } from "./basics";
import { SheetClose } from "./sheet";
import { PinPadView, useCountdown, usePinEntry, type PinBiometricKey } from "./PinPad";

/** Four bars and the strength's name. */
export function StrengthMeter({ strength }: { strength: Strength }) {
  const t = useT();
  const level = STRENGTHS.indexOf(strength);
  return (
    <div className="strength" data-strength={strength} data-testid="passphrase-strength">
      <span className="strength-bars" aria-hidden="true">
        {[1, 2, 3, 4].map((n) => (
          <span key={n} className={n <= level ? "strength-bar strength-bar-on" : "strength-bar"} />
        ))}
      </span>
      <span className="strength-name" aria-live="polite">
        {strength === "none" ? "" : t("components.passphrase.strength", { strength: STRENGTH_NAME[strength] })}
      </span>
    </div>
  );
}

/** The new passphrase and its confirmation, with the meter for the first. `onEdit` hears every
 * keystroke (to clear the last refusal); `onSubmit` gets both fields. */
export function NewPassphraseForm({
  testId,
  error,
  submitLabel,
  onEdit,
  onSubmit,
  children,
}: {
  testId: string;
  error: string | null;
  submitLabel: string;
  onEdit: () => void;
  onSubmit: (text: string, confirmation: string) => void | Promise<unknown>;
  children?: ReactNode;
}) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const [a, b] = [text, confirmation];
    setText("");
    setConfirmation("");
    void onSubmit(a, b);
  };
  return (
    <form className="secret-form" onSubmit={submit} data-testid={`${testId}-form`}>
      <div className="form-field">
        <label htmlFor={`${id}-new`}>{t("components.passphrase.new")}</label>
        <input
          id={`${id}-new`}
          type="password"
          autoComplete="new-password"
          data-testid={`${testId}-new`}
          data-autofocus
          value={text}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            onEdit();
          }}
        />
      </div>
      <StrengthMeter strength={passphraseStrength(text)} />
      <div className="form-field">
        <label htmlFor={`${id}-repeat`}>{t("components.passphrase.repeat")}</label>
        <input
          id={`${id}-repeat`}
          type="password"
          autoComplete="new-password"
          data-testid={`${testId}-repeat`}
          value={confirmation}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setConfirmation(e.target.value);
            onEdit();
          }}
        />
      </div>
      {error && (
        <p id={`${id}-error`} className="form-problem" role="alert" data-testid={`${testId}-error`}>
          {error}
        </p>
      )}
      {children}
      <DashButton type="submit" variant="filledBlue" size="large" fill data-testid={`${testId}-submit`}>
        {submitLabel}
      </DashButton>
    </form>
  );
}

/** What a credential prompt's submit says back: `false` refused (a PIN pad shakes), `true` taken. */
type CredentialSubmit = (credential: string) => void | boolean | Promise<unknown>;

/** The phone's biometric as the pad's key and the confirm button name it. */
export function useBiometricKey(onPress: () => void): PinBiometricKey {
  const t = useT();
  const method = biometricMethod();
  return { label: t(`lock.method.${method}`), kind: method === "faceId" || method === "face" ? "face" : "fingerprint", onPress };
}

/** The last attempt failed: the PIN is gone, and only the recovery phrase opens the wallet now. */
export function PinGone({ testId }: { testId: string }) {
  const t = useT();
  const closeSheet = useContext(SheetClose);
  return (
    <div className="secret-form" data-testid={`${testId}-form`} data-pin>
      <p className="form-problem" role="alert" data-testid={`${testId}-gone`}>
        {t("onboarding.failure.app.pin_destroyed")}
      </p>
      <DashButton
        variant="filledBlue"
        size="large"
        fill
        data-testid={`${testId}-restore`}
        onClick={() => {
          // The sheet it is in closes first: Forgot opens over the app, not over a dead prompt.
          closeSheet?.();
          ui.set({ forgotPassphrase: true });
        }}
      >
        {t("lock.device.restore")}
      </DashButton>
    </div>
  );
}

/** A PIN wallet's credential (briefs/pin-unlock.md): its biometric when it is on and `pinOnly` is
 * not set, with the pad once the prompt is cancelled or fails; else the pad. A wait is a countdown
 * and the pad stays put; the digits never leave the pad but as the credential marker. */
export function PinPrompt({
  testId,
  error,
  busy = false,
  disabled = false,
  pinOnly = false,
  biometricLabel,
  onSubmit,
}: {
  testId: string;
  error: string | null;
  busy?: boolean;
  disabled?: boolean;
  /** The operation needs the PIN itself (the recovery phrase, wipe, keys, a new PIN or biometric). */
  pinOnly?: boolean;
  /** The biometric button's words ("Confirm with Face ID", "Send with Face ID"). */
  biometricLabel?: string;
  onSubmit: CredentialSubmit;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const status = useDeviceUnlock();
  const bio = !pinOnly && status?.biometricUnlock === true && (host.info.capabilities.biometrics || status.biometrics);
  const [padShown, setPadShown] = useState(!bio);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  // The PIN's wait, and whether it is gone, are the phone's (`pinWaitSecs`, `keyLost`).
  const settle = () => void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
  /** `true` when the prompt is gone (the credential was taken), checked once React has drawn. */
  const taken = async (result: unknown) => {
    if (typeof result === "boolean") return result;
    await new Promise((r) => window.setTimeout(r, 30));
    return !mounted.current;
  };
  const submitPin = async (pin: string) => {
    const result = await onSubmit(pinCredential(pin));
    settle();
    return taken(result);
  };
  const submitBiometric = async () => {
    if (busy || disabled) return;
    const result = await onSubmit(BIOMETRIC_CREDENTIAL);
    if (!(await taken(result)) && mounted.current) setPadShown(true);
  };
  const key = useBiometricKey(() => void submitBiometric());
  const waitSecs = status?.pinWaitSecs ?? null;
  const retryAt = useMemo(() => (waitSecs ? Date.now() + waitSecs * 1000 : null), [waitSecs]);
  const countdown = useCountdown(retryAt);
  const entry = usePinEntry({ onComplete: submitPin, disabled: disabled || busy || countdown !== null, active: padShown });
  if (status?.keyLost) return <PinGone testId={testId} />;
  if (!padShown)
    return (
      <div className="secret-form" data-testid={`${testId}-form`} data-pin>
        <p className="form-problem" role="alert" data-testid={`${testId}-error`}>
          {error}
        </p>
        <DashButton variant="filledBlue" size="large" fill disabled={busy || disabled} data-testid={`${testId}-biometric`} data-autofocus={!disabled || undefined} onClick={() => void submitBiometric()}>
          {busy ? t("components.passphrase.checking") : (biometricLabel ?? t("lock.device.confirmWith", { method: key.label }))}
        </DashButton>
      </div>
    );
  return (
    <div className="secret-form" data-testid={`${testId}-form`} data-pin>
      <PinPadView
        title={t("lock.pin.enter")}
        testId={`${testId}-pin`}
        entry={entry}
        disabled={disabled || busy || countdown !== null}
        biometric={bio ? key : null}
        status={error}
        countdown={countdown}
      />
    </div>
  );
}

/** One passphrase field and its submit button. `disabled`: no attempt is accepted now (a wait).
 * On a device-protected wallet (docs/design/MOBILE-UNLOCK.md) a button instead, which submits the
 * device marker: the engine then shows the phone's own prompt. On a PIN wallet, `PinPrompt`. */
export function PassphrasePrompt({
  testId,
  error,
  busy = false,
  disabled = false,
  pinOnly = false,
  submitLabel,
  onSubmit,
}: {
  testId: string;
  error: string | null;
  busy?: boolean;
  disabled?: boolean;
  /** On a PIN wallet the operation needs the PIN itself, not the biometric. */
  pinOnly?: boolean;
  submitLabel: string;
  onSubmit: CredentialSubmit;
}) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState("");
  const device = useDeviceProtected();
  const unknown = useDeviceProtectedUnknown();
  const pin = isPinWallet(useDeviceUnlock());
  const method = useUnlockMethodName();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || disabled || !text) return;
    const passphrase = text;
    setText("");
    void onSubmit(passphrase);
  };
  if (unknown) return <div className="secret-form" data-testid={`${testId}-form`} aria-busy="true" />;
  if (pin) return <PinPrompt testId={testId} error={error} busy={busy} disabled={disabled} pinOnly={pinOnly} onSubmit={onSubmit} />;
  if (device)
    return (
      <div className="secret-form" data-testid={`${testId}-form`} data-device-lock>
        <p id={`${id}-error`} className="form-problem" role="alert" data-testid={`${testId}-error`}>
          {error}
        </p>
        <DashButton
          variant="filledBlue"
          size="large"
          fill
          disabled={busy || disabled}
          data-testid={`${testId}-device`}
          data-autofocus={!disabled || undefined}
          onClick={() => void onSubmit(DEVICE_CREDENTIAL)}
        >
          {busy ? t("components.passphrase.checking") : t("lock.device.confirmWith", { method })}
        </DashButton>
      </div>
    );
  return (
    <form className="secret-form" onSubmit={submit} data-testid={`${testId}-form`}>
      <div className="form-field">
        <label htmlFor={id}>{t("components.passphrase.passphrase")}</label>
        <input
          id={id}
          type="password"
          autoComplete="current-password"
          data-testid={`${testId}-field`}
          // A disabled field cannot take focus: the sheet's first enabled control does. A phone's field
          // waits for a tap (iOS takes no keys into a field a script focused).
          data-autofocus={(!disabled && !host.info.mobile) || undefined}
          value={text}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      <p id={`${id}-error`} className="form-problem" role="alert" data-testid={`${testId}-error`}>
        {error}
      </p>
      <DashButton
        type="submit"
        variant="filledBlue"
        size="large"
        fill
        disabled={busy || disabled || !text}
        data-testid={`${testId}-submit`}
      >
        {busy ? t("components.passphrase.checking") : submitLabel}
      </DashButton>
    </form>
  );
}

/** A device-protected wallet's stand-in for the passphrase field (docs/design/MOBILE-UNLOCK.md):
 * one line naming the phone's prompt that the confirming button raises. */
export function DeviceConfirmNote({ testId }: { testId: string }) {
  const t = useT();
  const method = useUnlockMethodName();
  return (
    <p className="form-hint device-confirm-note" data-testid={testId}>
      {t("lock.device.confirmNote", { method })}
    </p>
  );
}
