import { expect, test } from "@playwright/test";
import { fixtureUrl, openToolsTab, THEMES, trackPageErrors } from "./helpers";
import { seriousAxeViolations } from "./axe";

for (const theme of THEMES) {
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
    await openToolsTab(page, "signVerify");
    await page.getByTestId("sign-address").fill(address);
    await page.getByTestId("sign-message").fill("Fixture message");
    await expect(page.getByTestId("sign-sign")).toHaveText("Sign on Trezor");
    await page.getByTestId("sign-sign").click();
    await expect(page.getByTestId("sign-signature")).toBeVisible();
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((cmd) => cmd.endsWith("sign_message")))).toEqual(["trezor_sign_message"]);
    expect(errors).toEqual([]);
  });
}
