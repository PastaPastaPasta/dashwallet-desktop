import { expect, test, type Page } from "@playwright/test";
import { MAIN_PHRASE } from "../../src/fixture/vault";
import { trackPageErrors } from "../helpers";
import { backUpNow, fromMore, openPhone, protectWallet, pickDate } from "./phone";

// Unlocking, locking and setting up on a phone (docs/design/MOBILE-UNLOCK.md): wallets the phone's
// lock protects (`unlock=device`, made before the app PIN, still open as they did), passphrase
// wallets, and onboarding; the PIN itself is pin.spec.ts. The system prompt can be cancelled or held.

const prompts = (page: Page) => page.evaluate(() => window.__dwFixture!.world.phone!.prompts);
const lockState = (page: Page) => page.evaluate(() => window.__dwFixture!.world.lock.state);
/** The phone's next system prompts pass. */
const answerOk = (page: Page) => page.evaluate(() => window.__dwFixture!.setPromptAnswers(["ok"]));

/** The page can be sent to the background (`document.visibilityState`), as the OS does. */
async function controllableVisibility(page: Page) {
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    (window as unknown as { __setHidden: (h: boolean) => void }).__setHidden = (h) => {
      hidden = h;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
}
const setHidden = (page: Page, hidden: boolean) => page.evaluate((h) => (window as unknown as { __setHidden: (h: boolean) => void }).__setHidden(h), hidden);

async function lock(page: Page) {
  await fromMore(page, "lock");
  await page.getByTestId("lock-screen").waitFor();
}

test.describe.configure({ timeout: 120_000 });

test("a device-protected wallet asks the phone once when the lock screen appears, and opens", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "funded", "light", "&unlock=device");
  const before = await prompts(page);
  await lock(page);
  await expect(page.getByTestId("lock-screen")).toHaveAttribute("data-unlock", "device");
  await expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
  expect(await prompts(page)).toBe(before + 1);
  expect(await lockState(page)).toBe("unlocked");
  expect(errors).toEqual([]);
});

test("a cancelled prompt leaves the wallet locked, says nothing and is not asked again by itself", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel");
  await lock(page);
  await expect(page.getByTestId("lock-device")).toBeEnabled();
  await expect(page.getByTestId("lock-error")).toHaveText("");
  expect(await lockState(page)).toBe("locked");
  const after = await prompts(page);
  await page.waitForTimeout(1500);
  expect(await prompts(page)).toBe(after);
  // No passphrase field, no "For mixing only", and the one button names the phone's method.
  await expect(page.getByTestId("lock-field")).toHaveCount(0);
  await expect(page.getByTestId("lock-mixing-only")).toBeHidden();
  const unlock = page.getByTestId("lock-device");
  await expect(unlock).toHaveText("Unlock with Face ID");
  await answerOk(page);
  await unlock.tap();
  await expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
});

test("Android names its fingerprint, and a phone with only a passcode names that", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel", "android");
  await lock(page);
  await expect(page.getByTestId("lock-device")).toHaveText("Unlock with your fingerprint");
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel&phoneLock=passcode");
  await lock(page);
  await expect(page.getByTestId("lock-device")).toHaveText("Unlock with your passcode");
});

test("the lock screen does not ask while the app is in the background; Immediately locks on leaving", async ({ page }) => {
  await controllableVisibility(page);
  await openPhone(page, "funded", "light", "&unlock=device");
  await fromMore(page, "settings-security");
  const autoLock = page.getByTestId("settings-auto-lock");
  // A phone starts at one minute, and offers Immediately first.
  await expect(autoLock).toContainText("1 minute");
  await autoLock.tap();
  const values = page.getByTestId("settings-auto-lock-sheet").getByRole("radio");
  await expect(values.first()).toHaveText("Immediately");
  await values.first().tap();
  await expect(autoLock).toContainText("Immediately");
  const before = await prompts(page);
  await setHidden(page, true);
  await expect(page.getByTestId("lock-screen")).toBeVisible();
  await page.waitForTimeout(1200);
  expect(await prompts(page)).toBe(before);
  await setHidden(page, false);
  await expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
  expect(await prompts(page)).toBe(before + 1);
});

test("a passphrase wallet: the field with Unlock right under it, and a wrong passphrase said plainly", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=passphrase");
  await lock(page);
  const field = page.getByTestId("lock-field");
  // iOS types only into a field the person tapped (WKWebView starts no input session for a script's
  // focus): the field waits for the tap rather than read as focused while it takes no keys.
  await expect(field).not.toBeFocused();
  await field.tap();
  await expect(field).toBeFocused();
  const fieldBox = (await field.boundingBox())!;
  const submitBox = (await page.getByTestId("lock-submit").boundingBox())!;
  expect(submitBox.y - (fieldBox.y + fieldBox.height)).toBeLessThan(40);
  await expect(page.getByTestId("lock-mixing-only")).toBeHidden();
  await field.fill("not it");
  await field.press("Enter");
  await expect(page.getByTestId("lock-error")).toContainText("Wrong passphrase.");
  await field.fill("demo");
  await page.getByTestId("lock-submit").tap();
  await expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
  expect(await prompts(page)).toBe(0);
});

test("biometric unlock of a passphrase wallet: asked by itself; its own Use passphrase button shows the field", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=biometric&prompt=cancel");
  await lock(page);
  await expect(page.getByTestId("lock-field")).toBeVisible();
  // Shown after the prompt, not in a tap: on iOS it waits for one.
  await expect(page.getByTestId("lock-field")).not.toBeFocused();
  await expect(page.getByTestId("lock-biometric")).toHaveText(/Unlock with Face ID/);
  expect(await prompts(page)).toBe(1);
  await answerOk(page);
  await page.getByTestId("lock-biometric").tap();
  await expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
});

test("Android's passphrase field waits for a tap too: no phone raises a keyboard unasked", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=passphrase", "android");
  await lock(page);
  await expect(page.getByTestId("lock-field")).not.toBeFocused();
  await page.getByTestId("lock-field").tap();
  await expect(page.getByTestId("lock-field")).toBeFocused();
});

test("Quick Receive shows the receive QR and the wallet stays locked", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel");
  await lock(page);
  const receive = page.getByTestId("lock-receive");
  const scan = page.getByTestId("lock-scan-pay");
  // In the thumb zone: the screen's lower third.
  const viewport = page.viewportSize()!;
  for (const tile of [receive, scan]) {
    const box = (await tile.boundingBox())!;
    expect(box.y).toBeGreaterThan(viewport.height * 0.66);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await receive.tap();
  await expect(page.getByTestId("quick-receive-qr")).toBeVisible();
  await expect(page.getByTestId("quick-receive-address")).toBeVisible();
  expect(await lockState(page)).toBe("locked");
});

test("a wallet this phone can no longer open offers its recovery phrase, and no Scan to pay", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel");
  await page.evaluate(() => void (window.__dwFixture!.world.phone!.keyLost = true));
  await lock(page);
  await expect(page.getByTestId("lock-forgot")).toBeVisible();
  await expect(page.getByTestId("lock-receive")).toBeVisible();
  await expect(page.getByTestId("lock-scan-pay")).toHaveCount(0);
});

test("Send on a device-protected wallet: no passphrase field; a cancelled prompt keeps the review, then it sends", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device&prompt=cancel");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-address").fill("yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf");
  await page.getByTestId("pay-amount").fill("0.25");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  const send = page.getByTestId("pay-confirm-send");
  await expect(send).toHaveText("Send with Face ID", { timeout: 15_000 });
  await expect(page.getByTestId("pay-confirm-passphrase")).toHaveCount(0);
  await send.tap();
  await expect(page.getByTestId("pay-confirm-error")).toHaveText("Cancelled. Nothing changed.", { timeout: 15_000 });
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await answerOk(page);
  await send.tap();
  await expect(page.getByTestId("pay-result-sent")).toBeVisible({ timeout: 15_000 });
});

test("Security on a phone: one line on what protects the wallet, no Forgot passphrase, no coming-soon row", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=device");
  await fromMore(page, "settings-security");
  const settings = page.getByTestId("page-settings");
  await expect(page.getByTestId("settings-encryption-state")).toHaveText("Protected by Face ID and your iPhone passcode");
  await expect(page.getByTestId("settings-forgot")).toHaveCount(0);
  await expect(page.getByTestId("settings-change-passphrase")).toHaveText("Add a passphrase");
  await expect(page.getByTestId("settings-payment-auth").locator("..")).toContainText("Confirm every payment with Face ID");
  await expect(settings).not.toContainText(/coming soon|key press|this computer|…/i);

  await openPhone(page, "funded", "light", "&unlock=passphrase", "android");
  await fromMore(page, "settings-security");
  await expect(page.getByTestId("settings-encryption-state")).toHaveText("Protected by your passphrase");
  await expect(page.getByTestId("settings-biometric-unlock")).toBeVisible();
  await expect(page.getByTestId("page-settings")).not.toContainText(/coming soon|key press|this computer/i);
});

test("a phone without a biometric hides biometric unlock rather than apologising", async ({ page }) => {
  await openPhone(page, "funded", "light", "&unlock=passphrase&phoneLock=passcode");
  await fromMore(page, "settings-security");
  await expect(page.getByTestId("settings-biometric-row")).toHaveCount(0);
  await expect(page.getByTestId("page-settings")).not.toContainText(/coming soon/i);
});

test("welcome on a phone: light status-bar icons on its blue; a first run's Advanced shows Mainnet chosen", async ({ page }) => {
  await openPhone(page, "no-wallet-mainnet", "light", "", "android");
  await expect(page.getByTestId("onboarding")).toHaveAttribute("data-hero", "true");
  await expect(page.locator("html")).toHaveAttribute("data-status-bar", "light");
  await page.getByTestId("onboarding-advanced").tap();
  await expect(page.getByTestId("onboarding-network-mainnet")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("onboarding-network-testnet")).toHaveAttribute("aria-pressed", "false");
  // The default is pressed already: tapping it opens nothing.
  await page.getByTestId("onboarding-network-mainnet").tap();
  await expect(page.getByTestId("network-switching")).toHaveCount(0);
  await page.getByTestId("onboarding-advanced-sheet").locator(".sheet-close").tap();
  await page.getByTestId("onboarding-create").tap();
  await page.getByTestId("onboarding-pin-keys").waitFor();
  await expect(page.locator("html")).toHaveAttribute("data-status-bar", "dark");
});

test("onboarding: a brand welcome with one primary action, the network under Advanced", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await expect(page.getByTestId("onboarding")).toHaveAttribute("data-hero", "true");
  await expect(page.getByTestId("onboarding-create")).toHaveText("Create a new wallet");
  await expect(page.getByTestId("onboarding-restore")).toHaveText("I already have a wallet");
  await expect(page.getByTestId("onboarding-network")).toBeHidden();
  await expect(page.getByTestId("onboarding-restore-file")).toBeHidden();
  await page.getByTestId("onboarding-advanced").tap();
  await expect(page.getByTestId("onboarding-network")).toBeVisible();
  await expect(page.getByTestId("onboarding-restore-file")).toBeVisible();
});

// A build without app PINs (the app until its PIN commands land: `pin=unsupported`) keeps the
// round-1 flows: the phone's lock in one tap, and a passphrase with the reason on a phone without one.
test("a build without app PINs: create protects with Face ID in one tap; launch to Home in 8 taps", async ({ page }) => {
  await openPhone(page, "no-wallet", "light", "&pin=unsupported");
  let taps = 0;
  const tap = async (id: string) => {
    taps++;
    await page.getByTestId(id).tap();
  };
  await tap("onboarding-create");
  await expect(page.getByTestId("onboarding-device-lock")).toHaveText("Protect with Face ID");
  await expect(page.getByTestId("onboarding-pin-keys")).toHaveCount(0);
  await tap("onboarding-device-lock");
  await backUpNow(page);
  const words = await page.getByTestId("onboarding-phrase-words").locator(".phrase-word").allTextContents();
  taps++;
  await page.getByTestId("onboarding-written-down").check();
  await tap("onboarding-phrase-continue");
  await page.getByTestId("onboarding-verifyPhrase").waitFor();
  for (const slot of await page.getByTestId("verify-slot").all()) {
    const n = Number((await slot.locator(".verify-slot-label").textContent())!.replace(/\D/g, ""));
    const word = words[n - 1].trim();
    taps++;
    await page.getByTestId("verify-chip").filter({ hasText: new RegExp(`^${word}$`) }).first().tap();
  }
  await expect(page.getByTestId("onboarding")).toHaveCount(0, { timeout: 15_000 });
  expect(taps).toBe(8);
  expect(await page.evaluate(() => window.__dwFixture!.world.phone!.protected)).toBe(true);
  expect(await page.evaluate(() => window.__dwFixture!.world.phone!.pin)).toBe(false);
});

test("a build without app PINs on a phone without a screen lock: a passphrase only, and it says why", async ({ page }) => {
  await openPhone(page, "no-wallet", "light", "&pin=unsupported&phoneLock=none");
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByTestId("onboarding-device-no-lock")).toBeVisible();
  await expect(page.getByTestId("onboarding-device-lock")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-use-pin")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-passphrase-new")).toBeVisible();
});

test("a build without app PINs: Security offers no PIN", async ({ page }) => {
  await openPhone(page, "funded", "light", "&pin=unsupported&unlock=device");
  await fromMore(page, "settings-security");
  await expect(page.getByTestId("settings-change-pin")).toHaveCount(0);
  await expect(page.getByTestId("settings-protection-advanced")).toHaveCount(0);
});

test("create on a phone without a screen lock: the app PIN still protects it", async ({ page }) => {
  await openPhone(page, "no-wallet", "light", "&phoneLock=none");
  await page.getByTestId("onboarding-create").tap();
  await expect(page.getByRole("heading", { name: "Set a PIN" })).toBeVisible();
  await expect(page.getByTestId("onboarding-device-no-lock")).toHaveCount(0);
});

test("restore on a phone: a word not in the list is underlined and named under the field, the words are counted, Continue waits for a valid phrase", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  const advanced = await page.getByTestId("restore-advanced").boundingBox();
  await page.getByTestId("restore-input").fill("abandon zzzz ability ");
  await expect(page.getByTestId("restore-count")).toHaveText("3 of 12");
  await expect(page.getByTestId("restore-marks").locator("mark")).toHaveText(["zzzz"]);
  // The marks lie under the field's own letters: the same type and box.
  const style = (id: string) => page.getByTestId(id).evaluate((el) => { const s = getComputedStyle(el); return [s.font, s.lineHeight, s.padding, s.borderWidth]; });
  expect(await style("restore-marks")).toEqual(await style("restore-input"));
  // One line under the field names it, where the eye is.
  await expect(page.getByTestId("restore-problem")).toHaveText("“zzzz” isn't in the word list.");
  await expect(page.getByTestId("restore-problem")).toBeVisible();
  await expect(page.getByTestId("restore-problem")).not.toHaveClass(/sr-only/);
  // Right under the field, and nothing under it moves.
  const field = (await page.getByTestId("restore-input").boundingBox())!;
  const line = (await page.getByTestId("restore-problem").boundingBox())!;
  expect(line.y - (field.y + field.height)).toBeLessThan(24);
  expect(await page.getByTestId("restore-advanced").boundingBox()).toEqual(advanced);
  await page.getByTestId("restore-input").fill("abandon zzzz ability yyyy ");
  await expect(page.getByTestId("restore-problem")).toHaveText("2 words aren't in the word list.");
  await expect(page.getByTestId("restore-marks").locator("mark")).toHaveText(["zzzz", "yyyy"]);
  // The phone's own spelling help stays off: no red underline of its own, no capital, no correction.
  const input = page.getByTestId("restore-input");
  for (const [name, value] of [["spellcheck", "false"], ["autocorrect", "off"], ["autocapitalize", "off"], ["autocomplete", "off"]]) await expect(input).toHaveAttribute(name, value);
  await expect(page.getByTestId("restore-continue")).toBeDisabled();
  await page.getByTestId("restore-input").fill(MAIN_PHRASE);
  await expect(page.getByTestId("restore-count")).toHaveText("12 of 12");
  await expect(page.getByTestId("restore-marks")).toHaveCount(0);
  await expect(page.getByTestId("restore-continue")).toBeEnabled();
});

test("restore on a phone: the creation date is the app's own date control, not the browser's", async ({ page }) => {
  await openPhone(page, "no-wallet", "light", "", "android");
  await page.getByTestId("onboarding-restore").tap();
  await page.getByTestId("restore-advanced").tap();
  await page.getByTestId("restore-scan-date").tap();
  const sheet = page.getByTestId("restore-advanced-sheet");
  await expect(sheet.locator('input[type="date"]')).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await pickDate(page, "restore-date", "2024-03-15");
  await expect(page.getByTestId("restore-date")).toHaveAttribute("data-value", "2024-03-15");
  await expect(page.getByTestId("restore-scan-start")).toContainText("The scan starts at block");
});

test("restore on a phone: one screen with the options under Advanced, then the PIN", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  await page.getByTestId("onboarding-restorePhrase").waitFor();
  // Advanced opens in a sheet: the field and Continue stay where they are.
  const field = await page.getByTestId("restore-input").boundingBox();
  await page.getByTestId("restore-advanced").tap();
  await expect(page.getByTestId("restore-advanced-sheet")).toContainText("Extra recovery word");
  expect(await page.getByTestId("restore-input").boundingBox()).toEqual(field);
  await page.getByTestId("restore-advanced-sheet").locator(".sheet-close").tap();
  await page.getByTestId("restore-input").fill(MAIN_PHRASE);
  await page.getByTestId("restore-continue").tap();
  await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuemax", "2");
  await protectWallet(page);
  await expect(page.getByTestId("onboarding")).toHaveCount(0, { timeout: 15_000 });
  expect(await page.evaluate(() => window.__dwFixture!.world.phone!.pin)).toBe(true);
});

test("restore on a phone: Back from Protect returns to the phrase, not to a separate options screen", async ({ page }) => {
  await openPhone(page, "no-wallet");
  await page.getByTestId("onboarding-restore").tap();
  await page.getByTestId("restore-input").fill(MAIN_PHRASE);
  await page.getByTestId("restore-continue").tap();
  await page.getByTestId("onboarding-choosePassphrase").waitFor();
  await page.getByTestId("onboarding-back").tap();
  await expect(page.getByTestId("onboarding-restorePhrase")).toBeVisible();
});

test("a phone never asks about prices in onboarding: they are on, and the switch stays in Settings", async ({ page }) => {
  await openPhone(page, "fiat-first-run");
  await page.getByTestId("onboarding-create").tap();
  await protectWalletAndVerify(page);
  await expect(page.getByTestId("onboarding")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("onboarding-rates")).toHaveCount(0);
  await expect(page.getByTestId("rates-consent-card")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.rates.settings)).toMatchObject({ enabled: true, disclosed: true });
});

/** Protect with the app PIN, then write down and verify the phrase. */
async function protectWalletAndVerify(page: Page) {
  await protectWallet(page);
  await backUpNow(page);
  const words = await page.getByTestId("onboarding-phrase-words").locator(".phrase-word").allTextContents();
  await page.getByTestId("onboarding-written-down").check();
  await page.getByTestId("onboarding-phrase-continue").tap();
  for (const slot of await page.getByTestId("verify-slot").all()) {
    const n = Number((await slot.locator(".verify-slot-label").textContent())!.replace(/\D/g, ""));
    await page.getByTestId("verify-chip").filter({ hasText: new RegExp(`^${words[n - 1].trim()}$`) }).first().tap();
  }
}
