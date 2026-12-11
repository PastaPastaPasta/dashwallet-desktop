import { afterEach, describe, expect, it } from "vitest";
import { canGoBack, goBack, nextStack, pageStack } from "./navigation";
import { navigate, ui } from "./ui";

afterEach(() => navigate("home"));

describe("nextStack", () => {
  it("starts over at a tab, pushes a page, and pops back to a page already open", () => {
    expect(nextStack(["home"], "activity")).toEqual(["activity"]);
    expect(nextStack(["home"], "pay")).toEqual(["home", "pay"]);
    expect(nextStack(["more", "settings", "tools"], "settings")).toEqual(["more", "settings"]);
    expect(nextStack(["more", "settings"], "more")).toEqual(["more"]);
  });
});

describe("goBack", () => {
  it("pops a page, then returns from another tab to Home, then has nothing to do", () => {
    ui.set({ more: true });
    navigate("settings", { settingsTab: "security" });
    expect(pageStack()).toEqual(["more", "settings"]);
    expect(goBack()).toBe(true);
    expect(ui.get().more).toBe(true);
    expect(goBack()).toBe(true);
    expect(ui.get()).toMatchObject({ route: "home", more: false });
    expect(canGoBack()).toBe(false);
    expect(goBack()).toBe(false);
  });

  it("keeps a page a leave guard holds", () => {
    navigate("pay");
    expect(pageStack()).toEqual(["home", "pay"]);
    navigate("receive");
    expect(pageStack()).toEqual(["home", "pay", "receive"]);
    goBack();
    expect(ui.get().route).toBe("pay");
  });
});
