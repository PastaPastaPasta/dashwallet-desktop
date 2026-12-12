// The phone's scanner: a full-screen page over whatever opened it, the camera's preview with a
// framed target, the torch where the camera has one, and Paste and Choose image for a code that is
// not in front of the camera. Where the OS offers its own live scanner (`device.scan()`), that runs
// instead and this page never draws. Closing it (the X, system back, Escape) returns to the page
// under it, unchanged.
//
// `onCodes` gets every code read; it returns why none of them could be used, and the page then
// says so and keeps scanning, or `null` when one was taken (the page closes).

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBackend } from "../api/queries";
import { bytesToBase64 } from "../app/files";
import { device } from "../app/device";
import { useBackHandler } from "../app/navigation";
import { imageError, MAX_IMAGE_BYTES } from "../contacts/add";
import { useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { CameraMessage } from "./CameraScanSheet";
import { showShellToast } from "./toast";
import { CameraScanModel, cameraSupported, grabFrame } from "./cameraScan";
import { ownSurfaceUntilReturn } from "../app/appPresence";
import { PasteButton } from "./PasteButton";

export type ScanHandler = (texts: string[]) => Promise<string | null> | string | null;

/** A torch the running camera can turn on; `null` where it has none. */
function useTorch(stream: MediaStream | null) {
  const [on, setOn] = useState(false);
  const track = stream?.getVideoTracks()[0] ?? null;
  const caps = track && typeof track.getCapabilities === "function" ? (track.getCapabilities() as { torch?: boolean }) : null;
  useEffect(() => setOn(false), [track]);
  if (!track || !caps?.torch) return null;
  return {
    on,
    toggle: () => {
      const next = !on;
      void track
        .applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] })
        .then(() => setOn(next))
        .catch(() => undefined);
    },
  };
}

export function ScanScreen({ onCodes, onClose, testId = "scan-screen" }: { onCodes: ScanHandler; onClose: () => void; testId?: string }) {
  const native = device.info.capabilities.nativeScan;
  return native ? <NativeScan onCodes={onCodes} onClose={onClose} /> : <WebScan onCodes={onCodes} onClose={onClose} testId={testId} />;
}

/** The OS scanner: its codes go to `onCodes`; one it cannot use opens it again, once. */
function NativeScan({ onCodes, onClose }: { onCodes: ScanHandler; onClose: () => void }) {
  const done = useRef({ onCodes, onClose });
  done.current = { onCodes, onClose };
  useEffect(() => {
    let live = true;
    void (async () => {
      let why: string | null = null;
      for (let tries = 0; tries < 2 && live; tries++) {
        const texts = await device.scan();
        if (!live) return;
        if (texts === null) break;
        why = await done.current.onCodes(texts);
        if (why === null) {
          device.haptic("success");
          return done.current.onClose();
        }
        device.haptic("error");
      }
      if (!live) return;
      // The OS scanner has closed: what it read and could not use is said over the page.
      if (why !== null) showShellToast(why);
      done.current.onClose();
    })();
    return () => void (live = false);
  }, []);
  return null;
}

function WebScan({ onCodes, onClose, testId }: { onCodes: ScanHandler; onClose: () => void; testId: string }) {
  const t = useT();
  const b = useBackend();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const take = useRef<(texts: string[]) => void>(() => undefined);
  const [model] = useState(
    () =>
      new CameraScanModel(
        { media: typeof navigator === "undefined" ? undefined : navigator.mediaDevices, decode: (image) => b.scanQrImage(image), rear: device.info.mobile },
        (texts) => take.current(texts),
      ),
  );
  const camera = useModel(model);
  const video = useRef<HTMLVideoElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const fromSettings = useRef(false);
  const supported = cameraSupported();

  // One code at a time: the camera, Paste and an image can each read one at once.
  const taking = useRef(false);
  take.current = async (texts) => {
    if (taking.current) return;
    taking.current = true;
    model.close();
    setBusy(true);
    setProblem(null);
    let why: string | null;
    try {
      why = await onCodes(texts);
    } catch (e) {
      why = imageError(e);
    }
    setBusy(false);
    taking.current = false;
    if (why === null) {
      device.haptic("success");
      return onClose();
    }
    device.haptic("error");
    setProblem(why);
    if (supported) void model.start();
  };

  useBackHandler(true, onClose);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeButton.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => {
    if (!supported) return;
    const canvas = document.createElement("canvas");
    model.attach(() => (video.current ? grabFrame(video.current, canvas) : Promise.resolve(null)));
    void model.start();
    const hidden = () => {
      if (document.visibilityState === "hidden") model.pause();
      // Back from the OS settings the camera was refused in: it may be allowed now.
      else if (fromSettings.current && model.state.kind === "denied") {
        fromSettings.current = false;
        void model.start();
      } else model.resume();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      model.attach(null);
      model.close();
    };
  }, [model, supported]);
  const stream = camera.stream;
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream]);
  const torch = useTorch(stream);

  const state = supported ? camera.state : { kind: "unsupported" as const };
  const live = state.kind === "live";
  const paste = (text: string | null) => {
    setProblem(null);
    if (!text) return setProblem(t("components.scanner.nothingToPaste"));
    take.current([text]);
  };
  const image = async (picked: File | undefined) => {
    if (!picked) return;
    setProblem(null);
    if (picked.size > MAX_IMAGE_BYTES) return setProblem(t("contacts.scan.imageTooLarge"));
    setBusy(true);
    let texts: string[];
    try {
      texts = (await b.scanQrImage(bytesToBase64(new Uint8Array(await picked.arrayBuffer())))).filter((s) => s.trim() !== "");
    } catch (e) {
      return setProblem(imageError(e));
    } finally {
      setBusy(false);
    }
    if (texts.length === 0) return setProblem(t("components.scanner.noCode"));
    take.current(texts);
  };

  return createPortal(
    <div
      className="scan-screen"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${testId}-title`}
      data-testid={testId}
      data-state={state.kind}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      <video ref={video} className="scan-video" muted playsInline aria-label={t("components.camera.preview")} hidden={!live} />
      <div className="scan-frame" aria-hidden="true">
        <span className="scan-frame-corner is-tl" />
        <span className="scan-frame-corner is-tr" />
        <span className="scan-frame-corner is-bl" />
        <span className="scan-frame-corner is-br" />
      </div>
      <header className="scan-top">
        <button ref={closeButton} type="button" className="scan-round" data-testid={`${testId}-close`} aria-label={t("components.sheet.close")} onClick={onClose}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
        <h2 id={`${testId}-title`} className="scan-title">
          {t("components.scanner.title")}
        </h2>
        {torch ? (
          <button type="button" className="scan-round" data-testid={`${testId}-torch`} aria-pressed={torch.on} aria-label={t(torch.on ? "components.scanner.torchOff" : "components.scanner.torchOn")} onClick={torch.toggle}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M8 3h8v4l-2 3v10a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1V10L8 7V3Z" />
              {torch.on && <path d="M12 13v2" />}
            </svg>
          </button>
        ) : (
          <span className="scan-round is-empty" />
        )}
      </header>
      <div className="scan-middle">
        {!live && <CameraMessage state={state} testId={testId} />}
        {/* A refused camera is turned back on in the OS settings: one button there, where the shell can open them. */}
        {state.kind === "denied" && device.info.capabilities.appSettings ? (
          <button type="button" className="scan-action scan-retry" data-testid={`${testId}-settings`} onClick={() => {
            fromSettings.current = true;
            void device.openAppSettings();
          }}>
            {t("components.camera.openSettings")}
          </button>
        ) : (state.kind === "denied" || state.kind === "noCamera" || state.kind === "unavailable" || state.kind === "paused") && (
          <button type="button" className="scan-action scan-retry" data-testid={`${testId}-retry`} onClick={() => void model.start()}>
            {t("components.camera.tryAgain")}
          </button>
        )}
      </div>
      <div className="scan-bottom">
        <p className={problem ? "scan-status is-problem" : "scan-status"} role={problem ? "alert" : "status"} data-testid={`${testId}-status`}>
          {problem ?? (busy ? t("pay.scan.reading") : "")}
        </p>
        <div className="scan-actions">
          {(device.info.capabilities.pasteText || device.info.capabilities.pasteButton) && (
            <PasteButton className="scan-action" data-testid={`${testId}-paste`} disabled={busy} mode="iconAndLabel" onText={paste}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="6" y="4.5" width="12" height="16" rx="2" />
                <path d="M9.5 4.5V4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v.5M9.5 10h5M9.5 13.5h5M9.5 17h3" />
              </svg>
              {t("components.scanner.paste")}
            </PasteButton>
          )}
          <button type="button" className="scan-action" data-testid={`${testId}-image`} disabled={busy} onClick={() => file.current?.click()}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
              <circle cx="9" cy="9.5" r="1.6" />
              <path d="m4.5 18 5-5 3.5 3.5 2.5-2.5 4 4" />
            </svg>
            {t("components.scanner.image")}
          </button>
          <input
            ref={file}
            type="file"
            onClick={ownSurfaceUntilReturn}
            accept="image/*"
            hidden
            data-testid={`${testId}-file`}
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = "";
              void image(picked);
            }}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}
