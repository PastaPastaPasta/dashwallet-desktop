import { expect, test, type Page } from "@playwright/test";
import { fixtureUrl, fontsReady, openPaySection, trackPageErrors } from "./helpers";
import { PAYEE } from "./wallet";

// Send ▸ Advanced in a window: choosing Selected coins, a custom fee rate or a custom change address
// moves nothing. The coin list opens as its own sheet; the fee's and the change's fields are always
// in place, off until chosen, and a rate's problem lands in the line kept for it.

const IDS = ["pay-address", "pay-amount", "pay-continue", "pay-more-options-toggle", "coin-choice-selected", "fee-custom", "fee-rate", "change-custom", "change-address", "pay-advanced-psbt"];
/** Each control's box from the Send page's top-left. */
const boxes = (page: Page) =>
  page.evaluate((ids) => {
    const origin = document.querySelector('[data-testid="page-pay"]')!.getBoundingClientRect();
    return ids.map((id) => {
      const r = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return r ? { x: Math.round(r.x - origin.x), y: Math.round(r.y - origin.y), w: Math.round(r.width), h: Math.round(r.height) } : null;
    });
  }, IDS);

test("Advanced's choices open nothing in place: every control keeps its place", async ({ page }) => {
  const errors = trackPageErrors(page);
  // Tall enough that nothing scrolls: a box that moves moved because something pushed it.
  await page.setViewportSize({ width: 1280, height: 1500 });
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.getByTestId("sidebar-pay").click();
  await page.getByTestId("pay-address").fill(PAYEE);
  await page.getByTestId("pay-amount").fill("0.5");
  await page.getByTestId("pay-fee-line").waitFor();
  await openPaySection(page, "pay-more-options");
  await fontsReady(page);
  const before = await boxes(page);
  expect(await page.getByTestId("page-pay").evaluate((e) => e.scrollHeight <= e.clientHeight)).toBe(true);
  expect(before.every((b) => b !== null && b.h > 0)).toBe(true);

  // Selected coins: the list is its own sheet, over the form.
  await page.getByTestId("coin-choice-selected").check();
  const sheet = page.getByTestId("coins-sheet");
  await expect(sheet).toBeVisible();
  expect(await boxes(page)).toEqual(before);
  await expect(page.getByTestId("pay-problem")).toHaveText("Choose the coins to send with.");
  await page.getByTestId("coin-table").locator("tbody tr").nth(0).locator("input").check();
  await expect(page.getByTestId("coin-summary")).toBeVisible();
  await page.getByTestId("coins-done").click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("coin-chosen")).toHaveText(/^1 coin · /);
  expect(await boxes(page)).toEqual(before);

  // A custom rate: its field was there all along; a problem takes the line kept for it.
  await expect(page.getByTestId("fee-rate")).toBeDisabled();
  await page.getByTestId("fee-custom").check();
  await expect(page.getByTestId("fee-rate")).toBeEnabled();
  await expect(page.getByTestId("pay-problem")).toHaveText("Enter a custom fee rate.");
  expect(await boxes(page)).toEqual(before);
  await page.getByTestId("fee-rate").fill("0.000001");
  await expect(page.getByText("The fee rate must be at least 0.00001")).toBeVisible();
  expect(await boxes(page)).toEqual(before);
  await page.getByTestId("fee-rate").fill("0.0001");
  await expect(page.getByTestId("pay-fee-line")).toContainText("0.0000");
  expect(await boxes(page)).toEqual(before);

  // A custom change address: its field too.
  await expect(page.getByTestId("change-address")).toBeDisabled();
  await page.getByTestId("change-custom").check();
  await page.getByTestId("change-address").fill("bad");
  await expect(page.getByTestId("pay-problem")).toHaveText("The custom change address is not valid.");
  expect(await boxes(page)).toEqual(before);

  // And back: Recommended, any coins, no custom change.
  await page.getByTestId("change-custom").uncheck();
  await page.getByRole("radio", { name: "Recommended" }).check();
  await page.getByTestId("coin-choice-any").check();
  await expect(page.getByTestId("pay-fee-line")).toBeVisible();
  expect(await boxes(page)).toEqual(before);
  expect(errors).toEqual([]);
});

test("arrow keys move through Send with's choices without opening the coins; Choose coins opens them", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.getByTestId("sidebar-pay").click();
  await page.getByTestId("pay-address").fill(PAYEE);
  await page.getByTestId("pay-amount").fill("0.5");
  await openPaySection(page, "pay-more-options");
  await expect(page.getByTestId("coin-choose")).toBeDisabled();
  await page.getByTestId("coin-choice-any").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("coin-choice-selected")).toBeChecked();
  await expect(page.getByTestId("coins-sheet")).toHaveCount(0);
  await expect(page.getByTestId("coin-choose")).toBeEnabled();
  await page.getByTestId("coin-choose").click();
  await expect(page.getByTestId("coins-sheet")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("coins-sheet")).toHaveCount(0);
  // A click on the choice's words opens them too, once.
  await page.getByTestId("coin-choice-any").check();
  await page.getByTestId("coin-choice").getByText("Selected coins", { exact: true }).click();
  await expect(page.getByTestId("coins-sheet")).toHaveCount(1);
});
