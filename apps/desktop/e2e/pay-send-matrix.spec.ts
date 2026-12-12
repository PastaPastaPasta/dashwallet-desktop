import { expect, test, type Locator, type Page } from "@playwright/test";
import { artifactPath, authorize, fixtureUrl, fontsReady, THEMES, trackPageErrors, type Theme } from "./helpers";

// Pay ▸ every source to every kind of address: each of the twelve pairs is selectable and says how
// it pays. Shielded or Platform to a Dash address warns and offers the two-step route; a source that
// pays an address through that address's own balance offers the move first. A started two-step payment
// opens its own sheet; after that it lives in history and Home (route-pending.spec.ts), never as a card
// on Pay.

const ADDRESSES = {
  core: "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf",
  shielded: "tdash1zq0k8yv6m2e3x9n4c5w7a8s0d2f4g6h8j0k2l4m6n8p0q2r4s6t8u0v2w4x6y8z0a2c4e6g8j0m2",
  platform: "tdash1kq7r3m9x2v5c8n4z6w0e2t4y6u8p0s2a4d6f8h",
} as const;
type Dest = keyof typeof ADDRESSES;
const SOURCES = ["core", "mixed", "shielded", "platform"] as const;
type Source = (typeof SOURCES)[number];

/** How the form pays `source` → `dest` (sendMatrix.ts). */
const HOW: Record<`${Source}→${Dest}`, "direct" | "twoStep" | "moveFirst"> = {
  "core→core": "direct", "core→shielded": "moveFirst", "core→platform": "moveFirst",
  "mixed→core": "direct", "mixed→shielded": "moveFirst", "mixed→platform": "moveFirst",
  "shielded→core": "twoStep", "shielded→shielded": "direct", "shielded→platform": "moveFirst",
  "platform→core": "twoStep", "platform→shielded": "moveFirst", "platform→platform": "direct",
};

/** With the signing window open, a payment's grant may need no passphrase. */
async function grantIfAsked(page: Page, after: Locator) {
  const sheet = page.getByTestId("grant-sheet");
  await expect(sheet.or(after).first()).toBeVisible();
  if (await sheet.isVisible()) await authorize(page);
}

async function payTo(page: Page, scenario: string, theme: Theme, address: string, amount = "", extra = "") {
  await page.goto(fixtureUrl(scenario, theme, extra));
  await page.getByTestId("hero-amount").waitFor();
  await page.getByTestId("sidebar-pay").click();
  if (amount) await page.getByTestId("pay-amount").fill(amount);
  await page.getByTestId("pay-address").fill(address);
  await expect(page.getByText("Checking recipient…")).toHaveCount(0);
}

for (const theme of THEMES) {
  for (const dest of Object.keys(ADDRESSES) as Dest[]) {
    test(`SEND-MATRIX every source can be picked for a ${dest} address (${theme})`, async ({ page }, info) => {
      const errors = trackPageErrors(page);
      await payTo(page, "coinjoin-mixing", theme, ADDRESSES[dest]);
      for (const source of SOURCES) {
        const row = page.getByTestId(`pay-from-${source}`);
        const radio = row.getByRole("radio");
        await expect(radio).toBeEnabled();
        await radio.check();
        await expect(radio).toBeChecked();
        const how = HOW[`${source}→${dest}`];
        await expect(page.getByTestId("pay-route-warning")).toHaveCount(how === "twoStep" ? 1 : 0);
        await expect(page.getByTestId(`pay-from-${source}-next`)).toHaveCount(how === "moveFirst" ? 1 : 0);
        if (how === "moveFirst") await expect(page.getByTestId(`pay-from-${source}-reason`)).toContainText("directly");
        await fontsReady(page);
        await page.screenshot({ path: artifactPath(info, `send-matrix-${theme}-${source}-to-${dest}.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
    });
  }

  test(`SEND-MATRIX Platform to a Dash address: the warning, then the two-step route under one passphrase (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    const warning = page.getByTestId("pay-route-warning");
    await expect(warning.getByRole("heading")).toHaveText("Many merchants and exchanges won't recognize this payment");
    await expect(page.getByTestId("pay-route-direct-off")).toBeVisible();
    await expect(page.getByTestId("pay-continue")).toHaveCount(0);
    await expect(page.getByTestId("pay-route-start")).toBeEnabled();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-warning-platform.png`), fullPage: true });
    await page.getByTestId("pay-route-start").click();
    const sheet = page.getByTestId("pay-route-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("heading", { name: "Confirm payment" })).toBeVisible();
    await expect(page.getByTestId("pay-route-confirm-to")).toHaveText(ADDRESSES.core);
    await expect(page.getByTestId("pay-route-confirm-amount")).toContainText("0.1");
    await expect(page.getByTestId("pay-route-confirm-from")).toHaveText("Platform balance");
    await expect(page.getByTestId("pay-route-confirm-fee")).toContainText("tDASH");
    await expect(page.getByTestId("pay-route-confirm-total")).toContainText("0.1");
    // What is paid, to whom, the fee and the total: nothing about steps.
    await expect(sheet).not.toContainText(/credit|step|two-step|Finish|automatic|cancel/i);
    await expect(page.getByTestId("pay-route-go")).toHaveText("Send");
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm.png`), fullPage: true });
    await page.getByTestId("pay-route-go").click();
    await authorize(page);
    await expect(sheet).toHaveCount(0);
    // The started payment opens its own sheet, the same one its history row opens.
    const facts = page.getByTestId("route-sheet-facts");
    await expect(facts).toHaveAttribute("data-state", "moving");
    await expect(page.getByTestId("route-sheet-to")).toHaveText(ADDRESSES.core);
    await expect(page.getByTestId("route-sheet-pending")).toHaveText("Pending");
    await expect(page.getByTestId("route-sheet-cancel")).toBeEnabled();
    // This wallet asks for the passphrase every payment: nothing runs on its own, Finish sends step 2.
    await expect(facts).toHaveAttribute("data-auto", "off");
    await expect(page.getByTestId("pay-routes")).toHaveCount(0);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-moving.png`), fullPage: true });
    await page.getByTestId("route-sheet").getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("route-sheet")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/two-step/i);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX with the signing window, step 2 is set to send on its own when the funds arrive (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const go = page.getByTestId("pay-route-go");
    await expect(go).toHaveAttribute("data-note", "auto");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-auto.png`), fullPage: true });
    await go.click();
    const facts = page.getByTestId("route-sheet-facts");
    await grantIfAsked(page, facts);
    await expect(facts).toHaveAttribute("data-state", "moving");
    await expect(facts).toHaveAttribute("data-auto", "armed");
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-moving-auto.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX Send waits for the reads step 2 rests on without moving, then consents to step 2 on its own (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1", "&hold=quick_unlock_policy");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const go = page.getByTestId("pay-route-go");
    await expect(go).toHaveAttribute("data-note", "checking");
    await expect(go).toBeDisabled();
    await fontsReady(page);
    const before = await go.boundingBox();
    const facts = await page.getByTestId("pay-route-confirm").boundingBox();
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-checking.png`), fullPage: true });
    await page.evaluate(() => window.__dwFixture!.release("quick_unlock_policy"));
    await expect(go).toHaveAttribute("data-note", "auto");
    await expect(go).toBeEnabled();
    expect(await go.boundingBox()).toEqual(before);
    expect(await page.getByTestId("pay-route-confirm").boundingBox()).toEqual(facts);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a failed read leaves step 2 to Finish, and Send records that (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1", "&fail=quick_unlock_policy:none");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const go = page.getByTestId("pay-route-go");
    await expect(go).toHaveAttribute("data-note", "unknown");
    await expect(go).toBeEnabled();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-unknown.png`), fullPage: true });
    await go.click();
    const facts = page.getByTestId("route-sheet-facts");
    await grantIfAsked(page, facts);
    await expect(facts).toHaveAttribute("data-state", "moving");
    // The wallet's settings would allow it, but the read failed: step 2 is not armed.
    await expect(facts).toHaveAttribute("data-auto", "off");
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a start refused for another open payment opens that payment's sheet (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "two-step-moving", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    await page.getByTestId("pay-route-go").click();
    const refused = page.getByTestId("pay-route-refused");
    await grantIfAsked(page, refused);
    await expect(refused).toHaveText("Another two-step payment is still open. Finish or cancel it first.");
    await expect(page.getByTestId("pay-route-back")).toHaveCount(0);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-refused-open.png`), fullPage: true });
    await page.getByTestId("pay-route-show-open").click();
    await expect(page.getByTestId("pay-route-sheet")).toHaveCount(0);
    await expect(page.getByTestId("route-sheet-facts")).toHaveAttribute("data-state", "moving");
    await expect(page.getByTestId("route-sheet-cancel")).toBeEnabled();
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "send_route_start").length)).toBe(1);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX Shielded to a Dash address: the warning leads, the direct send is the second choice (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-shielded").getByRole("radio").check();
    await expect(page.getByTestId("pay-route-warning")).toBeVisible();
    await expect(page.getByTestId("pay-route-direct-off")).toHaveCount(0);
    await expect(page.getByTestId("pay-continue")).toHaveText("Send directly anyway");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-warning-shielded.png`), fullPage: true });
    // Enter in a field takes the route, not the direct send.
    await page.getByTestId("pay-amount").press("Enter");
    await expect(page.getByTestId("pay-route-sheet")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Send from Shielded" })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX the two-step route pays one recipient, and says to remove the others (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-add-recipient").click();
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await expect(page.getByTestId("pay-more-2")).toBeVisible();
    await expect(page.getByTestId("pay-route-start")).toBeDisabled();
    await expect(page.getByTestId("pay-route-warning")).toContainText("Two-step sends go to one recipient. Remove the others to send from your Platform balance.");
    await page.getByTestId("pay-amount").press("Enter");
    await expect(page.getByTestId("pay-route-sheet")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  // Pay keeps no card for any route state: one line (Home's pattern) for each payment that needs the
  // user, a payment waiting on Finish as soon as it is ready; Details opens the payment's sheet.
  const LINES: [string, string | null][] = [
    ["two-step-ready", "route-waiting"],
    ["two-step-moving", null],
    ["two-step-ready-auto", null],
    ["two-step-auto-refused", "route-refused"],
    ["two-step-finish-short", "route-short"],
    ["two-step-ready-short", "route-short"],
    ["two-step-cancelled-unknown", null],
    ["two-step-not-moved-unknown", "route-notMoved"],
  ];
  for (const [scenario, line] of LINES) {
    test(`SEND-MATRIX Pay shows no two-step card, and one line only where the user is needed: ${scenario} (${theme})`, async ({ page }) => {
      const errors = trackPageErrors(page);
      await page.goto(fixtureUrl(scenario, theme));
      await page.getByTestId("hero-amount").waitFor();
      await page.getByTestId("sidebar-pay").click();
      await page.getByTestId("pay-address").waitFor();
      await expect(page.getByTestId("pay-routes")).toHaveCount(0);
      await expect(page.getByTestId("route-sheet")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText(/two-step|Finish/i);
      const lines = page.getByTestId("pay-route-lines").locator(".transfer-attention-line");
      if (line === null) {
        await expect(page.getByTestId("pay-route-lines")).toHaveCount(0);
      } else {
        await expect(lines).toHaveCount(1);
        await expect(lines.first()).toHaveAttribute("data-testid", line);
        await page.getByTestId(`${line}-action`).click();
        await expect(page.getByTestId("route-sheet-to")).toHaveText(ADDRESSES.core);
      }
      expect(errors).toEqual([]);
    });
  }

  test(`SEND-MATRIX a payment waiting on Finish asks on Pay at once, and its sheet pays it once (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-ready", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.getByTestId("sidebar-pay").click();
    const line = page.getByTestId("route-waiting");
    await expect(line).toHaveText(/^Payment of 0\.25\S* tDASH is waiting for you/);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-pay-waiting.png`), fullPage: true });
    await page.getByTestId("route-waiting-action").click();
    const sheet = page.getByTestId("route-sheet");
    await sheet.getByTestId("route-sheet-finish").click();
    await authorize(page);
    await expect(sheet.getByTestId("route-sheet-text")).toHaveText("Sent. The recipient was paid from your Dash wallet.");
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("pay-route-lines")).toHaveCount(0);
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "send_route_finish").length)).toBe(1);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a two-step payment a relaunch left ready finishes from its history row and pays once (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-ready", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.locator('[data-txid="route:route-1"]').click();
    const sheet = page.getByTestId("route-sheet");
    await expect(page.getByTestId("route-sheet-facts")).toHaveAttribute("data-state", "ready");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-resume-home.png`), fullPage: true });
    await sheet.getByTestId("route-sheet-finish").click();
    await authorize(page);
    await expect(page.getByTestId("route-sheet-facts")).toHaveAttribute("data-state", "sent");
    await expect(sheet.getByTestId("route-sheet-text")).toHaveText("Sent. The recipient was paid from your Dash wallet.");
    await expect(sheet.getByTestId("route-sheet-finish")).toHaveCount(0);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-sent.png`), fullPage: true });
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "send_route_finish").length)).toBe(1);
    expect(errors).toEqual([]);
  });

  const KNOWN: [string, string, string, string][] = [
    ["two-step-ready-short", "route-short-action", "ready", "Less arrived than this payment needs. Finish can still pay"],
    ["two-step-not-moved-unknown", "route-notMoved-action", "notMoved", "Nothing was sent to the recipient. Your Shielded balance shows no record of step 1, so nothing is known to have moved. Anything from it that does reach your Dash wallet stays there."],
  ];
  for (const [scenario, action, state, text] of KNOWN) {
    test(`SEND-MATRIX a two-step payment says only what is known: ${scenario} (${theme})`, async ({ page }, info) => {
      const errors = trackPageErrors(page);
      await page.goto(fixtureUrl(scenario, theme));
      await page.getByTestId("hero-amount").waitFor();
      await page.getByTestId(action).click();
      await expect(page.getByTestId("route-sheet-facts")).toHaveAttribute("data-state", state);
      await expect(page.getByTestId("route-sheet-text")).toContainText(text);
      await expect(page.getByTestId("route-sheet-text")).not.toContainText("The funds are in your Dash wallet");
      await fontsReady(page);
      await page.screenshot({ path: artifactPath(info, `send-route-${theme}-${scenario}.png`), fullPage: true });
      expect(errors).toEqual([]);
    });
  }

  test(`SEND-MATRIX a cancelled payment asks for nothing: no pending row and no line on Home (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-cancelled-unknown", theme));
    await page.getByTestId("hero-amount").waitFor();
    await expect(page.locator('[data-txid="route:route-1"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="route-"][data-testid$="-action"]')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

const OWN = ["core", "mixed", "shielded", "platform"] as const;
const OWN_TO = ["core", "mixing", "shielded", "platform"] as const;

for (const theme of THEMES) {
  test(`SEND-MYSELF Myself opens the move between own balances, and every pair it lists moves or says why (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("coinjoin-mixing", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.getByTestId("sidebar-pay").click();
    const myself = page.getByTestId("pay-myself");
    await expect(myself).toHaveText("Myself");
    await fontsReady(page);
    await page.locator(".pay-recipient-actions").screenshot({ path: artifactPath(info, `send-myself-${theme}-row.png`) });
    await myself.click();
    const sheet = page.getByTestId("transfer-sheet");
    await expect(sheet).toBeVisible();
    // Still on Send: no address was needed, and the form is where it was.
    await expect(page.getByTestId("pay-address")).toHaveValue("");
    await page.screenshot({ path: artifactPath(info, `send-myself-${theme}-open.png`) });
    let pairs = 0;
    for (const from of OWN) {
      await page.getByTestId("transfer-from").click();
      const fromItem = page.getByTestId(`transfer-picker-${from}`);
      // An empty balance is listed but not offered as the source.
      if ((await fromItem.count()) === 0 || (await fromItem.getAttribute("aria-disabled")) === "true") {
        await page.getByTestId("transfer-from").click();
        continue;
      }
      await fromItem.click();
      for (const to of OWN_TO) {
        if (to === from) continue;
        await page.getByTestId("transfer-to").click();
        const toItem = page.getByTestId(`transfer-picker-${to}`);
        if ((await toItem.count()) === 0) {
          await page.getByTestId("transfer-to").click();
          continue;
        }
        await toItem.click();
        pairs += 1;
        // A way to move (an enabled field or button), or the reason it can't: never a dead end.
        await expect
          .poll(async () => (await sheet.locator("input:not([disabled]), .dash-button-filledBlue:not([disabled]), [role=status], .dash-button-why, .field-hint").count()) > 0, { message: `${from} → ${to}` })
          .toBe(true);
      }
    }
    expect(pairs).toBeGreaterThanOrEqual(6);
    expect(errors).toEqual([]);
  });

  test(`SEND-MYSELF a pair that moves first opens that move on Send (${theme})`, async ({ page }) => {
    await page.goto(fixtureUrl("funded", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.getByTestId("sidebar-pay").click();
    await page.getByTestId("pay-address").fill(ADDRESSES.platform);
    await expect(page.getByText("Checking recipient…")).toHaveCount(0);
    await page.getByTestId("pay-from-core").getByRole("radio").check();
    await page.getByTestId("pay-from-core-next").click();
    await expect(page.getByTestId("transfer-sheet")).toBeVisible();
    await expect(page.getByTestId("transfer-from")).toContainText("Dash");
    await expect(page.getByTestId("transfer-to")).toContainText("Platform");
    await expect(page.getByTestId("page-pay")).toBeVisible();
  });
}
