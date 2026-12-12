import { expect, type Page } from "@playwright/test";
import { fixtureUrl, fontsReady, type Theme } from "../helpers";

/** Opens the fixture app in the phone layout and waits for the shell (or onboarding). */
export async function openPhone(page: Page, scenario = "funded", theme: Theme = "light", extra = "", os: "ios" | "android" = "ios") {
  await page.goto(fixtureUrl(scenario, theme, `&device=${os}${extra}`));
  await expect(page.locator("html")).toHaveAttribute("data-layout", "compact");
  await page.locator('[data-testid="compact-topbar"], [data-testid="onboarding"], [data-testid="lock-screen"]').first().waitFor();
}

/** Taps a tab in the bottom tab bar. */
export async function tab(page: Page, name: "home" | "activity" | "contacts" | "more") {
  await page.getByTestId(`tab-${name}`).tap();
}

/** Opens Activity and waits for its list. */
export async function openActivity(page: Page) {
  await tab(page, "activity");
  await page.getByTestId("tx-list").waitFor();
}

/** Opens a More row by its test id suffix (`settings-general`, `coinJoin`, …), wherever the hub holds
 * it: on the hub, or in its Settings, Tools, Help & support or Advanced list. */
export async function fromMore(page: Page, row: string) {
  await tab(page, "more");
  await page.getByTestId("page-more").waitFor();
  const target = page.getByTestId(`more-${row}`);
  // CoinJoin's settings open from CoinJoin's page; the hub's search finds them too.
  if (row === "settings-coinjoin") {
    await page.getByTestId("more-search").fill("CoinJoin settings");
    return page.getByTestId("more-results").getByTestId("more-settings-coinjoin").tap();
  }
  if (!(await target.isVisible())) {
    const section = row.startsWith("settings-") ? "settings" : row.startsWith("help-") ? "help" : null;
    if (section) await page.getByTestId(`more-${section}`).tap();
    else if (row === "tools" || row.startsWith("tools-") || row === "masternodes" || row === "walletConnect") {
      await page.getByTestId("more-advanced").tap();
      if (row.startsWith("tools-")) await page.getByTestId("more-tools").tap();
    } else {
      // Not on the hub here (Swap off mainnet): search finds it.
      await page.getByTestId("more-search").fill(row);
      return page.getByTestId("more-results").getByTestId(`more-${row}`).tap();
    }
  }
  await target.tap();
}

/** What is wider than the screen: the document or a page that scrolls sideways, and any element
 * past the screen's edge that no scroll strip of its own holds. */
export async function horizontalOverflow(page: Page): Promise<string[]> {
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > width + 1) out.push(`document ${document.documentElement.scrollWidth} > ${width}`);
    for (const main of document.querySelectorAll<HTMLElement>(".app-body > main, .sheet-body"))
      if (main.scrollWidth > main.clientWidth + 1) out.push(`${main.className} scrolls sideways: ${main.scrollWidth} > ${main.clientWidth}`);
    const inStrip = (el: HTMLElement) => {
      for (let a = el.parentElement; a && !a.matches(".app-body > main, .sheet-body"); a = a.parentElement) {
        const x = getComputedStyle(a).overflowX;
        if (x === "auto" || x === "scroll" || x === "hidden" || x === "clip") return true;
      }
      return false;
    };
    for (const el of document.querySelectorAll<HTMLElement>("main *, .sheet *")) {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1 || (r.right <= width + 1 && r.left >= -1)) continue;
      if (getComputedStyle(el).position === "fixed" || inStrip(el)) continue;
      out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} [${Math.round(r.left)}, ${Math.round(r.right)}]`);
    }
    return out.slice(0, 10);
  });
}

export async function settle(page: Page) {
  // A page whose code is still loading draws its skeleton (app/lazyScreens.ts): wait for the page.
  await expect(page.getByTestId("page-skeleton")).toHaveCount(0, { timeout: 15_000 });
  await fontsReady(page);
  // Sheets slide up in 240 ms; let every animation end (a spinner's never does).
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
}

/** Sends from the review sheet as the wallet confirms: the phone's prompt on a device-protected
 * wallet (the fixture phone's default), else the passphrase `demo` typed first. */
export async function confirmSend(page: Page) {
  const send = page.getByTestId("pay-confirm-send");
  const pad = page.getByTestId("pay-confirm-pin-keys");
  await send.or(pad).first().waitFor({ timeout: 15_000 });
  // A PIN wallet without its biometric: the last digit sends.
  if (await pad.isVisible()) {
    await expect(page.getByTestId("pay-confirm-pin-key-1")).toBeEnabled({ timeout: 15_000 });
    return tapPin(page, "pay-confirm-pin");
  }
  await expect(send).toBeEnabled({ timeout: 15_000 });
  const field = page.getByTestId("pay-confirm-passphrase");
  if (await field.isVisible()) await field.fill("demo");
  await send.tap();
}

/** Taps the fixture PIN (`123456`) on the pad whose test ids start with `pad`. */
export async function tapPin(page: Page, pad: string, digits = "123456") {
  for (const d of digits) await page.getByTestId(`${pad}-key-${d}`).tap();
}

/** Answers a `PassphrasePrompt` (testId `prefix`): its device or biometric button, else its PIN
 * pad, else `demo` in its field. */
export async function confirmPrompt(page: Page, prefix: string) {
  const deviceButton = page.getByTestId(`${prefix}-device`).or(page.getByTestId(`${prefix}-biometric`));
  const pad = page.getByTestId(`${prefix}-pin-keys`);
  const field = page.getByTestId(`${prefix}-field`);
  await deviceButton.or(pad).or(field).first().waitFor();
  if (await deviceButton.isVisible()) return deviceButton.tap();
  if (await pad.isVisible()) return tapPin(page, `${prefix}-pin`);
  await field.fill("demo");
  await field.press("Enter");
}

/** Onboarding's protect step the phone's way: the fixture PIN twice and its biometric where
 * offered, else a passphrase. */
export async function protectWallet(page: Page) {
  const pad = page.getByTestId("onboarding-pin-keys");
  const field = page.getByTestId("onboarding-passphrase-new");
  await pad.or(field).first().waitFor();
  if (await pad.isVisible()) {
    await tapPin(page, "onboarding-pin");
    await page.getByRole("heading", { name: "Confirm PIN" }).waitFor();
    await tapPin(page, "onboarding-pin");
    const yes = page.getByTestId("onboarding-biometric-yes");
    // Create asks "Use Face ID?"; a restore raises the system prompt itself and goes on.
    await yes.or(page.getByTestId("onboarding-backup-now")).first().waitFor({ timeout: 5_000 }).catch(() => undefined);
    if (await yes.isVisible().catch(() => false)) await yes.tap();
    return;
  }
  await field.fill("Fixture pass 42!");
  await page.getByTestId("onboarding-passphrase-repeat").fill("Fixture pass 42!");
  await page.getByTestId("onboarding-passphrase-submit").tap();
}

/** A phone's new wallet offers its backup first: "Back up now" to reach the phrase. */
export async function backUpNow(page: Page) {
  const now = page.getByTestId("onboarding-backup-now");
  const phrase = page.getByTestId("onboarding-showPhrase");
  await now.or(phrase).first().waitFor();
  if (await now.isVisible()) await now.tap();
  await phrase.waitFor();
}

/** Spend & buy ▸ Stores ▸ My gift cards ▸ Accounts: signs up to PiggyCards, then back on Stores
 * listing every scope. The setting is turned on first (Settings ▸ General). */
export async function giftSignInOnPhone(page: Page) {
  await page.getByTestId("explore-scope-all").tap();
  await page.getByTestId("explore-my-cards").tap();
  await page.getByTestId("gift-accounts-toggle").tap();
  await page.getByLabel("First name").fill("Fixture");
  await page.getByLabel("Last name").fill("Buyer");
  await page.getByTestId("gift-state").tap();
  await page.getByTestId("gift-state-CA").tap();
  await page.getByLabel("Email", { exact: true }).fill("fixture@example.invalid");
  await page.getByLabel("I accept the PiggyCards terms and conditions").check();
  await page.getByRole("button", { name: "Send email code" }).tap();
  await page.getByLabel("Email code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify email" }).tap();
  await page.getByTestId("piggy-account-panel").getByRole("button", { name: "Sign out" }).waitFor();
  await page.getByTestId("gift-accounts-drawer").getByRole("button", { name: "Close", exact: true }).tap();
  await page.getByTestId("compact-back").tap();
  await page.getByTestId("explore-merchants").waitFor();
}

/** Starts buying a merchant's gift card on a phone: its Stores row, then its card's Buy (a
 * merchant only a provider lists opens its purchase at once). */
export async function openGiftOnPhone(page: Page, key: string) {
  await page.locator(`[data-testid="explore-merchant-row"][data-gift-key="${key}"]`).tap();
  const pane = page.getByTestId("gift-purchase-pane");
  const buy = page.getByTestId("explore-merchant-sheet").getByTestId("explore-buy-gift-card");
  await expect(pane.or(buy)).toBeVisible();
  if (!(await pane.isVisible())) {
    await expect(buy).toBeEnabled();
    await buy.tap();
  }
  await expect(pane).toBeVisible();
}

/** An opened overlay (sheet, popover, menu, tooltip, toast) sits wholly inside the screen: its box,
 * after any animation, within the viewport (1 px of rounding allowed). With `safe`, also clear of
 * the safe areas: a sheet below the status bar (its foot may run under the home indicator, which
 * its own padding clears), anything else between both. Returns its box. */
export async function expectInViewport(page: Page, overlay: import("@playwright/test").Locator, safe?: "sheet" | "float") {
  await expect(overlay).toBeVisible();
  await settle(page);
  const box = await overlayBox(overlay);
  expect(box.left, "left edge").toBeGreaterThanOrEqual(-1);
  expect(box.top, "top edge").toBeGreaterThanOrEqual(-1 + (safe ? box.safeTop : 0));
  expect(box.right, "right edge").toBeLessThanOrEqual(box.width + 1);
  expect(box.bottom, "bottom edge").toBeLessThanOrEqual(box.height + 1 - (safe === "float" ? box.safeBottom : 0));
  return box;
}

/** An element's box with the screen's size and its safe-area insets (the app's `--safe-*`). */
export async function overlayBox(overlay: import("@playwright/test").Locator) {
  return overlay.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;left:0;width:0;top:var(--safe-top,0px);bottom:var(--safe-bottom,0px);visibility:hidden;pointer-events:none";
    document.body.append(probe);
    const p = probe.getBoundingClientRect();
    probe.remove();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: window.innerWidth, height: window.innerHeight, safeTop: p.top, safeBottom: window.innerHeight - p.bottom };
  });
}

/** Picks `date` ("YYYY-MM-DD") in a DateField (components/DateField.tsx) whose test id is `testId`:
 * its sheet's title opens the years, then a year its months, then a month its days. */
export async function pickDate(page: Page, testId: string, date: string) {
  const [year, month] = date.split("-").map(Number);
  await page.getByTestId(testId).tap();
  await page.getByTestId(`${testId}-title`).tap();
  const yearButton = page.getByTestId(`${testId}-year-${year}`);
  for (let i = 0; i < 20 && !(await yearButton.isVisible()); i++) {
    const first = Number((await page.getByTestId(`${testId}-sheet`).locator("[data-testid*='-year-']").first().getAttribute("data-testid"))!.split("-year-")[1]);
    await page.getByTestId(year < first ? `${testId}-prev` : `${testId}-next`).tap();
  }
  await yearButton.tap();
  await page.getByTestId(`${testId}-month-${month}`).tap();
  await page.getByTestId(`${testId}-day-${date}`).tap();
  await expect(page.getByTestId(`${testId}-sheet`)).toHaveCount(0);
}
