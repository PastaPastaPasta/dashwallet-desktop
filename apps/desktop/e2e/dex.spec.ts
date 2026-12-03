import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fixtureUrl, THEMES } from "./helpers";

const SHOTS_DIR = process.env.DW_DEX_SHOTS_DIR || "";

async function shot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`) });
}

for (const theme of THEMES) {
  test(`Swap portal, Sell flow, and Buy deposit QR work cleanly (${theme})`, async ({ page }) => {
    await page.goto(fixtureUrl("funded", theme, "&network=mainnet"));
    await expect(page.getByTestId("sidebar-swap")).toBeVisible();
    await page.getByTestId("sidebar-swap").click();

    await expect(page.getByTestId("dex-portal")).toBeVisible();
    await expect(page.getByTestId("dex-start-buy")).toBeEnabled();
    await expect(page.getByTestId("dex-start-sell")).toBeEnabled();
    await shot(page, `dex-portal-${theme}`);

    // Sell Dash step 1: amount & asset picker (no layout shift when quote loads, leading-decimal ".1", proper asset+network icons)
    await page.getByTestId("dex-start-sell").click();
    await expect(page.getByTestId("dex-sell-flow")).toBeVisible();
    const sellSearch = page.getByLabel("Search by symbol, name, or network");
    await expect(sellSearch).toBeVisible();
    const sellSearchTopBefore = (await sellSearch.boundingBox())!.y;
    await page.getByTestId("dex-sell-amount").fill(".1");
    await expect(page.getByTestId("dex-sell-amount")).toHaveAttribute("aria-invalid", "false");
    await expect(page.getByTestId("dex-sell-dry-quote")).toBeVisible();
    const sellSearchTopAfter = (await sellSearch.boundingBox())!.y;
    expect(Math.abs(sellSearchTopAfter - sellSearchTopBefore)).toBeLessThanOrEqual(2);
    await page.getByTestId("dex-sell-amount").fill("1.5");
    await expect(page.getByTestId("dex-sell-dry-quote")).toBeVisible();
    await expect(page.locator('[data-asset-symbol="BTC"][data-asset-chain="BTC"]').first()).toBeVisible();
    await shot(page, `dex-sell-amount-${theme}`);

    // Sell Dash step 2 & 3 -> Confirm & broadcast
    await page.getByTestId("dex-sell-next-dest").click();
    await page.getByTestId("dex-sell-address").fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await page.getByTestId("dex-sell-next-review").click();
    await expect(page.getByTestId("dex-sell-summary-line")).toContainText("1.5 DASH");
    await expect(page.getByTestId("dex-sell-confirm")).toBeEnabled();
    await shot(page, `dex-sell-review-${theme}`);

    await page.getByTestId("dex-sell-confirm").click();
    await expect(page.getByTestId("pay-confirm")).toBeVisible();
    await expect(page.getByTestId("pay-confirm-unsigned")).toHaveCount(0);
    const pass = page.getByTestId("pay-confirm-passphrase");
    if (await pass.isVisible()) await pass.fill("demo");
    await page.getByTestId("pay-confirm-send").click();
    await expect(page.getByTestId("pay-result-sent")).toBeVisible();
    await page.getByTestId("pay-result-close").click();
    await expect(page.getByTestId("dex-order-detail")).toBeVisible();

    // Buy Dash: searching "btc" finds BTC, no layout shift when quote loads, and creates cohesive deposit progress
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByTestId("dex-start-buy").click();
    await expect(page.getByTestId("dex-buy-flow")).toBeVisible();
    const buySearch = page.getByLabel("Search by symbol, name, or network");
    await buySearch.fill("btc");
    await expect(page.getByTestId("dex-asset-BTC.BTC")).toBeVisible();
    const buySearchTopBefore = (await buySearch.boundingBox())!.y;
    await page.getByTestId("dex-buy-amount").fill("0.01");
    await expect(page.getByTestId("dex-buy-dry-quote")).toBeVisible();
    const buySearchTopAfter = (await buySearch.boundingBox())!.y;
    expect(Math.abs(buySearchTopAfter - buySearchTopBefore)).toBeLessThanOrEqual(2);
    await shot(page, `dex-buy-amount-${theme}`);

    await page.getByTestId("dex-buy-next-refund").click();
    await page.getByTestId("dex-buy-refund").fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await page.getByTestId("dex-buy-create-order").click();
    await expect(page.getByTestId("dex-buy-deposit")).toBeVisible();
    await expect(page.getByTestId("dex-buy-progress")).toBeVisible();
    await expect(page.getByTestId("dex-buy-qr")).toBeVisible();
    await shot(page, `dex-buy-deposit-${theme}`);

    // Receiving the Dash payout via InstantSend triggers historyChanged and marks the Buy order Completed automatically
    await page.evaluate(() => {
      const f = (window as unknown as { __dwFixture: { receivePayment: (duffs: number, walletId?: string, to?: string) => string } }).__dwFixture;
      // 0.01 BTC at $95,000 / $32.50 * 0.994 ≈ 29.055385 DASH
      f.receivePayment(2_905_538_500, undefined, "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T");
    });
    await expect(page.getByTestId("dex-buy-deposit")).toHaveCount(0);
    await expect(page.getByTestId("dex-order-detail")).toBeVisible();
    await expect(page.getByTestId("dex-buy-progress")).toBeVisible();
    await expect(page.getByTestId("dex-buy-completed")).toBeVisible();
    await expect(page.getByTestId("dex-order-detail")).toContainText("Completed");
    await expect(page.getByTestId("dex-order-detail")).toContainText("29.055385 DASH");

    // Activity links both the Buy receive row and the Sell send row to their Swaps and opens via "View swap"
    await page.getByTestId("sidebar-activity").click();
    const linkedSellRow = page.locator("button.tx-row", { hasText: "Swapping DASH →" }).first();
    await expect(linkedSellRow).toBeVisible();
    await expect(linkedSellRow).toContainText("Swap");
    const linkedRow = page.locator("button.tx-row", { hasText: "Swapped 0.01 BTC → DASH" }).first();
    await expect(linkedRow).toBeVisible();
    await expect(linkedRow).toContainText("Swap");
    await linkedRow.click();
    await expect(page.getByTestId("tx-detail-swap")).toBeVisible();
    await expect(page.getByTestId("tx-detail-swap")).toContainText("0.01 BTC → 29.055385 DASH");
    await page.getByTestId("tx-detail-view-swap").click();
    await expect(page.getByTestId("dex-order-detail")).toBeVisible();
    await expect(page.getByTestId("dex-buy-completed")).toBeVisible();
  });

  test(`Pay detects external crypto address and hands off pre-filled into Swap (${theme})`, async ({ page }) => {
    await page.goto(fixtureUrl("funded", theme, "&network=mainnet"));
    await page.getByTestId("sidebar-pay").click();
    await page.getByTestId("pay-address").fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await expect(page.getByTestId("pay-external-banner")).toBeVisible();
    await expect(page.getByTestId("pay-external-banner")).toContainText("Bitcoin (BTC)");

    await page.getByTestId("pay-amount").fill("0.5");
    await expect(page.getByTestId("pay-continue-dex")).toBeEnabled();
    await shot(page, `pay-external-handoff-${theme}`);

    await page.getByTestId("pay-continue-dex").click();
    await expect(page.getByTestId("dex-sell-review")).toBeVisible();
    await expect(page.getByTestId("dex-prefill-banner")).toBeVisible();
    await expect(page.getByTestId("dex-sell-dest-shown")).toHaveText("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    await expect(page.getByTestId("dex-sell-summary-line")).toContainText("0.5 DASH");
  });
}

test("Swap shows Mainnet-only gate on testnet", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "dark", "&network=testnet"));
  await page.getByTestId("sidebar-swap").click();
  await expect(page.getByTestId("dex-unavailable")).toBeVisible();
});
