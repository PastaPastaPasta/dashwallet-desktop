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
import type { DeviceInfo as NativeInfo, PastePlace, ShellTexts } from "../api/generated/types";
import { overOwnSurface } from "./appPresence";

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
  /** Face ID, Touch ID, or the Android biometric prompt can unlock the wallet (the vault's
   * biometric unlock, docs/design/MOBILE-UNLOCK.md; the key never reaches the renderer). */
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
  /** The shell sets full brightness and keeps the screen on (`screenBright`). */
  screenBright?: boolean;
  /** The shell asks the OS where the device is (`locate`). */
  locate?: boolean;
  /** `openAppSettings` opens the app's page in the OS settings (iOS app-settings:, Android
   * ACTION_APPLICATION_DETAILS_SETTINGS), where a refused permission is turned back on. */
  appSettings?: boolean;
  /** `pasteButton` puts the system's one-tap Paste button (iOS 16+'s UIPasteControl) over the
   * renderer's own; its text arrives as the shell event `pasted`. */
  pasteButton?: boolean;
}

export type BiometricKind = "face" | "fingerprint";

export interface DeviceInfo {
  os: DeviceOs;
  /** What the biometric unlock reads, where `capabilities.biometrics` (Face ID, a fingerprint). */
  biometricKind?: BiometricKind;
  /** A phone or tablet build: touch first, the OS keyboard, no hover. */
  mobile: boolean;
  /** The OS's text size as a factor of its default (1.3 at 130 %), where the shell reads one. The
   * phone layout's type scales by it. */
  textScale?: number;
  capabilities: DeviceCapabilities;
}

/** A point on the map, in degrees. */
export interface GeoPoint {
  lat: number;
  lon: number;
}

/** Where to give directions to: a point, and the name the maps app shows for it. */
export interface MapTarget extends GeoPoint {
  label: string;
}

/** A location fix, or why there is none. */
export type Located = { kind: "found"; at: GeoPoint } | { kind: "denied" } | { kind: "unavailable" };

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
  /** The OS's location fix (it asks the user for permission itself). */
  locate?(): Promise<Located>;
  /** The clipboard's text (a native clipboard plugin). */
  pasteText?(): Promise<string>;
  /** Sets the colour of the OS status bar's icons (clock, battery) over the page. */
  statusBar?(style: StatusBarStyle): Promise<void>;
  /** Opens the OS's maps app at an address or `lat,lon`. */
  openMaps?(query: string): Promise<void>;
  /** Opens the app's page in the OS settings. */
  openAppSettings?(): Promise<void>;
  /** The system Paste button over the box at `place`, or removed (`null`); `true` when it shows. */
  pasteButton?(place: PastePlace | null): Promise<boolean>;
  /** Whether the clipboard holds text, read without asking the user. */
  pasteHint?(): Promise<boolean>;
  notifications?(ask: boolean): Promise<NotificationPermission>;
  notify?(title: string, body: string): Promise<void>;
  /** The shell's words outside the web view (app/shellTexts.ts). */
  setShellTexts?(texts: ShellTexts): Promise<void>;
  /** `true`: the screen at full brightness and kept on (a code shown to a till's scanner);
   * `false`: the user's brightness and the OS's sleep back. A native `device_set_screen_bright`
   * command (spec: SPEND, fix wave 1); the native lane wires it in `nativeBridge`. */
  screenBright?(on: boolean): Promise<void>;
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
  // The fixture build's phone has Face ID or a fingerprint unless `?phoneLock=passcode|none` says
  // it has only a passcode or no lock (fixture/phone.ts); `?biometrics=1` keeps them on.
  const phoneLock = params.get("phoneLock");
  const biometrics = mobile && forced !== null && (phoneLock === null || phoneLock === "biometric" || params.get("biometrics") === "1");
  // The fixture build can show OS notifications (`&notifications=1`, or `=granted` already allowed):
  // `fixtureNotifications` records them.
  const notifications = mobile && (params.get("notifications") === "1" || params.get("notifications") === "granted");
  // The fixture build can set the OS text size (`?textScale=1.3`).
  const textScale = Number(params.get("textScale"));
  return {
    os,
    mobile,
    ...(mobile && textScale > 0 ? { textScale } : {}),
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
      notifications,
      maps: false,
      // The fixture build's phone can open its settings (`&appSettings=1`): `fixtureAppSettings` records it.
      appSettings: mobile && params.get("appSettings") === "1",
      // And the system Paste button (`&pasteButton=1`): `fixturePasteButton` records it.
      pasteButton: mobile && params.get("pasteButton") === "1",
    },
  };
}

/** dw-app's `device_info`, in the renderer's shape. The biometric facts are lane N1b's (off here). */
export function fromNative(info: NativeInfo, nav?: Partial<Pick<Navigator, "clipboard">>): DeviceInfo {
  // Paste is the shell's where it reports it (iOS), else the web view's.
  const pasteText = info.capabilities.pasteText ?? typeof nav?.clipboard?.readText === "function";
  const textScale = info.textScale ? { textScale: info.textScale } : {};
  return { os: info.os, mobile: info.mobile, ...textScale, capabilities: { biometrics: false, ...info.capabilities, pasteText } };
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
    setShellTexts: (texts) => cmd.deviceSetTexts(texts).then(() => undefined),
    ...(info.capabilities.screenBright ? { screenBright: (on: boolean) => cmd.deviceSetScreenBright(on).then(() => undefined) } : {}),
    ...(info.capabilities.locate ? { locate: () => cmd.deviceLocate() } : {}),
    ...(info.capabilities.appSettings ? { openAppSettings: () => cmd.deviceOpenAppSettings().then(() => undefined) } : {}),
    ...(info.capabilities.pasteButton
      ? {
          pasteButton: (place: PastePlace | null) => cmd.devicePasteButton(place),
          pasteHint: () => cmd.devicePasteHint().then((h) => h.hasText),
          // The read that asks first: where the system button could not be shown (before iOS 16).
          pasteText: () => cmd.devicePasteText().then((text) => text ?? ""),
        }
      : {}),
  };
}

const nav = typeof navigator === "undefined" ? undefined : navigator;
let pasteQueue: Promise<unknown> = Promise.resolve();
let pasteAsked = 0;
// Only the fixture build reads `?device=` (a release build is what its web view says it is).
const search = typeof location === "undefined" || import.meta.env.MODE !== "fixture" ? "" : location.search;
let bridge: DeviceBridge = fixturePasteButton(fixtureAppSettings(fixtureScreen(fixtureNotifications({ info: webDeviceInfo(nav?.userAgent ?? "", search, nav) }))));

/** The fixture build's system Paste button (`&pasteButton=1`): each placement lands in
 * `window.__dwPastePlaces`; `window.__dwPasteHint = false` says the clipboard is empty. */
function fixturePasteButton(web: DeviceBridge): DeviceBridge {
  if (!web.info.capabilities.pasteButton || typeof window === "undefined") return web;
  const w = window as { __dwPastePlaces?: (PastePlace | null)[]; __dwPasteHint?: boolean };
  w.__dwPastePlaces = [];
  return {
    ...web,
    pasteButton: async (place) => (w.__dwPastePlaces!.push(place), true),
    pasteHint: async () => w.__dwPasteHint !== false,
  };
}

/** The fixture build's "Open Settings": counted on `window.__dwAppSettingsOpened`. */
function fixtureAppSettings(web: DeviceBridge): DeviceBridge {
  if (!web.info.capabilities.appSettings || typeof window === "undefined") return web;
  const w = window as { __dwAppSettingsOpened?: number };
  w.__dwAppSettingsOpened = 0;
  return { ...web, openAppSettings: async () => void (w.__dwAppSettingsOpened = (w.__dwAppSettingsOpened ?? 0) + 1) };
}

/** The fixture build's phone (`?device=`) takes the screen brightness calls and lists them in
 * `window.__dwScreenBright` for the e2e to read. */
function fixtureScreen(web: DeviceBridge): DeviceBridge {
  if (!web.info.mobile || !search.includes("device=") || typeof window === "undefined") return web;
  const calls: boolean[] = [];
  (window as { __dwScreenBright?: boolean[] }).__dwScreenBright = calls;
  return { ...web, screenBright: async (on) => void calls.push(on) };
}

/** The fixture build's notifications (`&notifications=1`): the first ask is granted (`=granted`:
 * already), and each one shown lands in `window.__dwNotified` for the e2e to read. */
function fixtureNotifications(web: DeviceBridge): DeviceBridge {
  if (!web.info.capabilities.notifications || typeof window === "undefined") return web;
  const shown: { title: string; body: string }[] = [];
  (window as { __dwNotified?: typeof shown }).__dwNotified = shown;
  let permission: NotificationPermission = search.includes("notifications=granted") ? "granted" : "prompt";
  return {
    ...web,
    notifications: async (ask) => {
      if (ask && permission === "prompt") permission = "granted";
      return permission;
    },
    notify: async (title, body) => {
      if (permission !== "granted") throw new Error("notifications are not allowed");
      shown.push({ title, body });
    },
  };
}

/** The native shell hands over its facts and calls (once, at start). */
export function installDeviceBridge(next: DeviceBridge) {
  bridge = next;
  markDocument(next.info);
}

/** The page's title, which VoiceOver and TalkBack read for the app's web view: the phone app is
 * DashPay; a desktop keeps index.html's. */
export function documentTitle(info: DeviceInfo): string | null {
  return info.mobile ? "DashPay" : null;
}

/** The largest OS text size the phone layout follows. iOS's accessibility sizes reach about 3× the
 * default; past 1.5× the fixed-height bars, sheets and keypads no longer fit a phone, so larger
 * settings get 1.5× (as native apps cap their chrome). */
export const MAX_TEXT_SCALE = 1.5;

/** The text scale the phone layout uses: the OS setting, capped at {@link MAX_TEXT_SCALE}. */
export function layoutTextScale(info: Pick<DeviceInfo, "textScale">): number {
  const scale = info.textScale ?? 1;
  return scale > 0 ? Math.min(scale, MAX_TEXT_SCALE) : 1;
}

/** The viewport a phone app lays out in: one fixed scale, as a native app has. A double tap or a
 * pinch zooms nothing; text size follows the OS setting instead ({@link layoutTextScale}). A window
 * keeps index.html's viewport. */
export function phoneViewport(content: string): string {
  const kept = content
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !/^(maximum-scale|minimum-scale|user-scalable)\s*=/.test(part));
  return [...kept, "minimum-scale=1", "maximum-scale=1", "user-scalable=no"].join(", ");
}

/** The device's facts the stylesheets read: its OS, and the text size the phone layout scales by. */
function markDocument(info: DeviceInfo) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.os = info.os;
  const viewport = info.mobile ? document.querySelector<HTMLMetaElement>('meta[name="viewport"]') : null;
  if (viewport) viewport.content = phoneViewport(viewport.content);
  const title = documentTitle(info);
  if (title) document.title = title;
  const scale = layoutTextScale(info);
  if (scale !== 1) root.style.setProperty("--compact-text-scale", String(scale));
  else root.style.removeProperty("--compact-text-scale");
}

/** Inside the app: asks dw-app what this device is and routes `device.*` to it. Outside (the
 * fixture build, a browser) the web view's facts stay. A shell that cannot answer leaves them too. */
export async function installNativeDevice(inApp: boolean): Promise<void> {
  if (!inApp) return;
  try {
    installDeviceBridge(nativeBridge(fromNative(await cmd.deviceInfo(), nav)));
  } catch (e) {
    console.warn("device_info failed; using the web view's facts", e);
  }
  window.addEventListener("dw-text-scale", (event) => setTextScale((event as CustomEvent<unknown>).detail));
}

/** Android's shell keeps its activity when the OS text size changes and sends the new size here. */
export function setTextScale(scale: unknown) {
  if (typeof scale !== "number" || !(scale > 0)) return;
  installDeviceBridge({ ...bridge, info: { ...bridge.info, textScale: scale } });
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
  /** The screen bright and awake for a till's scanner, or back as the user had it; `false` when the
   * shell cannot (the caller keeps the screen awake through the web view instead). */
  async screenBright(on: boolean): Promise<boolean> {
    if (!bridge.screenBright) return false;
    return bridge.screenBright(on).then(
      () => true,
      () => false,
    );
  },
  /** Feedback after a copy to the clipboard: a light tap (Android 13+ also shows its own notice). */
  copied() {
    device.haptic("light");
  },
  /** The OS share sheet; `false` when there is none, so the caller falls back to Copy. */
  async share(content: ShareContent): Promise<boolean> {
    if (!bridge.info.capabilities.share) return false;
    try {
      if (bridge.share) return (await overOwnSurface(() => bridge.share!(content))) === "shared";
      await overOwnSurface(() => nav!.share!(content));
      return true;
    } catch {
      return false;
    }
  },
  /** Where the device is: the shell's location service, else the web view's geolocation where it
   * is permitted. Never throws; `denied` and `unavailable` lead to the manual place entry. */
  async locate(): Promise<Located> {
    if (bridge.locate) return bridge.locate().catch((): Located => ({ kind: "unavailable" }));
    const geo = nav?.geolocation;
    if (!geo) return { kind: "unavailable" };
    // The timeout below does not count the wait for a permission answer, which a web view may
    // never give: the app's own limit keeps the sheet from waiting forever.
    return new Promise<Located>((done) => {
      const giveUp = setTimeout(() => done({ kind: "unavailable" }), 20_000);
      const finish = (l: Located) => {
        clearTimeout(giveUp);
        done(l);
      };
      try {
        geo.getCurrentPosition(
          (p) => finish({ kind: "found", at: { lat: p.coords.latitude, lon: p.coords.longitude } }),
          (e) => finish({ kind: e.code === 1 ? "denied" : "unavailable" }),
          { enableHighAccuracy: false, timeout: 10_000, maximumAge: 10 * 60_000 },
        );
      } catch {
        finish({ kind: "unavailable" });
      }
    });
  },
  /** Directions to `target` in the OS's maps app; where the shell has none, `fallback` (the app's
   * own command, which opens a maps website or the desktop's maps app). */
  async openMaps(target: MapTarget, fallback: () => Promise<unknown>): Promise<void> {
    if (bridge.info.capabilities.maps && bridge.openMaps) {
      const opened = await bridge.openMaps(`${target.lat},${target.lon}`).then(
        () => true,
        () => false,
      );
      if (opened) return;
    }
    await fallback();
  },
  /** Opens the app's page in the OS settings; `false` where the shell can't. */
  async openAppSettings(): Promise<boolean> {
    if (!bridge.info.capabilities.appSettings || !bridge.openAppSettings) return false;
    try {
      await bridge.openAppSettings();
      return true;
    } catch {
      return false;
    }
  },
  /** Puts the system's one-tap Paste button over the box at `place`, or removes it (`null`);
   * `false` where it can't show (the renderer's own button then reads the clipboard). */
  async placePaste(place: PastePlace | null): Promise<boolean> {
    if (!bridge.info.capabilities.pasteButton || !bridge.pasteButton) return false;
    const show = bridge.pasteButton;
    // In the order asked: a removal never overtakes a placement, nor an old place a new one. A place a newer
    // call replaced before its turn is skipped (a slide asks once a frame).
    const asked = ++pasteAsked;
    const run = pasteQueue.then(() => (place !== null && asked !== pasteAsked ? true : show(place))).catch(() => false);
    pasteQueue = run;
    return run;
  },
  /** Whether the clipboard holds text, without reading it; `null` where the shell can't tell. */
  async pasteHint(): Promise<boolean | null> {
    if (!bridge.pasteHint) return null;
    return bridge.pasteHint().catch(() => null);
  },
  /** The clipboard's text, trimmed: `""` when it holds none, `null` when it may not be read. */
  async readClipboard(): Promise<string | null> {
    if (!bridge.info.capabilities.pasteText && !bridge.info.capabilities.pasteButton) return null;
    try {
      // iOS may ask "Allow Paste": a surface of ours, as the share sheet is.
      const text = bridge.pasteText ? await overOwnSurface(bridge.pasteText) : await nav!.clipboard!.readText();
      return text.trim();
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
  /** The OS scanner's codes, `null` when closed; only where `capabilities.nativeScan`. */
  async scan(): Promise<string[] | null> {
    if (!bridge.info.capabilities.nativeScan || !bridge.scan) return null;
    return overOwnSurface(() => bridge.scan!()).catch(() => null);
  },
  /** Whether the OS shows notifications; with `ask`, asks the user once. "denied" where there are none. */
  async notifications(ask = false): Promise<NotificationPermission> {
    if (!bridge.info.capabilities.notifications || !bridge.notifications) return "denied";
    return overOwnSurface(() => bridge.notifications!(ask)).catch(() => "denied" as const);
  },
  /** Hands the shell its words (notifications, launcher shortcuts); `false` where it takes none. */
  async setShellTexts(texts: ShellTexts): Promise<boolean> {
    if (!bridge.setShellTexts) return false;
    return bridge.setShellTexts(texts).then(
      () => true,
      () => false,
    );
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

markDocument(bridge.info);
fixtureSafeAreas(search);

/** The fixture build's simulated safe areas, set the way the native shells set them:
 * `&safeTop=62&safeBottom=34` is a Face ID iPhone, `&safeBottom=16` Android's gesture bar,
 * `&safeBottom=48` its three buttons (also `safeLeft`, `safeRight`; px). */
export function fixtureSafeAreas(query: string, root: HTMLElement | undefined = typeof document === "undefined" ? undefined : document.documentElement) {
  if (!root || !query) return;
  const params = new URLSearchParams(query);
  for (const side of ["top", "bottom", "left", "right"] as const) {
    const px = Number(params.get(`safe${side[0].toUpperCase()}${side.slice(1)}`));
    if (px > 0) root.style.setProperty(`--native-safe-${side}`, `${px}px`);
  }
}
