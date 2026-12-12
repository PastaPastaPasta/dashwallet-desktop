// Onboarding (IOS-002, IOS-004, IOS-007, IOS-010; U-02 D1–D7, D17): a full-window surface over
// the shell for the first wallet and for Wallet ▸ Add Wallet…. The steps are `OnboardingModel`'s;
// this renders them. The restore text is the only secret held here, in the textarea's state,
// until the flow ends.

import { biometricMethod, unlockMethod, useDeviceProtected, useDeviceUnlock, useDeviceUnlockPending, useUnlockMethodName } from "../app/useDeviceUnlock";
import { isPinWallet } from "../app/pin";
import { PinDots, PinKeys, useNewPin } from "../components/PinPad";
import { useBackHandler, useBackSuspended } from "../app/navigation";
import { useCompact } from "../app/layout";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { device } from "../app/device";
import { showToast } from "../components/toast";
import { errorMessage } from "../api/backend";
import type { NetworkInfo } from "../api/generated/types";
import { useBackend, useRestored, useWallets } from "../api/queries";
import { walletReadyToOpen } from "../components/emptyStates";
import { useSecretScreen } from "../app/ui";
import { DashButton, DashLogo, NetworkCapsule } from "../components/basics";
import { NetworkPicker, useNetworkPicker } from "../components/networkPicker";
import { NewPassphraseForm, PassphrasePrompt } from "../components/passphrase";
import { Bip39Field, PhraseCopy, PhraseGrid, PhraseInput, ProtectionPending, VerifyWords } from "../components/phrase";
import { useModel } from "../onboarding/model";
import { OnboardingModel, type OnboardingStep } from "../onboarding/onboarding";
import { useT } from "../i18n";
import { bip39PassphraseProblem } from "../onboarding/passphrase";
import { RecoveryText } from "../onboarding/recovery";
import { chooseFilePath, fileErrorText } from "../app/files";
import type { WalletFileInfo } from "../api/generated/types";
import { MethodGlyph, useLockTimer } from "./LockScreen";
import { useStatusBarOver } from "../app/statusBar";
import { DateField, dayText } from "../components/DateField";
import { DashMark } from "../components/icons/dashMark";
import { VectorIcon } from "../components/icons/vector";
import { Sheet } from "../components/sheet";
import { AdvancedDisclosure } from "../components/AdvancedDisclosure";

const BACK_STEPS: ReadonlySet<OnboardingStep> = new Set([
  "hardware",
  "choosePassphrase",
  "biometricOffer",
  "unlockVault",
  "backupOffer",
  "showPhrase",
  "verifyPhrase",
  "restorePhrase",
  "restoreFile",
]);

export function Onboarding({
  network,
  inert = false,
  onCancel,
  onDone,
}: {
  network: NetworkInfo;
  /** Another screen (the first-run notice) is over it: no focus, hidden from assistive tech. */
  inert?: boolean;
  /** Closes Add Wallet; `null` for the first wallet, which cannot be skipped. */
  onCancel: (() => void) | null;
  onDone: (walletId: string | null) => void | Promise<void>;
}) {
  const t = useT();
  const backend = useBackend();
  const [model] = useState(() => {
    const m = new OnboardingModel(backend, network.kind, { files: { api: backend, network: network.dirName }, device: backend });
    m.phone = device.info.mobile;
    return m;
  });
  useModel(model);
  useLockTimer(model.lock);
  const { step } = model;
  const compact = useCompact();
  const [restoreText, setRestoreText] = useState("");
  useEffect(() => () => model.dispose(), [model]);
  // The restore text goes with the flow: once the wallet is added, or back at Welcome.
  useEffect(() => {
    if (step === "done" || step === "welcome") setRestoreText("");
  }, [step]);
  // The whole flow, from Welcome: no step shows until the window is kept out of screen
  // captures (D15, D27).
  const protection = useSecretScreen();
  const ready = protection === "on" || protection === "unavailable";
  // System back (compact layout) steps back through the flow, or closes Add Wallet at Welcome;
  // the pages under the flow never take it.
  useBackSuspended(true);
  const stepsBack = ready && BACK_STEPS.has(step);
  useBackHandler(!inert && (stepsBack || (step === "welcome" && onCancel !== null)), () => {
    if (model.busy) return;
    if (BACK_STEPS.has(model.step)) model.back();
    else onCancel?.();
  });

  // Each step starts on its first field, else its title, so screen readers hear the step. On a
  // phone a text field waits for a tap: focusing it raises the keyboard over the step's choices.
  const body = useRef<HTMLElement>(null);
  // A phone's first welcome is a brand screen (compact-core.css): blue under the status bar.
  const hero = ready && step === "welcome" && onCancel === null;
  useStatusBarOver("light", compact && hero);
  const focusStep = () => focusStepIn(body.current, compact);
  useEffect(focusStep, [step, ready, model.file?.step]);
  // A sheet over the flow (About) that closes with focus nowhere gives it back to the step.
  useEffect(() => {
    if (!inert && (document.activeElement === null || document.activeElement === document.body)) focusStep();
  }, [inert]);

  return (
    <div
      className="onboarding"
      data-testid="onboarding"
      data-hero={hero || undefined}
      inert={inert}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || step !== "welcome" || !onCancel) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <div className="onboarding-panel">
        <header className="onboarding-header">
          <span className="onboarding-header-side">
            {ready && BACK_STEPS.has(step) && (
              <DashButton variant="tintedGray" size="small" data-testid="onboarding-back" disabled={model.busy} onClick={() => model.back()}>
                {t("onboarding.back")}
              </DashButton>
            )}
          </span>
          <span className="onboarding-brand">
            <DashLogo className="onboarding-logo" />
            <NetworkCapsule network={network} />
          </span>
          <span className="onboarding-header-side" />
          {ready && <StepProgress flow={model.flow} step={step} newVault={model.vaultState === "noVault"} pinRoute={!model.passphraseRoute} />}
        </header>
        <main className="onboarding-body" ref={body} data-testid={ready ? `onboarding-${step}` : "onboarding-preparing"}>
          {ready ? (
            <>
              <Step model={model} network={network} onCancel={onCancel} onDone={onDone} restoreText={restoreText} setRestoreText={setRestoreText} />
            </>
          ) : (
            <ProtectionPending protection={protection} onCancel={onCancel} />
          )}
        </main>
      </div>
    </div>
  );
}

/** A flow's own steps, for a phone's step indicator: choosing a passphrase only when there is no
 * vault yet, and a new wallet's "Use Face ID?" as a step of its own where the phone offers it.
 * Welcome, unlocking an existing vault and the end show none. */
function flowSteps(flow: string | null, newVault: boolean, biometric = false): OnboardingStep[] {
  const passphrase: OnboardingStep[] = newVault ? ["choosePassphrase"] : [];
  if (flow === "create") return [...passphrase, ...(newVault && biometric ? (["biometricOffer"] as const) : []), "showPhrase", "verifyPhrase"];
  if (flow === "restore") return ["restorePhrase", ...passphrase];
  if (flow === "file") return ["restoreFile", ...passphrase];
  return [];
}

function StepProgress({ flow, step, newVault, pinRoute }: { flow: string | null; step: OnboardingStep; newVault: boolean; pinRoute: boolean }) {
  const t = useT();
  // As the PIN step offers it (`ChoosePassphrase`).
  const unlock = useDeviceUnlock();
  const pinSupported = useBackend().pinSupported === true;
  const biometric = step === "biometricOffer" || (pinRoute && pinSupported && (unlock?.biometrics === true || device.info.capabilities.biometrics));
  const steps = flowSteps(flow, newVault, biometric);
  const at = steps.indexOf(step === "biometricOffer" && !steps.includes(step) ? "choosePassphrase" : step === "backupOffer" ? "showPhrase" : step) + 1;
  if (at === 0 || steps.length < 2) return null;
  const label = t("onboarding.progress", { step: at, count: steps.length });
  return (
    <div className="compact-only onboarding-progress" role="progressbar" aria-label={label} aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={at} data-testid="onboarding-progress">
      {steps.map((s, i) => (
        <span key={s} className="onboarding-progress-step" data-done={i < at || undefined} />
      ))}
    </div>
  );
}

function Title({ children }: { children: string }) {
  return (
    <h1 className="onboarding-title" tabIndex={-1}>
      {children}
    </h1>
  );
}

function Step({
  model,
  network,
  onCancel,
  onDone,
  restoreText,
  setRestoreText,
}: {
  model: OnboardingModel;
  network: NetworkInfo;
  onCancel: (() => void) | null;
  onDone: (walletId: string | null) => void | Promise<void>;
  restoreText: string;
  setRestoreText: (text: string) => void;
}) {
  const t = useT();
  const deviceLock = useDeviceProtected();
  const method = useUnlockMethodName();
  const pinVault = isPinWallet(useDeviceUnlock());
  switch (model.step) {
    case "welcome":
      return <Welcome model={model} onCancel={onCancel} />;
    case "hardware":
      return (
        <>
          <Title>{t("onboarding.hardware.title")}</Title>
          {model.account ? (
            <>
              <p className="onboarding-text">{t("onboarding.hardware.check")}</p>
              <p className="address-full" data-testid="hardware-address">{model.account.firstAddress}</p>
              <DashButton variant="tintedBlue" size="large" fill disabled={model.busy} data-testid="hardware-redisplay" onClick={() => void model.connectHardware()}>
                {model.busy ? t("onboarding.hardware.waiting") : t("onboarding.hardware.redisplay")}
              </DashButton>
              <DashButton variant="filledBlue" size="large" fill disabled={model.busy} data-testid="hardware-confirm" onClick={() => void model.confirmHardware()}>
                {t("onboarding.hardware.confirm")}
              </DashButton>
            </>
          ) : (
            <>
              <p className="onboarding-text">{t("onboarding.hardware.intro")}</p>
              <p className="onboarding-text">{t("onboarding.hardware.scope")}</p>
              <DashButton variant="filledBlue" size="large" fill disabled={model.busy} data-testid="hardware-connect" onClick={() => void model.connectHardware()}>
                {model.busy ? t("onboarding.hardware.waiting") : t("onboarding.hardware.connect")}
              </DashButton>
              {model.failure && <p role="alert" className="form-problem">{model.failure}</p>}
            </>
          )}
        </>
      );
    case "choosePassphrase":
      return <ChoosePassphrase model={model} />;
    case "biometricOffer":
      return <BiometricOffer model={model} />;
    case "unlockVault":
      return (
        <>
          <Title>{t("onboarding.unlock.title")}</Title>
          {!pinVault && <p className="onboarding-text">{deviceLock ? t("lock.device.screenWith", { method }) : t("onboarding.unlock.text")}</p>}
          <PassphrasePrompt
            testId="onboarding-unlock"
            error={model.lock.message}
            busy={model.busy}
            disabled={model.lock.blocked}
            submitLabel={t("onboarding.unlock.submit")}
            onSubmit={(p) => model.unlockVault(p)}
          />
        </>
      );
    case "backupOffer":
      return <BackupOffer model={model} />;
    case "showPhrase":
      return <ShowPhrase model={model} />;
    case "verifyPhrase":
      return <VerifyPhrase model={model} />;
    case "restorePhrase":
      return (
        <>
          <Title>{t("onboarding.restore.title")}</Title>
          <PhraseInput
            testId="restore"
            entry={model.entry}
            text={restoreText}
            onChange={(text) => {
              setRestoreText(text);
              void model.updateRestoreText(text);
            }}
            coreConfirm={{ checked: model.coreConfirmed, onChange: (on) => model.setCoreConfirmed(on) }}
          />
          <RestoreAdvanced model={model} />
          <DashButton
            variant="filledBlue"
            size="large"
            fill
            disabled={!model.canContinueRestore || model.busy}
            data-testid="restore-finish"
            onClick={() => void model.finishRestore()}
          >
            {t(model.vaultState === "noVault" ? "onboarding.continue" : "onboarding.options.finish")}
          </DashButton>
        </>
      );
    case "restoreFile":
      return <RestoreFile model={model} network={network.dirName} />;
    case "working":
      return (
        <>
          <Title>{t("onboarding.working.title")}</Title>
          <p className="onboarding-text" role="status">
            {t("onboarding.working.text")}
          </p>
        </>
      );
    case "done":
      return <Done model={model} onDone={onDone} />;
    case "failed":
      return (
        <>
          <Title>{t("onboarding.failed.title")}</Title>
          <p className="form-problem" role="alert" data-testid="onboarding-failure">
            {model.failure}
          </p>
          <DashButton variant="filledBlue" size="large" fill data-autofocus data-testid="onboarding-retry" onClick={() => model.back()}>
            {t("onboarding.back")}
          </DashButton>
        </>
      );
  }
}

/** The last step. A list read that fails after the wallet is saved stays here: it says so and tries
 * the read again, and Open wallet does not stay disabled. A phone goes straight to the wallet with a
 * success toast, unless the step has more to say (keys a file left out, a failed read). */
function Done({ model, onDone }: { model: OnboardingModel; onDone: (walletId: string | null) => void | Promise<void> }) {
  const t = useT();
  const wallets = useWallets();
  const [opening, setOpening] = useState(false);
  const ready = walletReadyToOpen(model.walletId, wallets.data);
  const listFailed = !ready && wallets.isError;
  const open = () => {
    setOpening(true);
    void Promise.resolve(onDone(model.walletId)).finally(() => setOpening(false));
  };
  const goesStraightOn = device.info.mobile && !model.restoredSkipped;
  const opened = useRef(false);
  useEffect(() => {
    if (!goesStraightOn || !ready || opened.current) return;
    opened.current = true;
    device.haptic("success");
    showToast(t("onboarding.ready.title"));
    open();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goesStraightOn, ready]);
  return (
    <>
      <span className="compact-only onboarding-success-art" aria-hidden="true">
        <svg viewBox="0 0 48 48" className="onboarding-success-glyph">
          <path d="M14 25l7 7 13-15" />
        </svg>
      </span>
      <Title>{t("onboarding.ready.title")}</Title>
      <p className="onboarding-text">
        {model.flow === "hardware" ? t("onboarding.hardware.ready") : model.flow === "file" && model.restoredCount > 1
          ? t("onboarding.ready.restoredMany", { count: model.restoredCount })
          : model.flow === "create"
            ? t(model.withBip39Passphrase ? "onboarding.ready.createdWithBip39" : "onboarding.ready.created")
            : t("onboarding.ready.restored")}
      </p>
      {model.restoredSkipped && (
        <p className="onboarding-text" role="status" data-testid="onboarding-file-skipped">
          {model.restoredSkipped.keys > 0 && t("onboarding.file.keysSkipped", { count: model.restoredSkipped.keys })}
          {model.restoredSkipped.keys > 0 && model.restoredSkipped.scripts > 0 && " "}
          {model.restoredSkipped.scripts > 0 && t("onboarding.file.scriptsSkipped", { count: model.restoredSkipped.scripts })}
        </p>
      )}
      {listFailed && (
        <p className="form-problem" role="alert" data-testid="onboarding-list-error">
          {t("onboarding.ready.listFailed")}
          {wallets.error ? ` ${errorMessage(wallets.error)}` : ""}
        </p>
      )}
      <DashButton variant="filledBlue" size="large" fill data-autofocus data-testid={listFailed ? "onboarding-list-retry" : "onboarding-open"} disabled={opening} onClick={open}>
        {listFailed ? t("onboarding.ready.retry") : t("onboarding.ready.open")}
      </DashButton>
    </>
  );
}

/** A phone's first run picked Mainnet for a Create or Restore tap; the page boots again on it and
 * goes on with that tap (sessionStorage: this tab only). */
const WELCOME_INTENT = "dw-onboarding-intent";

function takeIntent(): "create" | "restore" | null {
  try {
    const intent = sessionStorage.getItem(WELCOME_INTENT);
    sessionStorage.removeItem(WELCOME_INTENT);
    return intent === "create" || intent === "restore" ? intent : null;
  } catch {
    return null;
  }
}

export function Welcome({ model, onCancel }: { model: OnboardingModel; onCancel: (() => void) | null }) {
  // A wallet is made on the network this window runs on. Choosing the other one moves the window
  // there (the page boots again), so until then neither action may go on. "Add a wallet" adds to
  // this network and has no picker: switching networks is Settings' (row 74).
  const t = useT();
  const restoreOnly = useRestored().data === true;
  const picker = useNetworkPicker();
  const showPicker = onCancel === null && (picker.available || picker.loading);
  // A phone keeps the network under Advanced options with Mainnet as the default (screen-level
  // phone branch): a first run's Create or Restore picks Mainnet, then goes on.
  const compact = useCompact();
  const pickOnTap = compact && showPicker && picker.firstRun;
  // A first run opens no network until the choice (issue 1867): neither action goes on before it.
  const wait = showPicker && (picker.loading || picker.switching !== null || (picker.firstRun && !compact));
  const start = (intent: "create" | "restore") => {
    if (pickOnTap) {
      try {
        sessionStorage.setItem(WELCOME_INTENT, intent);
      } catch {
        // Without storage the tap only picks the network; the next tap goes on.
      }
      return picker.choose("mainnet");
    }
    void (intent === "create" ? model.startCreate() : model.startRestore());
  };
  const busy = model.busy;
  useEffect(() => {
    if (!compact || onCancel !== null || wait || picker.firstRun || busy) return;
    const intent = takeIntent();
    if (intent) void (intent === "create" ? model.startCreate() : model.startRestore());
  }, [compact, onCancel, wait, picker.firstRun, busy, model]);
  const picked = showPicker && <NetworkPicker state={picker} testId="onboarding-network" assumed={compact ? "mainnet" : undefined} />;
  const fileRestore = model.file && !restoreOnly && (
    <DashButton variant="tintedBlue" size="large" fill disabled={model.busy || wait} data-testid="onboarding-restore-file" onClick={() => void model.startFileRestore()}>
      {t("onboarding.welcome.restoreFile")}
    </DashButton>
  );
  return (
    <>
      {!onCancel && (
        <div className="compact-only welcome-art" aria-hidden="true">
          <DashMark className="welcome-mark" />
        </div>
      )}
      <Title>{onCancel ? t("onboarding.welcome.addTitle") : t("onboarding.welcome.title")}</Title>
      {/* The title and the buttons say what this is; only a restore-only wallet folder needs a line. */}
      {restoreOnly && (
        <p className="onboarding-text" data-testid="onboarding-welcome-text">
          {t(`onboarding.welcome.${onCancel ? "restoreOnlyAdd" : "restoreOnly"}${model.device && !model.phone ? "Hardware" : ""}`)}
        </p>
      )}
      {/* Without the command (a build before it) the first screen shows no picker. */}
      {!compact && picked}
      <div className="onboarding-actions" data-network-choice={(compact && !!picked) || undefined}>
        {!restoreOnly && (
          <DashButton variant="filledBlue" size="large" fill disabled={model.busy || wait} data-testid="onboarding-create" onClick={() => start("create")}>
            {t("onboarding.welcome.create")}
          </DashButton>
        )}
        <DashButton
          variant={restoreOnly ? "filledBlue" : "tintedBlue"}
          size="large"
          fill
          disabled={model.busy || wait}
          data-testid="onboarding-restore"
          onClick={() => start("restore")}
        >
          {t("onboarding.welcome.restore")}
        </DashButton>
        {!compact && fileRestore}
        {/* A Trezor connects over USB: a computer's way in only. */}
        {model.device && !model.phone && (
          <DashButton variant="tintedBlue" size="large" fill disabled={model.busy || wait} data-testid="onboarding-trezor" onClick={() => model.startHardware()}>
            {t("onboarding.hardware.start")}
          </DashButton>
        )}
        {onCancel && (
          <DashButton variant="tintedGray" size="large" fill data-testid="onboarding-cancel" onClick={onCancel}>
            {t("common.cancel")}
          </DashButton>
        )}
      </div>
      {!restoreOnly && (
        <AdvancedDisclosure testId="onboarding-advanced" summary={t("onboarding.advanced")}>
          {compact && picked}
          <label className="check-row">
            <input
              type="checkbox"
              data-testid="onboarding-24-words"
              checked={model.wordCount === 24}
              onChange={(e) => model.setWordCount(e.target.checked ? 24 : 12)}
            />
            {t("onboarding.welcome.words24")}
          </label>
          {compact && fileRestore}
        </AdvancedDisclosure>
      )}
    </>
  );
}

/** What the file is, in the catalog's words (the Settings sheet's plan, U-04 D21). */
function fileKindText(t: ReturnType<typeof useT>, info: WalletFileInfo): string {
  switch (info.kind) {
    case "dwBackup":
      return t("onboarding.file.kind.dwBackup", { count: info.walletCount });
    case "dumpWallet":
      return t("onboarding.file.kind.dumpWallet");
    case "walletDatSqlite":
      return t(info.encrypted ? "onboarding.file.kind.walletDatEncrypted" : "onboarding.file.kind.walletDat");
    case "walletDatBdb":
      return t(info.encrypted === true ? "onboarding.file.kind.walletDatEncrypted" : "onboarding.file.kind.walletDat");
    case "psbt":
      return t("onboarding.file.kind.psbt");
    case "unknown":
      return t("onboarding.file.kind.unknown");
  }
}

/** Why the file stops here, in the catalog's words (the plan's own sentence is Settings' English). */
function refusalText(t: ReturnType<typeof useT>, info: WalletFileInfo, network: string): string {
  if (info.kind === "psbt") return t("onboarding.file.psbtRefusal");
  if (info.kind === "unknown") return t("onboarding.file.unknownRefusal");
  if (info.kind === "dwBackup" && info.network === null) return t("onboarding.file.unknownNetwork");
  const theirs = info.kind === "dwBackup" || info.kind === "dumpWallet" ? info.network?.dirName : undefined;
  if (theirs && theirs !== network) return t("onboarding.file.otherNetwork", { network: theirs });
  return t("onboarding.file.emptyBackup");
}

/** Restore from a file: a path (typed or chosen), then the file's passphrase or a name when it
 * needs one. The passphrase lives in this step's state only until Restore takes it. */
function RestoreFile({ model, network }: { model: OnboardingModel; network: string }) {
  const t = useT();
  const backend = useBackend();
  const id = useId();
  const file = model.file!;
  const [path, setPath] = useState(file.path);
  const [chooseError, setChooseError] = useState<string | null>(null);
  const reading = file.step === "inspecting";
  const plan = file.plan;
  const choose = async () => {
    setChooseError(null);
    const generation = file.generation;
    try {
      const chosen = await chooseFilePath(backend, "walletFile", false, null);
      // The user left this selection while the dialog was open.
      if (chosen === null || generation !== file.generation || model.step !== "restoreFile") return;
      setPath(chosen);
      await file.inspect(chosen);
    } catch (e) {
      setChooseError(fileErrorText(e));
    }
  };
  if (file.step === "path" || reading || !plan || !file.info)
    return (
      <>
        <Title>{t("onboarding.file.title")}</Title>
        <p className="onboarding-text">{t("onboarding.file.text")}</p>
        <form
          className="onboarding-form form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void file.inspect(path);
          }}
        >
          <DashButton type="button" variant="tintedBlue" size="large" fill data-autofocus data-testid="restore-file-choose" disabled={reading} onClick={() => void choose()}>
            {t("onboarding.file.choose")}
          </DashButton>
          <div className="form-field">
            <label htmlFor={`${id}-path`}>{t("onboarding.file.path")}</label>
            <input
              id={`${id}-path`}
              className="mono"
              data-testid="restore-file-path"
              autoComplete="off"
              spellCheck={false}
              value={path}
              disabled={reading}
              aria-describedby={`${id}-path-help`}
              onChange={(e) => setPath(e.target.value)}
            />
            <p id={`${id}-path-help`} className="form-hint">
              {t("onboarding.file.pathHelp")}
            </p>
          </div>
          {(file.error || chooseError) && (
            <p className="form-problem" role="alert" data-testid="restore-file-error">
              {chooseError ?? file.error}
            </p>
          )}
          <DashButton type="submit" variant="filledBlue" size="large" fill data-testid="restore-file-inspect" disabled={reading || path.trim() === ""}>
            {reading ? t("onboarding.file.inspecting") : t("onboarding.file.inspect")}
          </DashButton>
        </form>
      </>
    );
  return <FileDetails key={`${file.generation} ${file.path}`} model={model} network={network} />;
}

/** The inspected file: what it is, then its passphrase or a name. Keyed by the selection, so a
 * passphrase typed for one file is never sent for another. */
function FileDetails({ model, network }: { model: OnboardingModel; network: string }) {
  const t = useT();
  const id = useId();
  const file = model.file!;
  const plan = file.plan!;
  const info = file.info!;
  const [passphrase, setPassphrase] = useState("");
  const [name, setName] = useState("");
  const backup = plan.kind === "dwBackup";
  return (
    <>
      <Title>{t("onboarding.file.title")}</Title>
      <p className="onboarding-text" data-testid="restore-file-kind">
        {fileKindText(t, info)}
      </p>
      <p className="form-hint mono" data-testid="restore-file-chosen">
        {file.path}
      </p>
      <form
        className="onboarding-form form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          const p = plan.passphrase ? passphrase : null;
          setPassphrase("");
          void model.restoreFromFile(p, name);
        }}
      >
        {plan.refusal ? (
          <p className="form-problem" role="alert" data-testid="restore-file-refusal">
            {refusalText(t, info, network)}
          </p>
        ) : (
          <>
            {plan.passphrase && (
              <div className="form-field">
                <label htmlFor={`${id}-pass`}>{t(backup ? "onboarding.file.backupPassphrase" : "onboarding.file.walletDatPassphrase")}</label>
                <input
                  id={`${id}-pass`}
                  type="password"
                  data-testid="restore-file-passphrase"
                  data-autofocus
                  autoComplete="off"
                  value={passphrase}
                  aria-describedby={backup ? `${id}-pass-help` : undefined}
                  onChange={(e) => {
                    setPassphrase(e.target.value);
                    file.edited();
                  }}
                />
                {backup && (
                  <p id={`${id}-pass-help`} className="form-hint">
                    {t("onboarding.file.backupPassphraseHelp")}
                  </p>
                )}
              </div>
            )}
            {plan.named && (
              <div className="form-field">
                <label htmlFor={`${id}-name`}>{t("onboarding.file.name")}</label>
                <input
                  id={`${id}-name`}
                  data-testid="restore-file-name"
                  autoComplete="off"
                  maxLength={64}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    file.edited();
                  }}
                />
              </div>
            )}
          </>
        )}
        {file.error && (
          <p className="form-problem" role="alert" data-testid="restore-file-error">
            {file.error}
          </p>
        )}
        {plan.refusal ? (
          <DashButton type="button" variant="filledBlue" size="large" fill data-autofocus data-testid="restore-file-other" onClick={() => file.back()}>
            {t("onboarding.file.otherFile")}
          </DashButton>
        ) : (
          <DashButton type="submit" variant="filledBlue" size="large" fill data-testid="restore-file-restore" disabled={model.busy}>
            {t("onboarding.file.restore")}
          </DashButton>
        )}
      </form>
    </>
  );
}

/** Focuses a step's first field, else its title, so screen readers hear the step; on a phone a
 * text field waits for a tap, and a control still disabled cannot take focus. */
function focusStepIn(body: HTMLElement | null, compact: boolean) {
  const first = body?.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)");
  const typed = first?.matches("input:not([type=checkbox], [type=radio]), textarea, [contenteditable]") ?? false;
  (first && !(compact && typed) ? first : body?.querySelector<HTMLElement>("h1"))?.focus();
}

function ChoosePassphrase({ model }: { model: OnboardingModel }) {
  const t = useT();
  const compact = useCompact();
  // A phone's default is an app PIN, with its biometric offered next (briefs/pin-unlock.md); a
  // passphrase is under Advanced. A computer chooses a passphrase, as before.
  const unlock = useDeviceUnlock();
  const phone = unlock !== null && unlock.reason !== "notSupported";
  // Until this build makes PIN wallets (the native lane's commands), the phone's lock stands in.
  const pinSupported = useBackend().pinSupported === true;
  const methodName = useUnlockMethodName();
  const [passphrase, setPassphrase] = useState(false);
  useLayoutEffect(() => model.setPassphraseRoute(passphrase), [model, passphrase]);
  // Never on a phone, even before the engine answers: it has no OS keyring to hold the key.
  const keyringOffered = !device.info.mobile && !phone;
  // A phone shows its choices once it knows them, never one and then the other.
  const waiting = useDeviceUnlockPending() && device.info.mobile;
  const choice = waiting ? "waiting" : phone && !passphrase ? (pinSupported ? "pin" : unlock.available ? "device" : "passphrase") : "passphrase";
  useEffect(() => {
    if (choice !== "waiting") focusStepIn(document.querySelector<HTMLElement>(".onboarding-body"), compact);
  }, [choice, compact]);
  if (choice === "waiting") return null;
  if (choice === "pin") return <SetPin model={model} offerBiometric={unlock?.biometrics === true || device.info.capabilities.biometrics} onPassphrase={() => setPassphrase(true)} />;
  if (choice === "device")
    return (
      <>
        <span className="onboarding-protect-art" aria-hidden="true">
          <MethodGlyph method={unlockMethod(unlock)} />
        </span>
        <Title>{t("onboarding.device.title")}</Title>
        {model.passphraseError && (
          <p className="form-problem" role="alert" data-testid="onboarding-device-error">
            {model.passphraseError}
          </p>
        )}
        <div className="onboarding-actions">
          <DashButton variant="filledBlue" size="large" fill disabled={model.busy} data-autofocus data-testid="onboarding-device-lock" onClick={() => void model.chooseDeviceLock()}>
            {t("onboarding.device.useWith", { method: methodName })}
          </DashButton>
          <DashButton variant="tintedBlue" size="large" fill disabled={model.busy} data-testid="onboarding-use-passphrase" onClick={() => setPassphrase(true)}>
            {t("onboarding.device.usePassphrase")}
          </DashButton>
        </div>
      </>
    );
  return (
    <>
      <Title>{t("onboarding.passphrase.title")}</Title>
      {phone && !pinSupported && !unlock.available ? (
        <p className="onboarding-warning" role="note" data-testid="onboarding-device-no-lock">
          {unlock.reason === "noSecureLockScreen" ? t("onboarding.device.noLock") : t("onboarding.device.unsupported")}
        </p>
      ) : (
        <p className="onboarding-text">{t(model.flow === "hardware" ? "onboarding.hardware.local" : "onboarding.passphrase.text")}</p>
      )}
      <NewPassphraseForm
        testId="onboarding-passphrase"
        error={model.passphraseError}
        submitLabel={t("onboarding.continue")}
        onEdit={() => model.passphraseEdited()}
        onSubmit={(text, confirmation) => model.submitPassphrase(text, confirmation)}
      >
        {phone && (pinSupported || unlock.available) && (
          <DashButton variant="tintedBlue" data-testid="onboarding-use-pin" onClick={() => setPassphrase(false)}>
            {pinSupported ? t("onboarding.pin.usePin") : t("onboarding.device.useWith", { method: methodName })}
          </DashButton>
        )}
        {model.flow === "hardware" && <p className="onboarding-note">{t("onboarding.hardware.recovery")}</p>}
      </NewPassphraseForm>
      {keyringOffered && (
      <AdvancedDisclosure testId="onboarding-passphrase-advanced" summary={t("onboarding.advanced")}>
        {(close) => (
          <>
            <p className="onboarding-note">{t(model.flow === "hardware" ? "onboarding.hardware.noPassphrase" : "onboarding.passphrase.noPassphrase")}</p>
            <DashButton
              variant="tintedGray"
              disabled={model.busy}
              data-testid="onboarding-skip-passphrase"
              onClick={() => {
                // A refusal shows on the step: the sheet goes first.
                close();
                void model.skipEncryption();
              }}
            >
              {t("onboarding.passphrase.skip")}
            </DashButton>
          </>
        )}
      </AdvancedDisclosure>
      )}
    </>
  );
}

/** Set a PIN, then Confirm PIN: the first entry waits in a ref, never in state, and is dropped once
 * the two match or the step goes away. A mismatch shakes and asks the confirmation again. */
function SetPin({ model, offerBiometric, onPassphrase }: { model: OnboardingModel; offerBiometric: boolean; onPassphrase: () => void }) {
  const t = useT();
  const { entry, confirming, mismatch } = useNewPin({ disabled: model.busy, onPin: (pin) => model.choosePin(pin, offerBiometric) });
  // The title changes in place: focus stays on the step, and a screen reader hears the new title.
  return (
    <div className="pin-step" data-testid="onboarding-pin">
      <Title key={confirming ? "confirm" : "set"}>{confirming ? t("lock.pin.confirm") : t("lock.pin.set")}</Title>
      <PinDots entry={entry} testId="onboarding-pin" />
      <p className="pin-status" role="alert" data-testid="onboarding-pin-status">
        {mismatch ? t("lock.pin.mismatch") : model.passphraseError}
      </p>
      <PinKeys entry={entry} disabled={model.busy} testId="onboarding-pin" />
      <PinAdvanced disabled={model.busy} onPassphrase={onPassphrase} />
    </div>
  );
}

/** Set PIN's foot: a quiet Advanced, its one choice (a passphrase) in a sheet, so nothing on the
 * step moves when it opens. */
function PinAdvanced({ disabled, onPassphrase }: { disabled: boolean; onPassphrase: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="pin-step-foot" disabled={disabled} data-testid="onboarding-pin-advanced" onClick={() => setOpen(true)}>
        {t("onboarding.advanced")}
      </button>
      {open && (
        <Sheet title={t("onboarding.advanced")} width="small" testId="onboarding-pin-advanced-sheet" onClose={() => setOpen(false)}>
          <DashButton
            variant="tintedBlue"
            size="large"
            fill
            data-testid="onboarding-use-passphrase"
            onClick={() => {
              setOpen(false);
              onPassphrase();
            }}
          >
            {t("onboarding.device.usePassphrase")}
          </DashButton>
        </Sheet>
      )}
    </>
  );
}

/** "Use Face ID?" once the PIN is set: the phone's prompt shows when the wallet is made with it. */
function BiometricOffer({ model }: { model: OnboardingModel }) {
  const t = useT();
  const method = biometricMethod();
  const name = t(`lock.method.${method}`);
  return (
    <>
      <span className="onboarding-protect-art" aria-hidden="true">
        <MethodGlyph method={method} />
      </span>
      <Title>{t("lock.pin.useBiometric", { method: name })}</Title>
      <div className="onboarding-actions">
        <DashButton variant="filledBlue" size="large" fill disabled={model.busy} data-autofocus data-testid="onboarding-biometric-yes" onClick={() => void model.answerBiometric(true)}>
          {t("lock.pin.useBiometricYes")}
        </DashButton>
        <DashButton variant="tintedBlue" size="large" fill disabled={model.busy} data-testid="onboarding-biometric-no" onClick={() => void model.answerBiometric(false)}>
          {t("lock.pin.notNow")}
        </DashButton>
      </div>
    </>
  );
}

/** A phone's new wallet: its backup now, or later from Home (the wallet is made either way). */
function BackupOffer({ model }: { model: OnboardingModel }) {
  const t = useT();
  return (
    <>
      <span className="onboarding-protect-art" aria-hidden="true">
        <VectorIcon name="backup" size={40} />
      </span>
      <Title>{t("onboarding.backup.title")}</Title>
      <p className="onboarding-text" data-testid="onboarding-backup-why">
        {t("onboarding.backup.why")}
      </p>
      <div className="onboarding-actions">
        <DashButton variant="filledBlue" size="large" fill disabled={model.busy} data-autofocus data-testid="onboarding-backup-now" onClick={() => model.backUpNow()}>
          {t("onboarding.backup.now")}
        </DashButton>
        <DashButton variant="tintedGray" size="large" fill disabled={model.busy} data-testid="onboarding-backup-later" onClick={() => void model.backUpLater()}>
          {t("onboarding.backup.later")}
        </DashButton>
      </div>
    </>
  );
}

function ShowPhrase({ model }: { model: OnboardingModel }) {
  const t = useT();
  const [written, setWritten] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  return (
    <>
      <Title>{t("onboarding.showPhrase.title")}</Title>
      <p className="onboarding-text">{RecoveryText.writeDown}</p>
      <PhraseGrid words={model.phraseWords} testId="onboarding-phrase-words" />
      <PhraseCopy words={model.phraseWords} />
      {model.flow === "create" && <CreateBip39Passphrase model={model} onUnsaved={setUnsaved} />}
      <label className="check-row">
        <input type="checkbox" data-testid="onboarding-written-down" checked={written} onChange={(e) => setWritten(e.target.checked)} />
        {t("onboarding.showPhrase.writtenDown")}
      </label>
      <DashButton
        variant="filledBlue"
        size="large"
        fill
        disabled={!written || unsaved}
        data-testid="onboarding-phrase-continue"
        onClick={() => model.confirmWrittenDown()}
      >
        {t("onboarding.continue")}
      </DashButton>
      {unsaved && (
        <p className="onboarding-note" data-testid="create-bip39-unsaved">
          {t("onboarding.createPassphrase.unsaved")}
        </p>
      )}
    </>
  );
}

export function CreateBip39Passphrase({ model, onUnsaved }: { model: OnboardingModel; onUnsaved: (unsaved: boolean) => void }) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const added = model.bip39Passphrase !== "";
  const edit = (next: { text?: string; confirmation?: string }) => {
    const nextText = next.text ?? text;
    const nextConfirmation = next.confirmation ?? confirmation;
    setText(nextText);
    setConfirmation(nextConfirmation);
    setError(null);
    onUnsaved(nextText !== "" || nextConfirmation !== "");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = bip39PassphraseProblem(text, confirmation, acknowledged);
    if (problem) return setError(problem);
    model.setBip39Passphrase(text);
    edit({ text: "", confirmation: "" });
  };
  const warning = (
    <p className="onboarding-warning" role="note" data-testid="create-bip39-warning">
      {t("onboarding.createPassphrase.warning")}
    </p>
  );
  if (added)
    return (
      <div className="onboarding-advanced" data-testid="create-bip39-passphrase">
        {warning}
        <p className="form-ok" role="status" data-testid="create-bip39-added">
          {t("onboarding.createPassphrase.added")}
        </p>
        <DashButton
          variant="tintedGray"
          data-testid="create-bip39-remove"
          onClick={() => {
            setAcknowledged(false);
            model.setBip39Passphrase("");
          }}
        >
          {t("onboarding.createPassphrase.remove")}
        </DashButton>
      </div>
    );
  return (
    <AdvancedDisclosure testId="create-bip39-passphrase" summary={t("onboarding.createPassphrase.title")}>
      <p className="onboarding-note">{t("onboarding.createPassphrase.text")}</p>
      {warning}
      <form className="secret-form" onSubmit={submit}>
        <div className="form-field">
          <label htmlFor={`${id}-new`}>{t("components.phrase.bip39")}</label>
          <input id={`${id}-new`} type="password" autoComplete="off" data-testid="create-bip39-new" value={text} onChange={(e) => edit({ text: e.target.value })} />
        </div>
        <div className="form-field">
          <label htmlFor={`${id}-repeat`}>{t("components.passphrase.repeat")}</label>
          <input id={`${id}-repeat`} type="password" autoComplete="off" data-testid="create-bip39-repeat" value={confirmation} onChange={(e) => edit({ confirmation: e.target.value })} />
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            data-testid="create-bip39-acknowledge"
            checked={acknowledged}
            onChange={(e) => {
              setAcknowledged(e.target.checked);
              setError(null);
            }}
          />
          {t("onboarding.createPassphrase.acknowledgement")}
        </label>
        {error && (
          <p className="form-problem" role="alert" data-testid="create-bip39-error">
            {error}
          </p>
        )}
        <DashButton type="submit" variant="tintedBlue" fill data-testid="create-bip39-submit" disabled={!text}>
          {t("onboarding.createPassphrase.submit")}
        </DashButton>
      </form>
    </AdvancedDisclosure>
  );
}

function VerifyPhrase({ model }: { model: OnboardingModel }) {
  const t = useT();
  return (
    <>
      <Title>{t("onboarding.verify.title")}</Title>
      <p className="onboarding-text">{t("onboarding.verify.text")}</p>
      <VerifyWords check={model} />
    </>
  );
}

/** The restore's options under Advanced on the phrase's screen: open from the start when they are
 * not the defaults. A phone keeps them in a sheet, so nothing on the screen moves. */
function RestoreAdvanced({ model }: { model: OnboardingModel }) {
  const t = useT();
  const compact = useCompact();
  const [open, setOpen] = useState(model.customRestoreOptions);
  const summary = t(!open && model.customRestoreOptions ? "onboarding.options.custom" : "onboarding.advanced");
  if (compact)
    return (
      <AdvancedDisclosure testId="restore-advanced" summary={summary}>
        <RestoreOptionsFields model={model} />
      </AdvancedDisclosure>
    );
  return (
    <>
      <details className="onboarding-advanced" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary data-testid="restore-advanced">{summary}</summary>
        {open && (
          <div className="onboarding-body" data-testid="restore-options">
            <RestoreOptionsFields model={model} />
          </div>
        )}
      </details>
      {!open && model.birthDateError && <p className="form-problem" role="alert">{model.birthDateError}</p>}
    </>
  );
}

/** Today on this device's calendar, as a date field's value. */
function localToday(): string {
  const now = new Date();
  return dayText({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() });
}

/** The restore's options: the BIP39 passphrase, Dash Core compatibility and where the scan starts. */
function RestoreOptionsFields({ model }: { model: OnboardingModel }) {
  const t = useT();
  const id = useId();
  const scan = model.scanStart;
  const { birthHeight, coreCompat } = model.options;
  const [dateTouched, setDateTouched] = useState(false);
  const compact = useCompact();
  const datePending = scan === "date" && model.scanDate === "" && !dateTouched;
  return (
    <>
      <Bip39Field
        testId="restore-bip39"
        revealable
        hint={t("onboarding.options.bip39Hint")}
        value={model.bip39Passphrase}
        onChange={(text) => model.setBip39Passphrase(text)}
      />
      <label className="check-row">
        <input
          type="checkbox"
          data-testid="restore-core-compat"
          checked={coreCompat}
          disabled={model.entry.coreOnly}
          onChange={(e) => model.setCoreCompatible(e.target.checked)}
        />
        {t("onboarding.options.coreCompat")}
      </label>
      <div className="scan-start" role="group" aria-labelledby={`${id}-scan-title`}>
        <span id={`${id}-scan-title`} className="scan-start-title">
          {t("onboarding.options.scanFrom")}
        </span>
        <label className="check-row">
          <input type="radio" name={`${id}-scan`} data-testid="restore-scan-genesis" checked={scan === "genesis"} onChange={() => model.setScanStart("genesis")} />
          {t("onboarding.options.genesis")}
        </label>
        <label className="check-row">
          <input type="radio" name={`${id}-scan`} data-testid="restore-scan-date" checked={scan === "date"} onChange={() => model.setScanStart("date")} />
          {t("onboarding.options.date")}
        </label>
        {scan === "date" && (
          // A computer's field counts as touched once left; a phone's opens a sheet, so only a pick does.
          <span className="scan-date" onBlur={compact ? undefined : () => setDateTouched(true)}>
            <DateField
              label={t("onboarding.options.dateLabel")}
              placeholder={t("onboarding.options.dateLabel")}
              testId="restore-date"
              value={model.scanDate}
              max={localToday()}
              onChange={(day) => {
                setDateTouched(true);
                model.setScanDate(day);
              }}
            />
          </span>
        )}
        <label className="check-row">
          <input type="radio" name={`${id}-scan`} data-testid="restore-scan-height" checked={scan === "height"} onChange={() => model.setScanStart("height")} />
          {t("onboarding.options.height")}
        </label>
        {scan === "height" && (
          <input
            type="number"
            min={0}
            step={1}
            className="scan-input"
            aria-label={t("onboarding.options.heightLabel")}
            data-testid="restore-height"
            value={model.scanHeight}
            onChange={(e) => model.setScanHeight(e.target.value)}
          />
        )}
        {datePending ? (
          // A phone's field says it in its own placeholder.
          !compact && (
            <p className="form-hint" data-testid="restore-date-hint">
              {t("onboarding.options.datePick")}
            </p>
          )
        ) : model.birthDateError ? (
          <p className="form-problem" role="alert">
            {model.birthDateError}
          </p>
        ) : (
          <>
            <p className="form-hint" data-testid="restore-scan-start">
              {birthHeight ? t("onboarding.options.startsAt", { height: birthHeight }) : t("onboarding.options.startsAtFirst")}
            </p>
            {!birthHeight && (
              <p className="form-hint" data-testid="restore-first-block-slow">
                {t("onboarding.options.firstBlockSlow")}
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
