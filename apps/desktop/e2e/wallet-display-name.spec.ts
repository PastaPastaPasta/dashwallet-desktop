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

test("the switcher shows the username My Profile shows, for every wallet, before the wallet list has it verified", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-two-wallets", "light"));
  const picker = page.getByTestId("toolbar-wallet-picker");
  await expect(picker).toContainText("Main");
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    const w = f.world;
    const second = w.wallets[1].summary.walletId;
    w.wallets[0].summary = { ...w.wallets[0].summary, name: "Wallet 1", customName: null };
    w.wallets[1].summary = { ...w.wallets[1].summary, name: "Wallet 2", customName: null };
    // The active wallet's identity is known only through the trusted fallback, so the wallet list
    // carries no verified username for it; the second wallet's is verified.
    w.dashpay.identities = w.dashpay.identities.map((i) => ({ ...i, names: ["testuser"], mainName: "testuser", unverified: true }));
    const other = w.dashpayOf![second];
    other.identities = other.identities.map((i) => ({ ...i, names: ["carol"], mainName: "carol" }));
    for (const walletId of [w.wallets[0].summary.walletId, second]) {
      f.emit({ kind: "platform", network: "testnet", walletId, change: { domain: "identities" } });
    }
  });
  await expect(picker).toContainText("testuser.dash");
  await picker.click();
  const options = page.getByTestId("toolbar-wallet-menu").getByRole("menuitemradio");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toContainText("testuser.dash");
  await expect(options.nth(1)).toContainText("carol.dash");
  await page.getByTestId("toolbar-menu-profile").click();
  await expect(page.getByTestId("profile-username")).toHaveAttribute("data-names", "named");
  await expect(page.getByTestId("profile-username")).toContainText("testuser");

  // The other wallet's identity becomes known only through the trusted fallback too.
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    const second = f.world.wallets[1].summary.walletId;
    const other = f.world.dashpayOf![second];
    other.identities = other.identities.map((i) => ({ ...i, names: ["dave"], mainName: "dave", unverified: true }));
    f.emit({ kind: "platform", network: "testnet", walletId: second, change: { domain: "identities" } });
  });
  await picker.click();
  await expect(options.nth(1)).toContainText("dave.dash");
  await page.keyboard.press("Escape");

  await page.getByTestId("sidebar-settings").click();
  await page.getByTestId("settings-tabs-wallets").click();
  // Settings still names wallets from the wallet list alone.
  const row = page.getByTestId("settings-wallet-list").getByRole("listitem").first();
  await expect(row.locator(".settings-wallet-name")).toHaveText("Wallet 1");
  await row.getByRole("button", { name: /Rename/ }).click();
  await page.getByTestId("settings-rename-field").fill("Spending");
  await page.getByTestId("settings-rename-save").click();
  await expect(picker).toContainText("Spending");
});
