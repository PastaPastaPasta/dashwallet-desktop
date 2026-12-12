import { afterEach, describe, expect, it, vi } from "vitest";
import { device, documentTitle, fixtureSafeAreas, fromNative, layoutTextScale, MAX_TEXT_SCALE, nativeBridge, phoneViewport, setTextScale, webDeviceInfo } from "./device";

const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

describe("webDeviceInfo", () => {
  it("reads the OS from the web view, and a phone from Android or iOS", () => {
    expect(webDeviceInfo(ANDROID, "")).toMatchObject({ os: "android", mobile: true, capabilities: { systemBack: true } });
    expect(webDeviceInfo(IPHONE, "")).toMatchObject({ os: "ios", mobile: true });
    expect(webDeviceInfo(MAC, "")).toMatchObject({ os: "macos", mobile: false, capabilities: { systemBack: false, haptics: false } });
  });

  it("takes an iPad, which reports a Mac, by its touch screen", () => {
    expect(webDeviceInfo(MAC, "", { maxTouchPoints: 5 })).toMatchObject({ os: "ios", mobile: true });
    expect(webDeviceInfo(MAC, "", { maxTouchPoints: 0 })).toMatchObject({ os: "macos", mobile: false });
  });

  it("lets the fixture build pretend to be a phone", () => {
    expect(webDeviceInfo(MAC, "?scenario=funded&device=android")).toMatchObject({ os: "android", mobile: true });
  });

  it("lets the fixture build's phone show notifications (`&notifications=1`); a computer never does", () => {
    expect(webDeviceInfo(MAC, "?device=ios&notifications=1").capabilities.notifications).toBe(true);
    expect(webDeviceInfo(MAC, "?device=android&notifications=granted").capabilities.notifications).toBe(true);
    expect(webDeviceInfo(MAC, "?device=ios").capabilities.notifications).toBe(false);
    expect(webDeviceInfo(MAC, "?notifications=1").capabilities.notifications).toBe(false);
  });

  it("offers haptics and share only where the web view has them", () => {
    const nav = { vibrate: () => true, share: async () => undefined } as unknown as Navigator;
    expect(webDeviceInfo(ANDROID, "", nav).capabilities).toMatchObject({ haptics: true, share: true });
    expect(webDeviceInfo(ANDROID, "").capabilities).toMatchObject({ haptics: false, share: false });
  });

  it("keeps paths, start at login and self-update for a computer; a phone has none of them", () => {
    const desktop = { fileManager: true, launchAtLogin: true, selfUpdate: true };
    expect(webDeviceInfo(MAC, "").capabilities).toMatchObject(desktop);
    expect(webDeviceInfo(IPHONE, "").capabilities).toMatchObject({ fileManager: false, launchAtLogin: false, selfUpdate: false });
    expect(webDeviceInfo(ANDROID, "").capabilities).toMatchObject({ fileManager: false, launchAtLogin: false, selfUpdate: false });
  });

  it("offers the screen-capture QR source on a desktop only", () => {
    expect(webDeviceInfo(MAC, "").capabilities.screenCapture).toBe(true);
    expect(webDeviceInfo(IPHONE, "").capabilities.screenCapture).toBe(false);
    expect(webDeviceInfo(MAC, "?device=android").capabilities.screenCapture).toBe(false);
  });
});

describe("fromNative", () => {
  it("takes the shell's facts; biometrics stay off until the shell reports them", () => {
    const info = fromNative({
      os: "android",
      mobile: true,
      capabilities: {
        haptics: true,
        share: true,
        nativeScan: true,
        systemBack: true,
        screenProtection: true,
        notifications: true,
        maps: true,
        fileManager: false,
        launchAtLogin: false,
        selfUpdate: false,
        screenCapture: false,
      },
    }, { clipboard: { readText: async () => "" } as unknown as Clipboard });
    expect(info).toMatchObject({ os: "android", mobile: true, capabilities: { haptics: true, screenProtection: true, fileManager: false, biometrics: false, pasteText: true, screenCapture: false } });
  });
});

describe("device.locate", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function withGeolocation(getCurrentPosition: Geolocation["getCurrentPosition"]) {
    vi.stubGlobal("navigator", { userAgent: MAC, geolocation: { getCurrentPosition } });
    vi.resetModules();
    return (await import("./device")).device;
  }

  it("gives up when the permission prompt never answers", async () => {
    vi.useFakeTimers();
    const device = await withGeolocation(() => undefined);
    const found = device.locate();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(found).resolves.toEqual({ kind: "unavailable" });
  });

  it("reports a fix, and a refusal as denied", async () => {
    let device = await withGeolocation((ok) => ok({ coords: { latitude: 40.75, longitude: -73.98 } } as GeolocationPosition));
    await expect(device.locate()).resolves.toEqual({ kind: "found", at: { lat: 40.75, lon: -73.98 } });
    device = await withGeolocation((_ok, fail) => fail?.({ code: 1 } as GeolocationPositionError));
    await expect(device.locate()).resolves.toEqual({ kind: "denied" });
  });
});

describe("fromNative text size", () => {
  const capabilities = {
    screenCapture: false,
    haptics: true,
    share: true,
    nativeScan: false,
    systemBack: true,
    screenProtection: false,
    notifications: true,
    maps: true,
    fileManager: false,
    launchAtLogin: false,
    selfUpdate: false,
  };
  it("carries the OS text size (iOS Dynamic Type) to the phone layout", () => {
    expect(fromNative({ os: "ios", mobile: true, capabilities, textScale: 1.65 }).textScale).toBe(1.65);
  });
  it("takes Paste from the shell where it reports it, else from the web view", () => {
    expect(fromNative({ os: "ios", mobile: true, capabilities: { ...capabilities, pasteText: true } }, {}).capabilities.pasteText).toBe(true);
    expect(fromNative({ os: "android", mobile: true, capabilities }, {}).capabilities.pasteText).toBe(false);
  });
  it("leaves it out where the shell does not know it", () => {
    expect(fromNative({ os: "android", mobile: true, capabilities }).textScale).toBeUndefined();
  });
});

describe("nativeBridge", () => {
  const capabilities = { screenCapture: false, haptics: true, share: true, nativeScan: true, systemBack: true, screenProtection: true, notifications: true, maps: true, fileManager: false, launchAtLogin: false, selfUpdate: false };
  it("routes brightness and location to the shell only where it reports them", () => {
    const able = nativeBridge(fromNative({ os: "android", mobile: true, capabilities: { ...capabilities, screenBright: true, locate: true } }, {}));
    expect(typeof able.screenBright).toBe("function");
    expect(typeof able.locate).toBe("function");
    const unable = nativeBridge(fromNative({ os: "android", mobile: true, capabilities }, {}));
    expect(unable.screenBright).toBeUndefined();
    expect(unable.locate).toBeUndefined();
  });
});

describe("setTextScale", () => {
  it("takes a new OS text size from the shell, and ignores what is not a size", () => {
    setTextScale(1.3);
    expect(device.info.textScale).toBe(1.3);
    setTextScale("big");
    setTextScale(0);
    expect(device.info.textScale).toBe(1.3);
    setTextScale(1);
    expect(device.info.textScale).toBe(1);
  });
});

describe("documentTitle", () => {
  it("names the phone app DashPay and leaves a desktop's title alone", () => {
    expect(documentTitle(webDeviceInfo(IPHONE, ""))).toBe("DashPay");
    expect(documentTitle(webDeviceInfo(ANDROID, ""))).toBe("DashPay");
    expect(documentTitle(webDeviceInfo(MAC, ""))).toBeNull();
  });
});

describe("phoneViewport", () => {
  it("fixes the scale, so a double tap or a pinch zooms nothing, and keeps the rest", () => {
    expect(phoneViewport("width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content")).toBe(
      "width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content, minimum-scale=1, maximum-scale=1, user-scalable=no",
    );
  });

  it("replaces a scale limit already there, and is stable when applied twice", () => {
    const once = phoneViewport("width=device-width, maximum-scale=5, user-scalable=yes");
    expect(once).toBe("width=device-width, minimum-scale=1, maximum-scale=1, user-scalable=no");
    expect(phoneViewport(once)).toBe(once);
  });
});

describe("layoutTextScale", () => {
  it("follows the OS text size up to the cap, which the accessibility sizes pass", () => {
    expect(layoutTextScale({})).toBe(1);
    expect(layoutTextScale({ textScale: 1.3 })).toBe(1.3);
    expect(layoutTextScale({ textScale: 2.82 })).toBe(MAX_TEXT_SCALE);
    expect(layoutTextScale({ textScale: 0.82 })).toBe(0.82);
  });
});

describe("fixtureSafeAreas", () => {
  it("sets the native safe areas the fixture URL names, in px, and nothing else", () => {
    const set = new Map<string, string>();
    const root = { style: { setProperty: (k: string, v: string) => void set.set(k, v) } } as unknown as HTMLElement;
    fixtureSafeAreas("?scenario=funded&safeTop=62&safeBottom=34&safeLeft=0&safeRight=x", root);
    expect(Object.fromEntries(set)).toEqual({ "--native-safe-top": "62px", "--native-safe-bottom": "34px" });
    set.clear();
    fixtureSafeAreas("", root);
    expect(set.size).toBe(0);
  });
});
