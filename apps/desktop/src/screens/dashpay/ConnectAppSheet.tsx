// "Connect an app" entry sheet: paste a `dashpay://connect` link or scan its QR code when the OS
// did not hand the link to DashPay Desktop directly. Routes valid links through the same
// `openLinkText` path File ▸ Open URI uses, which opens AppConnectSheet.

import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from "react";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { ScanWithCamera } from "../../components/CameraScanSheet";
import { Sheet } from "../../components/sheet";
import { AddText } from "../../contacts/add";
import { useScreenScanMode } from "../../contacts/queries";
import { ConnectEntryModel } from "../../dashpay/connectEntry";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";

const imageOf = (data: DataTransfer | null) => [...(data?.files ?? [])].find((f) => f.type.startsWith("image/"));

export function ConnectAppSheet({
  network,
  returnFocus,
  onClose,
}: {
  network: string;
  returnFocus?: () => HTMLElement | null;
  onClose: () => void;
}) {
  const t = useT();
  const backend = useBackend();
  const scanMode = useScreenScanMode();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [model] = useState(() => new ConnectEntryModel(backend, network, onClose));
  useModel(model);
  useEffect(() => () => model.dispose(), [model]);
  useEffect(() => {
    const input = inputRef.current;
    if (!input || model.busy || !model.problem) return;
    const doc = input.ownerDocument;
    if (doc.activeElement === doc.body) input.focus();
  }, [model.busy, model.problem]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void model.submit();
  };
  const paste = async () => {
    const ok = await model.pasteClipboard();
    if (ok) inputRef.current?.focus();
  };
  const onDrop = (e: DragEvent<HTMLFormElement>) => {
    const file = imageOf(e.dataTransfer);
    if (!file || model.busy) return;
    e.preventDefault();
    void model.imageFile(file);
  };

  return (
    <Sheet
      title={t("dashpay.connect.entry.title")}
      width="small"
      testId="connect-app-sheet"
      closable={!model.submitting}
      returnFocus={returnFocus}
      onClose={onClose}
    >
      <form
        className="pay-form connect-entry-form"
        onSubmit={submit}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file" && i.type.startsWith("image/"))) e.preventDefault();
        }}
        onDrop={onDrop}
      >
        <p className="sheet-text" data-testid="connect-app-intro">
          {t("dashpay.connect.entry.intro")}
        </p>
        <div className="form-field">
          <label htmlFor={id}>{t("dashpay.connect.entry.field")}</label>
          <div className="connect-entry-row">
            <input
              id={id}
              ref={inputRef}
              type="text"
              className="mono"
              data-testid="connect-app-input"
              data-autofocus
              value={model.text}
              autoComplete="off"
              spellCheck={false}
              disabled={model.busy}
              placeholder={t("dashpay.connect.entry.placeholder")}
              aria-describedby={model.problem ? `${id}-problem ${id}-note` : `${id}-note`}
              aria-invalid={model.problem ? true : undefined}
              onChange={(e) => model.setText(e.target.value)}
              onPaste={(e) => {
                const file = imageOf(e.clipboardData);
                if (!file) return;
                e.preventDefault();
                void model.imageFile(file);
              }}
            />
            <DashButton
              variant="tintedBlue"
              size="small"
              type="button"
              data-testid="connect-app-paste"
              disabled={model.busy}
              onClick={() => void paste()}
            >
              {t("dashpay.connect.entry.paste")}
            </DashButton>
          </div>
        </div>
        {model.problem && (
          <p id={`${id}-problem`} className="form-problem" role="alert" data-testid="connect-app-error">
            {model.problem}
          </p>
        )}
        <div className="connect-entry-scan" data-testid="connect-app-scan">
          <p className="field-hint">{t("dashpay.connect.entry.scanLabel")}</p>
          <div className="connect-entry-scan-actions">
            <DashButton
              variant="tintedBlue"
              size="small"
              type="button"
              data-testid="connect-app-scan-image"
              disabled={model.busy}
              onClick={() => void model.openImage()}
            >
              {t("dashpay.connect.entry.openImage")}
            </DashButton>
            <ScanWithCamera testId="connect-app-scan-camera" disabled={model.busy} onOpen={() => model.cancelScreen()} onCodes={(texts) => void model.codes(texts)} />
            {scanMode.data === "picker" &&
              (model.scan === "capturing" ? (
                <DashButton
                  key="cancel"
                  variant="tintedGray"
                  size="small"
                  type="button"
                  data-testid="connect-app-scan-cancel"
                  onClick={() => model.cancelScreen()}
                >
                  {t("dashpay.connect.entry.cancelScan")}
                </DashButton>
              ) : (
                <DashButton
                  key="screen"
                  variant="tintedBlue"
                  size="small"
                  type="button"
                  data-testid="connect-app-scan-screen"
                  disabled={model.busy}
                  onClick={() => void model.screen()}
                >
                  {t("dashpay.connect.entry.scanScreen")}
                </DashButton>
              ))}
          </div>
          {scanMode.data === "copyShortcut" && (
            <p className="field-hint" data-testid="connect-app-scan-shortcut">
              {AddText.screenShortcut}
            </p>
          )}
          {model.scan !== "idle" && (
            <p className="field-hint" role="status" data-testid="connect-app-scan-status">
              {t(model.scan === "reading" ? "dashpay.connect.entry.reading" : "dashpay.connect.entry.capturing")}
            </p>
          )}
        </div>
        <p id={`${id}-note`} className="field-hint" data-testid="connect-app-no-return">
          {t("dashpay.connect.entry.noReturnNote")}
        </p>
        <div className="sheet-actions">
          <DashButton
            variant="tintedGray"
            size="large"
            type="button"
            data-testid="connect-app-cancel"
            disabled={model.submitting}
            onClick={onClose}
          >
            {t("dashpay.connect.entry.cancel")}
          </DashButton>
          <DashButton
            variant="filledBlue"
            size="large"
            type="submit"
            data-testid="connect-app-submit"
            disabled={!model.canSubmit}
          >
            {t("dashpay.connect.entry.submit")}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}
