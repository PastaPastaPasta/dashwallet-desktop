import { expect, test, type Page } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { artifactPath, fixtureUrl, fontsReady, THEMES, trackPageErrors } from "./helpers";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";
import { FUNDRAISING_ADDRESS, FUNDRAISING_KEY } from "../src/fixture/shielded";

// Receive ▸ Shielded ▸ "Fundraising address and viewing key": the Shielded balance's address at
// diversifier index 1 with its QR, and the balance's viewing key, which stays hidden until the user
// has read what publishing it does, ticked that they understand and given the passphrase. The
// engine's side (the address, the key's encoding, a payment to the address counted and spent) is
// tested in Rust (dw-engine `shielded_fundraising.rs`, `shielded_fundraising_tests.rs`).

async function openSheet(page: Page, theme: (typeof THEMES)[number] = "light", scenario = "funded") {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl(scenario, theme));
  await page.getByTestId("hero").waitFor();
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-qr")).toBeVisible();
  await page.getByTestId("fundraising-open").click();
  const sheet = page.getByTestId("fundraising");
  await expect(sheet.getByTestId("fundraising-address")).toContainText(FUNDRAISING_ADDRESS);
  await expect(sheet.getByTestId("fundraising-qr")).toBeVisible();
  return { errors, sheet };
}

const reveals = (page: Page) => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "reveal_shielded_viewing_key").length);

test("the fundraising address is not the Shielded receive address, and the key is not on the page until asked", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  const receive = (await page.getByTestId("shielded-receive-address").textContent())!;
  expect(receive).not.toContain(FUNDRAISING_ADDRESS);
  await expect(sheet.getByTestId("fundraising-key-hidden")).toHaveText("The viewing key is hidden.");
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(0);
  expect(await seriousAxeViolations(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("showing the key takes the statement, the tick and the passphrase; Hide drops it", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await sheet.getByTestId("fundraising-show-key").click();
  const statement = sheet.getByTestId("fundraising-statement");
  await expect(statement).toContainText("It shows the amount, time and message of every shielded payment this wallet receives, at any of its addresses, past and future.");
  await expect(statement).toContainText("It cannot be taken back.");
  await expect(statement).toContainText("It cannot spend, and it does not show who paid, whom this wallet pays or how much it sends.");
  await expect(statement).toContainText("It does show the change from this wallet's own shielded payments, so it shows when the wallet spends and how much it keeps.");
  // The fixture's Shielded balance has received one payment: the key would show it.
  await expect(sheet.getByTestId("fundraising-history")).toHaveText(
    "This wallet's Shielded balance has already received 1 payment. The key would show it too. Create a separate wallet for the fundraiser.",
  );
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await expect(field).toBeDisabled();
  await sheet.getByTestId("fundraising-understand").check();
  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(1);
  expect(await seriousAxeViolations(page)).toEqual([]);
  await sheet.getByTestId("fundraising-hide-key").click();
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(errors).toEqual([]);
});

test("a wrong passphrase shows no key; Cancel goes back with the tick cleared", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill("not the passphrase");
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-passphrase-form")).toContainText("The passphrase entered for the wallet decryption was incorrect.");
  expect(await reveals(page)).toBe(0);
  await sheet.getByTestId("fundraising-cancel").click();
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-understand")).not.toBeChecked();
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(errors).toEqual([]);
});

test("a wallet with no Shielded payments yet is steered to a separate wallet, and Create opens Add Wallet", async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("hero").waitFor();
  await page.evaluate(() => {
    window.__dwFixture!.world.pending.shielded!.activity = [];
  });
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await page.getByTestId("fundraising-open").click();
  const sheet = page.getByTestId("fundraising");
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-history")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-separate")).toHaveText("Best is a wallet made only for the fundraiser, so the key shows nothing else.");
  await sheet.getByTestId("fundraising-create-wallet").click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("onboarding")).toBeVisible();
  expect(errors).toEqual([]);
});

test("without the Shielded address there is no fundraising entry", async ({ page }) => {
  await page.goto(fixtureUrl("shielded-locked", "light"));
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-locked")).toBeVisible();
  await expect(page.getByTestId("fundraising-open")).toHaveCount(0);
});

for (const theme of THEMES) {
  test(`fundraising states for the pull request (${theme})`, async ({ page }, info) => {
    test.skip(process.env.DW_VISUAL !== "1", "screenshots with the visual run only");
    const { errors, sheet } = await openSheet(page, theme);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-fundraising-sheet.png`) });
    await sheet.getByTestId("fundraising-show-key").click();
    await sheet.getByTestId("fundraising-understand").check();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-fundraising-confirm.png`) });
    const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
    await field.fill(FIXTURE_PASSPHRASE);
    await field.press("Enter");
    await expect(sheet.getByTestId("fundraising-key-value")).toBeVisible();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-fundraising-key.png`) });
    await sheet.getByTestId("fundraising-hide-key").click();
    await page.getByRole("button", { name: "Close" }).first().click();
    await expect(sheet).toHaveCount(0);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-receive-shielded.png`) });
    expect(errors).toEqual([]);
  });
}
