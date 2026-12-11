// What the device the renderer runs on can do, in one place: the OS, whether it is a phone, and
// its native capabilities (haptics, share sheet, camera scan, biometrics, system back). Screens and
// primitives ask here and never sniff the platform themselves; every call is a no-op where the
// device lacks it, so a desktop window needs no branch.
//
// The native shell supplies the facts and the calls through `installDeviceBridge` (a Tauri command
// and plugins on Android and iOS). Until it does, the facts come from the web view itself, and the
// fixture build can pretend to be a phone with `?device=ios` or `?device=android`.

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

export interface ShareContent {
  title?: string;
  text?: string;
  url?: string;
}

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
    },
  };
}

const nav = typeof navigator === "undefined" ? undefined : navigator;
// Only the fixture build reads `?device=` (a release build is what its web view says it is).
const search = typeof location === "undefined" || import.meta.env.MODE !== "fixture" ? "" : location.search;
let bridge: DeviceBridge = { info: webDeviceInfo(nav?.userAgent ?? "", search, nav) };

/** The native shell hands over its facts and calls (once, at start). */
export function installDeviceBridge(next: DeviceBridge) {
  bridge = next;
  markDocument(next.info);
}

/** The device's facts the stylesheets read: its OS, and the text size the phone layout scales by. */
function markDocument(info: DeviceInfo) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.os = info.os;
  if (info.textScale && info.textScale !== 1) root.style.setProperty("--compact-text-scale", String(info.textScale));
  else root.style.removeProperty("--compact-text-scale");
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
};

markDocument(bridge.info);
