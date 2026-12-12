import { expect, test } from "@playwright/test";
import { fixtureUrl, openToolsTab, THEMES, trackPageErrors } from "./helpers";
import { seriousAxeViolations } from "./axe";

for (const theme of THEMES) {
  test(`Trezor pairing expires during vault setup (${theme})`, async ({ page }) => {
    await page.goto(fixtureUrl("no-wallet", theme));
    await page.getByTestId("onboarding-trezor").click();
    await page.getByTestId("hardware-connect").click();
    await page.getByTestId("hardware-confirm").click();
    await page.evaluate(() => { window.__dwFixture!.world.settings.trezorPairedAt = Date.now() - 600_000; });
    await page.getByTestId("onboarding-passphrase-new").fill("Fixture pass 42!");
    await page.getByTestId("onboarding-passphrase-repeat").fill("Fixture pass 42!");
    await page.getByTestId("onboarding-passphrase-submit").click();
    await expect(page.getByTestId("onboarding-failure")).toContainText("Pairing expired. Reconnect your Trezor");
    await page.getByTestId("onboarding-retry").click();
    await expect(page.getByTestId("onboarding-trezor")).toBeVisible();
    expect(await page.evaluate(() => window.__dwFixture!.world.wallets.length)).toBe(0);
  });

  test(`Trezor first wallet without a recovery phrase (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("no-wallet", theme));
    await page.getByTestId("onboarding-trezor").click();
    await page.evaluate(() => window.__dwFixture!.fail("trezor_account", "hardware"));
    await page.getByTestId("hardware-connect").click();
    await expect(page.getByRole("alert")).toContainText("does not match");
    await expect(page.getByTestId("hardware-confirm")).toHaveCount(0);
    await page.evaluate(() => window.__dwFixture!.fail("trezor_account", null));
    await page.getByTestId("hardware-connect").click();
    await expect(page.getByTestId("hardware-address")).toBeVisible();
    await page.getByTestId("hardware-redisplay").click();
    expect(await page.evaluate(() => window.__dwFixture!.world.wallets.length)).toBe(0);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await page.getByTestId("hardware-confirm").click();
    await expect(page.getByText("Never enter its recovery words", { exact: false })).toBeVisible();
    await page.getByText("Advanced options").click();
    await expect(page.getByText("Spending still requires your Trezor.", { exact: false })).toBeVisible();
    await page.getByTestId("onboarding-passphrase-new").fill("Fixture pass 42!");
    await page.getByTestId("onboarding-passphrase-repeat").fill("Fixture pass 42!");
    await page.getByTestId("onboarding-passphrase-submit").click();
    await expect(page.getByTestId("onboarding-done")).toContainText("watch-only");
    expect(await page.evaluate(() => window.__dwFixture!.world.wallets[0].summary)).toMatchObject({ watchOnly: true, hasMnemonic: false });
    await page.getByTestId("onboarding-open").click();
    await page.getByTestId("sidebar-joinDashPay").click();
    await expect(page.getByTestId("join-readiness")).toContainText("Use a separate software wallet to join.");
    await expect(page.getByTestId("join-readiness")).toContainText("Never enter your hardware wallet");
    expect(errors).toEqual([]);
  });

  test(`Trezor receive verification and signed message (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("watch-only", theme));
    await page.getByTestId("sidebar-receive").click();
    const address = await page.getByTestId("receive-address").innerText();
    await page.getByTestId("receive-verify").click();
    await expect(page.getByTestId("receive-verify")).toHaveText("Address verified on Trezor");
    await page.getByTestId("receive-new-address").click();
    await expect(page.getByTestId("receive-verify")).toHaveText("Verify on Trezor");
    await page.getByTestId("request-label").fill("Device request");
    await page.getByTestId("request-create").click();
    const verify = page.getByTestId("request-sheet").getByTestId("receive-verify");
    await expect(page.getByTestId("request-address")).not.toContainText(address);
    await verify.click();
    await expect(verify).toHaveText("Address verified on Trezor");
    await page.keyboard.press("Escape");
    await page.getByTestId("requests-table").getByRole("row").filter({ hasText: "Device request" }).getByRole("button", { name: "Show" }).click();
    await expect(verify).toHaveText("Verify on Trezor");
    await verify.click();
    await expect(verify).toHaveText("Address verified on Trezor");
    await page.keyboard.press("Escape");
    await openToolsTab(page, "signVerify");
    await page.getByTestId("sign-address").fill(address);
    await expect(page.getByTestId("sign-sign")).toBeDisabled();
    await page.getByTestId("sign-message").fill("café");
    await page.getByTestId("sign-sign").click();
    await expect(page.getByText(/Use printable ASCII/)).toBeVisible();
    await page.getByTestId("sign-message").fill("Fixture message");
    await expect(page.getByTestId("sign-sign")).toHaveText("Sign on Trezor");
    await page.getByTestId("sign-sign").click();
    await expect(page.getByTestId("sign-signature")).toBeVisible();
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((cmd) => cmd.endsWith("sign_message")))).toEqual(["trezor_sign_message"]);
    expect(errors).toEqual([]);
  });
}
