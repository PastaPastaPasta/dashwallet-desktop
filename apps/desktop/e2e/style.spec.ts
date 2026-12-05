import { expect, test, type Locator } from "@playwright/test";
import type { Report } from "../src/app/selftest";
import { SELFTEST_LOCKED } from "../src/app/selftestText";
import { artifactPath, fixtureUrl, openTransfer, writeJson } from "./helpers";

// U3(a) computed-style checks and U3(c) boxes, through the same in-page routine `--selftest` runs.
test("UX-SPEC §2 checklist holds in every screen and appearance", async ({ page }, info) => {
  await page.goto("/");
  await page.getByTestId("hero").waitFor();
  const report: Report = await page.evaluate(() => window.__dwSelftest!());
  writeJson(artifactPath(info, "selftest.json"), report);
  const failed = Object.entries(report.screens).flatMap(([screen, r]) => r.checks.filter((c) => c.pass !== true).map((c) => ({ screen, ...c })));
  expect(failed).toEqual([]);
  expect(report.interFontLoaded).toBe(true);
  expect(Object.keys(report.screens).sort()).toEqual(
    ["dark/overview", "dark/transactions", "dark/txDetail", "dark/unlock", "light/overview", "light/transactions", "light/txDetail", "light/unlock"],
  );
});

// A locked launch it cannot unlock records nothing: no lock screen under the wallet's screen names.
test("a self-test of a locked vault with no way to unlock it ends at once with why", async ({ page }) => {
  await page.goto(fixtureUrl("locked", "light"));
  await page.getByTestId("lock-field").waitFor();
  const outcome = await page.evaluate(() => window.__dwSelftest!({ canUnlock: false }).then(() => "recorded", (e: Error) => e.message));
  expect(outcome).toBe(SELFTEST_LOCKED);
  await expect(page.getByTestId("lock-field")).toBeVisible();
});

test("section, card, transfer and sheet actions use the shared spacing tokens", async ({ page }) => {
  async function check(locator: Locator, property: string, token: string) {
    const expected = await locator.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name).trim(), token);
    await expect.soft(locator).toHaveCSS(property, expected, { timeout: 500 });
  }

  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("sidebar-settings").click();
  const settings = page.getByTestId("page-settings");
  await check(settings.locator(".top-intro"), "padding-bottom", "--dw-layout-section-gap");
  const card = settings.locator(".settings-card").first();
  await check(card, "margin-bottom", "--dw-layout-section-gap");
  await check(card, "row-gap", "--dw-space-m");
  await check(card, "padding-inline-start", "--dw-layout-card-padding");

  await page.getByTestId("sidebar-home").click();
  await openTransfer(page, "coreToShielded");
  const transfer = page.getByTestId("transfer-body");
  await check(transfer, "row-gap", "--dw-space-l");
  await check(transfer.locator(".sheet-actions"), "column-gap", "--dw-space-m");
});

test("interactive controls use pointer cursor, disabled and static elements do not, and Home hover/focus shift nothing", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("hero").waitFor();

  const auditScreen = async (screen: string) => {
    const result = await page.evaluate(() => {
      const visible = (el: HTMLElement) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.visibility !== "hidden" && s.display !== "none" && r.width > 0 && r.height > 0;
      };
      const describe = (el: HTMLElement) => ({
        tag: el.tagName.toLowerCase(),
        testId: el.dataset.testid ?? null,
        className: typeof el.className === "string" ? el.className : "",
        cursor: getComputedStyle(el).cursor,
      });

      const interactiveSelector = [
        'button:not(:disabled):not([aria-disabled="true"]):not([data-disabled])',
        'a[href]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="button"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="link"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="tab"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="option"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="menuitem"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="menuitemcheckbox"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="menuitemradio"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="switch"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="radio"]:not([aria-disabled="true"]):not([data-disabled])',
        '[role="checkbox"]:not([aria-disabled="true"]):not([data-disabled])',
        'input[type="button"]:not(:disabled):not([aria-disabled="true"])',
        'input[type="submit"]:not(:disabled):not([aria-disabled="true"])',
        'input[type="reset"]:not(:disabled):not([aria-disabled="true"])',
        'input[type="checkbox"]:not(:disabled):not([aria-disabled="true"])',
        'input[type="radio"]:not(:disabled):not([aria-disabled="true"])',
        'select:not(:disabled):not([aria-disabled="true"])',
        'summary:not([aria-disabled="true"])',
        'label[for]:not([data-disabled])',
        'label:has(input[type="checkbox"]:not(:disabled), input[type="radio"]:not(:disabled)):not([data-disabled])',
      ].join(",");

      const disabledSelector = [
        "button:disabled",
        'button[aria-disabled="true"]',
        '[role="button"][aria-disabled="true"]',
        '[role="tab"][aria-disabled="true"]',
        '[role="option"][aria-disabled="true"]',
        '[role="menuitem"][aria-disabled="true"]',
        "input:disabled",
        "select:disabled",
        "label[data-disabled]",
        'label:has(input[type="checkbox"]:disabled, input[type="radio"]:disabled)',
      ].join(",");

      const interactive = [...document.querySelectorAll<HTMLElement>(interactiveSelector)].filter(visible);
      const missingPointer = interactive.filter((el) => getComputedStyle(el).cursor !== "pointer").map(describe);
      const disabledWithPointer = [...document.querySelectorAll<HTMLElement>(disabledSelector)]
        .filter(visible)
        .filter((el) => getComputedStyle(el).cursor === "pointer")
        .map(describe);
      const staticWithPointer = [...document.querySelectorAll<HTMLElement>('h1, h2, [data-testid="hero-sync-line"]')]
        .filter((el) => visible(el) && !el.closest(interactiveSelector))
        .filter((el) => getComputedStyle(el).cursor === "pointer")
        .map(describe);

      return { checked: interactive.length, missingPointer, disabledWithPointer, staticWithPointer };
    });

    expect(result.checked, `${screen}: expected visible interactive elements`).toBeGreaterThan(0);
    expect(result.missingPointer, `${screen}: interactive elements missing pointer cursor`).toEqual([]);
    expect(result.disabledWithPointer, `${screen}: disabled controls must not show pointer cursor`).toEqual([]);
    expect(result.staticWithPointer, `${screen}: static elements must not show pointer cursor`).toEqual([]);
  };

  await auditScreen("home");

  // Home balance tile and action shortcut: hover changes fill and focus-visible shows a ring, with no layout shift.
  const tile = page.getByTestId("breakdown-core");
  await expect(tile).toHaveCSS("cursor", "pointer");
  const tileRestBg = await tile.evaluate((el) => getComputedStyle(el).backgroundColor);
  const tileRestBox = await tile.boundingBox();
  await tile.hover();
  await expect(tile).not.toHaveCSS("background-color", tileRestBg);
  expect(await tile.boundingBox()).toEqual(tileRestBox);

  await page.getByTestId("hero-amount").focus();
  await page.keyboard.press("Tab");
  await expect(tile).toBeFocused();
  await expect(tile).not.toHaveCSS("outline-style", "none");
  expect(await tile.boundingBox()).toEqual(tileRestBox);

  const shortcut = page.getByTestId("shortcut-receive");
  await expect(shortcut).toHaveCSS("cursor", "pointer");
  const shortcutRestBg = await shortcut.evaluate((el) => getComputedStyle(el).backgroundColor);
  const shortcutRestBox = await shortcut.boundingBox();
  await shortcut.hover();
  await expect(shortcut).not.toHaveCSS("background-color", shortcutRestBg);
  expect(await shortcut.boundingBox()).toEqual(shortcutRestBox);

  for (const route of ["pay", "receive", "activity", "coinJoin", "settings"] as const) {
    await page.getByTestId(`sidebar-${route}`).click();
    await page.getByTestId(`page-${route}`).waitFor();
    await auditScreen(route);
  }
});
