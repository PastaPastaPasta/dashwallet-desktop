import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, settle, tab } from "./phone";

// The More hub as a phone app: the profile (or the way to join) first, the everyday group, the
// wallet's state, then Advanced folded until opened and remembered after; Settings, Tools and Help
// & support as lists pushed over the hub; one search over all of it. And the top bar's leading slot:
// the profile for one wallet, the switcher only for two or more.

async function noSideways(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

/** The test ids of the rows the hub shows, in order. */
const hubRows = (page: Page) => page.getByTestId("page-more").locator('[data-testid^="more-"]:is(button)').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));

test("the hub: Join first, the everyday group, the wallet, Advanced folded; nothing twice", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page);
  await tab(page, "more");
  // Opened this soon after the start, the hub may draw once its chunk is in.
  await expect(page.getByTestId("more-joinDashPay")).toBeVisible();
  const rows = await hubRows(page);
  expect(rows.slice(0, 7)).toEqual(["more-joinDashPay", "more-marketplace", "more-explore", "more-swap", "more-settings-security", "more-settings", "more-help"]);
  expect(new Set(rows).size).toBe(rows.length);
  await expect(page.getByTestId("more-explore")).toHaveText("Spend & buy");
  await expect(page.getByTestId("more-swap")).toHaveText("Swap");
  const advanced = page.getByTestId("more-advanced-toggle");
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("more-coinJoin")).toHaveCount(0);
  await expect(page.getByTestId("more-tools-psbt")).toHaveCount(0);
  // Every row is a phone's press.
  for (const id of rows) {
    const box = (await page.getByTestId(id!).boundingBox())!;
    expect(box.height, id!).toBeGreaterThanOrEqual(44);
  }
  await noSideways(page);
  expect(errors).toEqual([]);
});

test("the profile card never offers Join while DashPay is still starting, nor for a username in contest", async ({ page }) => {
  for (const scenario of ["dashpay-starting", "dashpay-contest-pending"]) {
    await openPhone(page, scenario);
    await tab(page, "more");
    await expect(page.getByTestId("more-joinDashPay"), scenario).toHaveCount(0);
    await page.getByTestId("more-profile").tap();
    await expect(page.getByTestId("page-profile"), scenario).toBeVisible();
  }
});

test("Advanced opens in one tap, and stays open after a reload", async ({ page }) => {
  await openPhone(page);
  await tab(page, "more");
  await page.getByTestId("more-advanced-toggle").tap();
  await expect(page.getByTestId("more-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("more-coinJoin")).toBeVisible();
  await expect(page.getByTestId("more-tools")).toBeVisible();
  await page.reload();
  await tab(page, "more");
  await expect(page.getByTestId("more-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
  await page.getByTestId("more-advanced-toggle").tap();
  await page.reload();
  await tab(page, "more");
  await expect(page.getByTestId("more-advanced-toggle")).toHaveAttribute("aria-expanded", "false");
});

test("a wallet with masternodes starts with Advanced open", async ({ page }) => {
  await openPhone(page, "governance");
  await tab(page, "more");
  await expect(page.getByTestId("more-masternodes")).toBeVisible();
  await expect(page.getByTestId("more-masternodes")).toContainText("Masternodes and governance");
});

test("search finds what sits under Advanced, in Tools and in Settings", async ({ page }) => {
  await openPhone(page);
  await tab(page, "more");
  const search = page.getByTestId("more-search");
  await search.fill("privacy");
  await expect(page.getByTestId("more-results").getByTestId("more-coinJoin")).toBeVisible();
  await search.fill("psbt");
  await expect(page.getByTestId("more-results").getByTestId("more-tools-psbt")).toContainText("Tools");
  await search.fill("coinjoin settings");
  await page.getByTestId("more-results").getByTestId("more-settings-coinjoin").tap();
  await expect(page.getByTestId("settings-coinjoin")).toBeVisible();
});

test("Settings is a list over the hub: a page opened from it comes back to it, the tab to the hub", async ({ page }) => {
  await openPhone(page);
  await tab(page, "more");
  await page.getByTestId("more-settings").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Settings");
  await expect(page.getByTestId("more-settings-general")).toBeVisible();
  await expect(page.getByTestId("more-search")).toHaveCount(0);
  await page.getByTestId("more-settings-about").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("About");
  await page.goBack();
  await expect(page.getByTestId("more-list-settings")).toBeVisible();
  await expect(page.getByTestId("compact-title")).toHaveText("Settings");
  await page.goBack();
  await expect(page.getByTestId("more-search")).toBeVisible();
  // A tap on More's tab always lands on the hub.
  await page.getByTestId("more-settings").tap();
  await page.getByTestId("tab-more").tap();
  await expect(page.getByTestId("more-search")).toBeVisible();
});

test("Help & support: contact support in a sheet, links open outside, the version copies", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "help-contact");
  await expect(page.getByTestId("contact-support")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("contact-support")).toHaveCount(0);
  for (const id of ["more-help-issues", "more-help-website", "more-help-sourceCode", "more-help-version"]) await expect(page.getByTestId(id)).toBeVisible();
  await expect(page.getByTestId("more-help-issues")).toContainText("never share your recovery phrase");
  await noSideways(page);
});

test("the top bar: nothing for one wallet without DashPay, the profile once joined, the switcher for two", async ({ page }) => {
  await openPhone(page);
  await expect(page.getByTestId("hero")).toBeVisible();
  await expect(page.getByTestId("toolbar-wallet-picker")).toHaveCount(0);
  await expect(page.getByTestId("compact-profile")).toHaveCount(0);

  await openPhone(page, "fiat-contacts");
  const profile = page.getByTestId("compact-profile");
  await expect(profile).toHaveAccessibleName("My profile, @alice");
  const box = (await profile.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  await profile.tap();
  await expect(page.getByTestId("compact-title")).toHaveText("My Profile");

  await openPhone(page, "two-wallets");
  const picker = (await page.getByTestId("toolbar-wallet-picker").boundingBox())!;
  expect(Math.min(picker.width, picker.height)).toBeGreaterThanOrEqual(44);
  await page.getByTestId("toolbar-wallet-picker").tap();
  const menu = page.getByTestId("toolbar-wallet-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId("toolbar-menu-manage-wallets")).toBeVisible();
  await expect(menu.getByTestId("toolbar-menu-marketplace")).toHaveCount(0);
});

test("General: each choice is a row with its value that opens a sheet, and the pick saves", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-general");
  // No segmented control: the network picker is in Advanced.
  await expect(page.locator(".page-settings .segmented")).toHaveCount(0);
  await expect(page.getByTestId("page-settings")).not.toContainText("sidebar");
  await expect(page.getByTestId("page-settings")).not.toContainText("coming soon");
  await expect(page.getByTestId("page-settings")).not.toContainText("…");
  const row = page.getByTestId("settings-theme-row");
  await expect(row).toContainText("System");
  await row.tap();
  const sheet = page.getByTestId("settings-theme-row-sheet");
  await expect(sheet.getByRole("radio", { name: "System" })).toHaveAttribute("aria-checked", "true");
  await sheet.getByTestId("settings-theme-dark").tap();
  await expect(sheet).toHaveCount(0);
  await expect(row).toContainText("Dark");
  const language = page.getByTestId("settings-language-row");
  await expect(language).toContainText("System (English)");
  // General keeps how amounts look; Show Masternodes is in Advanced.
  await expect(page.getByTestId("settings-show-masternodes-row")).toHaveCount(0);
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-show-masternodes-row").tap();
  await expect(page.getByTestId("settings-show-masternodes-row-sheet").getByRole("radio", { name: "Auto" })).toBeVisible();
  await page.goBack();
  await noSideways(page);
});

test("Wallets: no wallet ids, open or close, or start-up list on a phone; rows without ellipses", async ({ page }) => {
  await openPhone(page, "two-wallets");
  await fromMore(page, "settings-wallets");
  const list = page.getByTestId("settings-wallet-list");
  await expect(list.locator("li").first()).toBeVisible();
  await expect(list.locator(".mono")).toHaveCount(0);
  await expect(list.locator('[data-testid$="-close"], [data-testid$="-startup"]')).toHaveCount(0);
  await expect(page.getByTestId("settings-recovery-phrase")).toHaveCount(0);
  await expect(page.getByTestId("page-settings")).not.toContainText("…");
  await noSideways(page);
});

test("CoinJoin settings: steppers and choices, then Save", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-coinjoin");
  const save = page.getByTestId("settings-coinjoin-save");
  await expect(save).toBeHidden();
  await expect(page.locator(".page-settings input[inputmode=numeric]")).toHaveCount(0);
  await page.getByTestId("settings-coinjoin-rounds-row-more").tap();
  await expect(page.getByTestId("settings-coinjoin-rounds-row-value")).toHaveText("5");
  await page.getByTestId("settings-coinjoin-targetAmountDash-row").tap();
  await page.getByTestId("settings-coinjoin-targetAmountDash-100").tap();
  await expect(page.getByTestId("settings-coinjoin-targetAmountDash-row")).toContainText("100");
  await expect(page.getByTestId("settings-coinjoin-maxSessions-row-more")).toBeDisabled();
  await save.tap();
  await expect(page.getByTestId("settings-coinjoin-done")).toBeVisible();
  // Saved: the form shows the engine's values, which are now these.
  await expect(save).toBeHidden();
  await expect(page.getByTestId("settings-coinjoin-rounds-row-value")).toHaveText("5");
  await expect(page.getByTestId("settings-coinjoin-targetAmountDash-row")).toContainText("100");
});

test("About: version and network, licenses on a page of their own; no engine or command line", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-about");
  await expect(page.getByTestId("settings-about-network")).toHaveText(/Testnet/);
  for (const id of ["settings-about-engine", "settings-about-agent", "settings-command-line", "settings-about-license"]) await expect(page.getByTestId(id)).toHaveCount(0);
  await page.getByTestId("settings-about-licenses").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Licenses");
  const licenses = page.getByTestId("settings-licenses");
  await expect(licenses).toContainText("MIT License");
  await expect(licenses.locator("pre")).toHaveCount(0);
  await noSideways(page);
  await page.goBack();
  await expect(licenses).toHaveCount(0);
  await expect(page.getByTestId("compact-title")).toHaveText("About");
});
