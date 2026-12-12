import { expect, test } from "@playwright/test";
import { fromMore, openPhone } from "./phone";

// An unpaid CTX order reached the pay step only while the app stayed open; a phone's OS ends a
// backgrounded app often, so the order must still offer Pay after a relaunch.
test("an unpaid CTX order still offers Continue to Pay after a relaunch on a phone", async ({ page }) => {
  await openPhone(page, "funded", "light", "&network=mainnet");
  await fromMore(page, "settings-general");
  await page.getByRole("checkbox", { name: "CTX (experimental)" }).check({ timeout: 3000 });
  await page.getByRole("button", { name: "Back" }).tap();
  await fromMore(page, "explore");
  await page.getByTestId("explore-tabs").getByRole("tab", { name: "Gift cards" }).tap();
  await page.getByTestId("gift-merchant-hudson market").tap();
  await page.getByRole("button", { name: "$25" }).tap();
  await page.getByTestId("gift-quote-submit").tap();
  await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).tap();
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).tap();
  await expect(page.getByTestId("ctx-account-panel")).toHaveCount(0);
  await page.getByTestId("gift-quote-submit").tap();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toBeVisible();

  await page.evaluate(() => window.__dwFixture!.relaunch());
  await page.locator('[data-testid="compact-topbar"]').waitFor();
  await fromMore(page, "explore");
  await page.getByTestId("explore-tabs").getByRole("tab", { name: "Gift cards" }).tap();
  await page.getByTestId("gift-tab-orders").tap();
  await page.getByTestId("gift-order-ctx-order-1").tap();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toBeVisible();
  await expect(page.getByTestId("ctx-invoice-unverifiable")).toHaveCount(0);
});
