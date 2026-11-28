import { expect, test } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { fixtureUrl, THEMES, trackPageErrors } from "./helpers";

for (const theme of THEMES) {
  test(`mid-sync pill and status bar open sync progress, and username check runs with registration disabled (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("dashpay-waiting-for-sync", theme));
    await page.getByTestId("toolbar").waitFor();

    // 1. Home "Get a DashPay username" card pill: button semantics, accessible name, click & keyboard.
    const pill = page.getByTestId("dashpay-card-note");
    await expect(pill).toBeVisible();
    await expect(pill).toHaveText(/^Available after sync finishes · \d+\.\d%$/);
    await expect(pill).toHaveRole("button");
    await expect(pill).toHaveAccessibleName(/^Available after sync finishes · \d+\.\d% — Show sync progress$/);

    await pill.click();
    const sheet = page.getByTestId("sync-sheet");
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("sync-sheet-phases")).toBeVisible();
    expect(await seriousAxeViolations(page)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // Keyboard activation (Enter and Space) on the Home card pill.
    await pill.focus();
    await expect(pill).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await pill.focus();
    await page.keyboard.press("Space");
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // 2. Bottom status bar "Synchronizing with network… <N>%": button semantics, accessible name, click & keyboard.
    const statusTrigger = page.getByTestId("status-sync-trigger");
    await expect(statusTrigger).toBeVisible();
    await expect(statusTrigger).toHaveRole("button");
    await expect(statusTrigger).toHaveAccessibleName(/^Synchronizing with network… \d+\.\d% — Show sync progress$/);
    await expect(page.getByTestId("status-state")).toHaveText("Synchronizing with network…");

    await statusTrigger.click();
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("sync-sheet-phases")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await statusTrigger.focus();
    await expect(statusTrigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await statusTrigger.focus();
    await page.keyboard.press("Space");
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    // 3. Username flow mid-sync: read-only DPNS check works, registration/payment stays disabled with reason and way back.
    await page.getByTestId("dashpay-card-action").click();
    await expect(page.getByTestId("page-joinDashPay")).toBeVisible();

    const joinWaiting = page.getByTestId("join-waiting");
    await expect(joinWaiting).toHaveRole("button");
    await joinWaiting.click();
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);

    await page.getByTestId("join-create").click();
    await expect(page.getByTestId("registration-pay-with")).toHaveCount(0);
    await expect(page.getByTestId("registration-name")).toBeVisible();

    const field = page.getByTestId("registration-name-field");
    const next = page.getByTestId("registration-next");
    const reason = page.getByTestId("registration-sync-wait");

    await field.fill("b0b");
    await expect(page.getByTestId("registration-availability")).toHaveText("Username taken");
    await expect(next).toBeDisabled();

    await field.fill("alice-77");
    await expect(page.getByTestId("registration-availability")).toHaveText("Username available");
    await expect(reason).toBeVisible();
    await expect(reason).toContainText("after sync finishes");
    await expect(next).toBeDisabled();

    // Pressing Enter never advances to confirm, instant offer, or signing.
    await field.press("Enter");
    await expect(page.getByTestId("registration-name")).toBeVisible();
    await expect(page.getByTestId("registration-confirm")).toHaveCount(0);
    await expect(page.getByTestId("instant-offer")).toHaveCount(0);
    await expect(page.getByTestId("grant-sheet")).toHaveCount(0);

    const spendCalls = await page.evaluate(() =>
      window.__dwFixture!.calls.filter((c) =>
        ["start_registration", "register_name", "authorize", "shield_from_core", "platform_fund"].includes(c),
      ),
    );
    expect(spendCalls).toEqual([]);
    expect(await seriousAxeViolations(page)).toEqual([]);

    // Way back returns cleanly to Join DashPay.
    await page.getByTestId("registration-cancel").click();
    await expect(page.getByTestId("registration-name")).toHaveCount(0);
    await expect(page.getByTestId("join-create")).toBeVisible();
    expect(errors).toEqual([]);
  });
}
