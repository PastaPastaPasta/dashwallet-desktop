import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { THEMES } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// The More hub, its Settings pages and the top bar's leading slot on a phone, written as PNGs for
// review: DW_HUB_SHOTS=<dir> writes <dir>/{light,dark}/NN-name.png from iphone-webkit (390x844) and
// <dir>/360/NN-name.png from android-chromium (360x740). Without it the spec only walks the screens.

const OUT = process.env.DW_HUB_SHOTS;
const FILTER = process.env.DW_HUB_FILTER;

type Shot = { name: string; scenario?: string; go: (page: Page) => Promise<void>; scroll?: boolean };

const settings = (tab: string) => async (p: Page) => {
  await fromMore(p, `settings-${tab}`);
  await p.getByTestId("page-settings").waitFor();
};

const SHOTS: Shot[] = [
  { name: "01-more", go: async (p) => void (await p.getByTestId("tab-more").tap()) },
  { name: "01-more-scrolled", go: async (p) => void (await p.getByTestId("tab-more").tap()), scroll: true },
  { name: "01b-more-joined", scenario: "fiat-contacts", go: async (p) => void (await p.getByTestId("tab-more").tap()) },
  {
    name: "01c-more-advanced",
    go: async (p) => {
      await p.getByTestId("tab-more").tap();
      const advanced = p.getByTestId("more-advanced-toggle");
      if (await advanced.isVisible()) await advanced.tap();
    },
    scroll: true,
  },
  {
    name: "01d-more-settings",
    go: async (p) => {
      await p.getByTestId("tab-more").tap();
      const s = p.getByTestId("more-settings");
      if (await s.isVisible()) await s.tap();
    },
  },
  {
    name: "01e-more-help",
    go: async (p) => {
      await p.getByTestId("tab-more").tap();
      const s = p.getByTestId("more-help");
      if (await s.isVisible()) await s.tap();
    },
  },
  { name: "02-settings-general", scenario: "fiat-contacts", go: settings("general") },
  { name: "02-settings-general-scrolled", scenario: "fiat-contacts", go: settings("general"), scroll: true },
  {
    name: "02b-settings-general-picker",
    scenario: "fiat-contacts",
    go: async (p) => {
      await settings("general")(p);
      const row = p.getByTestId("settings-theme-row");
      if (await row.isVisible()) {
        await row.tap();
        await p.getByTestId("settings-theme-row-sheet").waitFor();
      }
    },
  },
  { name: "04-settings-wallets", go: settings("wallets") },
  { name: "04b-settings-wallets-two", scenario: "two-wallets", go: settings("wallets") },
  { name: "05-settings-coinjoin", go: settings("coinjoin") },
  { name: "05-settings-coinjoin-scrolled", go: settings("coinjoin"), scroll: true },
  { name: "08-settings-about", go: settings("about") },
  { name: "08-settings-about-scrolled", go: settings("about"), scroll: true },
  {
    name: "08b-settings-licenses",
    go: async (p) => {
      await settings("about")(p);
      const row = p.getByTestId("settings-about-licenses");
      if (await row.isVisible()) {
        await row.tap();
        await p.getByTestId("settings-licenses").waitFor();
      }
    },
  },
  { name: "11-home", go: async (p) => void (await p.getByTestId("hero").waitFor()) },
  { name: "11b-home-joined", scenario: "fiat-contacts", go: async (p) => void (await p.getByTestId("hero").waitFor()) },
  { name: "11c-home-two-wallets", scenario: "two-wallets", go: async (p) => void (await p.getByTestId("hero").waitFor()) },
  {
    name: "14-wallet-menu",
    scenario: "two-wallets",
    go: async (p) => {
      await p.getByTestId("toolbar-wallet-picker").tap();
      await p.getByTestId("toolbar-wallet-menu").waitFor();
    },
  },
];

for (const theme of THEMES) {
  for (const shot of SHOTS) {
    if (FILTER && !shot.name.includes(FILTER)) continue;
    test(`More hub ▸ ${shot.name}, ${theme}`, async ({ page }, info) => {
      const project = info.project.name;
      if (OUT && !(project === "iphone-webkit" || (project === "android-chromium" && theme === "light"))) test.skip();
      await openPhone(page, shot.scenario ?? "funded", theme);
      await shot.go(page);
      await settle(page);
      if (shot.scroll) {
        await page.evaluate(() => {
          for (const m of document.querySelectorAll<HTMLElement>(".app-body > main")) m.scrollTo({ top: m.scrollHeight, behavior: "auto" });
        });
        await settle(page);
      }
      expect(await horizontalOverflow(page)).toEqual([]);
      if (!OUT) return;
      const dir = join(OUT, project === "android-chromium" ? "360" : theme);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${shot.name}.png`), fullPage: false });
    });
  }
}
