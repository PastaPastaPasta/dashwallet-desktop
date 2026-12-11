// What the device the renderer runs on can do, in one place: the OS, whether it is a phone, and
// its native capabilities (haptics, share sheet, camera scan, biometrics, system back). Screens and
// primitives ask here and never sniff the platform themselves; every call is a no-op where the
// device lacks it, so a desktop window needs no branch.
//
// Inside the app the native shell answers: `installNativeDevice` (at boot) reads dw-app's
// `device_info` and routes each call to its `device_*` command (rust/crates/dw-app/src/api/device.rs,
// backed on a phone by the official Tauri plugins and tauri-plugin-dw-device). Before that, and in a
// browser, the facts come from the web view itself, and the fixture build can pretend to be a phone
// with `?device=ios` or `?device=android`.
//
// Adding a call: a `device_*` command in dw-app, an optional method on `DeviceBridge`, its native
// wiring in `nativeBridge`, and a no-op-safe wrapper on `device`.

import { invoke } from "@tauri-apps/api/core";
import * as cmd from "../api/generated/commands";
import type { DeviceInfo as NativeInfo } from "../api/generated/types";

export type DeviceOs = "macos" | "windows" | "linux" | "ios" | "android" | "web";
export type HapticKind = "selection" | "light" | "success" | "warning" | "error";
/** The status bar's icons: `light` over a dark or coloured band (Home's blue header), `dark` over a light page. */
export type StatusBarStyle = "light" | "dark";

export interface DeviceCapabilities {
  /** The shell can give a tap, success or error feel. */
  haptics: boolean;
  /** The OS share sheet (text, a link, an image). */
  share: boolean;
  /** A live camera QR scanner the OS provides (otherwise the web camera sheet is used). */
  nativeScan: boolean;
  /** Face ID, Touch ID, or the Android biometric prompt can unlock the wallet. */
  biometrics: boolean;
  /** A system back gesture or button (Android back, iOS edge swipe): the shell routes it to history. */
  systemBack: boolean;
  /** A desktop's screen to read a QR code from (the OS region picker); a phone has none. */
  screenCapture: boolean;
  /** Clipboard text can be read on request (Paste beside a field). */
  pasteText: boolean;
  /** A file manager the app can show a folder in, and folders the user browses (a computer). */
  fileManager: boolean;
  /** The app can start with the user's session (a computer's login items). */
  launchAtLogin: boolean;
  /** The app downloads and installs its own updates (an app store updates a phone's). */
  selfUpdate: boolean;
  /** A shown secret is really kept out of screenshots, recordings and the app switcher. */
  screenProtection: boolean;
  /** The OS can show the app's notifications (`notifications`, `notify`). */
  notifications: boolean;
  /** `openMaps` opens the OS maps app. */
  maps: boolean;
}

export type BiometricKind = "face" | "fingerprint";

export interface DeviceInfo {
  os: DeviceOs;
  /** What the biometric unlock reads, where `capabilities.biometrics` (Face ID, a fingerprint). */
  biometricKind?: BiometricKind;
  /** A phone or tablet build: touch first, the OS keyboard, no hover. */
  mobile: boolean;
  capabilities: DeviceCapabilities;
}

export interface ShareContent {
  title?: string;
  text?: string;
  url?: string;
  /** A file (a CSV, a QR image); the native share sheet only. */
  file?: { name: string; mimeType: string; dataBase64: string };
}

export type NotificationPermission = "granted" | "denied" | "prompt";

/** What the native shell supplies. Every call may reject; callers treat that as "not done". */
export interface DeviceBridge {
  info: DeviceInfo;
  haptic?(kind: HapticKind): Promise<void>;
  share?(content: ShareContent): Promise<"shared" | "cancelled">;
  /** Opens the OS scanner; the codes read, or `null` when the user closed it. */
  scan?(): Promise<string[] | null>;
  /** The clipboard's text (a native clipboard plugin). */
  pasteText?(): Promise<string>;
  /** Sets the colour of the OS status bar's icons (clock, battery) over the page. */
  statusBar?(style: StatusBarStyle): Promise<void>;
  /** Shows the OS biometric prompt and, once the user passes it, returns the wallet's passphrase
   * from the OS keystore; `null` when the user cancelled or nothing is stored for the wallet. */
  biometricPassphrase?(walletId: string, reason: string): Promise<string | null>;
  /** Whether a passphrase is kept for the wallet (no prompt). */
  hasBiometricPassphrase?(walletId: string): Promise<boolean>;
  /** Keeps the wallet's passphrase in the OS keystore behind the biometric prompt; `false` when the
   * user cancelled the prompt. */
  storeBiometricPassphrase?(walletId: string, passphrase: string): Promise<boolean>;
  /** Deletes the kept passphrase; nothing kept is fine. */
  removeBiometricPassphrase?(walletId: string): Promise<void>;
  openMaps?(query: string): Promise<void>;
  notifications?(ask: boolean): Promise<NotificationPermission>;
  notify?(title: string, body: string): Promise<void>;
}

function osFromAgent(agent: string, touchPoints: number): DeviceOs {
  if (/Android/i.test(agent)) return "android";
  if (/iPhone|iPad|iPod/i.test(agent)) return "ios";
  // iPadOS reports a Mac; only it has a touch screen.
  if (/Macintosh/i.test(agent) && touchPoints > 1) return "ios";
  if (/Mac/i.test(agent)) return "macos";
  if (/Windows/i.test(agent)) return "windows";
  if (/Linux|X11/i.test(agent)) return "linux";
  return "web";
}

/** The facts the web view itself can tell, before (or without) a native bridge. */
export function webDeviceInfo(agent: string, search: string, nav?: Partial<Pick<Navigator, "share" | "vibrate" | "maxTouchPoints" | "clipboard">>): DeviceInfo {
  const params = new URLSearchParams(search);
  const forced = params.get("device");
  const os = forced === "ios" || forced === "android" ? forced : osFromAgent(agent, nav?.maxTouchPoints ?? 0);
  const mobile = os === "ios" || os === "android";
  // The fixture build can offer the biometric unlock (`?biometrics=1`) to show its button.
  const biometrics = mobile && params.get("biometrics") === "1";
  return {
    os,
    mobile,
    ...(biometrics ? { biometricKind: os === "ios" ? ("face" as const) : ("fingerprint" as const) } : {}),
    capabilities: {
      haptics: mobile && typeof nav?.vibrate === "function",
      share: mobile && typeof nav?.share === "function",
      nativeScan: false,
      biometrics,
      systemBack: mobile,
      screenCapture: !mobile,
      pasteText: typeof nav?.clipboard?.readText === "function",
      fileManager: !mobile,
      launchAtLogin: !mobile,
      selfUpdate: !mobile,
      screenProtection: false,
      notifications: false,
      maps: false,
    },
  };
}

/** dw-app's `device_info`, in the renderer's shape. What the shell does not report (the web view's
 * own clipboard, `pasteText`; the biometric facts, lane N1b's) comes from `web`, the web view's facts. */
export function fromNative(info: NativeInfo, web: DeviceCapabilities): DeviceInfo {
  return { os: info.os, mobile: info.mobile, capabilities: { ...web, biometrics: false, ...info.capabilities } };
}

/** The calls dw-app's `device_*` commands make. */
export function nativeBridge(info: DeviceInfo): DeviceBridge {
  return {
    info,
    haptic: (kind) => cmd.deviceHaptic(kind).then(() => undefined),
    share: (content) => cmd.deviceShare(content),
    // The official plugin keeps its Rust handle private: its own commands (capabilities/mobile.json).
    scan: async () => {
      const granted = await invoke<{ camera: string }>("plugin:barcode-scanner|request_permissions");
      if (granted.camera !== "granted") return null;
      try {
        const read = await invoke<{ content: string }>("plugin:barcode-scanner|scan", { formats: ["QR_CODE"], windowed: false });
        return [read.content];
      } catch (e) {
        if (String(e).toLowerCase().includes("cancel")) return null;
        throw e;
      }
    },
    statusBar: (style) => cmd.deviceSetStatusBar(style).then(() => undefined),
    openMaps: (query) => cmd.deviceOpenMaps(query).then(() => undefined),
    notifications: (ask) => cmd.deviceNotifications(ask),
    notify: (title, body) => cmd.deviceNotify(title, body).then(() => undefined),
  };
}

const nav = typeof navigator === "undefined" ? undefined : navigator;
// Only the fixture build reads `?device=` (a release build is what its web view says it is).
const search = typeof location === "undefined" || import.meta.env.MODE !== "fixture" ? "" : location.search;
let bridge: DeviceBridge = { info: webDeviceInfo(nav?.userAgent ?? "", search, nav) };

/** The native shell hands over its facts and calls (once, at start). */
export function installDeviceBridge(next: DeviceBridge) {
  bridge = next;
  if (typeof document !== "undefined") document.documentElement.dataset.os = next.info.os;
}

/** Inside the app: asks dw-app what this device is and routes `device.*` to it. Outside (the
 * fixture build, a browser) the web view's facts stay. A shell that cannot answer leaves them too. */
export async function installNativeDevice(inApp: boolean): Promise<void> {
  if (!inApp) return;
  try {
    installDeviceBridge(nativeBridge(fromNative(await cmd.deviceInfo(), bridge.info.capabilities)));
  } catch (e) {
    console.warn("device_info failed; using the web view's facts", e);
  }
}

export const device = {
  get info(): DeviceInfo {
    return bridge.info;
  },
  /** A short tap feel on the press that commits something; nothing where the device has none. */
  haptic(kind: HapticKind = "selection") {
    if (!bridge.info.capabilities.haptics) return;
    if (bridge.haptic) return void bridge.haptic(kind).catch(() => undefined);
    const ms = kind === "selection" ? 8 : kind === "light" ? 12 : kind === "success" ? [10, 40, 10] : [20, 60, 20];
    try {
      nav?.vibrate?.(ms);
    } catch {
      // A web view may refuse vibration: the feel is optional.
    }
  },
  /** Feedback after a copy to the clipboard: a light tap (Android 13+ also shows its own notice). */
  copied() {
    device.haptic("light");
  },
  /** The OS share sheet; `false` when there is none, so the caller falls back to Copy. */
  async share(content: ShareContent): Promise<boolean> {
    if (!bridge.info.capabilities.share) return false;
    try {
      if (bridge.share) return (await bridge.share(content)) === "shared";
      await nav!.share!(content);
      return true;
    } catch {
      return false;
    }
  },
  /** The clipboard's text, `null` when there is none or it may not be read. */
  async pasteText(): Promise<string | null> {
    if (!bridge.info.capabilities.pasteText) return null;
    try {
      const text = bridge.pasteText ? await bridge.pasteText() : await nav!.clipboard!.readText();
      return text.trim() || null;
    } catch {
      return null;
    }
  },
  /** The status bar's icon colour for the page under it; remembered in `<html data-status-bar>`. */
  statusBar(style: StatusBarStyle) {
    if (!bridge.info.mobile) return;
    if (typeof document !== "undefined") {
      if (document.documentElement.dataset.statusBar === style) return;
      document.documentElement.dataset.statusBar = style;
    }
    void bridge.statusBar?.(style).catch(() => undefined);
  },
  /** The wallet's passphrase from the OS keystore behind the biometric prompt; `null` where there
   * is none, or the user cancelled. */
  async biometricPassphrase(walletId: string, reason: string): Promise<string | null> {
    if (!bridge.info.capabilities.biometrics || !bridge.biometricPassphrase) return null;
    return bridge.biometricPassphrase(walletId, reason).catch(() => null);
  },
  /** Turning the biometric unlock on and off for a wallet (Settings ▸ Security); `null` where the
   * device or its shell has no keystore for it. */
  get biometricKeystore(): { has(walletId: string): Promise<boolean>; store(walletId: string, passphrase: string): Promise<boolean>; remove(walletId: string): Promise<void> } | null {
    const b = bridge;
    if (!b.info.capabilities.biometrics || !b.hasBiometricPassphrase || !b.storeBiometricPassphrase || !b.removeBiometricPassphrase) return null;
    return { has: (w) => b.hasBiometricPassphrase!(w), store: (w, p) => b.storeBiometricPassphrase!(w, p), remove: (w) => b.removeBiometricPassphrase!(w) };
  },
  /** The OS scanner's codes, `null` when closed; only where `capabilities.nativeScan`. */
  async scan(): Promise<string[] | null> {
    if (!bridge.info.capabilities.nativeScan || !bridge.scan) return null;
    return bridge.scan().catch(() => null);
  },
  /** Opens the OS maps app at an address or `lat,lon`; `false` where there is none. */
  async openMaps(query: string): Promise<boolean> {
    if (!bridge.info.capabilities.maps || !bridge.openMaps) return false;
    return bridge.openMaps(query).then(
      () => true,
      () => false,
    );
  },
  /** Whether the OS shows notifications; with `ask`, asks the user once. "denied" where there are none. */
  async notifications(ask = false): Promise<NotificationPermission> {
    if (!bridge.info.capabilities.notifications || !bridge.notifications) return "denied";
    return bridge.notifications(ask).catch(() => "denied" as const);
  },
  /** Shows an OS notification; nothing where there are none or they are not allowed. */
  async notify(title: string, body: string): Promise<boolean> {
    if (!bridge.info.capabilities.notifications || !bridge.notify) return false;
    return bridge.notify(title, body).then(
      () => true,
      () => false,
    );
  },
};

if (typeof document !== "undefined") document.documentElement.dataset.os = bridge.info.os;
