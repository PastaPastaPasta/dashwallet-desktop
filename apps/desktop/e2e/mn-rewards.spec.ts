import { expect, test, type Page } from "@playwright/test";
import { CLUB, KEY_OTHER, KEY_OWNER, KEY_PAYOUT } from "../src/fixture/masternodes";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";
import { FIXTURE_NOW } from "../src/fixture/wallet";
import { seriousAxeViolations } from "./axe";
import { fixtureUrl, fontsReady, THEMES, trackPageErrors } from "./helpers";

const shots = process.env.DW_ROUTE_SHOTS;

async function open(page: Page, theme: "light" | "dark", scenario = "mn-track") {
  const errors = trackPageErrors(page);
  await page.clock.setFixedTime(FIXTURE_NOW);
  await page.goto(fixtureUrl(scenario, theme));
  await page.getByTestId("sidebar-masternodes").click();
  await expect(page.getByTestId("mn-rewards")).toContainText("0.42000000");
  return errors;
}

async function shot(page: Page, name: string, theme: string) {
  if (!shots || test.info().project.name !== "chromium") return;
  await fontsReady(page);
  await page.screenshot({ path: `${shots}/${name}-${theme}.png`, animations: "disabled" });
}

async function add(page: Page, role: "owner" | "payout", theme?: string) {
  const secret = role === "owner" ? KEY_OWNER : KEY_PAYOUT;
  await page.getByTestId(`mn-add-${role}`).click();
  if (theme) await shot(page, `add-${role}`, theme);
  await page.getByTestId("mn-add-key-input").fill(secret);
  await page.getByTestId("mn-add-key-submit").click();
  await expect(page.getByTestId("mn-add-key-result")).toContainText(role === "owner" ? "Platform identity" : "payout address");
  if (theme) await shot(page, `saved-${role}`, theme);
  await page.getByTestId("mn-add-key-done").click();
  await expect(page.getByTestId(`mn-key-added-${role}`)).toBeVisible();
  expect(await page.evaluate(() => window.__dwCachedText!())).not.toContain(secret);
}

for (const theme of THEMES) {
  test(`owner key alone: sweep to the registered payout, recover pending result ${theme}`, async ({ page }) => {
    const errors = await open(page, theme);
    await shot(page, "pane", theme);
    await page.getByTestId("mn-more").click();
    await page.getByTestId("mn-more-add-keys").click();
    await page.getByTestId("mn-add-key-input").waitFor();
    await shot(page, "add", theme);
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByTestId("mn-withdraw-open").click();
    await expect(page.getByTestId("mn-withdraw-missing")).toBeVisible();
    await shot(page, "missing", theme);
    await page.getByTestId("mn-withdraw-add").click();
    await page.getByTestId("mn-add-key-input").waitFor();
    await expect(page.getByTestId("mn-add-voting")).toHaveCount(0);
    await add(page, "owner", theme);
    await page.getByTestId("mn-withdraw-max").click();
    await expect(page.getByTestId("mn-withdraw-to")).toHaveCount(0);
    await expect(page.getByTestId("mn-withdraw-next")).toBeDisabled();
    await shot(page, "owner", theme);
    await page.getByTestId("mn-withdraw-ack").check();
    await page.getByTestId("mn-withdraw-next").click();
    const review = page.getByTestId("mn-withdraw-review");
    await expect(review).toContainText("0.42000000");
    await expect(review).toContainText("Added owner key");
    await expect(review).toContainText("yPay");
    await page.getByTestId("mn-withdraw-passphrase").waitFor();
    await shot(page, "owner-review", theme);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await page.getByTestId("mn-withdraw-passphrase").fill(FIXTURE_PASSPHRASE);
    await page.getByTestId("mn-withdraw-send").click();
    await expect(page.getByTestId("mn-withdraw-sent").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
    await shot(page, "pending", theme);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mn-withdraw")).toHaveCount(0);
    await page.getByTestId("mn-withdraw-open").click();
    await expect(page.getByTestId("mn-withdraw-next")).toHaveCount(0);
    await page.getByRole("button", { name: "Check again" }).click();
    await expect(page.getByTestId("mn-withdraw-done").first()).toContainText("Payment complete");
    await shot(page, "complete", theme);
    expect(await page.evaluate(() => window.__dwFixture!.world.masternodes.withdrawals)).toMatchObject([{ key: "owner", credits: "42000000000" }]);
    expect(errors).toEqual([]);
  });

  test(`payout key: partial withdrawal to this wallet ${theme}`, async ({ page }) => {
    const errors = await open(page, theme, "mn-track-voting");
    await page.getByTestId("mn-more").click();
    await shot(page, "menu", theme);
    await page.getByTestId("mn-more-add-keys").click();
    await add(page, "payout", theme);
    await page.getByTestId("mn-withdraw-open").click();
    await page.getByTestId("mn-withdraw-amount").fill("0.15");
    await page.getByTestId("mn-withdraw-to").fill("invalid");
    await page.getByTestId("mn-withdraw-next").click();
    await expect(page.getByTestId("mn-withdraw")).toContainText("valid Dash address");
    await shot(page, "invalid", theme);
    await page.getByTestId("mn-withdraw-wallet").click();
    const destination = await page.getByTestId("mn-withdraw-to").inputValue();
    expect(destination).not.toMatch(/^yPay/);
    await shot(page, "payout", theme);
    await page.getByTestId("mn-withdraw-next").click();
    const review = page.getByTestId("mn-withdraw-review");
    await expect(review).toContainText(destination);
    await expect(review).toContainText("0.15000000");
    await expect(review).toContainText("Added payout key");
    await page.getByTestId("mn-withdraw-passphrase").waitFor();
    await shot(page, "payout-review", theme);
    await page.getByTestId("mn-withdraw-passphrase").fill(FIXTURE_PASSPHRASE);
    await page.getByTestId("mn-withdraw-send").click();
    await expect(page.getByTestId("mn-withdraw-sent").first()).toContainText(destination);
    expect(await page.evaluate(() => window.__dwFixture!.world.masternodes.withdrawals)).toMatchObject([{ key: "payout", credits: "15000000000", destination }]);
    expect(errors).toEqual([]);
  });
}

test("a payout changed during review discards consent without submitting", async ({ page }) => {
  await open(page, "light");
  await page.getByTestId("mn-more").click();
  await page.getByTestId("mn-more-add-keys").click();
  await add(page, "owner");
  await page.getByTestId("mn-withdraw-open").click();
  await page.getByTestId("mn-withdraw-max").click();
  await page.getByTestId("mn-withdraw-ack").check();
  await page.getByTestId("mn-withdraw-next").click();
  await page.getByTestId("mn-withdraw-passphrase").fill(FIXTURE_PASSPHRASE);
  await page.evaluate(() => { window.__dwFixture!.world.masternodes.rewardAddress = "yNewPayoutMn7qR2vWx9KfT4Mn7qR2vWx9"; });
  await page.getByTestId("mn-withdraw-send").click();
  await expect(page.getByTestId("mn-withdraw")).toContainText("Review them again");
  await expect(page.getByTestId("mn-withdraw-ack")).not.toBeChecked();
  expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("mn_withdraw_credits");
  expect(await page.evaluate((hash) => window.__dwFixture!.world.masternodes.credits[hash], CLUB)).toBe("42000000000");
});

test("an unchecked owner key that Platform does not accept never enables signing", async ({ page }) => {
  await open(page, "light");
  await page.getByTestId("mn-withdraw-open").click();
  await page.getByTestId("mn-withdraw-add").click();
  await page.getByTestId("mn-add-key-input").fill(KEY_OTHER);
  await page.getByTestId("mn-add-key-submit").click();
  await page.getByTestId("mn-add-key-done").click();
  await expect(page.getByTestId("mn-withdraw-missing")).toBeVisible();
  await expect(page.getByTestId("mn-withdraw-next")).toHaveCount(0);
  expect(await page.evaluate(() => window.__dwCachedText!())).not.toContain(KEY_OTHER);
});

async function pending(page: Page, state: "refused" | "couldnt_confirm") {
  await page.evaluate(({ hash, state }) => {
    const nodes = window.__dwFixture!.world.masternodes;
    nodes.attached[hash] = [{ role: "payout", keyId: nodes.expected[hash].payout!, check: "matched" }];
    nodes.withdrawals.push({ id: "fa".repeat(16), proTxHash: hash, credits: "15000000000", expectedDuffs: 14999000,
      key: "payout", destination: nodes.rewardAddress, paidTo: null, state, stateReason: null, documentStatus: null, lateProofLink: null });
  }, { hash: CLUB, state });
  await page.getByTestId("mn-withdraw-open").click();
  await expect(page.getByTestId(`mn-withdraw-${state}`).first()).toBeVisible();
}

for (const theme of THEMES) {
  test(`retry never turns into another payment when a late proof arrives ${theme}`, async ({ page }) => {
    await open(page, theme);
    await pending(page, "refused");
    await shot(page, "refused", theme);
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByTestId("mn-withdraw-max").click();
    await page.getByTestId("mn-withdraw-next").click();
    await page.getByTestId("mn-withdraw-passphrase").fill(FIXTURE_PASSPHRASE);
    await page.evaluate(() => { window.__dwFixture!.world.masternodes.withdrawals[0].state = "done"; });
    await page.getByTestId("mn-withdraw-send").click();
    await expect(page.getByTestId("mn-withdraw-done").first()).toBeVisible();
    await expect(page.getByTestId("mn-withdraw-next")).toHaveCount(0);
    await expect(page.getByTestId("mn-withdraw-send")).toHaveCount(0);
    expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("mn_withdraw_credits");
  });

  test(`unconfirmed payments require a second decision before releasing the guard ${theme}`, async ({ page }) => {
    await open(page, theme);
    await pending(page, "couldnt_confirm");
    await shot(page, "uncertain", theme);
    await page.getByRole("button", { name: "It didn’t arrive" }).click();
    await shot(page, "release", theme);
    expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("mn_mark_withdrawal");
    await page.getByRole("button", { name: "Mark as not received" }).click();
    await expect(page.getByTestId("mn-withdraw-marked_not_received").first()).toBeVisible();
    await shot(page, "marked", theme);
  });
}
