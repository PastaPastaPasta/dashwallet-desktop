// Fundraising (Dashfund): the Shielded balance's address at diversifier index 1, with its QR, and the
// balance's incoming viewing key. A fundraiser site publishes both, so any browser can total what the
// address receives. The key shows every payment the wallet's Shielded balance receives, so it stays
// hidden until the user has read what publishing it does, and then comes behind a single-use
// `revealSecret` grant, as the recovery phrase does. It hides on blur, on lock and on close.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isAppError } from "../api/backend";
import type { NetworkInfo, ShieldedViewingKey } from "../api/generated/types";
import { platformHoldText } from "../api/platformHold";
import { keys, SHIELDED_SCAN_POLL_MS, useBackend, useLockStatus } from "../api/queries";
import { type Protection, retryProtection, ui, useSecretScreen, useUi } from "../app/ui";
import { DashButton } from "../components/basics";
import { CopyValue } from "../components/detail";
import { PassphrasePrompt } from "../components/passphrase";
import { CaptureUnavailableNotice, ProtectionPending } from "../components/phrase";
import { Sheet } from "../components/sheet";
import { useT } from "../i18n";
import { GrantRevealModel } from "../onboarding/grantReveal";
import { failureText, useModel } from "../onboarding/model";
import { shieldedErrorText } from "../shielded/flow";
import { useLockTimer } from "./LockScreen";
import { Qr } from "./Receive";
import { useFormats } from "./ShieldedSheet";

const P = "receive.fundraising";

/** A reveal's failure: the engine's grant and seed refusals read as the vault's. */
export function viewingKeyErrorText(e: unknown): string {
  if (isAppError(e) && e.code === "platform.grant_invalid") return failureText({ ...e, code: "vault.grant_invalid" });
  if (isAppError(e) && e.code === "platform.signer_unavailable") return failureText({ ...e, code: "vault.locked" });
  return failureText(e);
}

export function FundraisingSheet({ walletId, network, onClose }: { walletId: string; network: NetworkInfo; onClose: () => void }) {
  const t = useT();
  const b = useBackend();
  const fmt = useFormats(network);
  // Until a scan has completed since launch the count is unknown: read again as the status bar does.
  const read = useQuery({
    queryKey: keys.shieldedFundraising(walletId),
    queryFn: () => b.shieldedFundraising(walletId),
    retry: false,
    refetchInterval: (q) => (q.state.data?.receivedNotes === null ? SHIELDED_SCAN_POLL_MS : false),
  });
  const viewingKey = useViewingKey(walletId);
  const id = useId();
  return (
    <Sheet title={t(`${P}.title`)} width="medium" testId="fundraising" focusKey={viewingKey.focusKey} onClose={onClose}>
      <p className="sheet-text">{t(`${P}.intro`)}</p>
      {/* A failed re-read while checking keeps what the sheet shows, the reveal in progress included. */}
      {!read.data ? (
        read.isError ? (
          <p className="form-problem" role="alert" data-testid="fundraising-error">
            {platformHoldText(read.error, false) ?? shieldedErrorText(read.error, fmt.credits, fmt.duffs)}
          </p>
        ) : (
          <p className="sheet-text" role="status">
            {t(`${P}.loading`)}
          </p>
        )
      ) : (
        <>
          <section className="fundraising-part" aria-labelledby={`${id}-address`}>
            <h3 id={`${id}-address`} className="card-title">
              {t(`${P}.address`)}
            </h3>
            <Qr text={read.data.address} label={t(`${P}.qr`, { address: read.data.address })} testId="fundraising-qr" />
            <p className="withdraw-to" data-testid="fundraising-address">
              <CopyValue value={read.data.address} action={t(`${P}.copyAddress`)} mono />
            </p>
            <p className="field-hint">{t(`${P}.addressNote`)}</p>
          </section>
          <ViewingKey state={viewingKey} received={read.data.receivedNotes} labelId={`${id}-key`} onClose={onClose} />
        </>
      )}
    </Sheet>
  );
}

function useViewingKey(walletId: string) {
  const backend = useBackend();
  const [model] = useState(() => new GrantRevealModel<ShieldedViewingKey>(backend, walletId, (grant) => backend.revealShieldedViewingKey(walletId, grant), viewingKeyErrorText));
  const [asking, setAsking] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [returned, setReturned] = useState(false);
  useModel(model);
  useLockTimer(model.lock);
  useEffect(() => {
    void model.load();
    return () => model.dispose();
  }, [model]);
  const reset = useCallback(() => {
    model.hide();
    setAsking(false);
    setUnderstood(false);
    setReturned(true);
  }, [model]);
  // A vault lock resets the section in every state. A window blur hides a shown key and drops a reveal in flight, the passphrase check included, and leaves the confirmation form as it is.
  const lock = useLockStatus();
  const locked = lock.data?.state === "locked" || lock.data?.state === "unlockedMixingOnly";
  useEffect(() => {
    if (locked) reset();
  }, [locked, reset]);
  useEffect(() => {
    const onBlur = () => {
      if (model.step === "shown") reset();
      else model.hide();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [model, reset]);
  const protection = useUi((s) => (s.secrets > 0 ? s.protection : "pending"));
  const shown = model.step === "shown" && model.secret !== null;
  const focusKey = shown ? `shown ${protection}` : asking ? "asking" : "hidden";
  return { model, asking, setAsking, understood, setUnderstood, returned, reset, focusKey };
}

/** `received`: the notes the key would show today, change included; `null` while the wallet is still checking. */
function ViewingKey({ state, received, labelId, onClose }: { state: ReturnType<typeof useViewingKey>; received: number | null; labelId: string; onClose: () => void }) {
  const t = useT();
  const { model, asking, setAsking, returned } = state;
  return (
    <section className="fundraising-part" aria-labelledby={labelId} data-testid="fundraising-key">
      <h3 id={labelId} className="card-title">
        {t(`${P}.key`)}
      </h3>
      {asking || (model.step === "shown" && model.secret) ? (
        <KeySteps state={state} received={received} onClose={onClose} />
      ) : (
        <>
          <p className="sheet-text" data-testid="fundraising-key-hidden">
            {t(`${P}.hidden`)}
          </p>
          {model.error && (
            <p className="form-problem" role="alert" data-testid="fundraising-key-error">
              {model.error}
            </p>
          )}
          <DashButton variant="tintedBlue" size="small" data-autofocus={returned || undefined} data-testid="fundraising-show-key" disabled={model.step === "loading" || model.step === "failed"} onClick={() => setAsking(true)}>
            {t(`${P}.show`)}
          </DashButton>
        </>
      )}
    </section>
  );
}

/** The confirmation and the shown key. The window's capture protection is asked for when the
 * confirmation opens, so whether it is available is known before the key is. */
function KeySteps({ state, received, onClose }: { state: ReturnType<typeof useViewingKey>; received: number | null; onClose: () => void }) {
  const protection = useSecretScreen();
  const { model, reset } = state;
  if (model.step === "shown" && model.secret) return <ShownKey value={model.secret.key} protection={protection} onHide={reset} />;
  return <Confirm state={state} received={received} protection={protection} onClose={onClose} />;
}

function Confirm({ state, received, protection, onClose }: { state: ReturnType<typeof useViewingKey>; received: number | null; protection: Protection; onClose: () => void }) {
  const t = useT();
  const { model, understood, setUnderstood, reset } = state;
  const statementId = useId();
  const noticeId = useId();
  const understand = useRef<HTMLInputElement>(null);
  const working = model.lock.working || model.step === "working";
  const blocked = !understood || !(protection === "on" || protection === "unavailable");
  return (
    <div className="fundraising-confirm" data-testid="fundraising-confirm">
      <p className="sheet-text">
        <strong>{t(`${P}.statementTitle`)}</strong>
      </p>
      <ul id={statementId} className="fundraising-statement" data-testid="fundraising-statement">
        <li>{t(`${P}.statement.sees`)}</li>
        <li>{t(`${P}.statement.tokens`)}</li>
        <li>{t(`${P}.statement.addresses`)}</li>
        <li>{t(`${P}.statement.final`)}</li>
        <li>{t(`${P}.statement.limits`)}</li>
        <li>{t(`${P}.statement.change`)}</li>
        <li>{t(`${P}.statement.public`)}</li>
      </ul>
      <div className="fundraising-stack">
        <div aria-live="polite">
          {received === null ? (
            <p id={noticeId} className="sheet-warning" role="note" data-testid="fundraising-checking">
              {t(`${P}.checking`)}
            </p>
          ) : received > 0 ? (
            <p id={noticeId} className="sheet-warning" role="note" data-testid="fundraising-history">
              {t(`${P}.received`, { count: received })}
            </p>
          ) : (
            <p className="field-hint" data-testid="fundraising-separate">
              {t(`${P}.separate`)}
            </p>
          )}
        </div>
        <p className="sheet-warning fundraising-sizer" aria-hidden="true">
          {t(`${P}.checking`)}
        </p>
        <p className="sheet-warning fundraising-sizer" aria-hidden="true">
          {t(`${P}.received`, { count: 999 })}
        </p>
        <p className="sheet-warning fundraising-sizer" aria-hidden="true">
          {t(`${P}.received`, { count: 1 })}
        </p>
        <p className="field-hint fundraising-sizer" aria-hidden="true">
          {t(`${P}.separate`)}
        </p>
      </div>
      <div>
        <DashButton
          variant="tintedBlue"
          size="small"
          data-testid="fundraising-create-wallet"
          onClick={() => {
            onClose();
            ui.set({ onboarding: true });
          }}
        >
          {t(`${P}.createWallet`)}
        </DashButton>
      </div>
      <label className="check-row">
        <input
          ref={understand}
          type="checkbox"
          data-autofocus
          aria-describedby={received === null || received > 0 ? `${statementId} ${noticeId}` : statementId}
          data-testid="fundraising-understand" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
        {t(`${P}.understand`)}
      </label>
      <ProtectionSlot
        protection={protection}
        onRetry={() => {
          understand.current?.focus();
          retryProtection();
        }}
      />
      {model.encrypted ? (
        <>
          <p className="field-hint">{t(`${P}.needsPassphrase`)}</p>
          <PassphrasePrompt testId="fundraising-passphrase" error={model.lock.message ?? model.error} busy={working} disabled={blocked || model.lock.blocked} submitLabel={t(`${P}.showKey`)} onSubmit={(p) => model.reveal(p)} />
        </>
      ) : (
        <>
          {model.error && (
            <p className="form-problem" role="alert" data-testid="fundraising-key-error">
              {model.error}
            </p>
          )}
          <div>
            <DashButton variant="filledBlue" size="small" data-testid="fundraising-reveal" disabled={blocked || working} onClick={() => void model.reveal("")}>
              {working ? t(`${P}.showing`) : t(`${P}.showKey`)}
            </DashButton>
          </div>
        </>
      )}
      <div>
        <DashButton variant="tintedGray" size="small" data-testid="fundraising-cancel" onClick={reset}>
          {t("common.cancel")}
        </DashButton>
      </div>
    </div>
  );
}

/** Whether the window is kept out of screen captures, said before the key can be shown, in a space
 * sized for every answer so the form below does not move when the answer arrives. */
function ProtectionSlot({ protection, onRetry }: { protection: Protection; onRetry: () => void }) {
  const t = useT();
  return (
    <div className="fundraising-stack" data-testid="fundraising-protection">
      <div aria-live="polite">
        {protection === "unavailable" ? (
          <CaptureUnavailableNotice />
        ) : protection === "failed" ? (
          <div className="fundraising-confirm">
            <p className="form-problem" role="note" data-testid="fundraising-protection-failed">
              {t(`${P}.protection.failed`)}
            </p>
            <div>
              <DashButton variant="tintedBlue" size="small" data-testid="fundraising-protection-retry" onClick={onRetry}>
                {t("components.phrase.tryAgain")}
              </DashButton>
            </div>
          </div>
        ) : (
          <p className="field-hint" data-testid={protection === "on" ? "fundraising-protection-on" : "fundraising-protection-checking"}>
            {t(protection === "on" ? `${P}.protection.on` : `${P}.protection.checking`)}
          </p>
        )}
      </div>
      <p className="form-problem fundraising-sizer" aria-hidden="true">
        {t("components.phrase.unavailable")}
      </p>
      <div className="fundraising-confirm fundraising-sizer" aria-hidden="true">
        <p className="form-problem">{t(`${P}.protection.failed`)}</p>
        <div>
          <DashButton variant="tintedBlue" size="small" tabIndex={-1} disabled>
            {t("components.phrase.tryAgain")}
          </DashButton>
        </div>
      </div>
      <p className="field-hint fundraising-sizer" aria-hidden="true">
        {t(`${P}.protection.on`)}
      </p>
      <p className="field-hint fundraising-sizer" aria-hidden="true">
        {t(`${P}.protection.checking`)}
      </p>
    </div>
  );
}

/** The key, once the window is kept out of screen captures. */
function ShownKey({ value, protection, onHide }: { value: string; protection: Protection; onHide: () => void }) {
  const t = useT();
  if (protection !== "on" && protection !== "unavailable") return <ProtectionPending protection={protection} onCancel={onHide} failedText={t(`${P}.protection.failed`)} />;
  return (
    <div className="fundraising-confirm" data-testid="fundraising-key-shown">
      {protection === "unavailable" && <CaptureUnavailableNotice />}
      <p className="withdraw-to" data-testid="fundraising-key-value">
        <CopyValue value={value} action={t(`${P}.copyKey`)} mono />
      </p>
      <p className="field-hint">{t(`${P}.screenWarning`)}</p>
      <div>
        <DashButton variant="tintedGray" size="small" data-autofocus data-testid="fundraising-hide-key" onClick={onHide}>
          {t(`${P}.hide`)}
        </DashButton>
      </div>
    </div>
  );
}
