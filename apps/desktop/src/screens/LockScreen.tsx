// Lock screen (UX-SPEC §4.4, IOS-012, IOS-013, QT-111, QT-112; U-02 D8, D9): full-window overlay
// on hero blue with the white wordmark and the passphrase prompt, the iOS lockout policy
// (`LockModel`), For mixing only and Forgot passphrase. The unlock sheet (D12) asks for the full
// unlock from mixing only with the same model and copy.

import { useBackSuspended } from "../app/navigation";
import { useCompact } from "../app/layout";
import { launchReady, mark } from "../app/startup";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Backend } from "../api/backend";
import type { LockOutcome, NetworkInfo } from "../api/generated/types";
import { FLOW_NAME, OUTCOME_LINE, reportsAnything, summarizeLockReport } from "../api/lockReport";
import { keys, useBackend, useLastLockReport, useLockDrain, useLockReconcile, useLockStatus, useQuickUnlockProvider } from "../api/queries";
import { device } from "../app/device";
import { useStatusBarOver } from "../app/statusBar";
import { DashButton, DashLogo, EyeIcon, NetworkCapsule } from "../components/basics";
import { VectorIcon } from "../components/icons/vector";
import { QrCode, QrPlaceholder } from "../components/qr";
import { CopyValue, DetailRow } from "../components/detail";
import { PassphrasePrompt } from "../components/passphrase";
import { Sheet } from "../components/sheet";
import { useT, type Translate } from "../i18n";
import { LockModel } from "../onboarding/lock";
import { BIOMETRIC_CREDENTIAL, DEVICE_CREDENTIAL } from "../app/deviceUnlock";
import { isPinWallet, pinCredential } from "../app/pin";
import { PinDots, PinKeys, PinStatus, useCountdown, usePinEntry } from "../components/PinPad";
import { useBiometricKey } from "../components/passphrase";
import { biometricMethod, type UnlockMethod, unlockMethod, useDeviceProtected, useDeviceUnlock, useDeviceUnlockPending, usePinRecheck, usePinWaitUntil, useUnlockMethodName } from "../app/useDeviceUnlock";
import { useModel } from "../onboarding/model";
import { ScanToPay, scanPrompt, type ScanToPayState } from "./LockScanToPay";

const PIN_REFUSALS: ReadonlySet<string> = new Set(["app.pin_wrong", "app.pin_wait", "app.pin_destroyed"]);

/** Re-renders with `model` and clears its wait when it runs out. */
export function useLockTimer(model: LockModel) {
  useModel(model);
  const { retryAt } = model;
  useEffect(() => {
    if (retryAt === null) return;
    const t = window.setTimeout(() => model.refresh(), Math.max(0, retryAt - Date.now()) + 50);
    return () => window.clearTimeout(t);
  }, [model, retryAt]);
}

/** A `LockModel` that reads the vault's count and wait when it appears. */
function useLockModel(backend: Backend): LockModel {
  const [model] = useState(() => new LockModel(backend));
  useLockTimer(model);
  useEffect(() => void model.load(), [model]);
  return model;
}

/** "2 more actions, 1 more step" in the language in use. */
function omittedText(t: Translate, counts: [number, "lock.report.moreActions" | "lock.report.moreSteps" | "lock.report.moreWallets"][]): string {
  const items = counts.filter(([n]) => n > 0).map(([count, key]) => t(key, { count }));
  return t("lock.report.notListed", { items: items.join(t("common.listSeparator")) });
}

/** What the last lock did to running flows (E0-13 D3, E0-04 §16.10 C4). Hidden while a newer
 * lock drains: until its `done`, the last report is the previous lock's. */
function LockReportNotice() {
  const t = useT();
  const drain = useLockDrain().data;
  const report = useLastLockReport().data;
  if (drain)
    return (
      <section className="lock-report" data-testid="lock-drain">
        <p className="lock-report-title" role="status">
          {t("lock.report.stopping", { count: drain.inFlight })}
        </p>
      </section>
    );
  return report && reportsAnything(report) ? <LockReportBody report={report} /> : null;
}

/** Unresolved while anything listed may still be sent, or anything left out cannot be shown not
 * to be; `leases`, `dispatchStatus` and `lockStatus` settle only what the report lets them. */
function LockReportBody({ report }: { report: LockOutcome }) {
  const t = useT();
  const summary = summarizeLockReport(report);
  const reconciled = useLockReconcile(report, summary.unresolved);
  const resolved = !summary.unresolved || reconciled.data?.settled === true;
  const { flows, artifacts, wallets } = summary.omitted;
  const check = resolved
    ? null
    : summary.beyondReach
      ? t("lock.report.beyondReach")
      : reconciled.isError
        ? t("lock.report.checkFailed")
        : t("lock.report.checking");
  return (
    <section
      className="lock-report"
      data-testid="lock-report"
      data-resolved={resolved}
      data-checked-at={reconciled.data?.checkedAt}
      aria-labelledby="lock-report-title"
    >
      <p id="lock-report-title" className="lock-report-title" role="status">
        {resolved ? t("lock.report.allEnded") : t("lock.report.signedBeforeLock")}
      </p>
      {check && (
        <p className="lock-report-note" data-testid="lock-report-check">
          {check}
        </p>
      )}
      <ul className="lock-report-flows" aria-label={t("lock.report.atLockTime")}>
        {report.flows.map((f) => (
          <li key={f.lease} data-testid="lock-report-flow" data-outcome={f.outcome}>
            {t("lock.report.flowLine", { flow: FLOW_NAME[f.flow], outcome: OUTCOME_LINE[f.outcome] })}
          </li>
        ))}
      </ul>
      {!summary.complete && (
        <p className="lock-report-note" data-testid="lock-report-omitted">
          {omittedText(t, [
            [flows, "lock.report.moreActions"],
            [artifacts, "lock.report.moreSteps"],
            [wallets, "lock.report.moreWallets"],
          ])}
        </p>
      )}
    </section>
  );
}

export function LockScreen({ network, walletId, covered = false, onForgot }: { network: NetworkInfo; walletId: string | null; covered?: boolean; onForgot: () => void }) {
  const t = useT();
  // Auto lock while mixing (dw-engine `auto_lock_vault`): locked, and mixing goes on.
  const status = useLockStatus().data;
  const enrolled = status?.quickUnlockEnrolled === true && !status.legacyQuickUnlock;
  const provider = useQuickUnlockProvider(enrolled).data;
  const mixingContinues = status?.mixingContinues === true;
  const backend = useBackend();
  const model = useLockModel(backend);
  // System back leaves the app from the lock screen; the pages it hides never take it.
  useBackSuspended(true);
  useStatusBarOver("light");
  // The first frame of the lock screen, the launch's first useful frame (startup.ts).
  useEffect(() => {
    mark("lock");
    launchReady();
  }, []);
  const [passphrase, setPassphrase] = useState("");
  const [shown, setShown] = useState(false);
  const [mixingOnly, setMixingOnly] = useState(false);
  const [scan, setScan] = useState<ScanToPayState>("idle");
  const scanned = scanPrompt(scan);
  const compact = useCompact();
  const queryClient = useQueryClient();
  // A device-protected wallet (docs/design/MOBILE-UNLOCK.md): the phone's prompt, offered once
  // when the screen appears and again on the button; a lost key leaves only the recovery phrase.
  const deviceUnlock = useDeviceUnlock();
  const unlockPending = useDeviceUnlockPending();
  // An app PIN wallet (briefs/pin-unlock.md): the pad, with its biometric offered by itself.
  const pinWallet = isPinWallet(deviceUnlock);
  const deviceLock = deviceUnlock?.protected === true && !pinWallet;
  const keyLost = deviceLock && deviceUnlock?.keyLost === true;
  const offered = useRef(false);
  // A passphrase wallet with biometric unlock on (Settings ▸ Security): Face ID or the fingerprint
  // releases the vault's own biometric key, under the same lockout and rules as a typed passphrase.
  const biometric = !deviceLock && deviceUnlock?.biometricUnlock === true && (device.info.capabilities.biometrics || deviceUnlock.biometrics);
  // The prompt the screen offers by itself: the phone's lock, or the biometric unlock.
  const promptCredential = deviceLock && !keyLost ? DEVICE_CREDENTIAL : biometric ? BIOMETRIC_CREDENTIAL : null;
  const method = useUnlockMethodName();
  // A biometric wallet shows its passphrase field once asked for ("Use passphrase instead", or the
  // prompt's own button); a passphrase wallet always does.
  const [typing, setTyping] = useState(false);
  const fieldShown = !biometric || typing;
  // The phone's prompt leads: its emblem, a greeting and the method's name, no field yet.
  const welcome = promptCredential !== null && !typing;
  // A phone never focuses a secret field by itself: it waits for the user's tap. On iOS WKWebView
  // takes no keys into a field a script focused (no input session, no keyboard), while the field
  // still reads as focused; Android follows the same rule, so neither raises a keyboard unasked.
  const keyboardWaits = device.info.mobile;
  // No attempt is taken during a wait, nor after eight failures; then Forgot passphrase is
  // the way on.
  const { blocked, disabled } = model;
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (covered) return;
    if (!blocked && !keyboardWaits) field.current?.focus();
    else if (disabled) root.current?.querySelector<HTMLElement>('[data-testid="lock-forgot"]')?.focus();
  }, [blocked, covered, disabled, keyboardWaits]);

  /** "Use passphrase instead": the field, focused within the tap, the one focus iOS types into. */
  const typePassphrase = () => {
    flushSync(() => setTyping(true));
    field.current?.focus();
  };

  /** One attempt. */
  const unlockWith = async (secret: string): Promise<boolean> => {
    const ok = await model.unlock(secret, mixingOnly);
    // A cancelled prompt is the user's choice, not a failure.
    if (ok || model.code !== CANCELLED) device.haptic(ok ? "success" : "error");
    if (!ok && secret === BIOMETRIC_CREDENTIAL) {
      // "Use passphrase" on the prompt, a lockout or a refused key: the passphrase is the way on.
      setTyping(true);
      // A refused key turns biometric unlock off: the button goes with it.
      void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
    }
    return ok;
  };
  // The listener below runs after later renders: it calls the latest `unlockWith`.
  const latestUnlock = useRef(unlockWith);
  latestUnlock.current = unlockWith;

  // The phone's prompt, once per appearance of the screen and only while the app is on screen;
  // never again by itself after it was cancelled or failed (the button asks again), nor when a
  // wait the screen opened with runs out.
  useEffect(() => {
    if (!promptCredential || covered || offered.current) return;
    if (blocked) {
      offered.current = true;
      return;
    }
    const offer = () => {
      if (offered.current || document.visibilityState !== "visible") return;
      offered.current = true;
      void latestUnlock.current(promptCredential);
    };
    offer();
    document.addEventListener("visibilitychange", offer);
    return () => document.removeEventListener("visibilitychange", offer);
  }, [promptCredential, covered, blocked]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passphrase || model.working || blocked) return;
    // The DOM copy of the passphrase is cleared after every attempt (H-01 note in the G-01 report).
    const typed = passphrase;
    setPassphrase("");
    setShown(false);
    await unlockWith(typed);
  };

  const promptUnlock = async () => {
    if (model.working || blocked || !promptCredential) return;
    setShown(false);
    await unlockWith(promptCredential);
  };

  const statusWaitAt = usePinWaitUntil();
  const { rechecking, recheck } = usePinRecheck();
  const pinWait = useCountdown(pinWallet ? (model.retryAt ?? statusWaitAt) : null);
  const pinEntry = usePinEntry({
    onComplete: async (pin) => {
      const ok = await unlockWith(pinCredential(pin));
      if (ok) return true;
      // The PIN's own wait and whether it is gone are the phone's (`pinWaitSecs`, `keyLost`).
      void recheck();
      // Only the PIN's refusals shake the dots and say Wrong PIN; another failure is its own line.
      return !PIN_REFUSALS.has(model.code ?? "");
    },
    disabled: !pinWallet || covered || model.working || blocked || pinWait !== null || rechecking,
    active: pinWallet && !covered,
  });
  const biometricKey = useBiometricKey(() => void promptUnlock());
  // A scan's answer is the news now: a plain Wrong PIN before it no longer is. The attempts left
  // stay, with their Wrong PIN, over the scan's answer: they matter more.
  // Only when the scan's answer arrives: a wrong PIN after it is news again.
  const scannedKey = scanned?.key;
  const lastScanned = useRef(scannedKey);
  const now = useRef({ entry: pinEntry, attempts: model.message !== null });
  now.current = { entry: pinEntry, attempts: model.message !== null };
  useEffect(() => {
    if (scannedKey === lastScanned.current) return;
    lastScanned.current = scannedKey;
    const { entry, attempts } = now.current;
    if (scannedKey && entry.refused && !attempts) entry.reset();
  }, [scannedKey]);

  // One Scan to pay (it keeps the page it opened Pay over): a tile in a phone's thumb zone, a button
  // beside Quick Receive in the regular layout (a tablet, a phone turned sideways). Not for a wallet
  // this screen cannot open.
  const scanToPay = walletId && !keyLost && !disabled ? <ScanToPay network={network} state={scan} setState={setScan} tile={compact} /> : null;

  // A cancelled prompt says nothing: the lock screen still showing is the answer.
  const message = model.code === CANCELLED ? null : model.message;
  // The phone's own prompt covers the screen while it asks: the button keeps its words and look.
  const unlockLabel = t("lock.device.unlockWith", { method });
  // A phone draws nothing to type into until it knows which wallet this is: never a field, then a pad.
  if (device.info.mobile && unlockPending)
    return (
      <div ref={root} className="lock-screen" role="dialog" aria-modal="true" aria-label={t("lock.title")} data-testid="lock-screen" aria-busy="true" inert={covered}>
        <div className="lock-column">
          <DashLogo className="lock-logo" />
        </div>
      </div>
    );
  if (pinWallet) {
    // After the last attempt the PIN and biometric are gone: only the recovery phrase opens it.
    const gone = model.disabled || deviceUnlock?.keyLost === true;
    // A wrong PIN says so, and a wait counts down; either with the attempts left once few remain.
    const lineError = model.code === CANCELLED ? null : model.message;
    return (
      <div ref={root} className="lock-screen" role="dialog" aria-modal="true" aria-labelledby="lock-title" data-testid="lock-screen" data-unlock="pin" inert={covered}>
        <div className="pin-lock">
          <div className="pin-lock-hero">
            <div className="pin-lock-brand">
              <DashLogo className="lock-logo" />
              <NetworkCapsule network={network} />
            </div>
            {gone ? (
              <div className="pin-lock-gone">
                <h1 id="lock-title" className="sr-only">
                  {t("lock.title")}
                </h1>
                <DashButton variant="filledWhiteBlue" size="large" fill data-testid="lock-forgot" onClick={onForgot}>
                  {t("lock.device.restore")}
                </DashButton>
              </div>
            ) : (
              <div className="pin-lock-entry">
                <h1 id="lock-title" className="pin-title">
                  {t("lock.pin.enter")}
                </h1>
                <PinDots entry={pinEntry} testId="lock-pin" />
                <div className="pin-lock-below">
                  {pinWait === null && lineError === null && !pinEntry.refused && scanned ? (
                    <p className="pin-status" aria-live="polite" data-testid={scanned.testId}>
                      {t(scanned.key)}
                    </p>
                  ) : (
                    <PinStatus testId="lock-error" status={lineError} attemptsLeft={deviceUnlock?.pinAttemptsLeft} waitSecs={pinWait} wrong={pinEntry.refused} />
                  )}
                  {model.canRecover && (
                    <button type="button" className="pin-lock-link" data-testid="lock-forgot" onClick={onForgot}>
                      {t("lock.pin.forgot")}
                    </button>
                  )}
                  {mixingContinues && (
                    <p className="pin-lock-note" role="status" data-testid="lock-mixing-continues">
                      {t("lock.mixingContinues")}
                    </p>
                  )}
                </div>
              </div>
            )}
            <LockReportNotice />
            {!gone && walletId && (
              <div className="pin-lock-quick" data-testid="lock-quick">
                <QuickReceiveButton walletId={walletId} tile />
                {walletId && !keyLost ? <ScanToPay network={network} state={scan} setState={setScan} tile /> : null}
              </div>
            )}
          </div>
          {!gone && (
            <div className="pin-lock-pad">
              <PinKeys entry={pinEntry} disabled={model.working || blocked || pinWait !== null || rechecking} biometric={biometric ? biometricKey : null} testId="lock-pin" />
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <div
      ref={root}
      className="lock-screen"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lock-title"
      data-testid="lock-screen"
      data-unlock={deviceLock ? "device" : biometric ? "biometric" : "passphrase"}
      inert={covered}
    >
      <div className="lock-column" data-testid="lock-column">
        <DashLogo className="lock-logo" />
        <NetworkCapsule network={network} />
        {welcome && (
          <span className="compact-only lock-hero" aria-hidden="true">
            <MethodGlyph method={unlockMethod(deviceUnlock)} />
          </span>
        )}
        <h1 id="lock-title" className="lock-title">
          {welcome ? t("lock.device.welcome") : t("lock.title")}
        </h1>
        <p className="lock-prompt" aria-live="polite" data-testid={scanned?.testId} data-generic={scanned ? undefined : ""}>
          {scanned ? t(scanned.key) : welcome ? t("lock.device.screenWith", { method }) : deviceLock ? t("lock.device.screen") : t("lock.prompt")}
        </p>
        {mixingContinues && (
          <p className="lock-prompt" role="status" data-testid="lock-mixing-continues">
            {t("lock.mixingContinues")}
          </p>
        )}
        {deviceLock ? (
          <div className="lock-form" data-testid="lock-form" data-device-lock>
            <label className="check-row lock-check">
              <input type="checkbox" data-testid="lock-mixing-only" checked={mixingOnly} disabled={blocked || keyLost} onChange={(e) => setMixingOnly(e.target.checked)} />
              {t("lock.mixingOnly")}
            </label>
            <p id="lock-error" className="lock-error" role="alert" data-testid="lock-error">
              {keyLost ? t("lock.device.keyLost") : message}
            </p>
            {!keyLost && (
              <DashButton variant="filledWhiteBlue" size="large" fill disabled={blocked} aria-busy={model.working || undefined} data-testid="lock-device" onClick={() => void promptUnlock()}>
                {compact && <VectorIcon name="lock" size={22} />}
                {unlockLabel}
              </DashButton>
            )}
          </div>
        ) : (
        <form className="lock-form" onSubmit={submit} data-testid="lock-form" data-typing={fieldShown || undefined}>
          {fieldShown && (
            <>
              <input
                ref={field}
                className="lock-field"
                data-testid="lock-field"
                type="password"
                aria-label={t("lock.passphrase")}
                placeholder={t("lock.passphrase")}
                autoComplete="current-password"
                enterKeyHint="go"
                autoFocus={!keyboardWaits}
                value={passphrase}
                disabled={blocked || model.working}
                aria-invalid={model.message !== null}
                aria-describedby={model.message ? "lock-error" : undefined}
                onChange={(e) => setPassphrase(e.target.value)}
                {...(shown ? { type: "text", autoCapitalize: "none", autoCorrect: "off", spellCheck: false } : {})}
              />
              <button
                type="button"
                className="compact-only lock-reveal"
                data-testid="lock-reveal"
                aria-pressed={shown}
                aria-label={shown ? t("lock.hidePassphrase") : t("lock.showPassphrase")}
                disabled={blocked}
                onClick={() => setShown((v) => !v)}
              >
                <EyeIcon hidden={shown} />
              </button>
            </>
          )}
          <label className="check-row lock-check">
            <input type="checkbox" data-testid="lock-mixing-only" checked={mixingOnly} disabled={blocked || model.working} onChange={(e) => setMixingOnly(e.target.checked)} />
            {t("lock.mixingOnly")}
          </label>
          <p id="lock-error" className="lock-error" role="alert" data-testid="lock-error">
            {message}
          </p>
          {fieldShown && (
            <DashButton
              type="submit"
              variant={biometric ? "tintedWhite" : "filledWhiteBlue"}
              size="large"
              fill
              disabled={model.working || passphrase.length === 0 || blocked}
              data-testid="lock-submit"
            >
              {model.working ? t("lock.unlocking") : t("lock.unlock")}
            </DashButton>
          )}
          {biometric && (
            <DashButton
              variant={typing ? "tintedWhite" : "filledWhiteBlue"}
              size="large"
              fill
              disabled={model.working || blocked}
              data-testid="lock-biometric"
              onClick={() => void promptUnlock()}
            >
              {compact && <BiometricGlyph />}
              {biometricLabel(t)}
            </DashButton>
          )}
          {biometric && !typing && (
            <DashButton variant="tintedWhite" data-testid="lock-use-passphrase" onClick={typePassphrase}>
              {t("lock.device.usePassphrase")}
            </DashButton>
          )}
          {enrolled && provider && !mixingOnly && !disabled && (
            <DashButton type="button" variant="tintedWhite" fill size="large" data-testid="lock-device" disabled={model.working || blocked}
              onClick={() => { setPassphrase(""); void model.device(() => backend.quickUnlock()); }}>
              {t("settings.security.deviceUse", { provider })}
            </DashButton>
          )}
        </form>
        )}
        <div className="lock-links">
          {(model.canRecover || keyLost) && (
            <DashButton variant="tintedWhite" data-testid="lock-forgot" onClick={onForgot}>
              {deviceLock ? t("lock.device.restore") : t("lock.forgot")}
            </DashButton>
          )}
          {walletId && <QuickReceiveButton walletId={walletId} />}
          {!compact && scanToPay}
        </div>
        <LockReportNotice />
        {/* A phone's thumb zone: receive, or scan a payment that waits for the unlock. */}
        <div className="compact-only lock-quick" data-testid="lock-quick">
          {walletId && <QuickReceiveButton walletId={walletId} tile />}
          {compact && scanToPay}
        </div>
      </div>
    </div>
  );
}

const CANCELLED = "app.device_unlock_cancelled";

/** The lock screen's emblem for how the phone opens the wallet. */
export function MethodGlyph({ method }: { method: UnlockMethod }) {
  if (method === "faceId" || method === "face")
    return (
      <svg viewBox="0 0 48 48" className="lock-hero-glyph">
        <path d="M6 16V10a4 4 0 0 1 4-4h6M32 6h6a4 4 0 0 1 4 4v6M42 32v6a4 4 0 0 1-4 4h-6M16 42h-6a4 4 0 0 1-4-4v-6" />
        <path d="M17 18v3M31 18v3M24 18v8h-2M18 32c3 2.5 9 2.5 12 0" />
      </svg>
    );
  if (method === "fingerprint" || method === "touchId" || method === "biometrics")
    return (
      <svg viewBox="0 0 48 48" className="lock-hero-glyph">
        <path d="M12 14a16 16 0 0 1 24 0M9 24a15 15 0 0 1 30 0v3M15 38a24 24 0 0 0 2-9v-5a7 7 0 0 1 14 0v4M24 24v5a20 20 0 0 1-4 12M31 33a30 30 0 0 1-2 8M39 32a26 26 0 0 1-1 5" />
      </svg>
    );
  return (
    <svg viewBox="0 0 48 48" className="lock-hero-glyph">
      <rect x="11" y="21" width="26" height="19" rx="4" />
      <path d="M16 21v-5a8 8 0 0 1 16 0v5M24 29v4" />
    </svg>
  );
}

/** The biometric as a label, capitalised ("Face ID", "Fingerprint"). */
export function biometricTitle(t: Translate): string {
  return t(`lock.methodTitle.${biometricMethod()}`);
}

/** The biometric button's name: the OS's own name for the feature it uses. */
export function biometricLabel(t: Translate): string {
  const { os, biometricKind } = device.info;
  if (os === "ios") return biometricKind === "fingerprint" ? t("lock.biometric.touchId") : t("lock.biometric.faceId");
  return biometricKind === "face" ? t("lock.biometric.face") : biometricKind === "fingerprint" ? t("lock.biometric.fingerprint") : t("lock.biometric.generic");
}

function BiometricGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="lock-biometric-glyph">
      <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" />
      <path d="M9 9.5v1M15 9.5v1M12 9.5v3.5h-1M9.5 16c1.4 1 3.6 1 5 0" />
    </svg>
  );
}

/** Quick Receive: a text button in a window, a tile in a phone's thumb zone (`tile`). */
function QuickReceiveButton({ walletId, tile = false }: { walletId: string; tile?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      {tile ? (
        <button type="button" className="lock-tile" data-testid="lock-receive" onClick={() => setOpen(true)}>
          <VectorIcon name="receive" size={28} />
          <span>{t("lock.quickReceive.button")}</span>
        </button>
      ) : (
        <DashButton variant="tintedWhite" className="regular-only" data-testid="lock-quick-receive" onClick={() => setOpen(true)}>
          {t("lock.quickReceive.button")}
        </DashButton>
      )}
      {open && <QuickReceiveSheet walletId={walletId} onClose={() => setOpen(false)} />}
    </>
  );
}

function QuickReceiveSheet({ walletId, onClose }: { walletId: string; onClose: () => void }) {
  const t = useT();
  const b = useBackend();
  const address = useQuery({ queryKey: keys.receiveAddress(walletId), queryFn: () => b.currentReceiveAddress(walletId) });
  const uri = useQuery({
    queryKey: ["quickReceiveUri", walletId, address.data?.address ?? ""],
    queryFn: () => b.buildPaymentUri(address.data!.address, null, null, null, null),
    enabled: address.data !== undefined,
  });
  const qr = useQuery({ queryKey: ["quickReceiveQr", uri.data ?? ""], queryFn: () => b.qrMatrix(uri.data!), enabled: !!uri.data });
  return (
    <Sheet title={t("lock.quickReceive.title")} width="small" testId="quick-receive" onClose={onClose}>
      <div className="receive-qr">
        {qr.data ? <QrCode matrix={qr.data} size={220} label={t("lock.quickReceive.addressLabel")} testId="quick-receive-qr" /> : <QrPlaceholder size={220} label={t("lock.quickReceive.loadingQr")} testId="quick-receive-loading" showLabel />}
      </div>
      {address.data ? (
        <DetailRow label={t("lock.quickReceive.address")} testId="quick-receive-address">
          <CopyValue value={address.data.address} action={t("lock.quickReceive.copyAddress")} line />
        </DetailRow>
      ) : address.isError ? (
        <p role="alert">{t("lock.quickReceive.failed")}</p>
      ) : (
        <p role="status">{t("lock.quickReceive.loadingAddress")}</p>
      )}
      <div className="sheet-actions">
        <DashButton variant="filledWhiteBlue" size="large" onClick={onClose} data-testid="quick-receive-done">
          {t("lock.quickReceive.done")}
        </DashButton>
      </div>
    </Sheet>
  );
}

/** The full unlock from mixing only (UX-SPEC §4.4 `UnlockSheet`, U-02 D12). */
export function UnlockSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const model = useLockModel(useBackend());
  const deviceLock = useDeviceProtected();
  const pin = isPinWallet(useDeviceUnlock());
  const method = useUnlockMethodName();
  return (
    <Sheet title={t("lock.title")} width="small" testId="unlock-sheet" onClose={onClose}>
      {!pin && <p className="sheet-text">{deviceLock ? t("lock.device.screenWith", { method }) : t("lock.prompt")}</p>}
      <PassphrasePrompt
        testId="unlock-sheet"
        error={model.message}
        busy={model.working}
        disabled={model.blocked}
        submitLabel={t("lock.unlock")}
        onSubmit={async (p) => {
          if (await model.unlock(p, false)) onClose();
        }}
      />
    </Sheet>
  );
}
