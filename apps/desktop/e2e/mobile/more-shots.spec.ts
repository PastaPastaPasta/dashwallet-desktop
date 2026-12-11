import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type Page } from "@playwright/test";
import { THEMES } from "../helpers";
import { fromMore, openPhone, settle } from "./phone";

// Everything behind More on a phone, light and dark, written as PNGs for review:
// DW_MORE_SHOTS=<dir> writes <dir>/<theme>/NN-name.png. Without it the spec only walks the screens.

const OUT = process.env.DW_MORE_SHOTS;
const FILTER = process.env.DW_MORE_FILTER;

type Shot = { name: string; scenario?: string; extra?: string; go: (page: Page) => Promise<void> };

const settings = (tab: string) => async (p: Page) => {
  await fromMore(p, `settings-${tab}`);
  await p.getByTestId("page-settings").waitFor();
};
const tools = (tab: string, ready: string) => async (p: Page) => {
  await fromMore(p, `tools-${tab}`);
  await p.getByTestId(ready).first().waitFor();
};
const turnOn = async (p: Page, id: string) => {
  await fromMore(p, "settings-general");
  await p.getByTestId(id).check();
  await p.getByTestId("compact-back").tap();
};

const SHOTS: Shot[] = [
  { name: "01-more", go: async (p) => void (await p.getByTestId("tab-more").tap()) },
  { name: "02-settings-general", go: settings("general") },
  { name: "03-settings-security", go: settings("security") },
  { name: "04-settings-wallets", go: settings("wallets") },
  { name: "05-settings-coinjoin", go: settings("coinjoin") },
  { name: "06-settings-backups", go: settings("backups") },
  { name: "07-settings-advanced", go: settings("advanced") },
  { name: "08-settings-about", go: settings("about") },
  { name: "10-coinjoin", go: async (p) => void (await fromMore(p, "coinJoin")) },
  { name: "11-coinjoin-mixing", scenario: "coinjoin-mixing", go: async (p) => void (await fromMore(p, "coinJoin")) },
  { name: "20-swap", go: async (p) => void (await fromMore(p, "swap")) },
  {
    name: "30-explore",
    extra: "&network=mainnet",
    go: async (p) => {
      await turnOn(p, "settings-gift-cards-piggycards");
      await fromMore(p, "explore");
      await p.locator(".gift-panel").first().waitFor();
    },
  },
  {
    name: "40-walletconnect",
    extra: "&network=testnet",
    go: async (p) => {
      await turnOn(p, "settings-walletconnect-toggle");
      await fromMore(p, "walletConnect");
      await p.getByTestId("walletconnect-pair-card").waitFor();
    },
  },
  { name: "50-masternodes", scenario: "mn-list", go: async (p) => void (await fromMore(p, "masternodes")) },
  {
    name: "51-governance",
    scenario: "governance",
    go: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("masternodes-tabs-governance").tap();
      await p.getByTestId("governance-clock").waitFor();
    },
  },
  {
    name: "52-governance-list",
    scenario: "governance",
    go: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("masternodes-tabs-governance").tap();
      await p.getByTestId("proposal-list").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "53-names",
    scenario: "governance",
    go: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("masternodes-tabs-names").tap();
    },
  },
  { name: "60-tools-information", go: tools("information", "tools-information") },
  { name: "61-tools-console", go: tools("console", "page-tools") },
  { name: "62-tools-peers", go: tools("peers", "peers-table") },
  { name: "63-tools-repair", go: tools("repair", "page-tools") },
  { name: "64-tools-address-book", go: tools("addressBook", "page-tools") },
  { name: "65-tools-sign-verify", go: tools("signVerify", "page-tools") },
  { name: "66-tools-psbt", go: tools("psbt", "page-tools") },
  { name: "67-tools-coin-selection", go: tools("coinSelection", "coin-table") },
];

for (const theme of THEMES) {
  for (const shot of SHOTS) {
    if (FILTER && !shot.name.includes(FILTER)) continue;
    test(`More ▸ ${shot.name}, ${theme}`, async ({ page }, info) => {
      if (process.env.DW_MORE_TALL) await page.setViewportSize({ width: page.viewportSize()!.width, height: Number(process.env.DW_MORE_TALL) });
      await openPhone(page, shot.scenario ?? "funded", theme, shot.extra ?? "");
      await shot.go(page);
      await settle(page);
      await page.waitForTimeout(300);
      if (!OUT || info.project.name !== (process.env.DW_SHOT_PROJECT ?? "iphone-webkit")) return;
      const dir = join(OUT, theme);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${shot.name}.png`), fullPage: false });
    });
  }
}
