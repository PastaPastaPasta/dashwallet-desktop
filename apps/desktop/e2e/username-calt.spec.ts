import { expect, test, type Locator, type Page } from "@playwright/test";
import { payFromDashWallet } from "./dashpay";
import { fixtureUrl, fontsReady } from "./helpers";

// Inter's contextual alternates draw an "x" between digits as "×". A username is registered and
// shown as the characters the user typed, in the field, on the irreversible confirm, in the wallet
// menu, on My profile, and in the marketplace search.

const USERNAME = "rc17qa3679x7";

type FontSample = { ligatures: string; features: string; family: string; weight: string };

async function fontOf(locator: Locator): Promise<FontSample> {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { ligatures: cs.fontVariantLigatures, features: cs.fontFeatureSettings, family: cs.fontFamily, weight: cs.fontWeight };
  });
}

/** How `3x7` draws with the element's features, with alternates forced off, with them on, and as a literal ×. */
async function glyphShots(page: Page, sample: FontSample) {
  const shot = async (mode: "as-is" | "off" | "on" | "times") => {
    await page.evaluate(
      ({ mode, sample }) => {
        let probe = document.getElementById("dw-calt-probe");
        if (!probe) {
          probe = document.createElement("div");
          probe.id = "dw-calt-probe";
          document.body.append(probe);
        }
        const el = probe as HTMLElement;
        el.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647;width:96px;height:44px;overflow:hidden;margin:0;padding:0;background:#ffffff;color:#000000;font-size:32px;line-height:44px;font-style:normal;letter-spacing:normal;font-kerning:none;";
        el.style.fontFamily = sample.family;
        el.style.fontWeight = sample.weight;
        el.textContent = mode === "times" ? "3\u00d77" : "3x7";
        if (mode === "as-is") {
          el.style.fontVariantLigatures = sample.ligatures;
          el.style.fontFeatureSettings = sample.features;
        } else if (mode === "on") {
          el.style.fontVariantLigatures = "normal";
          el.style.fontFeatureSettings = "normal";
        } else {
          el.style.fontVariantLigatures = "no-contextual";
          el.style.fontFeatureSettings = '"calt" 0';
        }
      },
      { mode, sample },
    );
    return page.locator("#dw-calt-probe").screenshot({ animations: "disabled" });
  };
  const shots = { asIs: await shot("as-is"), off: await shot("off"), on: await shot("on"), times: await shot("times") };
  await page.locator("#dw-calt-probe").evaluate((el) => el.remove());
  return shots;
}

async function keepsOwnCharacters(page: Page, locator: Locator) {
  await fontsReady(page);
  const sample = await fontOf(locator);
  expect(sample.ligatures, `font-variant-ligatures of the username`).toContain("no-contextual");
  const shots = await glyphShots(page, sample);
  // A font that never loaded would draw `3x7` the same with alternates on or off.
  expect(shots.on.equals(shots.off), "contextual alternates change an x between digits").toBe(false);
  expect(shots.asIs.equals(shots.off), "an x between digits stays an x").toBe(true);
  expect(shots.asIs.equals(shots.times), "the glyph is not a multiplication sign").toBe(false);
}

test("the registration field and the irreversible confirm show the username's own characters", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-no-identity", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "joinDashPay" }));
  await page.getByTestId("join-create").click();
  await payFromDashWallet(page);
  const field = page.getByTestId("registration-name-field");
  await field.fill(USERNAME);
  await expect(field).toHaveValue(USERNAME);
  await keepsOwnCharacters(page, field);
  await expect(page.getByTestId("registration-next")).toBeEnabled();
  await page.getByTestId("registration-next").click();
  const confirm = page.getByTestId("registration-confirm");
  await expect(confirm).toContainText(`@${USERNAME}`);
  await keepsOwnCharacters(page, confirm.locator(".registration-line").first());
});

test("the wallet menu, My profile and the marketplace search show the username's own characters", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-registered", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate((username) => {
    const f = window.__dwFixture!;
    const w = f.world;
    const walletId = w.wallets[0].summary.walletId;
    w.wallets[0].summary = { ...w.wallets[0].summary, name: "Wallet 1", customName: null };
    w.dashpay.identities = w.dashpay.identities.map((i) => ({ ...i, names: [username], mainName: username }));
    f.emit({ kind: "platform", network: "testnet", walletId, change: { domain: "identities" } });
  }, USERNAME);
  const picker = page.getByTestId("toolbar-wallet-picker");
  await expect(picker).toContainText(`${USERNAME}.dash`);
  await keepsOwnCharacters(page, picker.locator(".toolbar-wallet-name"));
  await picker.click();
  const option = page.getByTestId("toolbar-wallet-menu").locator(".wallet-menu-name").first();
  await expect(option).toContainText(`${USERNAME}.dash`);
  await keepsOwnCharacters(page, option);
  await page.getByTestId("toolbar-menu-profile").click();
  const profile = page.getByTestId("profile-username");
  await expect(profile).toContainText(USERNAME);
  await keepsOwnCharacters(page, profile);
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "marketplace" }));
  const search = page.getByTestId("marketplace-search");
  await search.fill(USERNAME);
  await expect(search).toHaveValue(USERNAME);
  await keepsOwnCharacters(page, search);
});

const CONTACT_NAME = "ab3x7cd";

test("the Pay confirm To row shows a username used as the contact's name", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-registered", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate((username) => {
    const f = window.__dwFixture!;
    const bob = f.world.dashpay.contacts.find((c) => c.summary.username === "bob");
    if (!bob) throw new Error("fixture contact bob is missing");
    bob.summary = { ...bob.summary, username, displayName: null, alias: null };
    f.emit({
      kind: "platform",
      network: f.world.launch.network.dirName,
      walletId: f.world.wallets[0].summary.walletId,
      change: { domain: "contacts", identity: f.world.dashpay.identities[0].identity },
    });
  }, CONTACT_NAME);
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "pay" }));
  await page.getByTestId("pay-contacts").click();
  await page.getByTestId("pay-frequent-chip").filter({ hasText: CONTACT_NAME }).click();
  await page.getByTestId("pay-amount").fill("0.01");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  const to = page.getByTestId("pay-confirm-contact").locator(".confirm-label");
  await expect(to).toHaveText(CONTACT_NAME);
  await keepsOwnCharacters(page, to);
});

test("Accept and pay names a username used as the contact's name in its own characters", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-registered", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate((username) => {
    const f = window.__dwFixture!;
    const heidi = f.world.dashpay.contacts.find((c) => c.summary.username === "heidi");
    if (!heidi) throw new Error("fixture contact heidi is missing");
    heidi.summary = { ...heidi.summary, username, displayName: null, alias: null };
    f.emit({
      kind: "platform",
      network: f.world.launch.network.dirName,
      walletId: f.world.wallets[0].summary.walletId,
      change: { domain: "contacts", identity: f.world.dashpay.identities[0].identity },
    });
  }, CONTACT_NAME);
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "pay" }));
  await page.getByTestId("pay-contacts").click();
  await page.getByTestId("pay-picker-row").filter({ has: page.locator(".contact-row-name", { hasText: CONTACT_NAME }) }).click();
  await page.getByTestId("pay-amount").fill("0.02");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  const question = page.getByTestId("pay-confirm").locator(".confirm-question");
  await expect(question).toContainText(`Accept ${CONTACT_NAME}'s contact request and send this payment?`);
  const name = question.locator(".verbatim");
  await expect(name).toHaveText(CONTACT_NAME);
  await keepsOwnCharacters(page, name);
});

test("the balance pay sheet keeps a username in the title, the confirm, and the total", async ({ page }) => {
  await page.goto(fixtureUrl("dashpay-registered", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate((username) => {
    const f = window.__dwFixture!;
    const bob = f.world.dashpay.contacts.find((c) => c.summary.username === "bob");
    if (!bob) throw new Error("fixture contact bob is missing");
    bob.summary = { ...bob.summary, username, displayName: null, alias: null };
    f.emit({
      kind: "platform",
      network: f.world.launch.network.dirName,
      walletId: f.world.wallets[0].summary.walletId,
      change: { domain: "contacts", identity: f.world.dashpay.identities[0].identity },
    });
  }, CONTACT_NAME);
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "pay" }));
  await page.getByTestId("pay-contacts").click();
  await page.getByTestId("pay-frequent-chip").filter({ hasText: CONTACT_NAME }).click();
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.1");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  const sheet = page.getByTestId("pay-balance-sheet");
  await expect(sheet.locator(".sheet-title")).toContainText(`Pay ${CONTACT_NAME}`);
  await keepsOwnCharacters(page, sheet.locator(".sheet-title .verbatim"));
  const confirm = sheet.getByTestId("pay-balance-confirm");
  await expect(confirm).toContainText(CONTACT_NAME);
  await keepsOwnCharacters(page, confirm.locator(".verbatim"));
  const total = sheet.getByTestId("pay-balance-total");
  await expect(total).toContainText(CONTACT_NAME);
  await keepsOwnCharacters(page, total.locator(".verbatim"));
});
