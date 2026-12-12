// The vote and create sheets' passphrase (D12, D14): Pay's confirm-sheet rules (U-03 D3–D4) for
// a governance or spend grant. The prompt follows the lock and "Require authentication for every
// payment" (a failed read counts as on); a vote always asks on an encrypted vault, as the signing
// window covers payments only; a vault that asks anyway shows the field; a wrong passphrase says
// so and holds the button for the vault's wait.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { hasCode, isAppError } from "../../api/backend";
import type { AuthGrant, CredentialSpec, GrantPurposeSpec } from "../../api/generated/types";
import { useBackend, useLockStatus, usePaymentAuthentication, useQuickUnlockPolicy } from "../../api/queries";
import { BIOMETRIC_CREDENTIAL, DEVICE_CREDENTIAL } from "../../app/deviceUnlock";
import { device as host } from "../../app/device";
import { isPinCredential, isPinWallet, pinCredential } from "../../app/pin";
import { useDeviceProtected, useDeviceUnlock, usePinRecheck, usePinWaitUntil } from "../../app/useDeviceUnlock";
import { useT } from "../../i18n";
import { authRefusal, credentialPrompt } from "../pay/model";
import { DeviceConfirmNote, PinGone, useBiometricKey } from "../../components/passphrase";
import { PinPadView, usePinEntry } from "../../components/PinPad";

export interface Credential {
  /** The policy and the vault's wait are read: the confirming button may act. */
  ready: boolean;
  prompt: "passphrase" | "none";
  /** The wallet is device-protected: the phone's prompt stands for the passphrase, no field. */
  device: boolean;
  /** A PIN wallet (briefs/pin-unlock.md): its biometric confirms while `padShown` is false; the
   * pad holds the PIN as the field would, until the sheet's button takes it. */
  pin: boolean;
  pinBiometric: boolean;
  padShown: boolean;
  setPadShown: (shown: boolean) => void;
  /** Bumped by each refused PIN: the dots shake. */
  refusals: number;
  /** The pad holds a whole PIN for the button; the PIN itself is in a ref, never in state. */
  pinHeld: boolean;
  /** The last attempt took the PIN: only the recovery phrase opens the wallet now. */
  pinGone: boolean;
  /** A refused PIN's status is being read again: the pad waits for it. */
  rechecking: boolean;
  /** Holds the PIN's credential marker for the button, or drops it (`""`). */
  holdPin: (marker: string) => void;
  passphrase: string;
  setPassphrase: (p: string) => void;
  error: string | null;
  setError: (e: string | null) => void;
  waitSecs: number;
  /** The PIN's attempts left once few remain, before the last one destroys it (the phone's). */
  attemptsLeft: number | null;
  /** A grant for `purpose`, or `null` after a refusal it showed (the field asks again). Throws
   * what is not the vault's credential refusal. */
  authorize: (purpose: GrantPurposeSpec) => Promise<AuthGrant | null>;
}

/** `windowAmount`: what the grant would charge the signing window, in duffs, or `null` for a grant
 * the window never issues (a vote or a masternode operation), which always asks on an encrypted vault. `active` false (a held
 * sheet that can sign nothing): no lock or policy read, and never ready. */
export function useCredential(walletId: string, ask: string, windowAmount: number | bigint | null, active = true): Credential {
  const b = useBackend();
  const device = useDeviceProtected(active);
  const status = useDeviceUnlock(active);
  const pin = isPinWallet(status);
  const pinBiometric = pin && status?.biometricUnlock === true && (host.info.capabilities.biometrics || status.biometrics);
  const [padAsked, setPadAsked] = useState(false);
  const [pinLost, setPinLost] = useState(false);
  const pinGone = pin && (pinLost || status?.keyLost === true);
  // A PIN's wait is the phone's (`pinWaitSecs`): the pad counts it down before the next try.
  const pinWaitUntil = usePinWaitUntil(active);
  const { rechecking, recheck } = usePinRecheck();
  const [refusals, setRefusals] = useState(0);
  const lock = useLockStatus(active);
  const policy = usePaymentAuthentication(active);
  const quick = useQuickUnlockPolicy(active && policy.data === false);
  const [askAnyway, setAskAnyway] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const heldPin = useRef("");
  const [pinHeld, setPinHeld] = useState(false);
  const holdPin = useCallback((marker: string) => {
    heldPin.current = marker;
    setPinHeld(marker !== "");
  }, []);
  useEffect(() => () => void (heldPin.current = ""), []);
  const [error, setError] = useState<string | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [waitKnown, setWaitKnown] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    if (retryAt === null) return;
    const t = window.setInterval(() => (Date.now() >= retryAt ? setRetryAt(null) : tick((n) => n + 1)), 250);
    return () => window.clearInterval(t);
  }, [retryAt]);
  // A wait left by earlier attempts holds the button from the start (Pay's rule).
  useEffect(() => {
    if (!active) {
      // Held again: what was typed, refused or waited on goes, and the wait is read afresh on return.
      setWaitKnown(false);
      setPassphrase("");
      holdPin("");
      setError(null);
      setRetryAt(null);
      setAskAnyway(false);
      setPadAsked(false);
      return;
    }
    let live = true;
    b.lockStatus().then(
      ({ retryAfterSecs: secs }) => {
        if (!live) return;
        if (secs) setRetryAt((at) => at ?? Date.now() + secs * 1000);
        setWaitKnown(true);
      },
      () => live && setWaitKnown(true),
    );
    return () => {
      live = false;
    };
  }, [b, active, holdPin]);
  const windowNeeded = policy.data === false;
  const cover =
    quick.isSuccess && windowAmount !== null
      ? { open: quick.data.signingWindowOpen, limitDuffs: quick.data.signingWindowRemainingDuffs ?? 0, amount: windowAmount }
      : null;
  const prompt = askAnyway ? "passphrase" : credentialPrompt(lock.data, policy.isSuccess ? policy.data : undefined, windowNeeded ? cover : null);
  const reportedWait = useRef(false);
  useEffect(() => {
    if (pin && active && pinWaitUntil !== null) {
      reportedWait.current = true;
      setRetryAt(pinWaitUntil);
    } else if (reportedWait.current) {
      reportedWait.current = false;
      setRetryAt(null);
    }
  }, [pin, active, pinWaitUntil]);
  const waitSecs = retryAt === null ? 0 : Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));

  const padShown = pin && (padAsked || !pinBiometric);
  const authorize = async (purpose: GrantPurposeSpec): Promise<AuthGrant | null> => {
    const typed = pin && padShown ? heldPin.current : passphrase;
    if (prompt === "passphrase" && (pin ? padShown : !device) && typed === "") {
      setError(pin ? null : ask);
      return null;
    }
    const secret = pin ? (padShown ? typed : BIOMETRIC_CREDENTIAL) : device ? DEVICE_CREDENTIAL : passphrase;
    const credential: CredentialSpec = prompt === "passphrase" ? { kind: "passphrase", passphrase: secret } : { kind: "unencrypted" };
    setPassphrase("");
    holdPin("");
    setError(null);
    try {
      return await b.authorize(purpose, walletId, credential);
    } catch (e) {
      const refusal = isAppError(e) ? authRefusal(e) : { kind: "other" as const };
      if (pin && hasCode(e, "app.pin_destroyed")) {
        setPinLost(true);
        void recheck();
        return null;
      }
      if (pin && refusal.kind !== "other") {
        // A wrong PIN may have started a wait: the phone's `pinWaitSecs`, read again.
        void recheck();
        // A cancelled or failed biometric, or a wrong PIN: the pad takes it from here.
        setAskAnyway(true);
        setPadAsked(true);
        if (isPinCredential(secret)) setRefusals((n) => n + 1);
        setError(refusal.kind === "wrongPassphrase" && isPinCredential(secret) ? refusal.text || null : null);
        if (refusal.kind === "wrongPassphrase" && refusal.waitSecs > 0) {
          reportedWait.current = false;
          setRetryAt(Date.now() + refusal.waitSecs * 1000);
        }
        return null;
      }
      if (refusal.kind === "needsPassphrase") {
        setAskAnyway(true);
        setError(device ? null : ask);
        return null;
      }
      if (refusal.kind === "wrongPassphrase") {
        setError(refusal.text);
        if (refusal.waitSecs > 0) setRetryAt(Date.now() + refusal.waitSecs * 1000);
        return null;
      }
      throw e;
    }
  };

  return {
    ready: active && !pinGone && !policy.isPending && (!windowNeeded || quick.isSuccess || quick.isError) && waitKnown && retryAt === null,
    prompt,
    device,
    pin,
    pinBiometric,
    padShown,
    setPadShown: setPadAsked,
    refusals,
    pinHeld,
    holdPin,
    pinGone,
    rechecking,
    passphrase,
    setPassphrase,
    error,
    setError,
    waitSecs,
    attemptsLeft: status?.pinAttemptsLeft ?? null,
    authorize,
  };
}

/** A PIN wallet's pad in a sheet: the PIN is held, as a typed passphrase is, until the button. */
function CredentialPin({ c, busy, testId }: { c: Credential; busy: boolean; testId: string }) {
  const t = useT();
  const entry = usePinEntry({
    hold: true,
    disabled: busy || c.waitSecs > 0 || c.rechecking,
    onComplete: (pin) => c.holdPin(pinCredential(pin)),
    onClear: () => c.holdPin(""),
  });
  // The sheet's button took the PIN (or a refusal dropped it): the dots go with it.
  const { refuse, reset } = entry;
  useEffect(() => {
    if (!c.pinHeld) reset();
  }, [c.pinHeld, reset]);
  // Shake for a refusal made while this pad was up, not again when it mounts after one.
  const seen = useRef(c.refusals);
  useEffect(() => {
    if (c.refusals > seen.current) refuse();
    seen.current = c.refusals;
  }, [c.refusals, refuse]);
  const key = useBiometricKey(() => {
    // Back to the biometric: a PIN held for the button goes.
    c.holdPin("");
    c.setPadShown(false);
  });
  return (
    <PinPadView
      title={t("lock.pin.enter")}
      testId={`${testId}-pin`}
      entry={entry}
      disabled={busy || c.waitSecs > 0 || c.rechecking}
      biometric={c.pinBiometric ? key : null}
      status={c.error}
      attemptsLeft={c.attemptsLeft}
      waitSecs={c.waitSecs > 0 ? c.waitSecs : null}
      verifying
    />
  );
}

/** The passphrase field (when asked), the refusal and the wait. */
export function CredentialField({ c, busy, testId, className }: { c: Credential; busy: boolean; testId: string; className?: string }) {
  const t = useT();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!busy && c.error) field.current?.focus();
  }, [busy, c.error]);
  if (c.prompt === "passphrase" && c.pin)
    return (
      <div className={className ? `mg-credential ${className}` : "mg-credential"} data-pin>
        {c.pinGone ? (
          <PinGone testId={`${testId}-pin`} />
        ) : c.padShown ? (
          <CredentialPin c={c} busy={busy} testId={testId} />
        ) : (
          <p className="form-problem" role="alert" data-testid={`${testId}-error`}>
            {c.error}
          </p>
        )}
      </div>
    );
  return (
    <div className={className ? `mg-credential ${className}` : "mg-credential"}>
      {c.prompt === "passphrase" && c.device && <DeviceConfirmNote testId={`${testId}-device`} />}
      {c.prompt === "passphrase" && !c.device && (
        <div className="form-field">
          <label htmlFor={id}>{t("masternodes.governance.credential.passphrase")}</label>
          <input
            ref={field}
            id={id}
            type="password"
            data-testid={`${testId}-passphrase`}
            autoComplete="current-password"
            value={c.passphrase}
            aria-invalid={!!c.error}
            aria-describedby={[c.error && `${id}-error`, c.waitSecs > 0 && `${id}-wait`].filter(Boolean).join(" ") || undefined}
            disabled={busy}
            onChange={(e) => c.setPassphrase(e.target.value)}
          />
        </div>
      )}
      <p id={`${id}-error`} className="form-problem" role="alert" data-testid={`${testId}-error`}>
        {c.error}
      </p>
      {c.waitSecs > 0 && (
        <p id={`${id}-wait`} className="form-problem" data-testid={`${testId}-wait`}>
          {t(c.error ? "masternodes.governance.credential.waitAfterError" : "masternodes.governance.credential.wait", { secs: String(c.waitSecs) })}
        </p>
      )}
    </div>
  );
}
