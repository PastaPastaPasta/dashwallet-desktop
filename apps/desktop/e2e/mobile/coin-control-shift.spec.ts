import { expect, test, type Page } from "@playwright/test";
import { openPhone, settle } from "./phone";

// Send ▸ Options ▸ Advanced on a phone: three rows (Send with, Fee, Change address), each opening its
// own sheet; the coins a full-height sheet with Done. Choosing moves nothing: the amount, the
// recipient, Review and the Options sheet's header keep their places before, during and after.

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";
const IDS = ["pay-address", "pay-amount", "pay-continue", "pay-options-fold-sheet-header", "coin-choice-row", "fee-row", "change-row"];
const boxes = (page: Page) => Promise.all(IDS.map((id) => page.getByTestId(id).boundingBox()));

test("Advanced is rows that open their own sheets; nothing moves", async ({ page }, info) => {
  const os = info.project.name.startsWith("android") ? "android" : "ios";
  await openPhone(page, "fiat-testnet-dashpay", "light", "", os);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-address").fill(ADDRESS);
  await page.getByTestId("pay-options-fold").tap();
  await page.getByTestId("pay-more-options-toggle").tap();
  await expect(page.getByTestId("fee-row")).toBeVisible();
  await settle(page);
  const rows = async () => (await boxes(page)).slice(0, 4);
  const before = await rows();
  expect(before.every((b) => b !== null)).toBe(true);
  // Nothing of Advanced is laid out in place: no coin table, no rate field.
  await expect(page.getByTestId("coin-table")).toHaveCount(0);
  await expect(page.getByTestId("fee-rate")).toHaveCount(0);

  // Fee: its own sheet, a custom rate, Done; the row says it.
  await page.getByTestId("fee-row").tap();
  await expect(page.getByTestId("fee-sheet")).toBeVisible();
  await page.getByTestId("fee-custom").check();
  await page.getByTestId("fee-rate").fill("0.0001");
  await expect(page.getByTestId("fee-done")).toBeEnabled();
  expect(await rows()).toEqual(before);
  await page.getByTestId("fee-done").tap();
  await expect(page.getByTestId("fee-sheet")).toHaveCount(0);
  await expect(page.getByTestId("fee-row")).toContainText("0.0001");
  await settle(page);
  expect(await rows()).toEqual(before);

  // Send with ▸ Selected coins opens the coins, full height, with Done.
  await page.getByTestId("coin-choice-row").tap();
  await page.getByTestId("coin-choice-selected").tap();
  const coins = page.getByTestId("coins-sheet");
  await expect(coins).toBeVisible();
  await page.getByTestId("coin-table").locator("input[type=checkbox]").first().check();
  expect(await rows()).toEqual(before);
  await page.getByTestId("coins-done").tap();
  await expect(coins).toHaveCount(0);
  await expect(page.getByTestId("coin-choose")).toContainText(/1 coin · /);
  await settle(page);
  expect(await rows()).toEqual(before);

  // Change address: its own sheet; the row shows the address on one line.
  await page.getByTestId("change-row").tap();
  await page.getByTestId("change-custom").check();
  await page.getByTestId("change-address").fill(ADDRESS);
  await page.getByTestId("change-done").tap();
  await expect(page.getByTestId("change-row").locator(".address-line")).toHaveText(ADDRESS);
  const row = (await page.getByTestId("change-row").boundingBox())!;
  expect(row.height).toBeLessThanOrEqual(56);
  await settle(page);
  expect(await rows()).toEqual(before);
});
