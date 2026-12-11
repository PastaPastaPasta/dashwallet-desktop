import { expect, test } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { fixtureUrl, SHELL_WIDTHS, THEMES } from "./helpers";

for (const theme of THEMES) {
  test(`find a page by keyboard without exposing disabled destinations (${theme})`, async ({ page }) => {
    await page.setViewportSize(SHELL_WIDTHS.narrow);
    await page.goto(fixtureUrl("dashpay-no-identity", theme));
    const trigger = page.getByTestId("finder-trigger");
    await trigger.waitFor();
    const shortcut = (await trigger.getAttribute("aria-keyshortcuts"))!;
    await page.keyboard.press(shortcut);
    const finder = page.getByTestId("page-finder");
    const search = finder.getByRole("combobox");
    await expect(search).toBeFocused();
    await expect(finder.getByRole("option", { name: "Join DashPay" })).toBeVisible();
    await expect(finder.getByRole("option", { name: /Contacts|WalletConnect|Masternodes|Explore|My Profile/ })).toHaveCount(0);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await search.fill("no matches");
    await search.press("Enter");
    await expect(finder.getByRole("status")).toHaveText("No matching pages");
    await search.fill("CoinJoin");
    await search.press("ArrowDown");
    await expect(finder.getByRole("option", { selected: true })).toContainText("Settings");
    await search.press("Enter");
    await expect(page.getByTestId("settings-tabs-coinjoin")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await trigger.click();
    await search.fill("book address");
    await finder.getByRole("option").click();
    await expect(page.getByTestId("tools-tabs-addressBook")).toHaveAttribute("aria-selected", "true");
  });
}

test("the Portuguese finder suggests the searchable Settings label", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&lang=pt-BR"));
  await page.getByTestId("finder-trigger").click();
  const finder = page.getByTestId("page-finder");
  const search = finder.getByRole("combobox");
  await expect(search).toHaveAttribute("placeholder", /definições/i);
  await search.fill("definições");
  await expect(finder.getByRole("option", { selected: true })).toHaveText("Definições");
});

test("dismissing the finder preserves the draft and a sheet blocks its shortcut", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("sidebar-pay").click();
  const amount = page.getByTestId("pay-amount");
  await amount.fill("0.42");
  const shortcut = (await page.getByTestId("finder-trigger").getAttribute("aria-keyshortcuts"))!;
  await page.keyboard.press(shortcut);
  const finder = page.getByTestId("page-finder");
  await finder.getByRole("combobox").press("Escape");
  await expect(amount).toBeFocused();
  await expect(amount).toHaveValue("0.42");
  await page.getByTestId("status-sync-trigger").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press(shortcut);
  await expect(finder).toHaveCount(0);
});

test("the finder offers the current wallet's profile and ignores a carried Enter", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-registered", "dark"));
  await page.getByTestId("finder-trigger").click();
  const search = page.getByTestId("page-finder").getByRole("combobox");
  await search.fill("profile");
  await expect(page.getByRole("option", { selected: true })).toHaveText("My Profile");
  await search.dispatchEvent("keydown", { key: "Enter", repeat: true });
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(page.getByTestId("page-profile")).toBeVisible();
});
