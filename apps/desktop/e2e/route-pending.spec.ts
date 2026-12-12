import { expect, test, type Page } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { authorize, fixtureUrl, fontsReady, trackPageErrors } from "./helpers";

// A two-step payment on Home (src/screens/RoutePending.tsx): one pending row To the recipient, no card;
// Finish only where the user must authenticate (the Dash sheet and the payment's sheet); Home's one
// line only for a payment in trouble; Cancel from the payment's sheet.

const ROUTE_ROW = '[data-txid="route:route-1"]';

async function open(page: Page, scenario: string) {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl(scenario, "light"));
  await page.getByTestId("hero").waitFor();
  return errors;
}

test.describe("a two-step payment is one pending payment on Home", () => {
  test("ready, waiting on the user: a pending row To the recipient, no card, and the Dash sheet's Finish pays it once", async ({ page }) => {
    const errors = await open(page, "two-step-ready");
    await expect(page.getByTestId("pay-routes")).toHaveCount(0);
    await expect(page.getByTestId("page-home")).not.toContainText(/two-step|unfinished|Finish to send/i);
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    const row = page.locator(ROUTE_ROW);
    await expect(row).toContainText("To");
    await expect(row).toContainText("Pending");
    await expect(row.locator(".address-line")).toHaveCount(1);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await page.getByTestId("breakdown-core").click();
    await page.getByTestId("balance-info-sheet").getByTestId("route-finish").click();
    await authorize(page);
    await expect(row).toHaveCount(0);
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "send_route_finish").length)).toBe(1);
    expect(errors).toEqual([]);
  });

  test("armed, the engine sends it itself: pending, and nothing asks the user", async ({ page }) => {
    const errors = await open(page, "two-step-ready-auto");
    await expect(page.locator(ROUTE_ROW)).toContainText("Pending");
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    await page.getByTestId("breakdown-core").click();
    await expect(page.getByTestId("route-finish")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the row's sheet says where it goes, and Cancel keeps the money in the Dash wallet", async ({ page }) => {
    const errors = await open(page, "two-step-moving");
    await page.locator(ROUTE_ROW).click();
    const sheet = page.getByTestId("route-sheet");
    await expect(sheet.getByTestId("route-sheet-to").locator(".address-line")).toHaveCount(1);
    await expect(sheet.getByTestId("route-sheet-pending")).toHaveText("Pending");
    await expect(sheet.getByTestId("route-sheet-finish")).toHaveCount(0);
    await expect(sheet.getByTestId("route-sheet-text")).toHaveCount(0);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await sheet.getByTestId("route-sheet-cancel").click();
    await page.getByTestId("pay-route-cancel-yes").click();
    await expect(sheet.getByTestId("route-sheet-text")).toHaveText("Cancelled. Nothing was sent to the recipient. Moved funds go to your Dash wallet.");
    await expect(page.locator(ROUTE_ROW)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a refused automatic step 2 asks on Home in one line, and its sheet says why and offers Finish", async ({ page }) => {
    const errors = await open(page, "two-step-auto-refused");
    const line = page.getByTestId("route-refused");
    await expect(line).toHaveText(/^Couldn't send 0\.25\S* tDASH/);
    await page.getByTestId("route-refused-action").click();
    const sheet = page.getByTestId("route-sheet");
    await expect(sheet.getByTestId("route-sheet-refused")).toHaveText("Couldn't send automatically. The network rejected the transaction. The payment was not sent.");
    await sheet.getByTestId("route-sheet-finish").click();
    // Only where the vault asks: the prompt, else the result.
    const sent = sheet.getByTestId("route-sheet-text");
    await expect(page.getByTestId("grant-sheet").or(sent).first()).toBeVisible();
    if (await page.getByTestId("grant-sheet").isVisible()) await authorize(page);
    await expect(sheet.getByTestId("route-sheet-text")).toHaveText("Sent. The recipient was paid from your Dash wallet.");
    await sheet.getByTestId("route-sheet-dismiss").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByTestId("route-refused")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("step 1 that didn't go through asks on Home until its sheet is dismissed", async ({ page }) => {
    const errors = await open(page, "two-step-not-moved-unknown");
    await expect(page.locator(ROUTE_ROW)).toHaveCount(0);
    await page.getByTestId("route-notMoved-action").click();
    const sheet = page.getByTestId("route-sheet");
    await expect(sheet.getByTestId("route-sheet-text")).toContainText("Nothing was sent to the recipient.");
    await sheet.getByTestId("route-sheet-dismiss").click();
    await expect(page.getByTestId("route-notMoved")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a payment short of funds, and a Finish refused for it, are never hidden as pending", async ({ page }) => {
    const errors = await open(page, "two-step-finish-short");
    // Less arrived than it pays: Home says so in one line, and its sheet's Finish draws on other coins.
    await expect(page.getByTestId("route-short")).toHaveText(/^Not enough arrived to send 0\.25/);
    await page.getByTestId("route-short-action").click();
    await page.getByTestId("route-sheet-finish").click();
    await authorize(page);
    await expect(page.getByTestId("route-sheet-refused")).toHaveText("Your Dash wallet doesn't have enough to pay the recipient. Add funds and Finish again, or Cancel.");
    expect(errors).toEqual([]);
  });

  test("Activity shows the same one pending row, and it opens the same sheet", async ({ page }) => {
    await open(page, "two-step-ready");
    await page.getByTestId("sidebar-activity").click();
    await page.getByTestId("tx-list").waitFor();
    await fontsReady(page);
    await page.locator(ROUTE_ROW).first().click();
    await expect(page.getByTestId("route-sheet").getByTestId("route-sheet-finish")).toBeVisible();
  });
});
