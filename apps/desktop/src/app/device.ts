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
/** The system bars' icons: `light` icons over a dark app, `dark` over a light one. */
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
  /** A shown secret is really kept out of screenshots, recordings and the app switcher. */
  screenProtection: boolean;
  /** The OS can show the app's notifications. */
  notifications: boolean;
  /** `setStatusBarStyle` styles the system bars. */
  statusBar: boolean;
  /** `openMaps` opens the OS maps app. */
  maps: boolean;
  /** The OS open and save dialogs give file paths. */
  fileDialogs: boolean;
  /** A tray or menu-bar companion. */
  tray: boolean;
  /** Start at login. */
  autostart: boolean;
  /** The app updates itself (otherwise an app store does). */
  selfUpdate: boolean;
  /** Files and folders have paths the user can see ("Show in folder"). */
  fileSystemPaths: boolean;
}

export interface DeviceInfo {
  os: DeviceOs;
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
  setStatusBarStyle?(style: StatusBarStyle): Promise<void>;
  openMaps?(query: string): Promise<void>;
  notifications?(ask: boolean): Promise<NotificationPermission>;
  notify?(title: string, body: string): Promise<void>;
}

const NONE: DeviceCapabilities = {
  haptics: false,
  share: false,
  nativeScan: false,
  biometrics: false,
  systemBack: false,
  screenProtection: false,
  notifications: false,
  statusBar: false,
  maps: false,
  fileDialogs: false,
  tray: false,
  autostart: false,
  selfUpdate: false,
  fileSystemPaths: false,
};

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
export function webDeviceInfo(agent: string, search: string, nav?: Partial<Pick<Navigator, "share" | "vibrate" | "maxTouchPoints">>): DeviceInfo {
  const forced = new URLSearchParams(search).get("device");
  const os = forced === "ios" || forced === "android" ? forced : osFromAgent(agent, nav?.maxTouchPoints ?? 0);
  const mobile = os === "ios" || os === "android";
  const desktop = !mobile && os !== "web";
  return {
    os,
    mobile,
    capabilities: {
      ...NONE,
      haptics: mobile && typeof nav?.vibrate === "function",
      share: mobile && typeof nav?.share === "function",
      systemBack: mobile,
      fileDialogs: desktop,
      tray: desktop,
      selfUpdate: desktop,
      fileSystemPaths: desktop,
    },
  };
}

/** dw-app's `device_info`, in the renderer's shape: a flag the shell does not know is off. */
export function fromNative(info: NativeInfo): DeviceInfo {
  return { os: info.os, mobile: info.mobile, capabilities: { ...NONE, ...info.capabilities } };
}

/** The calls dw-app's `device_*` commands make. */
export function nativeBridge(info: DeviceInfo): DeviceBridge {
  return {
    info,
    haptic: (kind) => cmd.deviceHaptic(kind).then(() => undefined),
    share: (content) => cmd.deviceShare(content),
    // The official plugin keeps its Rust handle private, so its own command (capabilities/mobile.json).
    scan: async () => {
      const granted = await invoke<{ camera: string }>("plugin:barcode-scanner|request_permissions");
      if (granted.camera !== "granted") return null;
      try {
        const read = await invoke<{ content: string }>("plugin:barcode-scanner|scan", { formats: ["QR_CODE"], windowed: false });
        return [read.content];
      } catch (e) {
        if (String(e).includes("cancel")) return null;
        throw e;
      }
    },
    setStatusBarStyle: (style) => cmd.deviceSetStatusBar(style).then(() => undefined),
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
    installDeviceBridge(nativeBridge(fromNative(await cmd.deviceInfo())));
  } catch (e) {
    console.warn("device_info failed; using the web view's facts", e);
  }
}

let barStyle: StatusBarStyle | null = null;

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
  /** The OS scanner's codes, `null` when closed; only where `capabilities.nativeScan`. */
  async scan(): Promise<string[] | null> {
    if (!bridge.info.capabilities.nativeScan || !bridge.scan) return null;
    return bridge.scan().catch(() => null);
  },
  /** The system bars' icons follow the app's theme; repeated styles are not sent again. */
  setStatusBarStyle(style: StatusBarStyle) {
    if (!bridge.info.capabilities.statusBar || !bridge.setStatusBarStyle || style === barStyle) return;
    barStyle = style;
    void bridge.setStatusBarStyle(style).catch(() => {
      barStyle = null;
    });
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

/** The luminance of the first painted background under the status bar. */
function topLuminance(): number | null {
  if (typeof document === "undefined" || typeof window === "undefined") return null;
  let el: Element | null = document.elementFromPoint(window.innerWidth / 2, 1);
  for (; el; el = el.parentElement) {
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(el).backgroundColor);
    if (m && (m[4] === undefined || Number(m[4]) > 0.5)) return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  }
  return null;
}

/** Keeps the system bars' icons readable: light over a dark top edge (a dark theme, the blue lock
 * screen), dark over a light one. Follows the page as it changes, at most once a frame. */
export function installStatusBarFollow() {
  if (!device.info.capabilities.statusBar || typeof MutationObserver === "undefined") return;
  let queued = false;
  const sample = () => {
    queued = false;
    const lum = topLuminance();
    if (lum !== null) device.setStatusBarStyle(lum < 0.5 ? "light" : "dark");
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(sample);
  };
  new MutationObserver(queue).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "data-theme", "data-layout"] });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", queue);
  queue();
}
