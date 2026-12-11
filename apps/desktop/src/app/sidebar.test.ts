import { describe, expect, it } from "vitest";
import { isNavigationShortcut, sidebarShortcutLive } from "./sidebar";

const key = (over: Partial<KeyboardEvent>) => ({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, key: "b", code: "KeyB", ...over });

describe("isNavigationShortcut", () => {
  it("uses the platform shortcut for Find a page, including non-Latin layouts", () => {
    expect(isNavigationShortcut(key({ ctrlKey: true, key: "л", code: "KeyK" }), false, "k")).toBe(true);
    expect(isNavigationShortcut(key({ ctrlKey: true, key: "k" }), true, "k")).toBe(false);
    expect(isNavigationShortcut(key({ metaKey: true, key: "k" }), true, "k")).toBe(true);
  });
  it.each([
    ["Ctrl+B elsewhere", key({ ctrlKey: true }), false, true],
    ["Ctrl+Shift+B elsewhere", key({ ctrlKey: true, shiftKey: true, key: "B" }), false, false],
    ["Ctrl+Alt+B elsewhere", key({ ctrlKey: true, altKey: true }), false, false],
    ["⌘B elsewhere", key({ metaKey: true }), false, false],
    ["⌘B on macOS", key({ metaKey: true }), true, true],
    ["Ctrl+B on macOS (caret back in a text field)", key({ ctrlKey: true }), true, false],
    ["Ctrl+⌘B on macOS", key({ ctrlKey: true, metaKey: true }), true, false],
    ["Ctrl+B with Caps Lock", key({ ctrlKey: true, key: "B" }), false, true],
    ["Ctrl+B on a Cyrillic layout", key({ ctrlKey: true, key: "и" }), false, true],
    ["Ctrl+N on a layout whose B key types n", key({ ctrlKey: true, key: "n" }), false, false],
    ["B alone", key({}), false, false],
  ])("%s", (_name, e, mac, expected) => {
    expect(isNavigationShortcut(e, mac, "b")).toBe(expected);
  });
});

describe("sidebarShortcutLive", () => {
  const doc = (covered: boolean) => ({ querySelector: () => (covered ? ({} as Element) : null) }) as Pick<Document, "querySelector">;
  it("toggles on a first press with nothing over the sidebar", () => expect(sidebarShortcutLive({ repeat: false }, doc(false))).toBe(true));
  it("ignores key repeat", () => expect(sidebarShortcutLive({ repeat: true }, doc(false))).toBe(false));
  it("ignores the shortcut while a sheet, dialog or onboarding covers the sidebar", () => expect(sidebarShortcutLive({ repeat: false }, doc(true))).toBe(false));
});
