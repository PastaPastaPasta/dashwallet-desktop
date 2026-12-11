// Lock screen ▸ Scan to pay (app/lockScan.ts): the camera opens while the wallet stays locked; a
// payment request it reads waits, alone, for the unlock, which lands on Pay filled in. On a phone
// (a native scanner, else the web camera).

import { useRef, useState } from "react";
import type { NetworkInfo } from "../api/generated/types";
import { useBackend } from "../api/queries";
import { device } from "../app/device";
import { paymentOf } from "../app/lockScan";
import { navigate, openPayForm, openPaymentRequest, ui, type Route } from "../app/ui";
import { DashButton } from "../components/basics";
import { CameraScanSheet } from "../components/CameraScanSheet";
import { cameraSupported } from "../components/cameraScan";
import { useT } from "../i18n";
import "./everyday.css";

/** Where Scan to pay is: the lock screen's prompt line says `ready` and `notPayment` in place. */
export type ScanToPayState = "idle" | "reading" | "ready" | "notPayment";

/** The lock prompt's text and test id for `state`; `null` keeps the lock's own prompt. */
export function scanPrompt(state: ScanToPayState): { key: "lock.scanPay.ready" | "lock.scanPay.notPayment"; testId: string } | null {
  if (state === "ready") return { key: "lock.scanPay.ready", testId: "lock-scan-ready" };
  if (state === "notPayment") return { key: "lock.scanPay.notPayment", testId: "lock-scan-not-payment" };
  return null;
}

export function ScanToPay({ network, state, setState }: { network: NetworkInfo; state: ScanToPayState; setState: (s: ScanToPayState) => void }) {
  const t = useT();
  const b = useBackend();
  const native = device.info.capabilities.nativeScan;
  const [camera, setCamera] = useState(false);
  /** The page the window showed before the scan put Pay there, for Discard. */
  const before = useRef<Route | null>(null);
  // A phone's action, as Quick Receive's companion; a computer's lock screen stays as it was.
  if (!device.info.mobile || (!native && !cameraSupported())) return null;

  const read = async (texts: string[] | null) => {
    if (texts === null) return;
    setState("reading");
    const found = await paymentOf(b, network.dirName, texts);
    if (found.kind === "none") {
      setState("notPayment");
      device.haptic("error");
      return;
    }
    before.current ??= ui.get().route;
    if (found.kind === "pay") openPayForm({ payPrefill: found.prefill });
    else openPaymentRequest(found.request);
    setState("ready");
    device.haptic("success");
  };
  const scan = () => {
    setState("idle");
    if (native) void device.scan().then(read);
    else setCamera(true);
  };
  const discard = () => {
    navigate(before.current ?? "home");
    before.current = null;
    setState("idle");
  };

  // In place of each other, so the lock screen never moves: Scan to pay, and Discard once a payment waits.
  return (
    <>
      {state === "ready" ? (
        <DashButton variant="tintedWhite" data-testid="lock-scan-discard" onClick={discard}>
          {t("lock.scanPay.discard")}
        </DashButton>
      ) : (
        <DashButton variant="tintedWhite" data-testid="lock-scan-pay" disabled={state === "reading"} onClick={scan}>
          {t("lock.scanPay.button")}
        </DashButton>
      )}
      {camera && <CameraScanSheet testId="lock-scan-camera-sheet" onClose={() => setCamera(false)} onCodes={(texts) => void read(texts)} />}
    </>
  );
}
