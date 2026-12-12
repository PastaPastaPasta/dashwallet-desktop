import { expect, test, type Locator, type Page } from "@playwright/test";
import { fromMore, horizontalOverflow, openPhone, settle } from "./phone";

// Settings on a phone as the OS draws its own: grouped rows with a glyph, a value and a chevron,
// switches for on and off, destructive rows red in a group of their own; General kept to how
// amounts look, the rest in Advanced; every picker drawn over the screen without moving it.

const boxes = (all: Locator) => all.evaluateAll((els) => els.map((el) => JSON.stringify(el.getBoundingClientRect())));

async function noSideways(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

test("Security, Wallets, Backups and About are rows, not buttons or links, and no row trails an ellipsis", async ({ page }) => {
  await openPhone(page);
  for (const tab of ["security", "wallets", "backups", "about", "coinjoin", "general", "advanced"]) {
    await fromMore(page, `settings-${tab}`);
    const settings = page.getByTestId("page-settings");
    await settings.waitFor();
    await expect(settings).not.toContainText("…");
    // Security's Advanced options (the PIN's other ways to protect the wallet) holds a button of its own.
    if (tab !== "advanced") await expect(settings.locator(".settings-card .dash-button:visible:not(.settings-advanced *)")).toHaveCount(0);
    await noSideways(page);
    await page.getByTestId("compact-back").tap();
  }
});

test("Security: rows with a glyph and a chevron, auto-lock a value, Wipe a red row alone at the bottom", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-security");
  const phrase = page.getByTestId("settings-security-recovery-phrase");
  await expect(phrase).toHaveClass(/settings-action/);
  await expect(phrase.locator(".more-row-icon")).toHaveCount(1);
  await expect(phrase.locator(".choice-row-chevron")).toHaveCount(1);
  await expect(page.getByTestId("settings-auto-lock")).toContainText("1 minute");
  const wipe = page.getByTestId("settings-wipe");
  await expect(wipe).toHaveClass(/is-destructive/);
  await expect(wipe.locator(".more-row-icon, .choice-row-chevron")).toHaveCount(0);
  await expect(page.getByTestId("settings-wipe-card").locator("button")).toHaveCount(1);
  await expect(page.locator(".page-settings .settings-card").last()).toHaveAttribute("data-testid", "settings-wipe-card");
  await expect(page.getByTestId("page-settings")).not.toContainText("don't ask again");
});

test("auto-lock's values open over the page: nothing on it moves, and a pick saves", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-security");
  await page.getByTestId("settings-wipe").waitFor();
  await settle(page);
  const cards = page.locator(".page-settings .settings-card");
  const before = await boxes(cards);
  await page.getByTestId("settings-auto-lock").tap();
  const sheet = page.getByTestId("settings-auto-lock-sheet");
  await sheet.waitFor();
  await settle(page);
  expect(await boxes(cards)).toEqual(before);
  await sheet.getByRole("radio", { name: "5 minutes" }).tap();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("settings-auto-lock")).toContainText("5 minutes");
  expect(await boxes(cards)).toEqual(before);
});

test("the gift-card country opens over the cards: nothing moves, and a pick changes the country", async ({ page }) => {
  await openPhone(page, "funded", "light", "&network=mainnet");
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-gift-cards-bitrefill").check();
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "explore");
  await page.getByTestId("explore-filters").tap();
  const country = page.getByTestId("gift-country-select");
  await expect(country).toContainText("United States (USD)");
  await settle(page);
  const shown = page.locator('[data-testid="gift-country-select"], [data-testid="explore-filter-apply"]');
  const before = await boxes(shown);
  await country.tap();
  const sheet = page.getByTestId("gift-country-select-menu");
  await sheet.waitFor();
  await settle(page);
  expect(await boxes(shown)).toEqual(before);
  await expect(page.locator("main select")).toHaveCount(0);
  await sheet.getByTestId("gift-country-select-DE").tap();
  await expect(sheet).toHaveCount(0);
  await expect(country).toContainText("Germany");
});

test("General keeps how amounts look; the wallet's behaviour, gift cards and the network are in Advanced", async ({ page }) => {
  await openPhone(page, "fiat");
  await fromMore(page, "settings-general");
  const general = page.getByTestId("page-settings");
  for (const id of ["settings-theme-row", "settings-unit-row", "settings-decimals-row", "settings-language-row", "settings-currency-on"]) await expect(page.getByTestId(id)).toHaveCount(1);
  for (const id of ["settings-subtract-fee", "settings-show-masternodes-row", "settings-spend-unconfirmed", "settings-dust-on", "settings-gift-cards-piggycards", "settings-network-choice", "settings-username-in-requests", "settings-reset"])
    await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(general).not.toContainText("Update now");
  await expect(page.getByTestId("settings-currency-status")).toHaveCount(0);
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "settings-advanced");
  for (const id of ["settings-subtract-fee", "settings-show-masternodes-row", "settings-spend-unconfirmed", "settings-dust-on", "settings-gift-cards-piggycards", "settings-network-choice", "settings-username-in-requests", "settings-reset"])
    await expect(page.getByTestId(id)).toHaveCount(1);
  const advanced = page.getByTestId("page-settings");
  await expect(advanced).not.toContainText("experimental");
  await expect(advanced).not.toContainText("Testnet coins have no value");
  await noSideways(page);
});

test("Reset options and CoinJoin's Restore defaults act at once: nothing irreversible to confirm", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-reset").tap();
  await expect(page.getByTestId("settings-reset-sheet")).toHaveCount(0);
  await expect(page.getByTestId("settings-reset-done")).toBeVisible();
  // The early-release notice is one of the options reset.
  const notice = page.getByRole("button", { name: "I understand" });
  if (await notice.isVisible()) await notice.tap();
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "settings-coinjoin");
  await page.getByTestId("settings-coinjoin-restore").tap();
  await expect(page.getByTestId("settings-coinjoin-restore-sheet")).toHaveCount(0);
  await expect(page.getByTestId("settings-coinjoin-done")).toBeVisible();
});

test("Wallets: each wallet's rows, and Remove wallet red in a group of its own that still asks", async ({ page }) => {
  await openPhone(page, "two-wallets");
  await fromMore(page, "settings-wallets");
  const wallets = page.locator(".settings-wallet");
  await expect(wallets).toHaveCount(2);
  const first = wallets.first();
  await expect(first.locator(".settings-wallet-actions .settings-action").first()).toBeVisible();
  await expect(first.locator(".settings-wallet-danger [data-testid$='-remove']")).toHaveClass(/is-destructive/);
  await expect(page.locator(".settings-wallet-actions [data-testid$='-remove']")).toHaveCount(0);
  await noSideways(page);
  // Remove still asks first.
  const remove = page.locator(".settings-wallet-danger [data-testid$='-remove']:enabled").first();
  await remove.tap();
  await expect(page.getByTestId("settings-remove-sheet")).toBeVisible();
});

test("About names the release and its commit; the whole build is one tap away to copy; no desktop user agent anywhere", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-about");
  const version = page.getByTestId("settings-about-version");
  await expect(version).toContainText(/\d+\.\d+\.\d+/);
  await expect(version).not.toContainText("-dev");
  await expect(version).toContainText("0.1.0 · 1a2b3c4");
  await version.tap();
  const build = page.getByTestId("settings-about-build");
  await expect(build).toContainText(/\d+\.\d+\.\d+/);
  await expect(build.getByRole("button")).toHaveCount(1);
  await expect(page.getByTestId("page-settings")).not.toContainText("dashpay-desktop");
  await page.goBack();
  await expect(page.getByTestId("settings-about-links")).toHaveCount(0);
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "tools-information");
  await page.getByTestId("tools-information").waitFor();
  await expect(page.getByTestId("tools-information")).not.toContainText("User Agent");
});

test("a few values open in a dropdown over the sheet: Report a problem's kind", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "help-contact");
  const kind = page.getByTestId("contact-support-kind");
  await expect(kind).toContainText("Issue");
  const below = page.getByTestId("contact-support-diagnostics");
  await settle(page);
  const before = await below.boundingBox();
  await kind.tap();
  await page.getByTestId("contact-support-kind-menu").waitFor();
  expect(await below.boundingBox()).toEqual(before);
  await page.getByRole("option").nth(1).tap();
  await expect(page.getByTestId("contact-support-kind-menu")).toHaveCount(0);
  await expect(page.getByTestId("contact-support-diagnostics")).toContainText(/feature/i);
});

test("the gift-card sign-up names a missing state at its menu, and goes on once one is picked", async ({ page }) => {
  await openPhone(page, "funded", "light", "&network=mainnet");
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-gift-cards-piggycards").check();
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "explore");
  await page.getByTestId("explore-my-cards").tap();
  await page.getByTestId("gift-accounts-toggle").tap();
  await page.getByLabel("First name").fill("Fixture");
  await page.getByLabel("Last name").fill("Buyer");
  await page.getByLabel("Email", { exact: true }).fill("fixture@example.invalid");
  await page.getByLabel("I accept the PiggyCards terms and conditions").check();
  await page.getByRole("button", { name: "Send email code" }).tap();
  const state = page.getByTestId("gift-state");
  await expect(state).toBeFocused();
  await expect(state).toHaveAttribute("aria-invalid", "true");
  await expect(state).toHaveAccessibleDescription("Select a state");
  await expect(page.locator(".form-field .field-error")).toHaveText("Select a state");
  await state.tap();
  await page.getByTestId("gift-state-CA").tap();
  await expect(state).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Send email code" }).tap();
  await expect(page.getByLabel("Email code", { exact: true })).toBeVisible();
});

test("a date opens a calendar over the page: days after the last allowed are off, arrows move a day, the title jumps to a year", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-repair");
  const field = page.getByTestId("repair-birth-day");
  await field.scrollIntoViewIfNeeded();
  await settle(page);
  const save = page.getByTestId("repair-birth-save");
  const before = await save.boundingBox();
  await field.tap();
  const sheet = page.getByTestId("repair-birth-day-sheet");
  await sheet.waitFor();
  await settle(page);
  expect(await save.boundingBox()).toEqual(before);
  await expect(page.locator("input[type=date]")).toHaveCount(0);
  // Six weeks always, whatever the month.
  const days = sheet.locator(".date-grid > .date-day");
  await expect(days).toHaveCount(42);
  // Nothing after today (the field's max) can be picked.
  const tomorrow = new Date(Date.now() + 86_400_000);
  const next = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  const nextDay = sheet.getByTestId(`repair-birth-day-day-${next}`);
  if ((await nextDay.count()) > 0) await expect(nextDay).toBeDisabled();
  // A day reads its whole date.
  await expect(sheet.locator(".date-day[data-day]").first()).toHaveAttribute("aria-label", /\d{4}/);
  // Years, then months, then the day: three taps back to 2015.
  await sheet.getByTestId("repair-birth-day-title").tap();
  for (let i = 0; i < 3 && !(await sheet.getByTestId("repair-birth-day-year-2015").isVisible()); i++) await sheet.getByTestId("repair-birth-day-prev").tap();
  await sheet.getByTestId("repair-birth-day-year-2015").tap();
  await sheet.getByTestId("repair-birth-day-month-3").tap();
  await sheet.getByTestId("repair-birth-day-day-2015-03-10").focus();
  await page.keyboard.press("ArrowRight");
  await expect(sheet.getByTestId("repair-birth-day-day-2015-03-11")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sheet).toHaveCount(0);
  await expect(field).toHaveAttribute("data-value", "2015-03-11");
  await expect(field).toContainText("2015");
});

test("a date sheet opens on today when the latest day allowed is today; an arrow past it moves nothing, focus included", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-repair");
  await page.getByTestId("repair-from-date").tap();
  await page.getByTestId("repair-rescan-day").tap();
  const sheet = page.getByTestId("repair-rescan-day-sheet");
  const now = new Date();
  const text = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const day = sheet.getByTestId(`repair-rescan-day-day-${text}`);
  await expect(day).toHaveAttribute("aria-current", "date");
  await day.focus();
  await page.keyboard.press("ArrowRight");
  await expect(day).toBeFocused();
  const prev = sheet.getByTestId("repair-rescan-day-prev");
  await prev.focus();
  await page.keyboard.press("Enter");
  await expect(prev).toBeFocused();
  await expect(sheet.locator(".date-day[tabindex='0']")).toBeEnabled();
});

test("the currency sheet keeps its height while a search matches nothing", async ({ page }) => {
  await openPhone(page, "fiat");
  await fromMore(page, "settings-general");
  await page.getByTestId("settings-currency-fold").tap();
  const sheet = page.getByTestId("settings-currency-fold-sheet");
  await sheet.waitFor();
  await settle(page);
  const before = await sheet.boundingBox();
  await page.getByTestId("settings-currency-search").fill("zzz");
  await expect(sheet.getByRole("status")).toHaveText("No match");
  await settle(page);
  expect(await sheet.boundingBox()).toEqual(before);
});

for (const [query, row, lands] of [
  ["xpub", "more-find-xpub", "settings-wallets"],
  ["extended public", "more-find-xpub", "settings-wallets"],
  ["masternode keys", "more-find-mn-keys", "mn-keys"],
  ["private key", "more-find-import-keys", "settings-import-card"],
] as const)
  test(`More's search finds "${query}" and opens it in two taps`, async ({ page }) => {
    await openPhone(page);
    await page.getByTestId("tab-more").tap();
    await page.getByTestId("more-search").fill(query);
    await page.getByTestId("more-results").getByTestId(row).tap();
    await expect(page.getByTestId(lands).first()).toBeVisible();
  });

test("More's search leaves the masternode keys out while Show Masternodes is Off", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-show-masternodes-row").tap();
  await page.getByTestId("settings-show-masternodes-off").tap();
  await page.getByTestId("compact-back").tap();
  await page.getByTestId("more-list-settings").waitFor();
  await page.getByTestId("compact-back").tap();
  await page.getByTestId("more-search").fill("masternode keys");
  await expect(page.getByTestId("more-results").or(page.getByTestId("more-no-results")).first()).toBeVisible();
  await expect(page.getByTestId("more-find-mn-keys")).toHaveCount(0);
});
