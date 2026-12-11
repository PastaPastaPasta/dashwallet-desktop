// The vote and create sheets' passphrase (D12, D14): Pay's confirm-sheet rules (U-03 D3–D4) for
// a governance or spend grant. The prompt follows the lock and "Require authentication for every
// payment" (a failed read counts as on); a vote always asks on an encrypted vault, as the signing
// window covers payments only; a vault that asks anyway shows the field; a wrong passphrase says
// so and holds the button for the vault's wait.

import { useEffect, useId, useRef, useState } from "react";
import { isAppError } from "../../api/backend";
import type { AuthGrant, CredentialSpec, GrantPurposeSpec } from "../../api/generated/types";
import { useBackend, useLockStatus, usePaymentAuthentication, useQuickUnlockPolicy } from "../../api/queries";
import { DEVICE_CREDENTIAL } from "../../app/deviceUnlock";
import { useDeviceProtected, useDeviceProtectedUnknown } from "../../app/useDeviceUnlock";
import { useT } from "../../i18n";
import { authRefusal, credentialPrompt } from "../pay/model";
import { DeviceConfirmNote } from "../../components/passphrase";

export interface Credential {
  /** The policy and the vault's wait are read: the confirming button may act. */
  ready: boolean;
  prompt: "passphrase" | "none";
  /** The wallet is device-protected: the phone's prompt stands for the passphrase, no field. */
  device: boolean;
  /** A phone has yet to hear whether it is: neither shows. */
  deviceUnknown: boolean;
  passphrase: string;
  setPassphrase: (p: string) => void;
  error: string | null;
  setError: (e: string | null) => void;
  waitSecs: number;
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
  const lock = useLockStatus(active);
  const policy = usePaymentAuthentication(active);
  const quick = useQuickUnlockPolicy(active && policy.data === false);
  const deviceUnknown = useDeviceProtectedUnknown(active);
  const [askAnyway, setAskAnyway] = useState(false);
  const [passphrase, setPassphrase] = useState("");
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
      setError(null);
      setRetryAt(null);
      setAskAnyway(false);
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
  }, [b, active]);
  const windowNeeded = policy.data === false;
  const cover =
    quick.isSuccess && windowAmount !== null
      ? { open: quick.data.signingWindowOpen, limitDuffs: quick.data.signingWindowRemainingDuffs ?? 0, amount: windowAmount }
      : null;
  const prompt = askAnyway ? "passphrase" : credentialPrompt(lock.data, policy.isSuccess ? policy.data : undefined, windowNeeded ? cover : null);
  const waitSecs = retryAt === null ? 0 : Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));

  const authorize = async (purpose: GrantPurposeSpec): Promise<AuthGrant | null> => {
    if (prompt === "passphrase" && !device && passphrase === "") {
      setError(ask);
      return null;
    }
    const credential: CredentialSpec = prompt === "passphrase" ? { kind: "passphrase", passphrase: device ? DEVICE_CREDENTIAL : passphrase } : { kind: "unencrypted" };
    setPassphrase("");
    setError(null);
    try {
      return await b.authorize(purpose, walletId, credential);
    } catch (e) {
      const refusal = isAppError(e) ? authRefusal(e) : { kind: "other" as const };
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
    ready: active && !deviceUnknown && !policy.isPending && (!windowNeeded || quick.isSuccess || quick.isError) && waitKnown && retryAt === null,
    prompt,
    device,
    deviceUnknown,
    passphrase,
    setPassphrase,
    error,
    setError,
    waitSecs,
    authorize,
  };
}

/** The passphrase field (when asked), the refusal and the wait. */
export function CredentialField({ c, busy, testId, className }: { c: Credential; busy: boolean; testId: string; className?: string }) {
  const t = useT();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!busy && c.error) field.current?.focus();
  }, [busy, c.error]);
  return (
    <div className={className ? `mg-credential ${className}` : "mg-credential"}>
      {c.prompt === "passphrase" && c.device && <DeviceConfirmNote testId={`${testId}-device`} />}
      {c.prompt === "passphrase" && !c.device && !c.deviceUnknown && (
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
