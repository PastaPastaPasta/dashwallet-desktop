// Settings ▸ Security (UX-SPEC §4.13, QT-111, QT-113, IOS-011…016, IOS-108, IOS-109): the
// vault's encryption and passphrase, Show Recovery Phrase and Forgot passphrase (U-02's), quick
// unlock, auto lock (D12), payment authentication (D13), autohide (D14) and the
// wipe (D16).

import { AdvancedDisclosure } from "../../components/AdvancedDisclosure";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import type { DeviceUnlockStatus, LockStatus } from "../../api/generated/types";
import { hasCode } from "../../api/backend";
import { keys, useBackend, useBackupDirectory, useLockStatus, useQuickUnlockProvider, useWallets } from "../../api/queries";
import { device } from "../../app/device";
import { navigate, ui } from "../../app/ui";
import { DEVICE_CREDENTIAL } from "../../app/deviceUnlock";
import { unlockMethod, useDeviceProtected, useDeviceUnlock, useUnlockMethodName } from "../../app/useDeviceUnlock";
import { DashButton } from "../../components/basics";
import { ActionOnPhone, ChoiceOnPhone, PhoneRowIcon } from "../../components/adaptive";
import { NewPassphraseForm, PassphrasePrompt } from "../../components/passphrase";
import { Sheet } from "../../components/sheet";
import { showToast } from "../../components/toast";
import { useT } from "../../i18n";
import { LockModel } from "../../onboarding/lock";
import { failureText, useModel } from "../../onboarding/model";
import { autoLockChoices, ChangePassphraseModel, DEFAULT_SPEND_LIMIT, EncryptModel, PaymentAuthModel, SPEND_LIMITS, SecurityText, SpendLimitModel, WipeModel, spendLimitLabel } from "../../settings/security";
import { biometricLabel, biometricTitle, useLockTimer } from "../LockScreen";
import { useSavePrefs } from "./savePrefs";
import { Done, Hint, Problem, SettingsCard } from "./parts";
import { isPinWallet } from "../../app/pin";
import { phraseNotBackedUp, usePhraseBackups } from "../../app/phraseBackup";
import { PinChangeSheet, type PinChange } from "./PinSheets";

/** A phone's Face ID or fingerprint unlock of a passphrase wallet (docs/design/MOBILE-UNLOCK.md):
 * the vault's own biometric key, kept by the phone behind a strong biometric. The passphrase is
 * never stored. Turning it on takes a `changeCredential` grant from the passphrase. */
function BiometricUnlockRow({ encrypted }: { encrypted: boolean }) {
  const t = useT();
  const b = useBackend();
  const queryClient = useQueryClient();
  const status = useDeviceUnlock();
  // A PIN wallet's biometric item goes on and off with the PIN itself (`setPinBiometric`).
  const pin = isPinWallet(status);
  const hasBiometric = device.info.capabilities.biometrics || status?.biometrics === true;
  const available = hasBiometric && (pin ? !!b.setPinBiometric : !!b.enrollBiometricUnlock && !!b.removeBiometricUnlock);
  const on = status === null ? null : status.biometricUnlock;
  const [asking, setAsking] = useState(false);
  /** What the PIN sheet sets the biometric to. */
  const [target, setTarget] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The passphrase check counts as an attempt, as every vault passphrase prompt does (D12).
  const [lock] = useState(() => new LockModel(b));
  useModel(lock);
  useLockTimer(lock);
  const mounted = useRef(true);
  useEffect(() => () => void (mounted.current = false), []);
  const settled = (next: DeviceUnlockStatus) => {
    queryClient.setQueriesData({ queryKey: ["deviceUnlock"] }, next);
    void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
  };
  const setWithPin = async (credential: string) => {
    if (!available || !b.setPinBiometric) return false;
    setProblem(null);
    let next: DeviceUnlockStatus | null = null;
    const ok = await lock.attempt(credential, async (c) => {
      next = await b.setPinBiometric!(c, target);
    });
    if (next) settled(next);
    else void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
    if (ok && mounted.current) {
      device.haptic("success");
      setAsking(false);
    }
    // Only a refused PIN shakes the pad; a cancelled or failed system prompt after the right one does not.
    return ok || !PIN_REFUSALS.has(lock.code ?? "");
  };
  const turnOn = async (passphrase: string): Promise<boolean | void> => {
    if (pin) return setWithPin(passphrase);
    if (!available) return;
    setProblem(null);
    let grant: string | null = null;
    const checked = await lock.attempt(passphrase, async (pass) => {
      grant = (await b.authorize({ kind: "changeCredential" }, null, { kind: "passphrase", passphrase: pass })).id;
    });
    if (!checked || !grant || !mounted.current) {
      if (grant) b.revokeGrant(grant).catch(() => undefined);
      return;
    }
    setBusy(true);
    try {
      settled(await b.enrollBiometricUnlock!(grant));
      device.haptic("success");
      if (mounted.current) setAsking(false);
    } catch (e) {
      b.revokeGrant(grant).catch(() => undefined);
      if (mounted.current) setProblem(failureText(e));
      void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const turnOff = async () => {
    if (!available) return;
    setBusy(true);
    setProblem(null);
    try {
      settled(await b.removeBiometricUnlock!());
    } catch {
      setProblem(t("settings.security.biometric.failed"));
    } finally {
      setBusy(false);
    }
  };
  // A PIN wallet's switch is the biometric's own name ("Face ID"), as the phone's settings name it.
  const title = pin ? biometricTitle(t) : biometricLabel(t);
  // A phone without a biometric, or a wallet without a passphrase, has nothing to turn on: no row.
  if (!available || !encrypted) return null;
  return (
    <>
      <label className="checkbox-row" data-testid="settings-biometric-row">
        <input
          type="checkbox"
          role="switch"
          data-testid="settings-biometric-unlock"
          checked={on === true}
          disabled={busy || on === null}
          onChange={(e) => {
            if (!e.target.checked && !pin) return void turnOff();
            setProblem(null);
            setTarget(e.target.checked);
            setAsking(true);
            void lock.load();
          }}
        />
        <PhoneRowIcon name={device.info.os === "android" ? "fingerprint" : "faceId"} />
        {title}
      </label>
      <Problem text={asking ? null : problem} testId="settings-biometric-failed" />
      {asking && (
        <Sheet title={title} width="small" testId="settings-biometric-sheet" closable={!busy && !lock.working} onClose={() => setAsking(false)}>
          {!pin && <p className="sheet-text">{t("settings.security.biometric.confirm")}</p>}
          <PassphrasePrompt
            testId="settings-biometric-passphrase"
            pinOnly
            error={lock.message ?? problem}
            busy={busy || lock.working}
            disabled={lock.blocked}
            submitLabel={t("settings.security.biometric.turnOn")}
            onSubmit={turnOn}
          />
        </Sheet>
      )}
    </>
  );
}

/** A phone's one line on what protects the wallet: "Protected by Face ID and your iPhone passcode".
 * A PIN's or a passphrase's biometric is the switch under it, by its own name: not said twice. */
function useProtectionLine(encrypted: boolean): string {
  const t = useT();
  const status = useDeviceUnlock();
  const method = useUnlockMethodName();
  if (!encrypted) return t("settings.security.protectedBy.nothing");
  // Until the phone answers, only what the vault says.
  if (!status) return SecurityText.encrypted;
  if (isPinWallet(status)) return t("settings.security.protectedBy.pin");
  if (status.protected) {
    const kind = unlockMethod(status);
    return kind === "passcode" || kind === "screenLock" ? t("settings.security.protectedBy.screenLock") : t("settings.security.protectedBy.device", { method });
  }
  return t("settings.security.protectedBy.passphrase");
}

type SecuritySheet = "encrypt" | "change" | "wipe" | "change-pin" | Exclude<PinChange, "change"> | null;

/** The wipe sheet's flow when the vault locked with it open: Settings unmounts with the other pages
 * when the lock screen replaces them, and the sheet opens again with it once unlocked, the shell
 * held meanwhile (D33, D38). */
let wipeAcrossLock: WipeModel | null = null;

/** What a refused PIN answers: the pad shakes for these only. */
const PIN_REFUSALS = new Set(["app.pin_wrong", "app.pin_wait", "app.pin_destroyed"]);

export function SecurityTab({ walletId = null }: { walletId?: string | null }) {
  const t = useT();
  const queryClient = useQueryClient();
  const lock = useLockStatus();
  const { prefs, save, problem } = useSavePrefs();
  const [sheet, setSheet] = useState<SecuritySheet>(() => (wipeAcrossLock ? "wipe" : null));
  const [notice, setNotice] = useState<string | null>(null);
  const id = useId();
  const status = lock.data;
  const encrypted = status?.encrypted === true;
  const canForget = encrypted && (status?.walletsWithSecrets.length ?? 0) > 0;
  // A PIN wallet (briefs/pin-unlock.md) is "protected" too, but by its PIN: not the phone's lock.
  const pinWallet = isPinWallet(useDeviceUnlock());
  // Moving to a PIN needs a build that makes PIN wallets (the native lane's commands).
  const pinSupported = useBackend().pinSupported === true;
  const deviceLock = useDeviceProtected() && !pinWallet;
  const mobile = device.info.mobile;
  const facts = usePhraseBackups();
  const wallets = useWallets();
  const notBackedUp = phraseNotBackedUp(facts, wallets.data?.find((w) => w.walletId === walletId));
  const protection = useProtectionLine(encrypted);
  // A phone's settings file can hold a desktop time (two minutes) or "Immediately": shown as is.
  const choices = autoLockChoices(mobile);
  return (
    <>
      <SettingsCard title={t("settings.security.encryption")} testId="settings-encryption">
        {/* A phone says in one line what protects the wallet; a computer shows its status row. */}
        <p className="settings-row" data-testid="settings-encryption-state">
          {mobile ? (
            <>
              <PhoneRowIcon name="security" />
              <span className="settings-row-title">{protection}</span>
            </>
          ) : (
            <>
              <span className="settings-row-title">{t("settings.security.status")}</span>
              <span>{deviceLock ? t("settings.security.deviceProtected") : encrypted ? SecurityText.encrypted : SecurityText.notEncrypted}</span>
            </>
          )}
        </p>
        <Problem text={encrypted && status?.osKeyRetirementPending ? SecurityText.oldKeyNotRemoved : null} testId="settings-old-key-not-removed" />
        <Done text={notice} testId="settings-security-notice" />
        {status && !encrypted && status.state !== "noVault" && <Hint>{SecurityText.encryptHint}</Hint>}
        <div className="card-actions">
          {status && !encrypted && status.state !== "noVault" && (
            <ActionOnPhone icon="lock" variant="filledBlue" data-testid="settings-encrypt" onClick={() => setSheet("encrypt")}>
              {t("settings.security.encrypt")}
            </ActionOnPhone>
          )}
          {encrypted && pinWallet && (
            <ActionOnPhone icon="pin" variant="tintedBlue" data-testid="settings-change-pin" onClick={() => setSheet("change-pin")}>
              {t("settings.security.pin.change")}
            </ActionOnPhone>
          )}
          {encrypted && !pinWallet && (
            <ActionOnPhone icon="pin" variant="tintedBlue" data-testid="settings-change-passphrase" onClick={() => setSheet("change")}>
              {deviceLock ? t("settings.security.addPassphrase") : t("settings.security.change")}
            </ActionOnPhone>
          )}
          {notBackedUp ? (
            <ActionOnPhone icon="key" variant="filledBlue" data-testid="settings-backup-phrase" onClick={() => ui.set({ dialog: "recoveryPhrase", recoveryWallet: walletId, recoveryBackup: true })}>
              {t("settings.security.backUpPhrase")}
            </ActionOnPhone>
          ) : (
            <ActionOnPhone icon="key" variant="tintedBlue" data-testid="settings-security-recovery-phrase" onClick={() => ui.set({ dialog: "recoveryPhrase", recoveryWallet: null, recoveryBackup: false })}>
              {t("settings.security.showPhrase")}
            </ActionOnPhone>
          )}
          {canForget && !deviceLock && !pinWallet && (
            <ActionOnPhone icon="help" tone="gray" variant="tintedGray" data-testid="settings-forgot" onClick={() => ui.set({ forgotPassphrase: true })}>
              {t("settings.security.forgot")}
            </ActionOnPhone>
          )}
          {/* A phone's other ways to protect the wallet: a PIN is the default, a passphrase advanced. */}
          {mobile && encrypted && (pinWallet || pinSupported) && (
            <AdvancedDisclosure testId="settings-protection-advanced" className="settings-advanced" summary={t("onboarding.advanced")} icon="sliders">
              {(close) => (
                <DashButton
                  variant="tintedGray"
                  data-testid={pinWallet ? "settings-use-passphrase" : deviceLock ? "settings-set-pin" : "settings-use-pin"}
                  onClick={() => {
                    close();
                    setSheet(pinWallet ? "toPassphrase" : deviceLock ? "fromDevice" : "fromPassphrase");
                  }}
                >
                  {pinWallet ? t("settings.security.pin.usePassphrase") : deviceLock ? t("settings.security.pin.set") : t("onboarding.pin.usePin")}
                </DashButton>
              )}
            </AdvancedDisclosure>
          )}
        </div>
      </SettingsCard>
      <SettingsCard title={t("settings.security.unlocking")} testId="settings-unlocking">
        {/* The protection line already names a device-protected wallet's unlock. */}
        {!deviceLock && mobile && <BiometricUnlockRow encrypted={encrypted} />}
        {/* Touch ID or Windows Hello: a computer's quick unlock (a phone's is the row above). */}
        {!mobile && <DeviceUnlock status={status} />}
        <ChoiceOnPhone
          title={t("settings.security.autoLock")}
          icon="clock"
          choices={choices.map((c) => ({ value: c.secs, label: c.label, testId: `settings-auto-lock-${c.secs ?? "never"}` }))}
          current={prefs.autoLockSecs}
          value={choices.find((c) => c.secs === prefs.autoLockSecs)?.label ?? (prefs.autoLockSecs === null ? undefined : SecurityText.autoLockSeconds(prefs.autoLockSecs))}
          onPick={(autoLockSecs) => void save({ autoLockSecs })}
          disabled={!encrypted}
          testId="settings-auto-lock"
        >
        <div className="settings-row">
          <label className="settings-row-title" htmlFor={`${id}-auto-lock`}>
            {t("settings.security.autoLock")}
          </label>
          <select
            id={`${id}-auto-lock`}
            className="settings-select"
            data-testid="settings-auto-lock"
            value={String(prefs.autoLockSecs)}
            disabled={!encrypted}
            onChange={(e) => void save({ autoLockSecs: e.target.value === "null" ? null : Number(e.target.value) })}
          >
            {/* settings.json can hold a time that is not a choice: shown as it is, not as "Never". */}
            {!choices.some((c) => c.secs === prefs.autoLockSecs) && (
              <option value={String(prefs.autoLockSecs)}>{SecurityText.autoLockSeconds(prefs.autoLockSecs!)}</option>
            )}
            {choices.map((c) => (
              <option key={c.label} value={String(c.secs)}>
                {c.label}
              </option>
            ))}
          </select>
        </div>
        </ChoiceOnPhone>
        {!encrypted && <Hint>{SecurityText.encryptFirst}</Hint>}
        <Problem text={problem} testId="settings-security-not-saved" />
      </SettingsCard>
      <PaymentAuthCard encrypted={encrypted} known={!!status} deviceLock={deviceLock} pinWallet={pinWallet} />
      <SettingsCard title={t("settings.security.privacy")} testId="settings-privacy">
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-autohide"
            checked={prefs.autohideBalance}
            onChange={(e) => void save({ autohideBalance: e.target.checked })}
          />
          <PhoneRowIcon name="eyeOff" tone="gray" />
          {SecurityText.autohideBalance}
        </label>
      </SettingsCard>
      <SettingsCard title={t("settings.security.wipeCard")} testId="settings-wipe-card">
        <ActionOnPhone variant="plainRed" data-testid="settings-wipe" onClick={() => setSheet("wipe")}>
          {t("settings.security.wipe")}
        </ActionOnPhone>
      </SettingsCard>
      {sheet === "encrypt" && (
        <EncryptSheet
          onClose={(done) => {
            setSheet(null);
            if (done) setNotice(SecurityText.encryptedLocked);
          }}
        />
      )}
      {sheet === "change" && (
        <ChangePassphraseSheet
          device={deviceLock}
          onClose={(done) => {
            setSheet(null);
            if (!done) return;
            setNotice(
              deviceLock
                ? t("settings.security.passphraseAdded")
                : status?.quickUnlockEnrolled
                  ? `${SecurityText.passphraseChanged} ${mobile ? t("settings.security.biometric.off", { method: biometricLabel(t) }) : t("settings.security.deviceDisabled")}`
                  : SecurityText.passphraseChanged,
            );
            void lock.refetch();
            // The wallet asks for its new passphrase now: the device status changed with it.
            void queryClient.invalidateQueries({ queryKey: ["deviceUnlock"] });
          }}
        />
      )}
      {sheet === "wipe" && <WipeSheet onClose={() => setSheet(null)} />}
      {(sheet === "change-pin" || sheet === "toPassphrase" || sheet === "fromPassphrase" || sheet === "fromDevice") && (
        <PinChangeSheet
          mode={sheet === "change-pin" ? "change" : sheet}
          onClose={(done) => {
            const was = sheet;
            setSheet(null);
            if (done) setNotice(was === "change-pin" ? t("settings.security.pin.changed") : was === "toPassphrase" ? t("settings.security.pin.passphraseSet") : t("settings.security.pin.isSet"));
          }}
        />
      )}
    </>
  );
}

function DeviceUnlock({ status }: { status?: LockStatus }) {
  const t = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const provider = useQuickUnlockProvider();
  const [lock] = useState(() => new LockModel(backend));
  useLockTimer(lock);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const enrolled = status?.quickUnlockEnrolled === true;
  const busy = saving || lock.working;
  const change = async (passphrase?: string) => {
    if (busy) return;
    setError(null);
    let grant: string | undefined;
    if (passphrase !== undefined) {
      const ok = await lock.attempt(passphrase, async (pass) => {
        grant = (await backend.authorize({ kind: "changeCredential" }, null, { kind: "passphrase", passphrase: pass })).id;
      });
      if (!ok || !grant) return;
      if (!mounted.current) return void backend.revokeGrant(grant).catch(() => {});
    }
    setSaving(true);
    try {
      if (grant) await backend.enrollQuickUnlock(grant);
      else await backend.removeQuickUnlock();
      setOpen(false);
    } catch (error) {
      if (grant) void backend.revokeGrant(grant).catch(() => {});
      setError(t(hasCode(error, "vault.attestation_unsupported") ? "settings.security.helloUnsupported"
        : hasCode(error, "vault.attestation_failed") ? "settings.security.helloRetry"
        : grant ? "settings.security.deviceSetupFailed" : "settings.security.deviceFailed"));
    } finally {
      await client.invalidateQueries({ queryKey: keys.lockStatus });
      setSaving(false);
    }
  };
  const name = status?.legacyQuickUnlock ? null : provider.data;
  return (
    <div data-testid="settings-quick-unlock">
      {name || enrolled ? (
        <label className="checkbox-row">
          <input type="checkbox" data-testid="settings-device-toggle" checked={enrolled}
            disabled={busy || (!enrolled && (!status?.encrypted || status.state !== "unlocked"))}
            onChange={() => {
              if (enrolled) return void change();
              setError(null);
              setOpen(true);
              void lock.load();
            }} />
          {name ? t("settings.security.deviceUse", { provider: name }) : t("settings.security.quickUnlock")}
        </label>
      ) : <span className="settings-row-title">{t("settings.security.quickUnlock")}</span>}
      <Hint>{status?.legacyQuickUnlock ? t("settings.security.legacyDevice") : provider.isPending ? "…" : !name ? SecurityText.quickUnlockUnavailable : !status?.encrypted ? SecurityText.encryptFirst : t("settings.security.deviceHint")}</Hint>
      {!open && <Problem text={error} testId="settings-device-error" />}
      {open && name && (
        <Sheet title={t("settings.security.deviceEnable", { provider: name })} width="small" testId="settings-device-sheet" closable={!busy} onClose={() => { setOpen(false); setError(null); }}>
          <p className="sheet-text">{t("settings.security.deviceSetup", { provider: name })}</p>
          {name === "Windows Hello" && <p className="sheet-text">{t("settings.security.helloSetup")}</p>}
          <PassphrasePrompt testId="settings-device" error={lock.message ?? error} busy={busy} disabled={lock.blocked}
            submitLabel={t("settings.security.turnOn")} onSubmit={change} />
        </Sheet>
      )}
    </div>
  );
}

function PaymentAuthCard({ encrypted, known, deviceLock, pinWallet }: { encrypted: boolean; known: boolean; deviceLock: boolean; pinWallet: boolean }) {
  const t = useT();
  // A device-protected wallet confirms with the phone's prompt: the words name it, not a passphrase.
  const method = useUnlockMethodName();
  const requireLabel = pinWallet ? t("settings.security.pin.confirmEvery") : deviceLock ? t("settings.security.requireDevice", { method }) : SecurityText.requireAuthentication;
  // A PIN wallet's biometric confirms any amount: its limit only spares the prompt after unlocking.
  const limitLabel = pinWallet ? t("settings.security.pin.spendLimit") : SecurityText.spendLimit;
  const backend = useBackend();
  const id = useId();
  const [model] = useState(() => new PaymentAuthModel(backend));
  const [limit] = useState(() => new SpendLimitModel(backend));
  useModel(model);
  useModel(limit);
  useLockTimer(model.lock);
  useLockTimer(limit.lock);
  useEffect(() => {
    void model.load();
    void limit.load();
    return () => {
      model.dispose();
      limit.dispose();
    };
  }, [model, limit]);
  const askEveryTime = encrypted && model.on === true;
  return (
    <SettingsCard title={t("settings.security.payments")} testId="settings-payments">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="settings-payment-auth"
          checked={askEveryTime}
          disabled={!known || !encrypted || model.on === null}
          onChange={(e) => model.ask(e.target.checked)}
        />
        <PhoneRowIcon name="send" />
        {requireLabel}
      </label>
      {!encrypted && <Hint>{SecurityText.encryptFirst}</Hint>}
      {/* The limit applies only while payments do not all ask: a phone shows it only then (screen-level phone branch). */}
      {!(device.info.mobile && askEveryTime) && (
        <>
      <ChoiceOnPhone
        title={limitLabel}
        icon="coins"
        choices={SPEND_LIMITS.map((c) => ({ value: c.duffs, label: c.label, testId: `settings-spend-limit-${c.duffs}` }))}
        current={limit.unreadable ? null : limit.limit}
        value={limit.unreadable || limit.limit === null ? "" : (SPEND_LIMITS.find((c) => c.duffs === limit.limit)?.label ?? spendLimitLabel(limit.limit))}
        onPick={(duffs) => duffs !== null && limit.ask(duffs)}
        disabled={!known || !encrypted || limit.limit === null || limit.busy}
        testId="settings-spend-limit"
      >
      <div className="settings-row">
        <label className="settings-row-title" htmlFor={`${id}-spend-limit`}>
          {limitLabel}
        </label>
        <select
          id={`${id}-spend-limit`}
          className="settings-select"
          data-testid="settings-spend-limit"
          value={limit.limit === null || limit.unreadable ? "" : String(limit.limit)}
          disabled={!known || !encrypted || limit.limit === null || limit.busy}
          onChange={(e) => limit.ask(Number(e.target.value))}
        >
          {/* An unreadable limit shows none as current: the one in force is 0 until it is set again. */}
          {limit.unreadable && <option value="" disabled />}
          {limit.limit !== null && !limit.unreadable && !SPEND_LIMITS.some((c) => c.duffs === limit.limit) && <option value={String(limit.limit)}>{limit.limit}</option>}
          {SPEND_LIMITS.map((c) => (
            <option key={c.duffs} value={String(c.duffs)}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      </ChoiceOnPhone>
      {limit.unreadable && (
        <div className="settings-row" role="status" data-testid="settings-spend-limit-unreadable">
          <span className="form-problem">{pinWallet ? t("settings.security.pin.spendLimitUnreadable") : t("settings.security.spendLimitUnreadable")}</span>
          <DashButton variant="tintedBlue" size="small" data-testid="settings-spend-limit-set-again" disabled={!known || !encrypted || limit.busy} onClick={() => limit.ask(DEFAULT_SPEND_LIMIT)}>
            {t("settings.security.spendLimitSetAgain")}
          </DashButton>
        </div>
      )}
        </>
      )}
      {model.pending === null && limit.pending === null && <Problem text={model.error ?? limit.error} testId="settings-payment-auth-error" />}
      {model.pending !== null && (
        <Sheet
          title={requireLabel}
          width="small"
          testId="settings-payment-auth-sheet"
          closable={!model.busy}
          onClose={() => model.cancel()}
        >
          <p className="sheet-text">
            {model.pending
              ? pinWallet
                ? t("settings.security.pin.turnOnText")
                : deviceLock
                  ? t("settings.security.turnOnDeviceText", { method })
                  : t("settings.security.turnOnText")
              : pinWallet
                ? t("settings.security.pin.turnOffText")
                : t("settings.security.turnOffText")}
          </p>
          <PassphrasePrompt
            testId="settings-payment-auth-passphrase"
            pinOnly
            error={model.lock.message ?? model.error}
            busy={model.busy}
            disabled={model.lock.blocked}
            submitLabel={model.pending ? t("settings.security.turnOn") : t("settings.security.turnOff")}
            onSubmit={(p) => model.confirm(p)}
          />
        </Sheet>
      )}
      {limit.pending !== null && (
        <Sheet title={limitLabel} width="small" testId="settings-spend-limit-sheet" closable={!limit.busy} onClose={() => limit.cancel()}>
          <p className="sheet-text" data-testid="settings-spend-limit-pending">
            {t("settings.security.spendLimitChange", { from: spendLimitLabel(limit.limit ?? 0), to: spendLimitLabel(limit.pending) })}
          </p>
          <PassphrasePrompt
            testId="settings-spend-limit-passphrase"
            pinOnly
            error={limit.lock.message ?? limit.error}
            busy={limit.busy}
            disabled={limit.lock.blocked}
            submitLabel={t("common.save")}
            onSubmit={(p) => limit.confirm(p)}
          />
        </Sheet>
      )}
    </SettingsCard>
  );
}

function EncryptSheet({ onClose }: { onClose: (done: boolean) => void }) {
  const t = useT();
  const backend = useBackend();
  const [model] = useState(() => new EncryptModel(backend));
  useModel(model);
  // The engine locks the vault once it is encrypted: the lock screen replaces this sheet.
  useEffect(() => {
    if (model.step === "done") onClose(true);
  }, [model.step, onClose]);
  return (
    <Sheet title={t("settings.security.encryptTitle")} width="medium" testId="settings-encrypt-sheet" focusKey={model.step} closable={model.step !== "working"} onClose={() => onClose(false)}>
      {model.step === "working" ? (
        <p className="sheet-text" role="status">
          {t("settings.security.encrypting")}
        </p>
      ) : (
        <NewPassphraseForm
          testId="settings-encrypt"
          error={model.error}
          submitLabel={t("settings.security.encryptSubmit")}
          onEdit={() => model.edited()}
          onSubmit={(text, confirmation) => model.encrypt(text, confirmation)}
        />
      )}
    </Sheet>
  );
}

/** On a device-protected wallet this adds a passphrase: the phone's prompt stands for the current one. */
function ChangePassphraseSheet({ device, onClose }: { device: boolean; onClose: (done: boolean) => void }) {
  const t = useT();
  const method = useUnlockMethodName();
  const backend = useBackend();
  const [model] = useState(() => new ChangePassphraseModel(backend));
  useModel(model);
  useLockTimer(model.lock);
  useEffect(() => void model.load(), [model]);
  useEffect(() => {
    if (model.done) onClose(true);
  }, [model.done, onClose]);
  const id = useId();
  const [current, setCurrent] = useState("");
  const [text, setText] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const [c, t, r] = [device ? DEVICE_CREDENTIAL : current, text, confirmation];
    setCurrent("");
    setText("");
    setConfirmation("");
    void model.change(c, t, r);
  };
  const edit = (set: (v: string) => void) => (e: ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    model.edited();
  };
  const error = model.message;
  return (
    <Sheet title={device ? t("settings.security.addPassphraseTitle") : t("settings.security.changeTitle")} width="medium" testId="settings-change-sheet" closable={!model.lock.working} onClose={() => onClose(false)}>
      {device && (
        <p className="sheet-text" role="note">
          {t("settings.security.addPassphraseText", { method })}
        </p>
      )}
      <form className="secret-form" onSubmit={submit} data-testid="settings-change-form">
        {!device && (
        <div className="form-field">
          <label htmlFor={`${id}-current`}>{t("settings.security.current")}</label>
          <input
            id={`${id}-current`}
            type="password"
            autoComplete="current-password"
            data-testid="settings-change-current"
            data-autofocus
            value={current}
            disabled={model.lock.blocked}
            onChange={edit(setCurrent)}
          />
        </div>
        )}
        <div className="form-field">
          <label htmlFor={`${id}-new`}>{t("settings.security.new")}</label>
          <input id={`${id}-new`} type="password" autoComplete="new-password" data-testid="settings-change-new" data-autofocus={device || undefined} value={text} onChange={edit(setText)} />
        </div>
        <div className="form-field">
          <label htmlFor={`${id}-repeat`}>{t("settings.security.repeat")}</label>
          <input
            id={`${id}-repeat`}
            type="password"
            autoComplete="new-password"
            data-testid="settings-change-repeat"
            value={confirmation}
            onChange={edit(setConfirmation)}
          />
        </div>
        <Problem text={error} testId="settings-change-error" />
        <DashButton type="submit" variant="filledBlue" size="large" fill data-testid="settings-change-submit" disabled={model.lock.working || model.lock.blocked}>
          {device ? t("settings.security.addPassphraseTitle") : t("settings.security.changeSubmit")}
        </DashButton>
      </form>
    </Sheet>
  );
}

function WipeSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const [model] = useState(() => wipeAcrossLock ?? new WipeModel(backend));
  useModel(model);
  useLockTimer(model.lock);
  useEffect(() => void model.load(), [model]);
  // While the sheet is open onboarding stays closed: the last removal empties the wallet list
  // before the vault is deleted, and a failure there must show here (D33). A lock does not close it.
  useEffect(() => {
    ui.set({ wiping: true });
    if (wipeAcrossLock === model) wipeAcrossLock = null;
    return () => {
      if (client.getQueryData<LockStatus>(keys.lockStatus)?.state === "locked") {
        wipeAcrossLock = model;
        return;
      }
      model.cancel();
      ui.set({ wiping: false });
    };
  }, [model, client]);
  // Nothing is left for the sheet to stand on: onboarding opens over a fresh shell, and the toast
  // says what happened.
  useEffect(() => {
    if (model.step !== "done") return;
    ui.set({ wiping: false });
    showToast(SecurityText.wiped);
    navigate("home");
    void client.invalidateQueries();
    onClose();
  }, [model.step, client, onClose]);
  const [sentence, setSentence] = useState("");
  const id = useId();
  const backupDir = useBackupDirectory();
  return (
    <Sheet title={SecurityText.wipeTitle} width="medium" testId="settings-wipe-sheet" focusKey={model.step} closable={!model.busy} onClose={onClose}>
      {model.step === "sentence" && (
        <form
          className="secret-form"
          onSubmit={(e) => {
            e.preventDefault();
            model.accept(sentence);
          }}
        >
          <p className="sheet-warning settings-wipe-warning" role="note">
            {SecurityText.wipeMessage}
          </p>
          <p className="field-hint" data-testid="settings-wipe-keeps">
            {SecurityText.wipeKeeps(backupDir.data ?? t("settings.security.backupFolder"))}
          </p>
          <div className="form-field">
            <label className="settings-wipe-label" htmlFor={`${id}-sentence`}>{t.rich("settings.security.wipeType", { sentence: <bdi data-testid="settings-wipe-phrase">{SecurityText.wipeAcceptPhrase}</bdi> })}</label>
            <input
              id={`${id}-sentence`}
              data-testid="settings-wipe-sentence"
              dir="auto"
              data-autofocus
              autoComplete="off"
              value={sentence}
              onChange={(e) => setSentence(e.target.value)}
            />
          </div>
          <Problem text={model.error} testId="settings-wipe-error" />
          <DashButton type="submit" variant="filledBlue" size="large" fill data-testid="settings-wipe-continue">
            {t("settings.security.continue")}
          </DashButton>
        </form>
      )}
      {model.step === "passphrase" &&
        (model.encrypted ? (
          <PassphrasePrompt
            testId="settings-wipe-passphrase"
            pinOnly
            error={model.lock.message ?? model.error}
            busy={model.busy}
            disabled={model.lock.blocked}
            submitLabel={t("settings.security.deleteEverything")}
            onSubmit={(p) => model.wipe(p)}
          />
        ) : (
          // No autofocus: Enter on opening this step must not delete everything (D35).
          <DashButton variant="filledBlue" size="large" fill data-testid="settings-wipe-confirm" disabled={model.busy} onClick={() => void model.wipe("")}>
            {t("settings.security.deleteEverything")}
          </DashButton>
        ))}
      {model.step === "working" && (
        <p className="sheet-text" role="status">
          {t("settings.security.deleting")}
        </p>
      )}
      {model.step === "stopped" && (
        <>
          <Problem text={model.error} testId="settings-wipe-error" />
          {/* Enter on a stop tries again; closing is a choice the text explains (D39). */}
          <DashButton variant="tintedBlue" size="large" fill data-testid="settings-wipe-retry" data-autofocus onClick={() => model.retry()}>
            {t("settings.security.tryAgain")}
          </DashButton>
        </>
      )}
    </Sheet>
  );
}
