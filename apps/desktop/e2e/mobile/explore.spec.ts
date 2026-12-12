import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { stubMapTiles, THEMES, type Theme } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// Spend & buy on a phone: the directory (no question), Stores with its map over the list, a pin
// opening its merchant, filters, ATMs with their map, Buy Dash, and gift cards as merchants in Stores,
// each checked for sideways overflow. The map's tiles are stubbed (helpers.ts `stubMapTiles`;
// DW_LIVE_TILES=1 loads the real ones for screenshots). DW_EXPLORE_SHOTS=<dir> writes
// <dir>/<theme>/NN-name-<width>.png from the WebKit and Android projects.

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
  await stubMapTiles(page);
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
    await expect(page.getByTestId("explore-agree")).toHaveCount(0);
    await page.getByTestId("explore-need-place").waitFor();
    await shot(page, theme, "02-need-place", p);
    await page.getByTestId("explore-set-place").tap();
    await page.getByTestId("explore-place-input").fill("New");
    await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).waitFor();
    await shot(page, theme, "03-place-sheet", p);
    await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).tap();
    await expect(page.getByTestId("explore-merchant-row").first()).toBeVisible();
    // No split view on a phone: the map over the list, and a row or a pin opens the merchant in a sheet.
    await expect(page.getByTestId("explore-detail-pane")).toHaveCount(0);
    await expect(page.getByTestId("explore-map")).toHaveAttribute("data-state", "ready");
    await expect(page.locator('[data-testid="explore-map-pin"], [data-testid="explore-map-group"]').first()).toBeVisible();
    await shot(page, theme, "04-nearby", p);
    await page.locator('[data-testid="explore-map-pin"][aria-label="Paragon Cinemas"]').tap();
    await expect(page.getByTestId("explore-merchant-sheet")).toContainText("Paragon Cinemas");
    await page.getByTestId("explore-merchant-sheet").getByRole("button", { name: "Close" }).first().tap();
    await expect(page.getByTestId("explore-merchant-sheet")).toHaveCount(0);
    await page.getByTestId("explore-merchant-row").filter({ hasText: "Hudson Market" }).tap();
    const sheet = page.getByTestId("explore-merchant-sheet");
    await expect(sheet.getByTestId("explore-detail")).toBeVisible();
    await expect(sheet.getByTestId("explore-buy-gift-card")).toBeInViewport();
    await expect(sheet.getByTestId("explore-seller").first().getByRole("img", { name: "CTX" })).toBeVisible();
    await expect(sheet.getByTestId("explore-seller").first()).toContainText("Best");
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
    await page.getByTestId("explore-footer").waitFor();
    await chooseNewYork(page, "explore-atm-location");
    await expect(page.getByTestId("explore-atm-row").first()).toBeVisible();
    await expect(page.getByTestId("explore-atm-map")).toHaveAttribute("data-state", "ready");
    await shot(page, theme, "08-atms", p);
    await page.getByTestId("explore-atm-row").first().tap();
    await expect(page.getByTestId("explore-atm-sheet")).toBeVisible();
    await shot(page, theme, "09-atm", p);
    await page.getByTestId("explore-atm-sheet").getByRole("button", { name: "Close" }).first().tap();
    await tabTo(page, "Buy Dash");
    await expect(page.getByTestId("explore-buy-swap")).toBeVisible();
    await shot(page, theme, "10-buy", p);
    await expect(page.getByTestId("explore-buy")).not.toContainText("Opening one copies");
    // No Gift cards tab: gift cards are merchants in Stores.
    await expect(page.getByTestId("explore-tabs").getByRole("tab")).toHaveText(["Stores", "ATMs", "Buy Dash"]);
    await tabTo(page, "Stores");
    await page.getByTestId("explore-scope-all").tap();
    const corner = page.locator('[data-testid="explore-merchant-row"][data-gift-key="corner roast coffee"]');
    await expect(corner).toContainText("Gift card");
    await expect(corner).toContainText("Save 6.5%");
    await shot(page, theme, "11-stores-all", p);
    await corner.tap();
    await expect(page.getByTestId("gift-purchase-pane")).toBeVisible();
    await expect(page.getByTestId("explore-tabs")).toBeHidden();
    await shot(page, theme, "12-gift-buy", p);
    await page.getByTestId("compact-back").tap();
    await page.getByTestId("explore-my-cards").tap();
    await expect(page.getByTestId("gift-orders-empty")).toBeVisible();
    await shot(page, theme, "13-my-gift-cards", p);
    await page.getByTestId("compact-back").tap();
    await expect(page.getByTestId("explore-merchants")).toBeVisible();
  });
}

test("the money sheet's Gift cards opens Stores on what sells gift cards", async ({ page }) => {
  await stubMapTiles(page);
  await openPhone(page, "funded", "light", "&network=mainnet");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-giftCards").tap();
  await page.getByTestId("page-explore").waitFor();
  await expect(page.getByTestId("explore-scope-all")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("explore-filters")).toContainText("1");
  const rows = page.getByTestId("explore-merchant-row");
  await expect(rows.first()).toBeVisible();
  for (const text of await rows.allInnerTexts()) expect(text).toContain("Gift card");
  await expect(rows.filter({ hasText: "Dash accepted" })).toHaveCount(0);
});

test("testnet's Buy Dash shows the faucet on a phone", async ({ page }, info) => {
  await openExplore(page, "dark", "testnet");
  await tabTo(page, "Buy Dash");
  await expect(page.getByTestId("explore-buy-faucet")).toBeVisible();
  await shot(page, "dark", "14-buy-testnet", info.project.name);
});
