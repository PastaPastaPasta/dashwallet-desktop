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

/** The smallest window the app allows (`tauri.conf.json` `minWidth`, `minHeight`). */
const SMALLEST = { width: 920, height: 600 };
const SIZES = [
  { name: "", size: null },
  { name: " at the smallest window size", size: SMALLEST },
] as const;

const reveals = (page: Page) => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "reveal_shielded_viewing_key").length);
const authorizes = (page: Page) => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "authorize").length);
const shellSyncs = (page: Page) => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "shell_sync").length);
const FAILED = "DashPay Desktop could not keep this window out of screenshots and screen sharing, so it will not show the key until it can.";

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
  await expect(statement.getByRole("listitem")).toHaveText([
    "It shows the amount, time and message of every payment this wallet's Shielded balance receives, at any of its addresses, past and future.",
    "On networks with shielded tokens, it also shows the tokens this wallet receives.",
    "Anyone with the key can also tell whether a shielded address is this wallet's, so anyone who has another of its shielded addresses, such as the one Receive shows, can tell the fundraiser is yours.",
    "It cannot be taken back.",
    "It cannot spend. For payments from and to other shielded addresses, it does not show who paid or whom this wallet pays.",
    "It does show the change from this wallet's own shielded payments, so it shows when the wallet spends and how much it keeps, which can be enough to work out how much it sent.",
    "Money moved into Shielded from a Core address, a Platform address or an identity balance, or out to one, is public: anyone can see where it came from or went and the amount, and the key shows it was this wallet.",
  ]);
  // The fixture's Shielded balance holds three notes (a shield, a payment received and a payment's
  // change): the key would show them all.
  await expect(sheet.getByTestId("fundraising-history")).toHaveText(
    "This wallet's Shielded balance has been used before: there are 3 past payments and change amounts the key would show too. Create a separate wallet for the fundraiser.",
  );
  await expect(sheet.getByTestId("fundraising-checking")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-understand")).toHaveAccessibleDescription(/has been used before: there are 3 past payments and change amounts the key would show too\.( |$)/);
  await expect(sheet.getByTestId("fundraising-protection-on")).toHaveText("While the key is shown, this window is kept out of screenshots and screen sharing.");
  await expect(sheet.getByTestId("protection-unavailable")).toHaveCount(0);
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

for (const { name, size } of SIZES) test(`where the window cannot be kept out of screen captures, the warning comes before Show key and the form does not move${name}`, async ({ page }) => {
  if (size) await page.setViewportSize(size);
  const { errors, sheet } = await openSheet(page);
  await page.evaluate(() => {
    window.__dwFixture!.world.captureUnavailable = true;
  });
  const release = await page.evaluateHandle(() => window.__dwFixture!.hold("shell_sync"));
  await sheet.getByTestId("fundraising-show-key").click();
  const understand = sheet.getByTestId("fundraising-understand");
  await expect(understand).toBeFocused();
  await expect(sheet.getByTestId("fundraising-protection-checking")).toBeVisible();
  await understand.check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await expect(field).toBeDisabled();
  const before = await field.boundingBox();
  await release.evaluate((r) => r());

  const notice = sheet.getByTestId("fundraising-confirm").getByTestId("protection-unavailable");
  await expect(notice).toHaveText("Screenshot and screen-recording protection is not available on this platform. Write down what you need in a safe place and avoid taking screenshots.");
  await expect(sheet.getByTestId("fundraising-protection-checking")).toHaveCount(0);
  await expect(field).toBeEnabled();
  expect(Math.abs((await field.boundingBox())!.y - before!.y)).toBeLessThanOrEqual(0.5);
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(0);
  expect(await seriousAxeViolations(page)).toEqual([]);

  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  await expect(sheet.getByTestId("fundraising-key-shown").getByTestId("protection-unavailable")).toBeVisible();
  await expect(sheet.getByTestId("fundraising-hide-key")).toBeFocused();
  expect(errors).toEqual([]);
});

for (const { name, size } of SIZES) test(`where the window cannot be kept out of screen captures at all, the key is not offered until Try again succeeds, and the form does not move${name}`, async ({ page }) => {
  if (size) await page.setViewportSize(size);
  const { errors, sheet } = await openSheet(page);
  await page.evaluate(() => window.__dwFixture!.fail("shell_sync", "none"));
  const release = await page.evaluateHandle(() => window.__dwFixture!.hold("shell_sync"));
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-protection-checking")).toBeVisible();
  const understand = sheet.getByTestId("fundraising-understand");
  await understand.check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  const submit = sheet.getByTestId("fundraising-passphrase-submit");
  const before = (await field.boundingBox())!.y;
  await release.evaluate((r) => r());

  await expect(sheet.getByTestId("fundraising-protection-failed")).toHaveText(FAILED);
  await expect(field).toBeDisabled();
  await expect(submit).toBeDisabled();
  await expect(sheet.getByTestId("fundraising-cancel")).toBeEnabled();
  expect(Math.abs((await field.boundingBox())!.y - before)).toBeLessThanOrEqual(0.5);
  await expect(sheet).not.toContainText(/recovery phrase/i);
  expect(await seriousAxeViolations(page)).toEqual([]);

  // Refused again: still nothing to submit.
  const asked = await shellSyncs(page);
  await sheet.getByTestId("fundraising-protection-retry").click();
  await expect.poll(() => shellSyncs(page)).toBeGreaterThan(asked);
  await expect(sheet.getByTestId("fundraising-protection-failed")).toBeVisible();
  await expect(understand).toBeFocused();
  await expect(field).toBeDisabled();
  expect(await authorizes(page)).toBe(0);
  expect(await reveals(page)).toBe(0);

  await page.evaluate(() => window.__dwFixture!.fail("shell_sync", null));
  await sheet.getByTestId("fundraising-protection-retry").click();
  await expect(sheet.getByTestId("fundraising-protection-on")).toBeVisible();
  await expect(sheet.getByTestId("fundraising-protection-failed")).toHaveCount(0);
  await expect(field).toBeEnabled();
  expect(Math.abs((await field.boundingBox())!.y - before)).toBeLessThanOrEqual(0.5);
  expect(await authorizes(page)).toBe(0);
  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(1);
  expect(errors).toEqual([]);
});

test("with the protection refused, Cancel and closing the sheet give it back", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  const secretShown = () => page.evaluate(() => window.__dwFixture!.world.shellSync?.secretShown ?? null);
  const refuse = () => page.evaluate(() => window.__dwFixture!.fail("shell_sync", "none"));
  // The shell answers again, so the next call is the one that drops the protection.
  const answer = () =>
    page.evaluate(() => {
      const f = window.__dwFixture!;
      f.fail("shell_sync", null);
      f.world.shellSync = null;
    });

  await refuse();
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-protection-failed")).toBeVisible();
  await answer();
  await sheet.getByTestId("fundraising-cancel").click();
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();
  await expect.poll(secretShown).toBe(false);

  await refuse();
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-protection-failed")).toBeVisible();
  await answer();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(secretShown).toBe(false);
  expect(await authorizes(page)).toBe(0);
  expect(await reveals(page)).toBe(0);
  expect(errors).toEqual([]);
});

test("a shown key goes when the protection is lost, with Cancel and Try again and no recovery phrase wording", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  const value = sheet.getByTestId("fundraising-key-value");
  await expect(value).toContainText(FUNDRAISING_KEY);

  // A later request for the protection, here from Discreet Mode, is refused.
  const lose = () =>
    page.evaluate(() => {
      const f = window.__dwFixture!;
      f.fail("shell_sync", "none");
      f.shellCommand({ kind: "toggleDiscreet" });
    });
  await lose();
  await expect(sheet.getByTestId("protection-failed")).toContainText(FAILED);
  await expect(value).toHaveCount(0);
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  await expect(sheet).not.toContainText(/recovery phrase/i);
  expect(await seriousAxeViolations(page)).toEqual([]);

  await page.evaluate(() => window.__dwFixture!.fail("shell_sync", null));
  await sheet.getByTestId("protection-retry").click();
  await expect(value).toContainText(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(1);

  await lose();
  await expect(sheet.getByTestId("protection-failed")).toBeVisible();
  await sheet.getByTestId("protection-cancel").click();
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
  await expect(sheet.getByTestId("fundraising-understand")).toHaveAccessibleDescription(/^It shows the amount, time and message/);
  await expect(sheet.getByTestId("fundraising-understand")).not.toHaveAccessibleDescription(/Best is a wallet|has been used before|Still checking/);
  await sheet.getByTestId("fundraising-create-wallet").click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("onboarding")).toBeVisible();
  expect(errors).toEqual([]);
});

for (const { name, size } of SIZES) test(`while no scan has completed the sheet says it is still checking, never 0, and shows the count once one has${name}`, async ({ page }) => {
  if (size) await page.setViewportSize(size);
  const { errors, sheet } = await openSheet(page, "light", "shielded-syncing");
  await sheet.getByTestId("fundraising-show-key").click();
  await expect(sheet.getByTestId("fundraising-checking")).toHaveText(
    "Still checking what this wallet's Shielded balance has received. If it has received money before, the key would show that too. Create a separate wallet for the fundraiser.",
  );
  await expect(sheet.getByTestId("fundraising-history")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-separate")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-create-wallet")).toBeVisible();
  expect(await seriousAxeViolations(page)).toEqual([]);
  // The reveal stays available behind the cautious warning, and its controls do not shift when the count arrives.
  const understand = sheet.getByTestId("fundraising-understand");
  await expect(understand).toHaveAccessibleDescription(/Still checking what this wallet's Shielded balance has received\./);
  await understand.check();
  await expect(sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase")).toBeEnabled();
  const topBefore = (await understand.boundingBox())!.y;
  // The scan completes: the next read gives the count in place of the checking warning.
  await page.evaluate(() => {
    const s = window.__dwFixture!.world.pending.shielded!;
    s.ready = true;
    s.receivedNotes = 1;
  });
  await expect(sheet.getByTestId("fundraising-history")).toHaveText(
    "This wallet's Shielded balance has been used before: there is 1 past payment the key would show too. Create a separate wallet for the fundraiser.",
    { timeout: 15_000 },
  );
  await expect(sheet.getByTestId("fundraising-checking")).toHaveCount(0);
  await expect(understand).toHaveAccessibleDescription(/there is 1 past payment the key would show too\./);
  await expect(understand).not.toHaveAccessibleDescription(/Still checking/);
  await expect(understand).toBeChecked();
  expect(Math.abs((await understand.boundingBox())!.y - topBefore)).toBeLessThanOrEqual(0.5);
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(errors).toEqual([]);
});

test("a re-read that fails while still checking keeps the reveal in progress", async ({ page }) => {
  const { errors, sheet } = await openSheet(page, "light", "shielded-syncing");
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const reads = () => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "shielded_fundraising").length);
  const before = await reads();
  await page.evaluate(() => {
    window.__dwFixture!.world.pending.shielded!.closed = "failed";
  });
  await expect.poll(reads, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(sheet.getByTestId("fundraising-error")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-checking")).toBeVisible();
  await expect(sheet.getByTestId("fundraising-understand")).toBeChecked();
  expect(errors).toEqual([]);
});

test("without the Shielded address there is no fundraising entry", async ({ page }) => {
  await page.goto(fixtureUrl("shielded-locked", "light"));
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-locked")).toBeVisible();
  await expect(page.getByTestId("fundraising-open")).toHaveCount(0);
});

test("each key step puts focus on that step's first action", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await expect(sheet.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  const show = sheet.getByTestId("fundraising-show-key");
  const understand = sheet.getByTestId("fundraising-understand");
  await show.focus();
  await page.keyboard.press("Enter");
  await expect(understand).toBeFocused();

  await sheet.getByTestId("fundraising-cancel").focus();
  await page.keyboard.press("Enter");
  await expect(show).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(understand).toBeFocused();
  await page.keyboard.press("Space");
  await expect(understand).toBeChecked();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toBeVisible();
  const hide = sheet.getByTestId("fundraising-hide-key");
  await expect(hide).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(show).toBeFocused();
  expect(errors).toEqual([]);
});

test("a window blur while the passphrase is checked drops the reveal and keeps the form", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill(FIXTURE_PASSPHRASE);
  const release = await page.evaluateHandle(() => window.__dwFixture!.hold("authorize"));
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-passphrase-submit")).toHaveText("Checking…");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await release.evaluate((r) => r());

  await expect(sheet.getByTestId("fundraising-passphrase-submit")).toHaveText("Show key");
  await expect(sheet.getByTestId("fundraising-key-value")).toHaveCount(0);
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(0);
  await expect(sheet.getByTestId("fundraising-understand")).toBeChecked();

  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  expect(await reveals(page)).toBe(1);
  expect(errors).toEqual([]);
});

test("window blur leaves the confirmation form intact, and hides a shown key", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill(FIXTURE_PASSPHRASE);

  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(sheet.getByTestId("fundraising-confirm")).toBeVisible();
  await expect(sheet.getByTestId("fundraising-understand")).toBeChecked();
  await expect(field).toHaveValue(FIXTURE_PASSPHRASE);

  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(sheet.getByTestId("fundraising-key-value")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(errors).toEqual([]);
});

test("vault lock hides a shown key and resets an open confirmation form", async ({ page }) => {
  const { errors, sheet } = await openSheet(page);
  const setLock = (state: "unlocked" | "unlockedMixingOnly" | "locked") =>
    page.evaluate((next) => {
      const f = window.__dwFixture!;
      f.world.lock = { ...f.world.lock, state: next };
      f.emit({ kind: "vaultLockState", network: f.world.launch.network.dirName, state: next });
    }, state);

  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field.fill(FIXTURE_PASSPHRASE);
  await field.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  await setLock("unlockedMixingOnly");
  await expect(sheet.getByTestId("fundraising-key-value")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);

  await setLock("unlocked");
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  await sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase").fill(FIXTURE_PASSPHRASE);
  await setLock("unlockedMixingOnly");
  await expect(sheet.getByTestId("fundraising-confirm")).toHaveCount(0);
  await expect(sheet.getByTestId("fundraising-key-hidden")).toBeVisible();

  await setLock("unlocked");
  await sheet.getByTestId("fundraising-show-key").click();
  await sheet.getByTestId("fundraising-understand").check();
  const field2 = sheet.getByTestId("fundraising-passphrase-form").getByLabel("Passphrase");
  await field2.fill(FIXTURE_PASSPHRASE);
  await field2.press("Enter");
  await expect(sheet.getByTestId("fundraising-key-value")).toContainText(FUNDRAISING_KEY);
  await setLock("locked");
  await expect(page.getByTestId("fundraising-key-value")).toHaveCount(0);
  expect(await page.content()).not.toContain(FUNDRAISING_KEY);
  expect(errors).toEqual([]);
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

  test(`fundraising for a wallet with no Shielded history, for the pull request (${theme})`, async ({ page }, info) => {
    test.skip(process.env.DW_VISUAL !== "1", "screenshots with the visual run only");
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", theme));
    await page.getByTestId("hero").waitFor();
    await page.evaluate(() => {
      window.__dwFixture!.world.pending.shielded!.activity = [];
    });
    await page.getByTestId("sidebar-receive").click();
    await page.getByTestId("shielded-receive-open").click();
    await page.getByTestId("fundraising-open").click();
    const sheet = page.getByTestId("fundraising");
    await sheet.getByTestId("fundraising-show-key").click();
    await expect(sheet.getByTestId("fundraising-separate")).toBeVisible();
    await sheet.getByTestId("fundraising-understand").check();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-fundraising-no-history.png`) });
    expect(errors).toEqual([]);
  });

  test(`fundraising while still checking, for the pull request (${theme})`, async ({ page }, info) => {
    test.skip(process.env.DW_VISUAL !== "1", "screenshots with the visual run only");
    const { errors, sheet } = await openSheet(page, theme, "shielded-syncing");
    await sheet.getByTestId("fundraising-show-key").click();
    await expect(sheet.getByTestId("fundraising-checking")).toBeVisible();
    await sheet.getByTestId("fundraising-understand").check();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-fundraising-checking.png`) });
    expect(errors).toEqual([]);
  });
}
