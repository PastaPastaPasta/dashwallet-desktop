import { expect, test, type Page } from "@playwright/test";
import { confirmPrompt, openActivity, openPhone, settle } from "./phone";

// Details on a phone open as their own sheet: the confirm's (exact fee and total, how the fee was
// set) and a transaction's (id, raw transaction, inputs and outputs). Opening and closing them moves
// nothing on the sheet under them.

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";
const boxes = (page: Page, ids: string[]) => Promise.all(ids.map((id) => page.getByTestId(id).boundingBox()));
const os = (name: string) => (name.startsWith("android") ? "android" : "ios");

test("the confirm's Details open over it; Send, the total and the header stay put", async ({ page }, info) => {
  await openPhone(page, "fiat-testnet-dashpay", "light", "", os(info.project.name));
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-address").fill(ADDRESS);
  for (const k of "0.25") await page.getByTestId(`amount-key-${k === "." ? "point" : k}`).tap();
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  await page.getByTestId("pay-confirm-total").waitFor();
  await settle(page);
  await page.getByTestId("pay-confirm-details").scrollIntoViewIfNeeded();
  const confirmIds = ["pay-confirm-total", "pay-confirm-details", "pay-confirm-header"];
  const before = await boxes(page, confirmIds);
  expect(before.every((b) => b !== null)).toBe(true);
  await page.getByTestId("pay-confirm-details").tap();
  await expect(page.getByTestId("pay-confirm-details-sheet")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-fee-mode")).toBeVisible();
  expect(await boxes(page, confirmIds)).toEqual(before);
  await page.getByTestId("pay-confirm-details-sheet").getByRole("button", { name: "Close" }).tap();
  await expect(page.getByTestId("pay-confirm-details-sheet")).toHaveCount(0);
  await settle(page);
  expect(await boxes(page, confirmIds)).toEqual(before);
});

test("a transaction's Details open over it; the amount, the notes and Details stay put", async ({ page }, info) => {
  await openPhone(page, "funded", "light", "", os(info.project.name));
  await openActivity(page);
  await page.locator("[data-txid]").first().tap();
  await page.getByTestId("tx-detail-facts").waitFor();
  await settle(page);
  await page.getByTestId("tx-detail-technical").scrollIntoViewIfNeeded();
  const ids = ["tx-detail-amount", "tx-detail-label", "tx-detail-technical"];
  const before = await boxes(page, ids);
  await page.getByTestId("tx-detail-technical").tap();
  const sheet = page.getByTestId("tx-detail-technical-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("tx-detail-txid")).toBeVisible();
  // The raw transaction on one line.
  const raw = sheet.getByTestId("tx-detail-raw").locator(".address-line");
  expect(new Set((await raw.evaluate((e) => [...e.getClientRects()].map((r) => Math.round(r.top))))).size).toBe(1);
  expect(await boxes(page, ids)).toEqual(before);
  await sheet.getByRole("button", { name: "Close" }).tap();
  await expect(sheet).toHaveCount(0);
  await settle(page);
  expect(await boxes(page, ids)).toEqual(before);
});

/** Shielded → Dash wallet, 0.5, through to its review. */
async function transferReview(page: Page, project: string) {
  await openPhone(page, "funded", "light", "", os(project));
  await page.getByTestId("shortcut-transfer").tap();
  await page.getByTestId("transfer-body").waitFor();
  await page.getByTestId("transfer-from").tap();
  await page.getByTestId("transfer-picker-shielded").tap();
  await page.getByTestId("transfer-to").tap();
  await page.getByTestId("transfer-picker-core").tap();
  await page.getByTestId("transfer-amount").tap();
  for (const k of "0.5") await page.getByTestId(`amount-key-${k === "." ? "point" : k}`).tap();
  await expect(page.getByTestId("transfer-continue")).toBeEnabled();
  await page.getByTestId("transfer-continue").tap();
  await page.getByTestId("shielded-go").waitFor();
  await settle(page);
}

/** Every element with a test id in the sheet, and where it is. */
const sheetBoxes = (page: Page, sheet: string) =>
  page.getByTestId(sheet).locator("[data-testid]").evaluateAll((els) =>
    els.filter((e) => e.getClientRects().length > 0).map((e) => {
      const r = e.getBoundingClientRect();
      return `${e.getAttribute("data-testid")} ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    }),
  );

test("a review's fees are one line, short, and open in their own sheet; nothing on the review moves", async ({ page }, info) => {
  await transferReview(page, info.project.name);
  const fees = page.getByTestId("shielded-quote-fees");
  await expect(fees.locator(".detail-label")).toHaveText("Fees");
  // Money leaving the wallet is exact on a phone too: "≈" only before the estimate, no padding zeros.
  await expect(page.getByTestId("shielded-quote-fees-total")).toHaveText(/^≈ 0\.\d*[1-9] tDASH$/);
  await expect(page.getByTestId("shielded-quote-total")).toHaveText(/^0\.\d*[1-9] tDASH$/);
  await expect(page.getByTestId("shielded-quote-receive")).toHaveText("0.50 tDASH");
  // One line: every piece of the row on the same top.
  expect(new Set(await fees.locator(".detail-label, bdi").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top / 8))))).toHaveProperty("size", 1);
  const before = await sheetBoxes(page, "transfer-sheet");
  await fees.tap();
  const parts = page.getByTestId("shielded-quote-fees-sheet");
  await expect(parts).toBeVisible();
  await expect(parts.getByTestId("shielded-quote-fee")).toHaveText(/^0\.\d*[1-9] tDASH$/);
  expect(await sheetBoxes(page, "transfer-sheet")).toEqual(before);
  await parts.getByRole("button", { name: "Close" }).tap();
  await expect(parts).toHaveCount(0);
  await settle(page);
  expect(await sheetBoxes(page, "transfer-sheet")).toEqual(before);
});

test("a result is its mark, its words and Done; the fees are under Details, which opens over it", async ({ page }, info) => {
  await transferReview(page, info.project.name);
  await page.getByTestId("shielded-go").tap();
  await confirmPrompt(page, "grant-sheet");
  await page.locator("[data-result-success]").waitFor();
  await settle(page);
  await expect(page.getByTestId("shielded-outcome-fee-line")).toHaveCount(0);
  await expect(page.locator("[data-result-success]")).not.toContainText(/about \d+\.\d{5,}/i);
  const before = await sheetBoxes(page, "transfer-sheet");
  await page.getByTestId("shielded-details").tap();
  const sheet = page.getByTestId("shielded-details-sheet");
  await expect(sheet.getByTestId("shielded-outcome-fee-line")).toBeVisible();
  expect(await sheetBoxes(page, "transfer-sheet")).toEqual(before);
  await sheet.getByRole("button", { name: "Close" }).tap();
  await expect(sheet).toHaveCount(0);
  await settle(page);
  expect(await sheetBoxes(page, "transfer-sheet")).toEqual(before);
});
