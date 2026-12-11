import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { THEMES, type Theme } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// Explore on a phone: More ▸ Explore, the directory's consent, the merchant list and its sheet,
// filters, ATMs, Buy Dash and the Gift cards consent, each checked for sideways overflow.
// DW_EXPLORE_SHOTS=<dir> writes <dir>/<theme>/NN-name-<width>.png from the WebKit and Android
// projects.

const OUT = process.env.DW_EXPLORE_SHOTS;

async function shot(page: Page, theme: Theme, name: string, project: string) {
  await settle(page);
  expect.soft(await horizontalOverflow(page), name).toEqual([]);
  if (!OUT || project === "iphone-chromium") return;
  const dir = join(OUT, theme);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${page.viewportSize()!.width}.png`) });
}

async function openExplore(page: Page, theme: Theme, network = "mainnet") {
  await openPhone(page, "funded", theme, `&network=${network}`);
  await fromMore(page, "explore");
  await page.getByTestId("page-explore").waitFor();
}

async function tabTo(page: Page, name: string) {
  await page.getByTestId("explore-tabs").getByRole("tab", { name }).tap();
}

async function chooseNewYork(page: Page, bar: string) {
  await page.getByTestId(bar).tap();
  await page.getByTestId("explore-place-input").fill("New");
  await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).tap();
}

for (const theme of THEMES) {
  test(`Where to Spend on a phone (${theme})`, async ({ page }, info) => {
    const p = info.project.name;
    await openExplore(page, theme);
    await expect(page.getByTestId("explore-setup")).toBeVisible();
    await shot(page, theme, "01-consent", p);
    await page.getByTestId("explore-agree").tap();
    await page.getByTestId("explore-need-place").waitFor();
    await shot(page, theme, "02-need-place", p);
    await page.getByTestId("explore-set-place").tap();
    await page.getByTestId("explore-place-input").fill("New");
    await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).waitFor();
    await shot(page, theme, "03-place-sheet", p);
    await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).tap();
    await expect(page.getByTestId("explore-merchant-row").first()).toBeVisible();
    // No split view on a phone: the list alone, and a row opens the merchant in a sheet.
    await expect(page.getByTestId("explore-detail-pane")).toHaveCount(0);
    await shot(page, theme, "04-nearby", p);
    await page.getByTestId("explore-merchant-row").filter({ hasText: "Hudson Market" }).tap();
    const sheet = page.getByTestId("explore-merchant-sheet");
    await expect(sheet.getByTestId("explore-detail")).toBeVisible();
    await expect(sheet.getByTestId("explore-buy-gift-card")).toBeInViewport();
    await shot(page, theme, "05-merchant", p);
    await sheet.getByRole("button", { name: "Close" }).first().tap();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId("explore-filters").tap();
    await page.getByTestId("explore-filter-sheet").waitFor();
    await shot(page, theme, "06-filters", p);
    await page.getByTestId("explore-filter-payment").getByRole("button", { name: "Pay with Dash" }).tap();
    await page.getByTestId("explore-filter-apply").tap();
    await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Hudson Market" })).toHaveCount(0);
    await page.getByTestId("explore-scope-online").tap();
    await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Cloudline VPN" })).toBeVisible();
    await shot(page, theme, "07-online", p);
  });

  test(`ATMs, Buy Dash and Gift cards on a phone (${theme})`, async ({ page }, info) => {
    const p = info.project.name;
    await openExplore(page, theme);
    await tabTo(page, "ATMs");
    await page.getByTestId("explore-agree").tap();
    await page.getByTestId("explore-footer").waitFor();
    await chooseNewYork(page, "explore-atm-location");
    await expect(page.getByTestId("explore-atm-row").first()).toBeVisible();
    await shot(page, theme, "08-atms", p);
    await page.getByTestId("explore-atm-row").first().tap();
    await expect(page.getByTestId("explore-atm-sheet")).toBeVisible();
    await shot(page, theme, "09-atm", p);
    await page.getByTestId("explore-atm-sheet").getByRole("button", { name: "Close" }).first().tap();
    await tabTo(page, "Buy Dash");
    await expect(page.getByTestId("explore-buy-swap")).toBeVisible();
    await shot(page, theme, "10-buy", p);
    await tabTo(page, "Gift cards");
    await expect(page.getByTestId("explore-gift-consent")).toBeVisible();
    await shot(page, theme, "11-gift-consent", p);
    await page.getByTestId("explore-gift-agree").tap();
    await expect(page.getByTestId("explore-gift-consent")).toHaveCount(0);
    await expect(page.getByRole("searchbox", { name: "Search merchants" })).toBeVisible();
    await shot(page, theme, "12-gift-cards", p);
  });
}

test("testnet's Buy Dash shows the faucet on a phone", async ({ page }, info) => {
  await openExplore(page, "dark", "testnet");
  await tabTo(page, "Buy Dash");
  await expect(page.getByTestId("explore-buy-faucet")).toBeVisible();
  await shot(page, "dark", "13-buy-testnet", info.project.name);
});
