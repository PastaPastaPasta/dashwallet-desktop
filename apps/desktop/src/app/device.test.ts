import { describe, expect, it } from "vitest";
import { fromNative, webDeviceInfo } from "./device";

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

  it("offers haptics and share only where the web view has them", () => {
    const nav = { vibrate: () => true, share: async () => undefined } as unknown as Navigator;
    expect(webDeviceInfo(ANDROID, "", nav).capabilities).toMatchObject({ haptics: true, share: true });
    expect(webDeviceInfo(ANDROID, "").capabilities).toMatchObject({ haptics: false, share: false });
  });

  it("gives a desktop window its desktop-only facts", () => {
    expect(webDeviceInfo(MAC, "").capabilities).toMatchObject({ fileDialogs: true, tray: true, selfUpdate: true, fileSystemPaths: true });
    expect(webDeviceInfo(ANDROID, "").capabilities).toMatchObject({ fileDialogs: false, tray: false, selfUpdate: false, fileSystemPaths: false });
  });
});

describe("fromNative", () => {
  it("takes the shell's facts and turns off a flag the shell does not know", () => {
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
        statusBar: true,
        maps: true,
        fileDialogs: false,
        tray: false,
        autostart: false,
        selfUpdate: false,
        fileSystemPaths: false,
      },
    });
    expect(info).toMatchObject({ os: "android", mobile: true, capabilities: { haptics: true, screenProtection: true, biometrics: false } });
  });
});
