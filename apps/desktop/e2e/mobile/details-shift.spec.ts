import { expect, test, type Page } from "@playwright/test";
import { openActivity, openPhone, settle } from "./phone";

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
  await expect(page.getByTestId("pay-confirm-fee-exact")).toBeVisible();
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
