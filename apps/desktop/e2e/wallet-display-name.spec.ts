import { expect, test } from "@playwright/test";
import { fixtureUrl } from "./helpers";

test("an explicit default-like wallet name takes priority until it is cleared", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-dpns-two-wallets", "light"));
  const picker = page.getByTestId("toolbar-wallet-picker");
  await expect(picker).toContainText("alice.dash");
  await page.getByTestId("sidebar-settings").click();
  await page.getByTestId("settings-tabs-wallets").click();
  const row = page.getByTestId("settings-wallet-list").getByRole("listitem").first();
  const rename = row.getByRole("button", { name: /Rename/ });
  const field = page.getByTestId("settings-rename-field");
  const save = page.getByTestId("settings-rename-save");

  await rename.click();
  await expect(field).toHaveValue("");
  await field.fill("  Wallet 1  ");
  await save.click();
  await expect(row.locator(".settings-wallet-name")).toHaveText("Wallet 1");
  await expect(picker).toContainText("Wallet 1");
  await picker.click();
  await expect(page.getByTestId("toolbar-wallet-menu").getByRole("menuitemradio").first()).toContainText("Wallet 1");
  await page.keyboard.press("Escape");

  await rename.click();
  await expect(field).toHaveValue("Wallet 1");
  await field.fill("   ");
  await save.click();
  await expect(row.locator(".settings-wallet-name")).toHaveText("alice.dash");
  await expect(picker).toContainText("alice.dash");
  await picker.click();
  await expect(page.getByTestId("toolbar-wallet-menu").getByRole("menuitemradio").first()).toContainText("alice.dash");
});
