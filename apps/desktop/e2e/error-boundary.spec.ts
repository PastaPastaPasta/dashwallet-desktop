import { expect, test } from "@playwright/test";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";
import { seriousAxeViolations } from "./axe";
import { fixtureUrl, THEMES, trackPageErrors } from "./helpers";
import { PSEUDO, untranslated } from "./pseudo";

// Issue #2038: a render-time error in a screen, sheet or shell must show a recoverable error state
// instead of unmounting the whole React tree into a blank window.

test.describe("React error boundaries", () => {
  test("a render error on a screen shows a readable error state while lock and navigation keep working", async ({ page }) => {
    const errors = trackPageErrors(page);
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    // Corrupt a transaction row's status in the fixture world (by replacing the row object so
    // Overview's cached row stays intact) so Activity throws during render.
    await page.evaluate(() => {
      const w = window.__dwFixture!.world.wallets[0];
      (window as unknown as { __savedRow?: unknown }).__savedRow = w.rows[0];
      w.rows[0] = { ...w.rows[0], status: null } as unknown as (typeof w.rows)[0];
    });

    await page.getByTestId("sidebar-activity").click();
    const screenError = page.getByTestId("screen-error");
    await expect(screenError).toBeVisible();
    await expect(screenError).toContainText("Something went wrong on this screen");
    await expect(screenError).toContainText("Your wallet and funds are not affected");

    // Technical details expand and show the scope and error.
    await page.getByTestId("screen-error-details").locator("summary").click();
    await expect(page.getByTestId("screen-error-details")).toContainText("Scope: screen:activity");
    await expect(page.getByTestId("screen-error-details")).toContainText("TypeError:");

    // The error was logged through the console handler, with no uncaught page error.
    expect(consoleErrors.some((line) => line.includes("[dashpay] render error (screen:activity)"))).toBe(true);
    expect(errors).toEqual([]);

    // The toolbar (including Lock), sidebar and status bar keep working.
    await expect(page.getByTestId("toolbar-lock")).toBeEnabled();
    await expect(page.getByTestId("status-bar")).toBeVisible();
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Copy details works.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
    await page.getByTestId("screen-error-copy").click();

    // Go to Home navigates back and clears the boundary (Overview's cached history is intact).
    await page.getByTestId("screen-error-home").click();
    await page.getByTestId("hero").waitFor();

    // Returning to Activity while still corrupt hits the boundary again; Lock still works from a
    // broken screen, and unlocking returns cleanly.
    await page.getByTestId("sidebar-activity").click();
    await expect(page.getByTestId("screen-error")).toBeVisible();
    await page.getByTestId("toolbar-lock").click();
    await page.getByTestId("lock-field").waitFor();
    await page.getByTestId("lock-field").fill(FIXTURE_PASSPHRASE);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("screen-error")).toBeVisible();

    // Navigating via the sidebar clears the boundary automatically.
    await page.getByTestId("sidebar-settings").click();
    await expect(page.getByTestId("screen-error")).toHaveCount(0);
    await page.getByTestId("settings-tabs-general").waitFor();

    // Once the bad DTO is fixed, Reload screen resets the bad query cache and recovers Activity in place.
    await page.getByTestId("sidebar-activity").click();
    await expect(page.getByTestId("screen-error")).toBeVisible();
    await page.evaluate(() => {
      const w = window.__dwFixture!.world.wallets[0];
      w.rows[0] = (window as unknown as { __savedRow: (typeof w.rows)[0] }).__savedRow;
    });
    await page.getByTestId("screen-error-reload").click();
    await expect(page.getByTestId("screen-error")).toHaveCount(0);
    await page.locator('[data-testid^="tx-row-"]').first().waitFor();
    expect(errors).toEqual([]);
  });

  test("a render error inside a sheet keeps the page intact and Close restores normal use", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    // Home already rendered its cached rows; replacing the fixture row breaks only TxDetailSheet.
    await page.evaluate(() => {
      const w = window.__dwFixture!.world.wallets[0];
      w.rows[0] = { ...w.rows[0], status: null } as unknown as (typeof w.rows)[0];
    });
    await page.locator('[data-testid^="tx-row-"]').first().click();

    const sheetError = page.getByTestId("sheet-error");
    await expect(sheetError).toBeVisible();
    await expect(sheetError).toContainText("Could not open this panel");
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Closing the sheet removes the error dialog and un-inerts the shell underneath.
    await page.getByTestId("sheet-error-close").click();
    await expect(sheetError).toHaveCount(0);
    await expect(page.getByTestId("hero")).toBeVisible();
    await page.getByTestId("sidebar-settings").click();
    await page.getByTestId("settings-tabs-general").waitFor();
    expect(errors).toEqual([]);
  });

  test("a render error above the screen boundary shows the root fallback instead of a blank window", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    // Corrupt wallet name fields so Toolbar throws above the screen boundary.
    await page.evaluate(() => {
      const fx = window.__dwFixture!;
      const w = fx.world.wallets[0];
      (window as unknown as { __savedName?: unknown }).__savedName = {
        name: w.summary.name,
        customName: w.summary.customName,
        dpnsUsername: w.summary.dpnsUsername,
      };
      (w.summary as unknown as { name: unknown; customName: unknown; dpnsUsername: unknown }).name = null;
      (w.summary as unknown as { customName: unknown }).customName = null;
      (w.summary as unknown as { dpnsUsername: unknown }).dpnsUsername = null;
      fx.emit({ kind: "walletLoadChanged", network: fx.world.launch.network.dirName, walletId: w.summary.walletId, loaded: true });
    });

    const appError = page.getByTestId("app-error");
    await expect(appError).toBeVisible();
    await expect(appError).toContainText("Something went wrong");
    await expect(page.getByTestId("app-error-reload-window")).toBeVisible();
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Restore the wallet summary and recover via Try again (no extra event needed: Try again resets stale queries).
    await page.evaluate(() => {
      const w = window.__dwFixture!.world.wallets[0];
      const saved = (window as unknown as { __savedName: { name: string; customName: string | null; dpnsUsername: string | null } }).__savedName;
      w.summary.name = saved.name;
      w.summary.customName = saved.customName;
      w.summary.dpnsUsername = saved.dpnsUsername;
    });
    await page.getByTestId("app-error-retry").click();
    await page.getByTestId("hero").waitFor();
    expect(errors).toEqual([]);
  });

  for (const theme of THEMES) {
    test(`screen error state passes accessibility in ${theme}`, async ({ page }) => {
      await page.goto(fixtureUrl("funded", theme));
      await page.getByTestId("hero").waitFor();
      await page.evaluate(() => {
        (window.__dwFixture!.world.wallets[0].rows[0] as unknown as { status: unknown }).status = null;
      });
      await page.getByTestId("sidebar-activity").click();
      await page.getByTestId("screen-error").waitFor();
      expect(await seriousAxeViolations(page)).toEqual([]);
    });
  }

  test("error boundary UI copy is localized under en-XA and ar-XB", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "one engine is enough for pseudo-locale copy check");
    for (const [lang, kind] of PSEUDO) {
      await page.goto(fixtureUrl("funded", "light", `&lang=${lang}`));
      await page.getByTestId("hero").waitFor();
      await page.evaluate(() => {
        (window.__dwFixture!.world.wallets[0].rows[0] as unknown as { status: unknown }).status = null;
      });
      await page.getByTestId("sidebar-activity").click();
      await page.getByTestId("screen-error").waitFor();
      expect(await untranslated(page, ["screen-error"], kind), lang).toEqual([]);
    }
  });
});
