import { expect, test, type Page } from "@playwright/test";
import { fiatText } from "../../src/format/fiat";
import { trackPageErrors } from "../helpers";
import { confirmSend, horizontalOverflow, openPhone, settle } from "./phone";

// A phone's amounts and money flows (W4): shortened balances with every decimal one tap away, one
// balance vocabulary (Dash, Shielded, Platform) with the quiet pools left out, fiat on Testnet at
// Mainnet's price, the docked keypad and one-line availability on Send, the short confirm with its
// Details, the sent state, and the plain copy on Transfer, Home's notice and Receive's requests.

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";
const PRICE = "49.0967";

/** The phone's clipboard, share sheet and vibration, recorded. */
async function phoneApis(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __vibrated: unknown[] };
    w.__vibrated = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "", writeText: async () => undefined } });
    navigator.share = async () => undefined;
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: (p: unknown) => (w.__vibrated.push(p), true) });
  });
}

async function key(page: Page, keys: string) {
  for (const k of keys) await page.getByTestId(`amount-key-${k === "." ? "point" : k}`).tap();
}

async function openSend(page: Page, scenario = "fiat-testnet-dashpay") {
  await phoneApis(page);
  await openPhone(page, scenario);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-amount").waitFor();
}

test("Home: balances shortened, a tap on the balance hides it, every decimal in its pool's sheet, named Dash, with fiat on Testnet", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "fiat-testnet");
  const hero = page.getByTestId("hero-amount");
  await expect(hero).toContainText("32.04");
  await expect(hero).not.toContainText("32.04698287");
  await expect(page.getByTestId("hero-fiat")).toHaveText(/^\$1,5\d\d\.\d\d$/);
  await hero.tap();
  await expect(hero).toContainText("••••");
  await hero.tap();
  await expect(hero).toContainText("32.04");
  const core = page.getByTestId("breakdown-core");
  await expect(core.locator(".breakdown-title")).toHaveText("Dash");
  await expect(core).toContainText("30.39");
  await expect(core).not.toContainText("30.39698287");
  await core.tap();
  await expect(page.getByTestId("balance-info-exact")).toHaveText("Exact balance: 30.39698287 tDASH");
  expect(errors).toEqual([]);
});

test("Home: a wallet with Dash alone shows one balance, its pending line opening Dash's sheet", async ({ page }) => {
  await openPhone(page, "fiat-testnet-dash-only");
  await page.getByTestId("hero").waitFor();
  await expect(page.getByTestId("hero-breakdown")).toHaveCount(0);
  await expect(page.getByTestId("hero-pending")).toHaveText("0.20 pending");
  await page.getByTestId("hero-pending").tap();
  await expect(page.getByTestId("balance-info-sheet")).toBeVisible();
  await expect(page.getByTestId("balance-info-exact")).toBeVisible();
});

test("Home: the dropped-payments notice is one short line with Details", async ({ page }) => {
  await openPhone(page, "dropped-several");
  await expect(page.getByTestId("dropped-notice-text")).toHaveText("2 payments didn't go through");
  await expect(page.getByTestId("dropped-notice-details")).toBeVisible();
  // One line: the text, Details and the dismiss icon share a row.
  const text = await page.getByTestId("dropped-notice-text").boundingBox();
  const details = await page.getByTestId("dropped-notice-details").boundingBox();
  expect(Math.abs(text!.y + text!.height / 2 - (details!.y + details!.height / 2))).toBeLessThan(8);
});

test("Receive: no Platform tab while Platform holds nothing and there is no identity; no requests, no section", async ({ page }) => {
  await phoneApis(page);
  await openPhone(page, "fiat-testnet-dash-only");
  await page.getByTestId("shortcut-receive").tap();
  await page.getByTestId("receive-qr").waitFor();
  await expect(page.getByTestId("platform-receive-toggle")).toHaveCount(0);
  // Shielded unused too: Dash is the page, with no switch of one.
  await expect(page.getByTestId("shielded-receive-open")).toHaveCount(0);
  await expect(page.getByTestId("receive-select-dash")).toHaveCount(0);
  await expect(page.getByTestId("requests-empty")).toBeAttached();
  await expect(page.getByTestId("requests")).toBeHidden();
});

test("Receive: a Platform balance keeps its tab", async ({ page }) => {
  await phoneApis(page);
  await openPhone(page, "fiat-testnet");
  await page.getByTestId("shortcut-receive").tap();
  await expect(page.getByTestId("platform-receive-toggle")).toHaveText("Platform");
});

test("Send: the field says what it takes; a recipient docks the keypad with the other currency and one available line", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openSend(page);
  await expect(page.getByTestId("pay-address")).toHaveAttribute("placeholder", "Username, any address");
  await expect(page.getByTestId("pay-scan").locator(".is-resting")).toHaveText("Pay a username or a Dash address.");
  await expect(page.getByTestId("amount-keypad")).toHaveCount(0);
  await page.getByTestId("pay-address").fill(ADDRESS);
  await expect(page.getByTestId("amount-keypad")).toBeVisible();
  await expect(page.getByTestId("pay-amount")).toBeFocused();
  await expect(page.getByTestId("pay-amount-other-zero")).toHaveText("$0.00");
  await expect(page.getByTestId("pay-available")).toHaveText("30.19 tDASH available");
  await expect(page.locator(".pay-available-pending")).toBeHidden();
  await expect(page.getByTestId("pay-from-value")).toContainText("Dash");
  await key(page, "0.25");
  await expect(page.getByTestId("pay-amount-other")).toHaveText(fiatText(25_000_000, PRICE, "USD", "en-US")!);
  // From already shows the balance: no "available" line repeats it on a phone.
  await expect(page.getByTestId("pay-available")).toBeHidden();
  await expect(page.getByTestId("pay-from-fold")).toContainText("30.19 tDASH");
  expect(await horizontalOverflow(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("Send: the available line follows Home's eye", async ({ page }) => {
  await phoneApis(page);
  await openPhone(page, "fiat-testnet-dashpay");
  await page.getByTestId("compact-discreet").tap();
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-address").fill(ADDRESS);
  await expect(page.getByTestId("pay-available")).toHaveText("•••• tDASH available");
  await expect(page.getByTestId("pay-available-info")).toHaveCount(0);
});

test("Confirm: To, fee and total with fiat; the rest under Details; the address in fours; the credential apart", async ({ page }) => {
  await openSend(page);
  await page.getByTestId("pay-address").fill(ADDRESS);
  await key(page, "0.25");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  await expect(page.getByTestId("pay-confirm-amount")).toContainText("0.25");
  await expect(page.getByTestId("pay-confirm-amount")).not.toContainText("0.25000000");
  // The fee in money, the total as balances read; the exact fee and total under Details.
  await expect(page.getByTestId("pay-confirm-total-value")).toHaveText("About 0.25 tDASH");
  await expect(page.getByTestId("pay-confirm-total-fiat")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-fee-fiat")).toHaveText("< $0.01");
  await expect(page.getByTestId("pay-confirm-total-exact")).toBeHidden();
  await expect(page.getByTestId("pay-confirm-fee-mode")).toBeHidden();
  await expect(page.locator(".confirm-question")).toBeHidden();
  // The address is written whole: no spaces or groups are put into it.
  await expect(page.getByTestId("pay-confirm-address").locator(".address-full")).toHaveText(ADDRESS);
  await page.getByTestId("pay-confirm-details").tap();
  await expect(page.getByTestId("pay-confirm-fee-mode")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-total-exact")).toContainText("0.25000226 tDASH");
  await expect(page.getByTestId("pay-confirm-fee-exact")).toContainText("0.00000226 tDASH");
  // A phone's default wallet is protected by the phone's lock: no field, Send raises its prompt.
  await expect(page.getByTestId("pay-confirm-passphrase")).toHaveCount(0);
  await expect(page.getByTestId("pay-confirm-send")).toHaveText("Send with Face ID", { timeout: 15_000 });
});

test("Sent: a check, the amount with fiat, a short recipient, haptics; the form waits behind until Done", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openSend(page);
  await page.getByTestId("pay-address").fill(ADDRESS);
  await key(page, "0.25");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  await confirmSend(page);
  await expect(page.getByTestId("pay-result-sent")).toBeVisible();
  await expect(page.getByTestId("pay-result-mark")).toBeVisible();
  await expect(page.locator(".result-sent > :is(img, .vbadge)")).toBeHidden();
  await expect(page.getByTestId("pay-result-fiat")).toHaveText(fiatText(25_000_000, PRICE, "USD", "en-US")!);
  await expect(page.getByTestId("pay-result-to")).toHaveText(`To ${ADDRESS.slice(0, 8)}…${ADDRESS.slice(-7)}`);
  await expect(page.getByTestId("pay-result-details")).toHaveCount(0);
  await expect(page.getByTestId("pay-result-view")).toHaveText("View details");
  expect(await page.evaluate(() => (window as unknown as { __vibrated: unknown[] }).__vibrated)).toContainEqual([10, 40, 10]);
  // Behind the sheet the form still shows what was sent.
  await expect(page.getByTestId("pay-amount")).toHaveValue("0.25");
  await expect(page.getByTestId("pay-recipient-chip")).toBeVisible();
  await page.getByTestId("pay-result-close").tap();
  await expect(page.getByTestId("pay-result")).toHaveCount(0);
  await expect(page.getByTestId("pay-amount")).toHaveValue("");
  await expect(page.getByTestId("pay-recipient-chip")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Transfer: Dash by name; From and To say it, so no intro on a phone", async ({ page }) => {
  await phoneApis(page);
  await openPhone(page, "fiat-testnet");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-transfer").tap();
  const sheet = page.getByTestId("transfer-sheet");
  await expect(sheet).not.toContainText("locked");
  await expect(sheet).not.toContainText("Dash wallet");
  await expect(page.getByTestId("transfer-how")).toBeHidden();
  await expect(sheet.locator(".topup-form > .sheet-text").first()).toBeHidden();
});

test("the phone's new controls take at least a 44 pt press", async ({ page }) => {
  await openSend(page);
  await page.getByTestId("pay-address").fill(ADDRESS);
  await settle(page);
  for (const id of ["pay-max", "pay-amount-toggle", "pay-recipient-clear"]) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(Math.round(Math.min(box.width, box.height)), id).toBeGreaterThanOrEqual(44);
  }
});
