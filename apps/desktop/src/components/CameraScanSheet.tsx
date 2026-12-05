// Scan with Camera's button and sheet (cameraScan.ts): the camera's live preview, a picker when there
// are several cameras, and what to do when there is none or the app may not use it.

import { useEffect, useId, useRef, useState } from "react";
import { useBackend } from "../api/queries";
import { IS_MAC } from "../app/sidebar";
import { useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { DashButton, type ButtonSize, type ButtonStyle } from "./basics";
import { CameraScanModel, grabFrame, type CameraEnv, type CameraState } from "./cameraScan";
import { Sheet } from "./sheet";

const IS_WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** The camera button beside a screen's other QR inputs; `onCodes` gets the codes as an image's. */
export function ScanWithCamera({
  onCodes,
  onOpen,
  disabled = false,
  variant = "tintedBlue",
  size = "small",
  fill = false,
  testId,
  env,
}: {
  onCodes: (texts: string[]) => void;
  /** Runs as the sheet opens: the screen drops a scan or popup under way. */
  onOpen?: () => void;
  disabled?: boolean;
  variant?: ButtonStyle;
  size?: ButtonSize;
  fill?: boolean;
  testId: string;
  env?: CameraEnv;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <DashButton
        type="button"
        variant={variant}
        size={size}
        fill={fill}
        data-testid={testId}
        disabled={disabled}
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        {t("components.camera.scan")}
      </DashButton>
      {open && <CameraScanSheet testId={`${testId}-sheet`} env={env} onClose={() => setOpen(false)} onCodes={onCodes} />}
    </>
  );
}

export function CameraScanSheet({ testId, onClose, onCodes, env }: { testId: string; onClose: () => void; onCodes: (texts: string[]) => void; env?: CameraEnv }) {
  const t = useT();
  const b = useBackend();
  const id = useId();
  const done = useRef({ onClose, onCodes });
  done.current = { onClose, onCodes };
  // One model per open sheet: `env` and the backend are read once.
  const [created] = useState(
    () =>
      new CameraScanModel(env ?? { media: typeof navigator === "undefined" ? undefined : navigator.mediaDevices, decode: (image) => b.scanQrImage(image) }, (texts) => {
        done.current.onClose();
        done.current.onCodes(texts);
      }),
  );
  const model = useModel(created);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const canvas = document.createElement("canvas");
    model.attach(() => (video.current ? grabFrame(video.current, canvas) : Promise.resolve(null)));
    void model.start();
    // A hidden or minimized window keeps no camera on.
    const hidden = () => {
      if (document.visibilityState === "hidden") model.pause();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      model.attach(null);
      model.close();
    };
  }, [model]);
  const stream = model.stream;
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream]);

  const state = model.state;
  const live = state.kind === "live";
  return (
    <Sheet title={t("components.camera.title")} width="medium" testId={testId} onClose={onClose}>
      <div className={live ? "camera-scan-view is-live" : "camera-scan-view"} data-testid={`${testId}-view`} data-state={state.kind}>
        <video ref={video} className="camera-scan-video" muted playsInline aria-label={t("components.camera.preview")} hidden={!live} />
        {live && <span className="camera-scan-finder" aria-hidden="true" />}
        {!live && <CameraMessage state={state} testId={testId} />}
      </div>
      <p className="field-hint camera-scan-hint" role="status">
        {live ? t("components.camera.hint") : " "}
      </p>
      {live && state.cameras.length > 1 && (
        <label className="form-field" htmlFor={`${id}-camera`}>
          {t("components.camera.camera")}
          <select id={`${id}-camera`} data-testid={`${testId}-picker`} value={state.deviceId ?? ""} onChange={(e) => void model.pick(e.target.value)}>
            {state.cameras.map((c, i) => (
              <option key={c.deviceId} value={c.deviceId}>
                {c.label || t("components.camera.unnamed", { n: i + 1 })}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="sheet-actions">
        <DashButton type="button" variant="tintedGray" data-testid={`${testId}-cancel`} onClick={onClose}>
          {t("common.cancel")}
        </DashButton>
        {(state.kind === "denied" || state.kind === "noCamera" || state.kind === "unavailable" || state.kind === "paused") && (
          <DashButton type="button" variant="filledBlue" data-testid={`${testId}-retry`} data-autofocus onClick={() => void model.start()}>
            {t("components.camera.tryAgain")}
          </DashButton>
        )}
      </div>
    </Sheet>
  );
}

function CameraMessage({ state, testId }: { state: CameraState; testId: string }) {
  const t = useT();
  let title: string;
  let detail: string | null = null;
  switch (state.kind) {
    case "denied":
      title = t("components.camera.denied");
      detail = t(IS_MAC ? "components.camera.deniedMac" : IS_WINDOWS ? "components.camera.deniedWindows" : "components.camera.deniedLinux");
      break;
    case "noCamera":
      title = t("components.camera.noCamera");
      detail = t("components.camera.noCameraDetail");
      break;
    case "unavailable":
      title = t("components.camera.unavailable");
      detail = t("components.camera.unavailableDetail");
      break;
    case "unsupported":
      title = t("components.camera.unsupported");
      detail = t("components.camera.unsupportedDetail");
      break;
    case "paused":
      title = t("components.camera.paused");
      detail = t("components.camera.pausedDetail");
      break;
    default:
      title = t("components.camera.starting");
  }
  const problem = state.kind !== "starting" && state.kind !== "closed" && state.kind !== "paused";
  return (
    <div className="camera-scan-message" role={problem ? "alert" : "status"} data-testid={`${testId}-${state.kind}`}>
      <CameraGlyph off={problem || state.kind === "paused"} />
      <p className="camera-scan-message-title">{title}</p>
      {detail && <p className="camera-scan-message-detail">{detail}</p>}
    </div>
  );
}

function CameraGlyph({ off }: { off: boolean }) {
  return (
    <svg className="camera-scan-glyph" viewBox="0 0 24 24" width="32" height="32" aria-hidden="true">
      <path d="M4 7.5h3l1.5-2h7l1.5 2h3a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1Z" />
      <circle cx="12" cy="13" r="3.5" />
      {off && <path d="M3.5 3.5l17 17" />}
    </svg>
  );
}
