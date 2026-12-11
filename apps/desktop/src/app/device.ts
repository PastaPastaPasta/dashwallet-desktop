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
}

export interface DeviceInfo {
  os: DeviceOs;
  /** A phone or tablet build: touch first, the OS keyboard, no hover. */
  mobile: boolean;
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
}

/** What the native shell supplies. Every call may reject; callers treat that as "not done". */
export interface DeviceBridge {
  info: DeviceInfo;
  haptic?(kind: HapticKind): Promise<void>;
  share?(content: ShareContent): Promise<"shared" | "cancelled">;
  /** Opens the OS scanner; the codes read, or `null` when the user closed it. */
  scan?(): Promise<string[] | null>;
  /** The OS's location fix (it asks the user for permission itself). */
  locate?(): Promise<Located>;
  /** Opens directions in the OS's maps app; `false` when it has none. */
  openMaps?(target: MapTarget): Promise<boolean>;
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
    if (bridge.openMaps && (await bridge.openMaps(target).catch(() => false))) return;
    await fallback();
  },
  /** The OS scanner's codes, `null` when closed; only where `capabilities.nativeScan`. */
  async scan(): Promise<string[] | null> {
    if (!bridge.info.capabilities.nativeScan || !bridge.scan) return null;
    return bridge.scan().catch(() => null);
  },
};

if (typeof document !== "undefined") document.documentElement.dataset.os = bridge.info.os;
