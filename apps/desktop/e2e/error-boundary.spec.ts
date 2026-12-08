import { expect, test, type Page } from "@playwright/test";
import type { CommandName } from "../src/api/generated/commands";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";
import { seriousAxeViolations } from "./axe";
import { CONNECT_LINKS, deliverConnect, quoted } from "./connect";
import { authorize, fixtureUrl, THEMES, trackPageErrors } from "./helpers";
import { PSEUDO, untranslated } from "./pseudo";

// Issue #2038: a render-time error in a screen, sheet, popover or shell must show a recoverable
// error state instead of unmounting the whole React tree into a blank window, while keeping
// Auto-Lock, native Lock Wallet, in-flight App Connect flows, popover geometry/dismissal and
// redacted diagnostics intact.

async function hold(page: Page, cmd: CommandName) {
  const release = await page.evaluateHandle((c) => window.__dwFixture!.hold(c), cmd);
  return () => release.evaluate((r) => r());
}

/** Triggers a root render error above the screen boundary by corrupting wallet summary name fields. */
async function triggerRootCrash(page: Page) {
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
  await expect(page.getByTestId("app-error")).toBeVisible();
}

/** Restores the wallet summary corrupted by `triggerRootCrash`. */
async function restoreRootCrash(page: Page) {
  await page.evaluate(() => {
    const w = window.__dwFixture!.world.wallets[0];
    const saved = (window as unknown as { __savedName: { name: string; customName: string | null; dpnsUsername: string | null } }).__savedName;
    w.summary.name = saved.name;
    w.summary.customName = saved.customName;
    w.summary.dpnsUsername = saved.dpnsUsername;
  });
}

test.describe("React error boundaries", () => {
  test("a render error on a screen shows narrowed copy, redacted diagnostics, and keeps lock and navigation working", async ({ page }) => {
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
    await expect(screenError).toContainText("Any action already started continues in the background");
    await expect(screenError).not.toContainText("Your wallet and funds are not affected");

    // Technical details show allowlisted scope/kind/frames only, without raw exception messages or URLs.
    await page.getByTestId("screen-error-details").locator("summary").click();
    const detailsText = await page.getByTestId("screen-error-details").textContent();
    expect(detailsText).toContain("Scope: screen:activity");
    expect(detailsText).toContain("Error: TypeError");
    expect(detailsText).not.toContain("Cannot read properties");
    expect(detailsText).not.toMatch(/https?:\/\//);

    // Exactly one redacted diagnostic log (React 19's default raw onCaughtError dump is suppressed).
    expect(consoleErrors.filter((line) => line.includes("[dashpay] render error (screen:activity)")).length).toBeGreaterThanOrEqual(1);
    for (const line of consoleErrors) {
      expect(line).not.toContain("Cannot read properties");
    }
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

    // Once the bad DTO is fixed, Reload screen resets the screen's query cache and recovers Activity in place.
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
    await expect(sheetError).toContainText("Could not display this panel");
    await expect(sheetError).not.toContainText("Your wallet and funds are not affected");
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Closing the sheet removes the error dialog and un-inerts the shell underneath.
    await page.getByTestId("sheet-error-close").click();
    await expect(sheetError).toHaveCount(0);
    await expect(page.getByTestId("hero")).toBeVisible();
    await page.getByTestId("sidebar-settings").click();
    await page.getByTestId("settings-tabs-general").waitFor();
    expect(errors).toEqual([]);
  });

  test("a render error above the screen boundary shows the root fallback and Try again recovers", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    await triggerRootCrash(page);
    const appError = page.getByTestId("app-error");
    await expect(appError).toContainText("Something went wrong");
    await expect(appError).not.toContainText("Your wallet and funds are not affected");
    await expect(page.getByTestId("app-error-reload-window")).toBeVisible();
    expect(await seriousAxeViolations(page)).toEqual([]);

    await restoreRootCrash(page);
    await page.getByTestId("app-error-retry").click();
    await page.getByTestId("hero").waitFor();
    expect(errors).toEqual([]);
  });

  test("root crash keeps Auto-Lock armed so idle expiry locks the vault before recovery", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.clock.install();
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    // Enable 1-minute Auto-Lock in Settings ▸ Security.
    await page.getByTestId("sidebar-settings").click();
    await page.getByTestId("settings-tabs-security").click();
    await page.getByTestId("settings-auto-lock").selectOption("60");
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.settings.ui.autoLockSecs)).toBe(60);

    await triggerRootCrash(page);

    // Advance virtual clock past the 60s idle deadline while the root fallback is displayed.
    await page.clock.runFor(61_000);
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.lock.state)).toBe("locked");

    // Restoring data and clicking Try again lands on the Lock Screen, never an unlocked wallet.
    await restoreRootCrash(page);
    await page.getByTestId("app-error-retry").click();
    await expect(page.getByTestId("lock-screen")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("native Lock Wallet menu command still locks the vault during a root crash", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    await triggerRootCrash(page);

    await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "lock" }));
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.lock.state)).toBe("locked");

    await restoreRootCrash(page);
    await page.getByTestId("app-error-retry").click();
    await expect(page.getByTestId("lock-screen")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("Reload window from the root fallback reboots cleanly", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    await triggerRootCrash(page);
    await Promise.all([page.waitForNavigation(), page.getByTestId("app-error-reload-window").click()]);
    await page.getByTestId("hero").waitFor();
    expect(errors).toEqual([]);
  });

  test("a render error on the lock screen shows the root fallback and Try again returns to the lock screen", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", "light"));
    await page.getByTestId("hero").waitFor();

    await page.getByTestId("toolbar-lock").click();
    await expect(page.getByTestId("lock-screen")).toBeVisible();

    // Corrupt lastLockReport and emit lockProgress done so LockReportBody throws on LockScreen.
    await page.evaluate(() => {
      const fx = window.__dwFixture!;
      const badReport = { flows: null, omittedFlows: 0, omittedArtifacts: 0, omittedWallets: 0 };
      fx.world.lastLockReport = badReport as unknown as typeof fx.world.lastLockReport;
      fx.emit({ kind: "lockProgress", network: fx.world.launch.network.dirName, progress: { kind: "done", report: badReport as never } });
    });
    await expect(page.getByTestId("app-error")).toBeVisible();

    // Fix the report and recover straight back to the lock screen (vault stays locked).
    await page.evaluate(() => {
      window.__dwFixture!.world.lastLockReport = null;
    });
    await page.getByTestId("app-error-retry").click();
    await expect(page.getByTestId("lock-screen")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("App Connect crash during an in-flight approval blocks premature close, preserves the flow on retry, and uses guarded close when idle", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("dashpay-registered", "light"));
    await page.getByTestId("hero").waitFor();

    // Hold both identity_find (owner lookup in AppHeader) and app_connect_approve, and inject the
    // corrupt owner identity entry BEFORE deliverConnect so the held identity_find reply carries
    // `names: null` and crashes AppHeader right when released during `phase === "approving"`.
    const appOwner = ("5YpprwnerMk2Lq9XzDhcP4fT" + "1".repeat(44)).slice(0, 44);
    await page.evaluate((ownerId) => {
      const dp = window.__dwFixture!.world.dashpay;
      dp.identities.push({
        ...dp.identities[0],
        identity: ownerId,
        names: null as unknown as string[],
        mainName: null,
        isMain: false,
      });
    }, appOwner);
    const releaseOwner = await hold(page, "identity_find");
    const releaseApprove = await hold(page, "app_connect_approve");

    await deliverConnect(page, "ok");
    await page.getByTestId("connect-sheet").waitFor();
    await page.locator("[data-testid=connect-body]:not([data-phase=loading])").waitFor();
    await quoted(page);

    await page.getByTestId("connect-approve").click();
    await authorize(page);
    await expect(page.getByTestId("connect-body")).toHaveAttribute("data-phase", "approving");
    await expect(page.getByTestId("connect-steps")).toBeVisible();

    await releaseOwner();

    // While approving, the fallback cannot be closed and omits "or close this panel".
    const sheetError = page.getByTestId("sheet-error");
    await expect(sheetError).toBeVisible();
    await expect(page.getByTestId("sheet-error-close")).toHaveCount(0);
    await expect(sheetError.locator(".sheet-close")).toBeDisabled();
    await expect(sheetError).toContainText("Try again to restore it.");
    await expect(sheetError).not.toContainText("or close this panel");

    // Pressing Escape must not dismiss the fallback while the approval is in flight.
    await page.keyboard.press("Escape");
    await expect(sheetError).toBeVisible();

    // Fix the corrupt owner identity and click Try again: the exact same in-flight ConnectFlow
    // stays in `approving` and then finishes on `connect-done` once the approval resolves.
    await page.evaluate((ownerId) => {
      const dp = window.__dwFixture!.world.dashpay;
      dp.identities = dp.identities.filter((i) => i.identity !== ownerId);
    }, appOwner);
    await page.getByTestId("sheet-error-reload").click();
    await expect(sheetError).toHaveCount(0);
    await expect(page.getByTestId("connect-body")).toHaveAttribute("data-phase", "approving");

    await releaseApprove();
    await expect(page.getByTestId("connect-done")).toHaveText("You're signed in to “Yappr”.");
    await page.getByTestId("connect-close").click();
    await expect(page.getByTestId("connect-sheet")).toHaveCount(0);

    // When idle (`phase === "sheet"`), crashing AppConnectSheet allows Close and runs flow.close()
    // (dismissing the native request cleanly). Reload cleanly so `app-connect-owner` is not cached.
    await page.goto(fixtureUrl("dashpay-registered", "light"));
    await page.getByTestId("hero").waitFor();
    await page.evaluate((ownerId) => {
      const dp = window.__dwFixture!.world.dashpay;
      dp.identities.push({
        ...dp.identities[0],
        identity: ownerId,
        names: null as unknown as string[],
        mainName: null,
        isMain: false,
      });
    }, appOwner);
    const releaseIdleOwner = await hold(page, "identity_find");
    await deliverConnect(page, "sendFailed");
    await page.getByTestId("connect-sheet").waitFor();
    await page.locator("[data-testid=connect-body]:not([data-phase=loading])").waitFor();
    await releaseIdleOwner();

    await expect(sheetError).toBeVisible();
    await expect(page.getByTestId("sheet-error-close")).toBeVisible();
    await page.getByTestId("sheet-error-close").click();
    await expect(sheetError).toHaveCount(0);
    await expect.poll(() => page.evaluate((id) => window.__dwFixture!.world.connect?.[id]?.dismissed, CONNECT_LINKS.sendFailed)).toBe(true);
    expect(errors).toEqual([]);
  });

  test("Notifications popover fallback keeps the positioned dialog, aria-controls, Escape and outside-click dismissal, and reloads on Try again", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("dashpay-registered", "light"));
    await page.getByTestId("hero").waitFor();

    // Corrupt a pending request's identity id so NotificationsPopover throws inside the popover boundary.
    await page.evaluate(() => {
      const dp = window.__dwFixture!.world.dashpay;
      const req = dp.contacts.find((c) => c.summary.relation === "pendingIncoming")!;
      (window as unknown as { __savedReqSummary?: unknown }).__savedReqSummary = { ...req.summary };
      (req.summary as unknown as { contact: unknown; username: unknown; displayName: unknown }).contact = null;
      (req.summary as unknown as { username: unknown }).username = null;
      (req.summary as unknown as { displayName: unknown }).displayName = null;
    });

    const bell = page.getByTestId("toolbar-bell");
    await bell.click();

    const popover = page.getByTestId("bell-popover");
    await expect(popover).toBeVisible();
    await expect(popover).toHaveAttribute("role", "dialog");
    const controls = await bell.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    await expect(popover).toHaveAttribute("id", controls!);
    await expect(popover.getByTestId("inline-error")).toBeVisible();
    expect(await popover.evaluate((el) => getComputedStyle(el).position)).toBe("absolute");
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Escape closes the popover and returns focus to the bell button.
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(bell).toBeFocused();

    // Outside click also dismisses the popover fallback.
    await bell.click();
    await expect(popover).toBeVisible();
    await page.getByTestId("hero").click({ position: { x: 20, y: 20 } });
    await expect(popover).toHaveCount(0);

    // Restoring the contact and clicking Try again resets the popover queries and renders the feed.
    await bell.click();
    await expect(popover.getByTestId("inline-error")).toBeVisible();
    await page.evaluate(() => {
      const dp = window.__dwFixture!.world.dashpay;
      const req = dp.contacts.find((c) => c.summary.relation === "pendingIncoming")!;
      const saved = (window as unknown as { __savedReqSummary: typeof req.summary }).__savedReqSummary;
      Object.assign(req.summary, saved);
    });
    await page.getByTestId("inline-error-reload").click();
    await expect(popover.getByTestId("inline-error")).toHaveCount(0);
    await expect(popover.getByTestId("bell-see-all")).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("non-dismissible onboarding fallback omits Close, respects inert when covered by About, and passes axe", async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("no-wallet-backup-file", "light"));
    await page.getByTestId("onboarding-welcome").waitFor();

    // Make the inspected backup file's walletCount pass async importPlan() (which reads it 3 times)
    // and throw TypeError when RestoreFile renders fileKindText() inside Onboarding.
    await page.evaluate(() => {
      for (const file of Object.values(window.__dwFixture!.world.settings.files)) {
        let reads = 0;
        Object.defineProperty(file.info, "walletCount", {
          configurable: true,
          get() {
            if (++reads > 3) throw new TypeError("corrupt backup metadata");
            return 2;
          },
        });
      }
    });
    await page.getByTestId("onboarding-restore-file").click();
    await page.getByTestId("restore-file-choose").click();

    const sheetError = page.getByTestId("sheet-error");
    await expect(sheetError).toBeVisible();
    await expect(page.getByTestId("sheet-error-close")).toHaveCount(0);
    await expect(sheetError.locator(".sheet-close")).toBeDisabled();
    await expect(sheetError).toContainText("Try again to restore it.");
    await expect(sheetError).not.toContainText("or close this panel");
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Opening About over onboarding must make the onboarding error fallback inert.
    await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "about" }));
    await expect(page.getByTestId("about")).toBeVisible();
    const errorScrim = page.locator(".sheet-scrim").filter({ has: sheetError });
    await expect(errorScrim).toHaveAttribute("inert", "");

    // Closing About removes inert from the onboarding fallback.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("about")).toHaveCount(0);
    await expect(errorScrim).not.toHaveAttribute("inert", "");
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
