// Show Recovery Phrase (IOS-003, IOS-108, U-02 D13): Wallet ▸ Show Recovery Phrase…. The phrase
// is in the view model only while the sheet shows it; closing the sheet drops it.

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { keys, useBackend } from "../api/queries";
import { useSecretScreen } from "../app/ui";
import { DashButton } from "../components/basics";
import { PassphrasePrompt } from "../components/passphrase";
import { PhraseCopy, PhraseGrid, ProtectionPending, VerifyWords, WalletChoiceList } from "../components/phrase";
import { showToast } from "../components/toast";
import { device } from "../app/device";
import { Sheet } from "../components/sheet";
import { WalletName } from "../components/walletName";
import { useModel } from "../onboarding/model";
import { useT } from "../i18n";
import { RecoveryPhraseModel, RecoveryText } from "../onboarding/recovery";
import { useLockTimer } from "./LockScreen";

/** `backup`: Home's or Security's "Back up your wallet": the phrase, then its check. */
export function RecoveryPhraseSheet({ walletId, backup = false, onClose }: { walletId: string | null; backup?: boolean; onClose: () => void }) {
  const t = useT();
  const backend = useBackend();
  const [model] = useState(() => new RecoveryPhraseModel(backend, { backup }));
  useModel(model);
  useLockTimer(model.lock);
  useEffect(() => {
    void model.load(walletId);
    return () => model.dispose();
  }, [model, walletId]);
  // The whole sheet: nothing shows until the window is kept out of screen captures (D15, D27).
  const protection = useSecretScreen();
  const name = model.wallets.find((w) => w.walletId === model.walletId)?.name;
  const verified = model.step === "verified";
  const client = useQueryClient();
  useEffect(() => {
    if (!verified) return;
    // dw-app recorded the backup: Home's row and Security's entry read it again.
    void client.invalidateQueries({ queryKey: keys.phraseBackups });
    device.haptic("success");
    showToast(t("onboarding.recovery.backedUp"));
    onClose();
  }, [verified, onClose, t, client]);
  return (
    <Sheet title={RecoveryText.title} width="medium" testId="recovery-phrase" focusKey={`${model.step} ${protection}`} onClose={onClose}>
      {protection !== "on" && protection !== "unavailable" ? (
        <ProtectionPending protection={protection} />
      ) : (
        <>
          {(model.step === "loading" || model.step === "working") && (
            <p className="sheet-text" role="status">
              {model.step === "loading" ? t("onboarding.loading") : t("onboarding.recovery.checking")}
            </p>
          )}
          {model.step === "unavailable" && <p className="sheet-text">{RecoveryText.noPhrase}</p>}
          {model.step === "failed" && (
            <p className="form-problem" role="alert" data-testid="recovery-error">
              {model.error}
            </p>
          )}
          {model.step === "wallet" && (
            <>
              <p className="sheet-text">{t("onboarding.recovery.whichWallet")}</p>
              <WalletChoiceList wallets={model.wallets} testId="recovery-wallet" onChoose={(id) => model.choose(id)} />
            </>
          )}
          {model.step === "confirm" && (
            <>
              {name && model.wallets.length > 1 && (
                <p className="sheet-text">
                  <WalletName name={name} />
                </p>
              )}
              <p className="sheet-warning" role="note">
                {RecoveryText.warning}
              </p>
              {model.encrypted ? (
                <PassphrasePrompt
                  testId="recovery-passphrase"
                  pinOnly
                  error={model.lock.message ?? model.error}
                  busy={model.lock.working}
                  disabled={model.lock.blocked}
                  submitLabel={t("onboarding.recovery.show")}
                  onSubmit={(p) => model.reveal(p)}
                />
              ) : (
                <>
                  {model.error && (
                    <p className="form-problem" role="alert" data-testid="recovery-error">
                      {model.error}
                    </p>
                  )}
                  <DashButton variant="filledBlue" size="large" fill data-autofocus data-testid="recovery-reveal" onClick={() => void model.reveal("")}>
                    {t("onboarding.recovery.show")}
                  </DashButton>
                </>
              )}
            </>
          )}
          {model.step === "shown" && (
            <>
              <p className="sheet-text">{RecoveryText.writeDown}</p>
              <PhraseGrid words={model.words} testId="recovery-words" />
              <PhraseCopy words={model.words} />
              {model.hasBip39 && (
                <p className="sheet-warning" data-testid="recovery-bip39">
                  {t("onboarding.recovery.bip39")}
                </p>
              )}
              {model.backup ? (
                <DashButton variant="filledBlue" size="large" fill data-autofocus data-testid="recovery-continue" onClick={() => model.confirmWrittenDown()}>
                  {t("onboarding.continue")}
                </DashButton>
              ) : (
                <DashButton variant="filledBlue" size="large" fill data-autofocus data-testid="recovery-done" onClick={onClose}>
                  {t("onboarding.done")}
                </DashButton>
              )}
            </>
          )}
          {model.step === "verifyPhrase" && (
            <>
              <p className="sheet-text">{t("onboarding.verify.text")}</p>
              <VerifyWords check={model} />
              <DashButton variant="tintedGray" size="large" fill data-testid="recovery-show-again" onClick={() => model.showAgain()}>
                {t("onboarding.back")}
              </DashButton>
            </>
          )}
        </>
      )}
    </Sheet>
  );
}
