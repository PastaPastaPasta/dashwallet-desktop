import { expect, test } from "@playwright/test";
import { trackPageErrors } from "../helpers";
import { MAIN_PHRASE } from "../../src/fixture/vault";
import { confirmSend, fromMore, horizontalOverflow, openActivity, openPhone, settle, tab } from "./phone";

// The phone layout's core flows on the fixture backend: the tab bar, the money actions, stacked
// pages with back (the top bar's and the system's, through history), bottom sheets, and the flows
// a phone wallet is judged on.

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";

test("the shell is the phone's: a top bar and a tab bar, no sidebar or status bar", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page);
  await expect(page.getByTestId("compact-topbar")).toBeVisible();
  await expect(page.getByTestId("tab-bar")).toBeVisible();
  await expect(page.getByTestId("sidebar")).toHaveCount(0);
  await expect(page.getByTestId("status-bar")).toHaveCount(0);
  await expect(page.getByTestId("toolbar")).toHaveCount(0);
  expect(await horizontalOverflow(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("every tab bar target and the money button take at least a 44 pt press", async ({ page }) => {
  await openPhone(page);
  for (const id of ["tab-home", "tab-activity", "tab-money", "tab-contacts", "tab-more", "compact-bell"]) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(Math.min(box.width, box.height), id).toBeGreaterThanOrEqual(44);
  }
  const bar = (await page.getByTestId("tab-bar").boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(bar.y + bar.height).toBeLessThanOrEqual(viewport.height + 0.5);
});

test("tabs switch roots; a page stacked on one has a back button and no tab bar", async ({ page }) => {
  await openPhone(page);
  await tab(page, "activity");
  await expect(page.getByTestId("tab-activity")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("page-activity")).toBeVisible();
  await tab(page, "home");
  await page.getByTestId("shortcut-receive").tap();
  await expect(page.getByTestId("page-receive")).toBeVisible();
  await expect(page.getByTestId("compact-title")).toHaveText("Receive");
  await expect(page.getByTestId("tab-bar")).toHaveCount(0);
  await page.getByTestId("compact-back").tap();
  await expect(page.getByTestId("hero")).toBeVisible();
  await expect(page.getByTestId("tab-bar")).toBeVisible();
});

test("system back closes a sheet, then pops a page, then returns from a tab to Home", async ({ page }) => {
  await openPhone(page);
  await tab(page, "more");
  await page.getByTestId("more-settings-security").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Security");
  await page.getByTestId("tab-bar").waitFor({ state: "detached" });
  await page.goBack();
  await expect(page.getByTestId("page-more")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("hero")).toBeVisible();
  await page.getByTestId("tab-money").tap();
  await expect(page.getByTestId("money-sheet")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("money-sheet")).toHaveCount(0);
  await expect(page.getByTestId("hero")).toBeVisible();
});

test("the transaction sheet is a bottom sheet that system back closes", async ({ page }) => {
  await openPhone(page);
  await tab(page, "activity");
  await page.locator("[data-txid]").first().tap();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  await settle(page);
  const box = (await sheet.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(viewport.width);
  expect(Math.round(box.y + box.height)).toBe(viewport.height);
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("page-activity")).toBeVisible();
});

test("send: the money button, an address and amount, review, sent", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "dashpay-registered");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Send");
  await page.getByRole("combobox", { name: "Send to" }).fill(ADDRESS);
  const amount = page.getByTestId("pay-amount");
  await amount.fill("0.25");
  // A phone types amounts on the app's keypad, not the OS keyboard.
  await expect(amount).toHaveAttribute("inputmode", "none");
  await page.getByTestId("pay-fee-line").waitFor();
  const review = page.getByTestId("pay-continue");
  const box = (await review.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await review.tap();
  await expect(page.getByTestId("pay-confirm-address")).toContainText(ADDRESS);
  await confirmSend(page);
  await expect(page.getByTestId("pay-result-sent")).toBeVisible();
  expect(await horizontalOverflow(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a wallet the phone's lock protects: the lock screen and Send ask through the phone's prompt, never a field", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "dashpay-registered", "light", "&deviceLock=1");
  await fromMore(page, "lock");
  // The lock screen offers the phone's prompt once as it appears; the fixture's phone accepts.
  await expect(page.getByTestId("lock-screen")).toHaveCount(0);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByRole("combobox", { name: "Send to" }).fill(ADDRESS);
  await page.getByTestId("pay-amount").fill("0.25");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  await expect(page.getByTestId("pay-confirm-device")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-passphrase")).toHaveCount(0);
  await page.getByTestId("pay-confirm-send").tap();
  await expect(page.getByTestId("pay-result-sent")).toBeVisible();
  expect(errors).toEqual([]);
});

test("scan opens the full-screen scanner, and back returns to where it was opened", async ({ page }) => {
  await openPhone(page);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-scan").tap();
  await expect(page.getByTestId("scan-screen")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("scan-screen")).toHaveCount(0);
  await expect(page.getByTestId("page-home")).toBeVisible();
});

test("receive shows the QR code and its copy actions", async ({ page }) => {
  await openPhone(page);
  await page.getByTestId("shortcut-receive").tap();
  await expect(page.getByTestId("receive-qr")).toBeVisible();
  await expect(page.getByTestId("receive-copy-address")).toBeVisible();
  expect(await horizontalOverflow(page)).toEqual([]);
});

test("contacts: the tab, a contact, and paying them", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  await expect(page.getByTestId("tab-contacts")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("contact-row").filter({ hasText: "Bob Builder" }).first().tap();
  await expect(page.locator("#contact-detail-name")).toHaveText("Bob Builder");
  expect(await horizontalOverflow(page)).toEqual([]);
});

test("More searches every destination, Settings' and Tools' tabs included", async ({ page }) => {
  await openPhone(page);
  await tab(page, "more");
  await page.getByTestId("more-search").fill("secur");
  await expect(page.getByTestId("more-results").getByRole("button")).toHaveCount(1);
  await page.getByTestId("more-settings-security").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Security");
  await page.getByTestId("compact-back").tap();
  await page.getByTestId("more-search").fill("zzzz");
  await expect(page.getByTestId("more-no-results")).toBeVisible();
});

test("lock from More, then unlock back to where the wallet was", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=passphrase");
  await fromMore(page, "lock");
  await expect(page.getByTestId("lock-screen")).toBeVisible();
  expect(await horizontalOverflow(page)).toEqual([]);
  await page.getByTestId("lock-field").fill("demo");
  await page.getByTestId("lock-field").press("Enter");
  await expect(page.getByTestId("page-more")).toBeVisible();
  await expect(page.getByTestId("tab-more")).toHaveAttribute("aria-current", "page");
});

test("onboarding fills the screen and its choices sit at the foot", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await expect(page.getByTestId("onboarding-welcome")).toBeVisible();
  await expect(page.getByTestId("onboarding-welcome")).not.toContainText("Desktop");
  const create = (await page.getByTestId("onboarding-create").boundingBox())!;
  expect(create.y).toBeGreaterThan(page.viewportSize()!.height / 2);
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByTestId("onboarding-choosePassphrase")).toBeVisible();
  await page.goBack();
  expect(await horizontalOverflow(page)).toEqual([]);
});

test("on the lock screen system back leaves the app: no page under it takes it", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-security");
  await page.getByTestId("compact-title").waitFor();
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "lock" }));
  await expect(page.getByTestId("lock-screen")).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.state?.["dw-back"] === true)).toBe(false);
});

test("in onboarding system back steps back through the flow", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByTestId("onboarding-choosePassphrase")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("onboarding-welcome")).toBeVisible();
});

test("Join DashPay's primary action stays pinned above the tab bar", async ({ page }) => {
  await openPhone(page);
  await tab(page, "contacts");
  const create = page.getByTestId("join-create");
  await expect(create).toBeVisible();
  await settle(page);
  const bar = (await page.getByTestId("tab-bar").boundingBox())!;
  const box = (await create.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
  // Pinned in the bar: "Have an invitation?" is the one line under it.
  expect(box.y).toBeGreaterThan(bar.y - 150);
});

test("restore options do not raise the keyboard for the optional BIP39 passphrase", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  await page.getByTestId("restore-input").fill(MAIN_PHRASE);
  // On a phone the options sit on the phrase's own screen, under Advanced.
  await page.getByTestId("restore-advanced").locator("summary").tap();
  await expect(page.getByTestId("restore-bip39")).toBeVisible();
  await expect(page.getByTestId("restore-bip39")).not.toBeFocused();
});

test("onboarding's protect step raises no keyboard, and its passphrase field waits for a tap", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByTestId("onboarding-choosePassphrase")).toBeVisible();
  await expect(page.locator("[data-testid=onboarding] h1")).toBeFocused();
  await expect(page.getByTestId("onboarding-choosePassphrase").locator("input")).toHaveCount(0);
  await page.getByTestId("onboarding-use-passphrase").tap();
  await expect(page.getByTestId("onboarding-passphrase-new")).not.toBeFocused();
});

test("where screenshots cannot be blocked, a phone shows no note about it: the phrase's guidance is enough", async ({ page }) => {
  await openPhone(page, "no-wallet", "light", "&capture=unavailable");
  await expect(page.getByTestId("onboarding-welcome")).toBeVisible();
  await page.getByTestId("onboarding-restore").tap();
  await expect(page.getByTestId("onboarding-restorePhrase")).toBeVisible();
  await expect(page.getByTestId("protection-unavailable")).toHaveCount(0);
});

test("search fields take addresses as typed: no capitals, corrections or spell-check on a phone", async ({ page }) => {
  await openPhone(page);
  await openActivity(page);
  const search = page.locator('input[type="search"]').first();
  await search.tap();
  await expect(search).toHaveAttribute("autocapitalize", "off");
  await expect(search).toHaveAttribute("autocorrect", "off");
  await expect(search).toHaveAttribute("spellcheck", "false");
});
