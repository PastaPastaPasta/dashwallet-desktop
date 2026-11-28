import { useEffect, useId, useMemo, useRef, type DragEvent } from "react";
import { useBackend } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { Sheet } from "../../components/sheet";
import { AddText } from "../../contacts/add";
import { useScreenScanMode } from "../../contacts/queries";
import { ConnectAppModel } from "../../dashpay/connectApp";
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
  const id = useId();
  const scanMode = useScreenScanMode();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const model = useModel(useMemo(() => new ConnectAppModel(backend, network, () => onCloseRef.current()), [backend, network]));
  useEffect(() => () => model.dispose(), [model]);

  const onDrop = (e: DragEvent<HTMLElement>) => {
    const file = imageOf(e.dataTransfer);
    if (!file || model.busy) return;
    e.preventDefault();
    void model.imageFile(file);
  };

  return (
    <Sheet title={t("dashpay.connect.entry.title")} width="small" testId="connect-app-sheet" returnFocus={returnFocus} onClose={onClose}>
      <form
        className="connect-app-entry"
        onSubmit={(e) => {
          e.preventDefault();
          void model.submit();
        }}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file" && i.type.startsWith("image/"))) e.preventDefault();
        }}
        onDrop={onDrop}
      >
        <p className="sheet-text" data-testid="connect-app-return-note">
          {t("dashpay.connect.entry.returnNote")}
        </p>
        <div className="form-field">
          <label htmlFor={id}>{t("dashpay.connect.entry.field")}</label>
          <div className="connect-app-field-row">
            <input
              id={id}
              className="mono"
              data-testid="connect-app-input"
              data-autofocus
              value={model.text}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("dashpay.connect.entry.placeholder")}
              disabled={model.busy}
              aria-invalid={model.problem ? true : undefined}
              aria-describedby={model.problem ? `${id}-error` : undefined}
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
              onClick={() => void model.pasteFromClipboard()}
            >
              {t("dashpay.connect.entry.paste")}
            </DashButton>
          </div>
        </div>
        {model.problem && (
          <p id={`${id}-error`} className="form-problem" role="alert" data-testid="connect-app-error">
            {model.problem}
          </p>
        )}
        <div className="connect-app-scan" data-testid="connect-app-scan">
          <p className="connect-app-scan-heading">{t("dashpay.connect.entry.scanHeading")}</p>
          <div className="connect-app-scan-actions">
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
            {scanMode.data === "picker" &&
              (model.scan === "capturing" ? (
                <DashButton key="cancel" variant="tintedGray" size="small" type="button" data-testid="connect-app-scan-screen-cancel" onClick={() => model.cancelScreen()}>
                  {t("dashpay.connect.entry.cancelScan")}
                </DashButton>
              ) : (
                <DashButton key="screen" variant="tintedBlue" size="small" type="button" data-testid="connect-app-scan-screen" disabled={model.busy} onClick={() => void model.screen()}>
                  {t("dashpay.connect.entry.screen")}
                </DashButton>
              ))}
          </div>
          {model.scan !== "idle" ? (
            <p className="field-hint" role="status" data-testid="connect-app-scan-status">
              {t(model.scan === "reading" ? "dashpay.connect.entry.reading" : "dashpay.connect.entry.capturing")}
            </p>
          ) : (
            <p className="field-hint">
              {scanMode.data === "copyShortcut" ? AddText.screenShortcut : t("dashpay.connect.entry.scanHint")}
            </p>
          )}
        </div>
        <div className="sheet-actions">
          <DashButton variant="tintedGray" size="large" type="button" data-testid="connect-app-cancel" disabled={model.submitting} onClick={onClose}>
            {t("dashpay.connect.entry.cancel")}
          </DashButton>
          <DashButton variant="filledBlue" size="large" type="submit" data-testid="connect-app-submit" disabled={model.busy || !model.text.trim()}>
            {t("dashpay.connect.entry.open")}
          </DashButton>
        </div>
      </form>
    </Sheet>
  );
}
