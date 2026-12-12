import { expect, test } from "@playwright/test";
import { fromMore, openPhone, settle } from "./phone";

// The CoinJoin page on a phone: nothing jammed under the top bar, Max on the amount's line, only
// amounts the mixer takes as typed, and after a stop the page says where the money is.

test("How CoinJoin works sits with the page's other links, not under the back button; Max is on the amount's line", async ({ page }) => {
  await openPhone(page, "funded", "light", "&coinjoin=on");
  await fromMore(page, "coinJoin");
  await settle(page);
  await expect(page.getByTestId("coinjoin-more").getByTestId("coinjoin-explainer-open")).toBeVisible();
  const field = (await page.getByTestId("mix-amount-amount").boundingBox())!;
  const max = (await page.getByTestId("mix-amount-max").boundingBox())!;
  expect(Math.abs(max.y + max.height / 2 - (field.y + field.height / 2))).toBeLessThan(4);
  expect(max.x).toBeGreaterThan(field.x + field.width / 2);
});

test("the amount takes whole Dash from the engine's smallest target up, refused in a line under it", async ({ page }) => {
  await openPhone(page, "funded", "light", "&coinjoin=on");
  await fromMore(page, "coinJoin");
  const amount = page.getByTestId("mix-amount-amount");
  const line = page.getByTestId("mix-amount-line");
  await amount.fill("0.01");
  await expect(line).toHaveText("Mix whole Dash, such as 2.00 tDASH.");
  await expect(line).toBeVisible();
  await amount.fill("1");
  await expect(line).toHaveText("You need at least 2.00 tDASH to mix.");
  await amount.fill("3");
  await expect(line).toContainText("Mixes until 3");
  await expect(page.getByTestId("mix-amount-start")).toBeEnabled();
});

test("Stop leaves no Mixing started under the amount", async ({ page }) => {
  await openPhone(page, "funded", "light", "&coinjoin=on");
  await fromMore(page, "coinJoin");
  await page.getByTestId("mix-amount-amount").fill("3");
  await page.getByTestId("mix-amount-start").tap();
  await page.getByTestId("coinjoin-explainer-start").tap();
  await expect(page.getByTestId("mix-amount-line")).toHaveText("Mixing started.");
  await page.getByTestId("coinjoin-action").tap();
  await page.getByTestId("coinjoin-stop-confirm").tap();
  await expect(page.getByTestId("coinjoin-status")).not.toHaveAttribute("data-state", /^(starting|mixing|stopping)$/);
  await expect(page.getByTestId("mix-amount-line")).not.toHaveText("Mixing started.");
});

test("stopping a mix that holds coins says they are in Dash, the amount Home adds to Dash", async ({ page }) => {
  await openPhone(page, "coinjoin-mixing", "light", "&coinjoin=on");
  await fromMore(page, "coinJoin");
  await expect(page.getByTestId("coinjoin-in-dash")).toHaveCount(0);
  await page.getByTestId("coinjoin-action").tap();
  await page.getByTestId("coinjoin-stop-confirm").tap();
  await expect(page.getByTestId("coinjoin-in-dash")).toHaveText(/ is in your Dash balance\.$/);
  await openPhone(page, "coinjoin-resume", "light", "&coinjoin=on");
  await fromMore(page, "coinJoin");
  await expect(page.getByTestId("coinjoin-in-dash")).toHaveText("0.30 tDASH is in your Dash balance.");
});
