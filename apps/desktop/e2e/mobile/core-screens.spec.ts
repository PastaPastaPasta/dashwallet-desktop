import { expect, test, type Page } from "@playwright/test";
import { trackPageErrors } from "../helpers";
import { fromMore, horizontalOverflow, openActivity, openPhone, settle, tab } from "./phone";

// First run and the daily screens as a phone draws them: Activity's filter sheet and chips, the
// transaction details, the lock screen (with and without a biometric unlock), onboarding, Home's
// header and the wallet switcher, and the phone's wording of the catalog (i18n/deviceCopy.ts).

async function noOverflow(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

test("Activity: one search line; the filters live in a sheet and show as chips that remove themselves", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page);
  await openActivity(page);
  await expect(page.getByTestId("tx-date")).toBeHidden();
  await expect(page.getByTestId("tx-categories")).toBeHidden();
  await expect(page.getByTestId("tx-export-csv")).toBeHidden();
  await expect(page.getByTestId("tx-active-filters")).toHaveCount(0);
  const rows = await page.locator("[data-txid]").count();

  await page.getByTestId("tx-filter-open").tap();
  await expect(page.getByTestId("tx-filter-sheet")).toBeVisible();
  await page.getByTestId("tx-filter-type-received").check();
  await page.getByTestId("tx-filter-date-thisYear").check();
  await expect(page.getByTestId("tx-filter-done")).toHaveText(/^Show \d+ transactions?$|^No matches$/);
  await page.getByTestId("tx-filter-done").tap();
  await expect(page.getByTestId("tx-filter-sheet")).toHaveCount(0);

  await expect(page.getByTestId("tx-active-type")).toHaveText("Received");
  await expect(page.getByTestId("tx-active-date")).toHaveText("This year");
  await expect(page.getByTestId("tx-filter-open")).toHaveAttribute("aria-label", "Filters, 2 on");
  await expect(page.getByTestId("tx-filter-open")).toContainText("2");
  await noOverflow(page);

  await page.getByTestId("tx-active-type").tap();
  await expect(page.getByTestId("tx-active-type")).toHaveCount(0);
  await expect(page.getByTestId("tx-active-date")).toBeVisible();
  await page.getByTestId("tx-active-date").tap();
  await expect(page.getByTestId("tx-active-filters")).toHaveCount(0);
  await expect(page.locator("[data-txid]")).toHaveCount(rows);
  expect(errors).toEqual([]);
});

test("Activity: the minimum amount filters in the sheet, and Clear all takes every filter off", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  await page.getByTestId("tx-filter-open").tap();
  await page.getByTestId("tx-filter-min").fill("1");
  await expect(page.getByTestId("tx-filter-min")).toHaveAttribute("inputmode", "decimal");
  await page.getByTestId("tx-filter-type-sent").check();
  await page.getByTestId("tx-filter-done").tap();
  await expect(page.getByTestId("tx-active-min")).toHaveText("At least 1 DASH");
  await page.getByTestId("tx-filters-clear").tap();
  await expect(page.getByTestId("tx-active-filters")).toHaveCount(0);
});

test("Activity: Export is in the header's More menu; the day header sticks while its rows scroll", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  await page.getByTestId("tx-more").tap();
  await expect(page.getByTestId("tx-more-sheet")).toBeVisible();
  await expect(page.getByTestId("tx-more-export")).toHaveText(/Export CSV/);
  await page.getByTestId("tx-more-sheet").getByRole("button", { name: "Close" }).tap();
  await expect(page.getByTestId("tx-more-sheet")).toHaveCount(0);
  const header = page.getByTestId("tx-group-0").locator(".tx-group-header");
  await expect(header).toHaveCSS("position", "sticky");
  for (const id of ["tx-filter-open", "tx-more"]) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(Math.min(box.width, box.height), id).toBeGreaterThanOrEqual(44);
  }
});

test("transaction details: facts as two columns, a tap shows a shortened value whole, the label saves in place", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  await page.locator("[data-txid]").first().tap();
  const sheet = page.getByTestId("tx-detail");
  await sheet.getByTestId("tx-detail-facts").waitFor();
  await expect(sheet.getByTestId("tx-detail-status")).toHaveCSS("border-radius", /px/);
  const row = sheet.getByTestId("tx-detail-facts").locator(".detail-row").first();
  const [label, value] = [row.locator(".detail-label"), row.locator(".detail-value")];
  const [lb, vb] = [(await label.boundingBox())!, (await value.boundingBox())!];
  expect(vb.x).toBeGreaterThan(lb.x + lb.width - 1);

  const reveal = sheet.locator(".identifier-reveal").first();
  await expect(reveal).toHaveAttribute("aria-expanded", "false");
  const shown = reveal.locator("bdi");
  await expect(shown).toContainText("…");
  const short = await shown.innerText();
  await reveal.tap();
  await expect(reveal).toHaveAttribute("aria-expanded", "true");
  await expect(shown).not.toContainText("…");
  expect((await shown.innerText()).length).toBeGreaterThan(short.length);

  await expect(sheet.getByTestId("tx-label-save")).toBeHidden();
  await sheet.getByTestId("tx-label-input").fill("Rent");
  await sheet.getByTestId("tx-label-input").blur();
  await expect(page.locator("[data-txid]").first()).toContainText("Rent");
  await expect(sheet.getByTestId("tx-detail-explorer-row")).toBeVisible();
  await expect(sheet.getByTestId("tx-detail-explorer")).toBeHidden();
  await noOverflow(page);
});

test("transaction details: a note typed and left with back or Escape, no blur, is still saved", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  const row = page.locator("[data-txid]").first();
  await row.tap();
  await page.getByTestId("tx-label-input").fill("Paid the plumber");
  await page.getByTestId("tx-label-input").press("Escape");
  await expect(page.getByTestId("tx-detail")).toHaveCount(0);
  await row.tap();
  await expect(page.getByTestId("tx-label-input")).toHaveValue("Paid the plumber");
});

test("transaction details: one Note (the label); a private note already written shows as it is, read only", async ({ page }) => {
  await openPhone(page);
  // A private note written earlier (in a window, or before), on the newest transaction.
  const [noted, plain] = await page.evaluate(() => {
    const w = window.__dwFixture!.world.wallets[0] as unknown as { rows: { txid: string; timestamp: number | null }[]; notes?: Record<string, unknown> };
    const ids = [...w.rows].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0)).map((r) => r.txid);
    (w.notes ??= {})[ids[0]] = { txid: ids[0], note: "Plumber, March", category: null, updatedAt: 0 };
    return [ids[0], ids[1]];
  });
  await openActivity(page);
  await page.locator(`[data-txid="${plain}"]`).tap();
  await expect(page.getByTestId("tx-detail-label").locator("label")).toHaveText("Note");
  await expect(page.getByTestId("tx-label-input")).toHaveAttribute("placeholder", "Add a note");
  await expect(page.getByTestId("tx-detail-note")).toHaveCount(0);
  await page.getByTestId("tx-label-input").press("Escape");
  await expect(page.getByTestId("tx-detail")).toHaveCount(0);
  await page.locator(`[data-txid="${noted}"]`).tap();
  await expect(page.getByTestId("tx-note-text")).toHaveText("Plumber, March");
  await expect(page.getByTestId("tx-note-input")).toHaveCount(0);
});

test("Activity: every filter choice in the sheet takes a 44 pt press", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  await page.getByTestId("tx-filter-open").tap();
  await settle(page);
  const options = page.getByTestId("tx-filter-sheet").locator(".filter-sheet-option");
  for (let i = 0; i < (await options.count()); i++) expect((await options.nth(i).boundingBox())!.height).toBeGreaterThanOrEqual(44);
});


test("lock screen (passphrase wallet): show/hide, Unlock right under the field, no wallet content; no biometric button without biometric unlock", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=passphrase");
  await fromMore(page, "lock");
  await expect(page.getByTestId("lock-screen")).toBeVisible();
  await expect(page.getByTestId("lock-screen")).not.toContainText("Main");
  await expect(page.getByTestId("lock-biometric")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-status-bar", "light");
  const field = page.getByTestId("lock-field");
  await field.fill("demo");
  await expect(field).toHaveAttribute("type", "password");
  await page.getByTestId("lock-reveal").tap();
  await expect(field).toHaveAttribute("type", "text");
  await expect(field).toHaveAttribute("autocapitalize", "none");
  await page.getByTestId("lock-reveal").tap();
  await expect(field).toHaveAttribute("type", "password");
  const submit = (await page.getByTestId("lock-submit").boundingBox())!;
  const fieldBox = (await field.boundingBox())!;
  expect(submit.y - (fieldBox.y + fieldBox.height)).toBeLessThan(40);
  await noOverflow(page);
  await page.getByTestId("lock-submit").tap();
  await expect(page.getByTestId("lock-screen")).toHaveCount(0);
});

test("lock screen: with a biometric unlock, its button unlocks with the vault's biometric key", async ({ page }) => {
  // The prompt it offers by itself is cancelled: the button asks again.
  await openPhone(page, "funded", "light", "&unlock=biometric&prompt=cancel");
  await fromMore(page, "lock");
  const button = page.getByTestId("lock-biometric");
  await expect(button).toHaveText(/Unlock with Face ID/);
  await page.evaluate(() => window.__dwFixture!.setPromptAnswers(["ok"]));
  await button.tap();
  await expect(page.getByTestId("lock-screen")).toHaveCount(0);
});

test("status bar: light icons over Home's band, the theme's elsewhere", async ({ page }) => {
  await openPhone(page);
  await page.getByTestId("hero").waitFor();
  await expect(page.locator("html")).toHaveAttribute("data-status-bar", "light");
  await openActivity(page);
  await expect(page.locator("html")).toHaveAttribute("data-status-bar", "dark");
});

test("Home: History links See all to Activity; the switcher is a bottom sheet a tap outside closes", async ({ page }) => {
  await openPhone(page, "two-wallets");
  await page.getByTestId("hero").waitFor();
  await expect(page.getByTestId("history-header").getByRole("button", { name: "Filter" })).toBeHidden();
  await page.getByTestId("history-see-all").tap();
  await expect(page.getByTestId("page-activity")).toBeVisible();
  await tab(page, "home");
  await page.getByTestId("toolbar-wallet-picker").tap();
  const menu = page.getByTestId("toolbar-wallet-menu");
  await expect(menu).toBeVisible();
  await settle(page);
  const box = (await menu.boundingBox())!;
  expect(Math.round(box.y + box.height)).toBe(page.viewportSize()!.height);
  await page.mouse.click(page.viewportSize()!.width / 2, 120);
  await expect(menu).toHaveCount(0);
});

test("Home: the breakdown strip never lets one pool's amount run into the next", async ({ page }) => {
  await openPhone(page);
  const cells = page.getByTestId("hero-breakdown").locator(".breakdown-cell");
  await cells.first().waitFor();
  const n = await cells.count();
  for (let i = 0; i < n; i++) {
    const cell = (await cells.nth(i).boundingBox())!;
    const amount = (await cells.nth(i).locator(".amount").first().boundingBox())!;
    expect(amount.x + amount.width, `cell ${i}`).toBeLessThanOrEqual(cell.x + cell.width + 0.5);
  }
  await noOverflow(page);
});

test("welcome: the title alone, the phone's name, Create and Restore at the thumb", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-welcome").waitFor();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to DashPay");
  await expect(page.getByTestId("onboarding-welcome-text")).toHaveCount(0);
  const create = (await page.getByTestId("onboarding-create").boundingBox())!;
  expect(create.y).toBeGreaterThan(page.viewportSize()!.height / 2);
  await noOverflow(page);
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuenow", "1");
  // Set a PIN, Use Face ID?, the phrase, its check.
  await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-label", "Step 1 of 4");
  await expect(page.getByRole("heading", { name: "Set a PIN" })).toBeVisible();
  await page.getByTestId("onboarding-pin-advanced").tap();
  await page.getByTestId("onboarding-use-passphrase").tap();
  // A passphrase has no "Use Face ID?" after it: one step fewer.
  await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-label", "Step 1 of 3");
  await expect(page.getByTestId("onboarding-choosePassphrase")).toContainText("You'll use it to unlock the wallet and to send Dash.");
  await expect(page.getByTestId("onboarding-choosePassphrase")).not.toContainText("computer");
});

test("restore: Paste takes a whole phrase; suggestions keep one reserved row and complete a word", async ({ page }) => {
  // The fixture wallet's phrase (src/fixture/vault.ts MAIN_PHRASE), copied with stray case and spaces.
  const phrase = "address army metal boil club conduct ill trash thing dynamic trumpet prevent";
  await page.addInitScript((text) => {
    let held = text;
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => held, writeText: async (next: string) => void (held = next) }, configurable: true });
  }, `  ${phrase.toUpperCase()}\n`);
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  const input = page.getByTestId("restore-input");
  await expect(input).toHaveAttribute("autocapitalize", "off");
  await expect(input).toHaveAttribute("autocorrect", "off");
  await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuenow", "1");
  const before = (await page.getByTestId("restore-continue").boundingBox())!;
  await input.fill("abandon ab");
  await expect(page.getByTestId("restore-suggestion").first()).toBeVisible();
  expect((await page.getByTestId("restore-continue").boundingBox())!.y).toBe(before.y);
  await page.getByTestId("restore-suggestion").filter({ hasText: /^ability$/ }).tap();
  await expect(input).toHaveValue(/^abandon ability ?$/);
  await page.getByTestId("restore-paste").tap();
  await expect(input).toHaveValue(phrase);
  // The pasted phrase leaves the clipboard.
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("");
  await expect(page.getByTestId("restore-valid")).toBeVisible();
  await expect(page.getByTestId("restore-continue")).toBeEnabled();
});

test("restore: Paste with an empty clipboard says so", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "  ", writeText: async () => undefined }, configurable: true });
  });
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  await page.getByTestId("restore-paste").tap();
  await expect(page.getByTestId("restore-paste-empty")).toBeVisible();
  await expect(page.getByTestId("restore-input")).toHaveValue("");
});

test("the catalog speaks to a phone: no 'this computer' on Home, Activity or Security", async ({ page }) => {
  await openPhone(page);
  for (const go of [
    async () => page.getByTestId("hero").waitFor(),
    async () => openActivity(page),
    async () => {
      await fromMore(page, "settings-security");
      await page.getByTestId("page-settings").waitFor();
    },
  ]) {
    await go();
    await settle(page);
    const text = await page.locator("main").first().innerText();
    expect(text).not.toMatch(/this computer|this window|DashPay Desktop|Click to/i);
  }
});
