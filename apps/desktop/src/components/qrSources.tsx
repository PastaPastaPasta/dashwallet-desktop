// The ways to read a QR code, as one group of equal buttons wherever a screen takes one (Pay to, Add
// Contact, Connect an app, Join's invitation): Camera, Screen and Image. Camera comes first, and is the
// screen's primary action where scanning is its task. It shows only where the web view can use a camera,
// and Screen only where the OS offers a region picker. `compact` draws each as its icon alone, named
// for a screen reader and in its tooltip: Send to's row, where they sit beside the named sources.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { device } from "../app/device";
import { useT } from "../i18n";
import { DashButton, type ButtonSize } from "./basics";
import { CameraScanSheet } from "./CameraScanSheet";
import { cameraSupported } from "./cameraScan";

export type QrSourcesProps = {
  testIds: { camera: string; screen: string; screenCancel: string; image: string };
  /** Camera is the screen's primary action (when a camera is there). */
  primary?: boolean;
  size?: ButtonSize;
  /** Fills the width: three equal columns. */
  fill?: boolean;
  /** Icons alone, each named by its tooltip and accessible name. */
  compact?: boolean;
  disabled?: boolean;
  /** Opens the camera at once (the compact layout's Scan action led here). */
  autoOpen?: boolean;
  onCodes: (texts: string[]) => void;
  /** Runs as the camera sheet opens: the screen drops a popup under way. */
  onCameraOpen?: () => void;
  onImage: () => void;
  /** `null`: this OS has no region picker. */
  screen: { capturing: boolean; onScan: () => void; onCancel: () => void } | null;
};

/** Whether the system lists a camera (asked only when `ask`); `true` until it answers, and when it
 * cannot say. */
function useCameraPresent(ask: boolean): boolean {
  const [present, setPresent] = useState(true);
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!ask || !media?.enumerateDevices) return;
    let current = true;
    media.enumerateDevices().then(
      (devices) => current && setPresent(devices.some((d) => d.kind === "videoinput")),
      () => undefined,
    );
    return () => void (current = false);
  }, [ask]);
  return present;
}

export function QrSources({ testIds, primary = false, size = "small", fill = false, compact = false, disabled = false, autoOpen = false, onCodes, onCameraOpen, onImage, screen }: QrSourcesProps) {
  const t = useT();
  const native = device.info.capabilities.nativeScan;
  const supported = native || cameraSupported();
  const [camera, setCamera] = useState(() => autoOpen && supported && !native);
  const nativeScan = () => void device.scan().then((codes) => codes && onCodes(codes));
  // The compact layout's Scan action opens the phone's own scanner at once, where there is one.
  // Once, as the scan action led here (a ref, so a strict-mode remount does not ask twice).
  const opened = useRef(false);
  useEffect(() => {
    if (!autoOpen || !native || opened.current) return;
    opened.current = true;
    nativeScan();
  }, []);
  const present = useCameraPresent(primary && supported);
  const source = (testId: string, icon: ReactNode, label: string, onClick: () => void, filled = false, enabled = !disabled) => (
    <DashButton type="button" variant={filled ? "filledBlue" : compact ? "tintedGray" : "tintedBlue"} size={size} data-testid={testId} disabled={!enabled} title={compact ? label : undefined} onClick={onClick}>
      {icon}
      <span className={compact ? "sr-only" : "qr-source-label"}>{label}</span>
    </DashButton>
  );
  return (
    <div className={`qr-sources${fill ? " is-fill" : ""}${compact ? " is-compact" : ""}`} role="group" aria-label={t("components.qrSources.group")}>
      {supported &&
        source(testIds.camera, <CameraIcon />, t("components.qrSources.camera"), () => {
          onCameraOpen?.();
          // A phone's own scanner where the shell has one; the web camera sheet otherwise.
          if (native) nativeScan();
          else setCamera(true);
        }, primary && present)}
      {screen &&
        (screen.capturing
          ? source(testIds.screenCancel, compact ? <CancelIcon /> : <ScreenIcon />, t("components.qrSources.cancelScreen"), screen.onCancel, false, true)
          : source(testIds.screen, <ScreenIcon />, t("components.qrSources.screen"), screen.onScan))}
      {source(testIds.image, <ImageIcon />, t("components.qrSources.image"), onImage)}
      {camera && <CameraScanSheet testId={`${testIds.camera}-sheet`} onClose={() => setCamera(false)} onCodes={onCodes} />}
    </div>
  );
}

const icon = (paths: ReactNode) => (
  <svg className="qr-source-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
    {paths}
  </svg>
);

function CameraIcon() {
  return icon(
    <>
      <path d="M3.5 6.5h2.5l1.25-1.75h5.5L14 6.5h2.5a1 1 0 0 1 1 1v7.75a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1V7.5a1 1 0 0 1 1-1Z" />
      <circle cx="10" cy="11" r="2.75" />
    </>,
  );
}

function ScreenIcon() {
  return icon(
    <>
      <rect x="2.5" y="3.5" width="15" height="10.5" rx="1.25" />
      <path d="M7 17h6M10 14v3" />
      <path d="M6.5 7V6h1M12.5 6h1v1M13.5 10.5v1h-1M7.5 11.5h-1v-1" />
    </>,
  );
}

function CancelIcon() {
  return icon(<path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />);
}

function ImageIcon() {
  return icon(
    <>
      <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="1.5" />
      <circle cx="7.25" cy="8" r="1.25" />
      <path d="m3.5 15 4.25-4.25 3 3 2.25-2.25 3.5 3.5" />
    </>,
  );
}
