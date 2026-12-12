import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// Every Settings page and the app's pickers on a phone, written as PNGs for review:
// DW_SETTINGS_SHOTS=<dir> writes <dir>/<variant>/NN-name.png, the variants iOS (iphone-chromium,
// 390x844 and an iPhone SE's 375x667) and Android (android-chromium, 360x740 and 360x640), light
// and dark. Without it the spec only walks the screens and checks nothing scrolls sideways.

const OUT = process.env.DW_SETTINGS_SHOTS;
const FILTER = process.env.DW_SETTINGS_FILTER;

type Shot = { name: string; scenario?: string; extra?: string; go: (page: Page) => Promise<void>; scroll?: boolean; fullSizeOnly?: boolean };

const settings = (tab: string) => async (p: Page) => {
  await fromMore(p, `settings-${tab}`);
  await p.getByTestId("page-settings").waitFor();
};
const open = (tab: string, row: string, sheet: string) => async (p: Page) => {
  await settings(tab)(p);
  await p.getByTestId(row).tap();
  await p.getByTestId(sheet).waitFor();
};

/** Bitrefill on (Settings ▸ Advanced on a phone; General before it moved), then the Stores filters, where its country is. */
async function giftCards(p: Page) {
  await fromMore(p, "settings-advanced");
  let toggle = p.getByTestId("settings-gift-cards-bitrefill");
  await toggle.or(p.getByTestId("identities-page")).first().waitFor();
  if (!(await toggle.isVisible())) {
    await p.getByTestId("compact-back").tap();
    await fromMore(p, "settings-general");
    toggle = p.getByTestId("settings-gift-cards-bitrefill");
  }
  await toggle.check();
  await p.getByTestId("compact-back").tap();
  await fromMore(p, "explore");
  await p.getByTestId("page-explore").waitFor();
  await p.getByTestId("explore-filters").tap();
  await p.getByTestId("gift-country-select").waitFor();
}

const SHOTS: Shot[] = [
  {
    name: "01-settings-list",
    go: async (p) => {
      await p.getByTestId("tab-more").tap();
      await p.getByTestId("more-settings").tap();
      await p.getByTestId("more-list-settings").waitFor();
    },
  },
  { name: "02-general", scenario: "fiat", go: settings("general") },
  { name: "03-general-language", scenario: "fiat", go: open("general", "settings-language-row", "settings-language-row-sheet") },
  { name: "03b-general-currency", scenario: "fiat", go: open("general", "settings-currency-fold", "settings-currency-fold-sheet") },
  {
    name: "03c-general-currency-search",
    scenario: "fiat",
    go: async (p) => {
      await open("general", "settings-currency-fold", "settings-currency-fold-sheet")(p);
      await p.getByTestId("settings-currency-search").fill("eur");
    },
  },
  { name: "04-advanced", scenario: "fiat", go: settings("advanced") },
  {
    name: "20-date-days",
    go: async (p) => {
      await fromMore(p, "tools-repair");
      await p.getByTestId("repair-birth-day").scrollIntoViewIfNeeded();
      await p.getByTestId("repair-birth-day").tap();
      await p.getByTestId("repair-birth-day-sheet").waitFor();
    },
  },
  {
    name: "21-date-years",
    go: async (p) => {
      await fromMore(p, "tools-repair");
      await p.getByTestId("repair-birth-day").scrollIntoViewIfNeeded();
      await p.getByTestId("repair-birth-day").tap();
      await p.getByTestId("repair-birth-day-title").tap();
    },
  },
  { name: "04b-advanced-network", scenario: "fiat", go: open("advanced", "settings-network-choice-row", "settings-network-choice-row-sheet") },
  {
    name: "04d-network-switching",
    fullSizeOnly: true,
    go: async (p) => {
      await settings("advanced")(p);
      const row = p.getByTestId("settings-network-choice-row");
      if (await row.isVisible()) await row.tap();
      await p.getByTestId("settings-network-choice-mainnet").tap();
      await p.evaluate(() => void window.__dwFixture!.hold("switch_network"));
      await p.getByTestId("network-switch-confirm").tap();
      await p.getByTestId("network-switching").waitFor();
    },
  },
  { name: "04c-advanced-look-up", go: open("advanced", "identities-look-up", "identities-look-up-sheet") },
  { name: "05-advanced-scrolled", scenario: "fiat", go: settings("advanced"), scroll: true },
  { name: "06-security", go: settings("security") },
  { name: "06b-security-scrolled", go: settings("security"), scroll: true },
  { name: "07-security-auto-lock", go: open("security", "settings-auto-lock", "settings-auto-lock-sheet") },
  { name: "08-security-passphrase", extra: "&unlock=passphrase", go: settings("security") },
  { name: "09-wallets", go: settings("wallets") },
  { name: "10-wallets-two", scenario: "two-wallets", go: settings("wallets") },
  { name: "10b-wallets-two-scrolled", scenario: "two-wallets", go: settings("wallets"), scroll: true },
  { name: "11-backups", go: settings("backups") },
  { name: "12-backups-keep", go: open("backups", "settings-backup-keep", "settings-backup-keep-sheet") },
  { name: "13-coinjoin-settings", go: settings("coinjoin") },
  { name: "14-about", go: settings("about") },
  { name: "15-about-version", go: open("about", "settings-about-version", "settings-about-version-sheet") },
  {
    name: "16-help",
    go: async (p) => {
      await p.getByTestId("tab-more").tap();
      await p.getByTestId("more-help").tap();
      await p.getByTestId("more-list-help").waitFor();
    },
  },
  {
    name: "17-support-kind",
    go: async (p) => {
      await fromMore(p, "help-contact");
      await p.getByTestId("contact-support-kind").tap();
      await p.getByTestId("contact-support-kind-menu").waitFor();
    },
  },
  { name: "18-gift-cards", extra: "&network=mainnet", go: giftCards },
  {
    name: "19-gift-country",
    extra: "&network=mainnet",
    go: async (p) => {
      await giftCards(p);
      await p.getByTestId("gift-country-select").tap();
      await p.getByTestId("gift-country-select-menu").waitFor();
    },
  },
];

const VARIANTS = [
  { project: "iphone-chromium", os: "ios" as const, size: null, label: "ios" },
  { project: "iphone-chromium", os: "ios" as const, size: { width: 375, height: 667 }, label: "se" },
  { project: "android-chromium", os: "android" as const, size: null, label: "android" },
  { project: "android-chromium", os: "android" as const, size: { width: 360, height: 640 }, label: "640" },
];

for (const shot of SHOTS.filter((s) => !FILTER || s.name.includes(FILTER)))
  for (const theme of ["light", "dark"] as const)
    test(`settings ${shot.name} (${theme})`, async ({ page }, info) => {
      const variants = VARIANTS.filter((v) => v.project === info.project.name && (v.size === null || (theme === "light" && !shot.fullSizeOnly)));
      test.skip(variants.length === 0, "shot from iphone-chromium and android-chromium");
      for (const v of variants) {
        if (v.size) await page.setViewportSize(v.size);
        await openPhone(page, shot.scenario ?? "funded", theme, shot.extra ?? "", v.os);
        await shot.go(page);
        await settle(page);
        expect.soft(await horizontalOverflow(page), `${shot.name} ${v.label}`).toEqual([]);
        if (shot.scroll) {
          await page.evaluate(() => {
            for (const m of document.querySelectorAll<HTMLElement>(".app-body > main")) m.scrollTo({ top: m.scrollHeight, behavior: "auto" });
          });
          await settle(page);
        }
        if (!OUT) continue;
        const dir = join(OUT, v.size ? v.label : `${v.label}-${theme}`);
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: join(dir, `${shot.name}.png`) });
      }
    });
