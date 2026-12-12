import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Route, ToolsTab } from "../../src/api/generated/types";
import type { SettingsTab } from "../../src/app/ui";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// Every route, Settings tab and Tools tab in the phone layout: reachable from the tab bar or More,
// and nothing wider than the screen. DW_MOBILE_SHOTS=<dir> also writes <dir>/routes/<name>.png.

const OUT = process.env.DW_MOBILE_SHOTS;

const navigate = (page: Page, route: Route) => page.evaluate((r) => window.__dwFixture!.shellCommand({ kind: "navigate", route: r }), route);

type Case = { name: string; scenario?: string; extra?: string; open: (page: Page) => Promise<void> };

const ROUTES: Case[] = [
  ...(["home", "pay", "receive", "activity", "coinJoin", "swap", "notifications", "marketplace"] as Route[]).map((route) => ({
    name: route,
    open: async (p: Page) => {
      await navigate(p, route);
      await p.getByTestId(`page-${route}`).waitFor();
    },
  })),
  ...(["contacts", "profile"] as Route[]).map((route) => ({
    name: route,
    scenario: "dashpay-registered",
    open: async (p: Page) => {
      await navigate(p, route);
      await p.getByTestId(`page-${route}`).waitFor();
    },
  })),
  { name: "joinDashPay", open: async (p) => void (await fromMore(p, "joinDashPay"), await p.getByTestId("page-joinDashPay").waitFor()) },
  {
    name: "masternodes",
    scenario: "mn-list",
    open: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("page-masternodes").waitFor();
    },
  },
  {
    name: "governance",
    scenario: "governance",
    open: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("page-masternodes").waitFor();
    },
  },
  {
    name: "explore",
    extra: "&network=mainnet",
    open: async (p) => {
      await fromMore(p, "settings-advanced");
      await p.getByTestId("settings-gift-cards-piggycards").check();
      await navigate(p, "explore");
      await p.getByTestId("page-explore").waitFor();
    },
  },
  {
    name: "walletConnect",
    extra: "&network=testnet",
    open: async (p) => {
      await fromMore(p, "settings-advanced");
      await p.getByTestId("settings-walletconnect-toggle").check();
      await navigate(p, "walletConnect");
      await p.getByTestId("page-walletConnect").waitFor();
    },
  },
  ...(["general", "security", "wallets", "coinjoin", "backups", "advanced", "about"] as SettingsTab[]).map((tab) => ({
    name: `settings-${tab}`,
    open: async (p: Page) => {
      await fromMore(p, `settings-${tab}`);
      await p.getByTestId("page-settings").waitFor();
    },
  })),
  ...(["information", "console", "peers", "repair", "addressBook", "signVerify", "psbt", "coinSelection"] as ToolsTab[]).map((tab) => ({
    name: `tools-${tab}`,
    open: async (p: Page) => {
      await fromMore(p, `tools-${tab}`);
      await p.getByTestId("page-tools").waitFor();
    },
  })),
];

/** The one native control a phone keeps on purpose: the profile picture's zoom, a range the app styles. */
const KNOWN_NATIVE = ["edit-profile-crop-zoom"];

/** The engine's own controls a phone page still shows: a native select, a date, time, range, colour
 * or file field (each has the app's own on a phone). */
const nativeControls = (page: Page) =>
  page.evaluate((known) =>
    [...document.querySelectorAll<HTMLElement>('select, input:is([type="date"], [type="time"], [type="datetime-local"], [type="month"], [type="week"], [type="range"], [type="color"], [type="file"])')]
      .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden")
      .filter((el) => !known.includes(el.dataset.testid ?? ""))
      .map((el) => `${el.tagName.toLowerCase()}${el.getAttribute("type") ? `[type=${el.getAttribute("type")}]` : ""} ${el.dataset.testid ?? el.className}`),
  KNOWN_NATIVE);

for (const c of ROUTES) {
  test(`${c.name} fits the phone's width`, async ({ page }, info) => {
    await openPhone(page, c.scenario ?? "funded", "light", c.extra ?? "");
    await c.open(page);
    await settle(page);
    if (OUT && info.project.name === (process.env.DW_SHOT_PROJECT ?? "android-chromium")) {
      mkdirSync(join(OUT, "routes"), { recursive: true });
      await page.screenshot({ path: join(OUT, "routes", `${c.name}.png`), fullPage: false });
    }
    expect.soft(await horizontalOverflow(page)).toEqual([]);
    expect.soft(await nativeControls(page), "native controls").toEqual([]);
    // A stacked page has its back button; a tab root has the tab bar.
    await expect(page.locator('[data-testid="compact-back"], [data-testid="tab-bar"]').first()).toBeVisible();
  });
}
