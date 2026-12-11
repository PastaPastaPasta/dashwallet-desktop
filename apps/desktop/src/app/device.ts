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
  /** The user sees files and folders by path: Show Folder, a data directory, a backup file's path. A
   * phone's apps keep their files private, so it shows none of these. */
  fileSystemPaths: boolean;
  /** The app can start itself when the user signs in to the computer. */
  autostart: boolean;
  /** The app downloads and installs its own updates (an app store updates a phone's). */
  selfUpdate: boolean;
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
}

/** What the native shell supplies. Every call may reject; callers treat that as "not done". */
export interface DeviceBridge {
  info: DeviceInfo;
  haptic?(kind: HapticKind): Promise<void>;
  share?(content: ShareContent): Promise<"shared" | "cancelled">;
  /** Opens the OS scanner; the codes read, or `null` when the user closed it. */
  scan?(): Promise<string[] | null>;
  /** Unlocking with Face ID, Touch ID or a fingerprint: whether it is on, and turning it on or off.
   * The native side runs the OS prompt and keeps the unlock secret; `set` resolves to the state after
   * (unchanged when the user cancelled the prompt). */
  biometricUnlock?: { get(): Promise<boolean>; set(on: boolean): Promise<boolean> };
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
export function webDeviceInfo(agent: string, search: string, nav?: Partial<Pick<Navigator, "share" | "vibrate" | "maxTouchPoints">>): DeviceInfo {
  const forced = new URLSearchParams(search).get("device");
  const os = forced === "ios" || forced === "android" ? forced : osFromAgent(agent, nav?.maxTouchPoints ?? 0);
  const mobile = os === "ios" || os === "android";
  return {
    os,
    mobile,
    capabilities: {
      haptics: mobile && typeof nav?.vibrate === "function",
      share: mobile && typeof nav?.share === "function",
      nativeScan: false,
      biometrics: false,
      systemBack: mobile,
      fileSystemPaths: !mobile,
      autostart: !mobile,
      selfUpdate: !mobile,
    },
  };
}

const nav = typeof navigator === "undefined" ? undefined : navigator;
// Only the fixture build reads `?device=` (a release build is what its web view says it is).
const search = typeof location === "undefined" || import.meta.env.MODE !== "fixture" ? "" : location.search;
let bridge: DeviceBridge = fixtureBridge(webDeviceInfo(nav?.userAgent ?? "", search, nav), search);

/** The fixture build's phone can also pretend to have Face ID or a fingerprint (`&biometrics=1`),
 * kept in memory, so the screens that offer it can be seen and tested without the native side. */
function fixtureBridge(info: DeviceInfo, query: string): DeviceBridge {
  if (!info.mobile || new URLSearchParams(query).get("biometrics") !== "1") return { info };
  let on = false;
  return {
    info: { ...info, capabilities: { ...info.capabilities, biometrics: true } },
    biometricUnlock: { get: async () => on, set: async (next) => (on = next) },
  };
}

/** The native shell hands over its facts and calls (once, at start). */
export function installDeviceBridge(next: DeviceBridge) {
  bridge = next;
  if (typeof document !== "undefined") document.documentElement.dataset.os = next.info.os;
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
  /** Whether biometric unlock is on; `null` where the device has none or it could not be read. */
  async biometricUnlock(): Promise<boolean | null> {
    if (!bridge.info.capabilities.biometrics || !bridge.biometricUnlock) return null;
    return bridge.biometricUnlock.get().catch(() => null);
  },
  /** Turns biometric unlock on or off; the state after, `null` when the shell refused. */
  async setBiometricUnlock(on: boolean): Promise<boolean | null> {
    if (!bridge.info.capabilities.biometrics || !bridge.biometricUnlock) return null;
    return bridge.biometricUnlock.set(on).catch(() => null);
  },
  /** The OS scanner's codes, `null` when closed; only where `capabilities.nativeScan`. */
  async scan(): Promise<string[] | null> {
    if (!bridge.info.capabilities.nativeScan || !bridge.scan) return null;
    return bridge.scan().catch(() => null);
  },
};

if (typeof document !== "undefined") document.documentElement.dataset.os = bridge.info.os;
