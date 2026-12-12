import { expect, test, type Locator, type Page } from "@playwright/test";
import { artifactPath, authorize, fixtureUrl, fontsReady, THEMES, trackPageErrors, type Theme } from "./helpers";

// Pay ▸ every source to every kind of address: each of the twelve pairs is selectable and says how
// it pays. Shielded or Platform to a Dash address, or the Dash wallet to a Shielded one, is one payment
// under one authorization, routed by destination; a source that pays an address through that address's
// own balance offers the move first. A started route opens its own sheet; after that it lives in history
// and Home (route-pending.spec.ts), never as a card on Pay.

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
  "core→core": "direct", "core→shielded": "direct", "core→platform": "moveFirst",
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
        await expect(page.getByTestId("pay-route-warning")).toHaveCount(0);
        await expect(page.getByTestId(`pay-from-${source}-next`)).toHaveCount(how === "moveFirst" ? 1 : 0);
        if (how === "moveFirst") await expect(page.getByTestId(`pay-from-${source}-reason`)).toContainText("directly");
        await fontsReady(page);
        await page.screenshot({ path: artifactPath(info, `send-matrix-${theme}-${source}-to-${dest}.png`), fullPage: true });
      }
      expect(errors).toEqual([]);
    });
  }

  for (const source of ["shielded", "platform"] as const) {
    test(`SEND-MATRIX ${source} to a Dash address takes one authorization, and its sheet follows it (${theme})`, async ({ page }, info) => {
      const errors = trackPageErrors(page);
      await payTo(page, "funded", theme, ADDRESSES.core, "0.1");
      await page.getByTestId(`pay-from-${source}`).getByRole("radio").check();
      await expect(page.getByTestId("pay-continue")).toBeEnabled();
      await expect(page.getByTestId("pay-address-form")).not.toContainText(/directly|step [12]|merchant/i);
      if (source === "shielded") await page.getByTestId("pay-amount").press("Enter");
      else await page.getByTestId("pay-continue").click();
      const sheet = page.getByTestId("pay-route-sheet");
      await expect(sheet.getByRole("heading", { name: "Confirm payment" })).toBeVisible();
      await expect(page.getByTestId("pay-route-confirm-to").locator(`[title="${ADDRESSES.core}"]`)).toHaveCount(1);
      await expect(page.getByTestId("pay-route-confirm-amount")).toContainText("0.1");
      await expect(page.getByTestId("pay-route-fee")).toContainText("tDASH");
      await expect(page.getByTestId("pay-route-total")).toContainText("0.1");
      // What is paid, to whom, the fee and the total: nothing about steps.
      await expect(sheet).not.toContainText(/credit|step [12]|two-step|finish|automatic/i);
      await expect(page.getByTestId("pay-route-go")).toHaveText("Send");
      await fontsReady(page);
      await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-${source}.png`), fullPage: true });
      await page.getByTestId("pay-route-go").click();
      await authorize(page);
      await expect(sheet).toHaveCount(0);
      // The started payment opens its own sheet, the same one its history row opens; one
      // authorization covered both steps, so the second runs on its own.
      const facts = page.getByTestId("route-sheet-facts");
      await expect(facts).toHaveAttribute("data-state", "moving");
      await expect(facts).toHaveAttribute("data-auto", "armed");
      await expect(page.getByTestId("route-sheet-pending")).toHaveText("Pending");
      await expect(page.getByTestId("route-sheet-finish")).toHaveCount(0);
      await expect(page.getByTestId("pay-routes")).toHaveCount(0);
      const calls = await page.evaluate(() => window.__dwFixture!.calls);
      expect(calls.filter((call) => call === "authorize_set")).toHaveLength(1);
      expect(calls.filter((call) => call === "send_route_start")).toHaveLength(1);
      await page.getByTestId("route-sheet").getByRole("button", { name: "Close" }).click();
      await expect(page.getByTestId("route-sheet")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText(/two-step/i);
      expect(errors).toEqual([]);
    });
  }

  test(`SEND-MATRIX Dash wallet pays a Shielded address with no Shielded balance (${theme})`, async ({ page }) => {
    await payTo(page, "shielded-empty", theme, ADDRESSES.shielded, "0.1");
    await expect(page.getByTestId("pay-from-core").getByRole("radio")).toBeChecked();
    await expect(page.getByTestId("pay-from-core-next")).toHaveCount(0);
    await page.getByTestId("pay-continue").click();
    await expect(page.getByTestId("pay-route-confirm-to").locator(`[title="${ADDRESSES.shielded}"]`)).toHaveCount(1);
    await expect(page.getByTestId("pay-route-confirm-from")).toHaveText("Dash wallet");
    await page.getByTestId("pay-route-go").click();
    await authorize(page);
    await expect(page.getByTestId("pay-route-sheet")).toContainText("Payment sent");
    const pool = await page.evaluate(() => window.__dwFixture!.world.pending.shielded!);
    expect(pool.balance).toBe("0");
    expect(pool.activity[0]).toMatchObject({ counterparty: ADDRESSES.shielded, credits: "10000000000", direction: "out" });
  });

  for (const outcome of ["pending", "unknown"]) test(`SEND-MATRIX a Shielded payment with ${outcome} status cannot be submitted twice (${theme})`, async ({ page }) => {
    await payTo(page, "shielded-empty", theme, ADDRESSES.shielded, "0.1", outcome === "unknown" ? "&fail=shield_payment:none" : "");
    if (outcome === "pending") await page.evaluate(() => { window.__dwFixture!.world.pending.shielded!.shield = "proofWaiting"; });
    await page.getByTestId("pay-continue").click();
    await page.getByTestId("pay-route-go").click();
    await authorize(page);
    await expect(page.getByTestId("pay-route-sheet")).toContainText(outcome === "pending" ? "Payment pending" : "Payment status unknown");
    await expect(page.getByTestId("pay-route-back")).toHaveCount(0);
    await page.getByTestId("pay-route-go").click();
    await expect(page.getByTestId("pay-route-sheet")).toHaveCount(0);
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((call) => call === "shield_payment"))).toHaveLength(1);
    if (outcome === "pending") {
      // Home's Shielded row holds the payment, to its recipient, with the Finish that pays it under its plan.
      await page.getByTestId("sidebar-home").click();
      await page.getByTestId("breakdown-shielded").click();
      const row = page.getByTestId("pending-shielded").getByTestId("pending-row");
      await expect(row.locator(`[title="${ADDRESSES.shielded}"]`)).toHaveCount(1);
      await row.getByTestId("pending-finish").click();
      await authorize(page);
      await expect(page.getByTestId("shielded-outcome-title")).toHaveText("Payment sent");
      const pool = await page.evaluate(() => window.__dwFixture!.world.pending.shielded!);
      expect(pool.balance).toBe("0");
      expect(pool.activity[0]).toMatchObject({ kind: "sent", counterparty: ADDRESSES.shielded, direction: "out" });
    }
  });

  test(`SEND-MATRIX a refused automatic payment says why and can be resumed (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-auto-refused", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.getByTestId("route-refused-action").click();
    const refused = page.getByTestId("route-sheet-refused");
    await expect(refused).toHaveText("Couldn't send automatically. The network rejected the transaction. The payment was not sent.");
    await expect(refused).not.toContainText("send.");
    await expect(page.getByTestId("route-sheet-cancel")).toBeEnabled();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-auto-refused.png`), fullPage: true });
    await page.getByTestId("route-sheet-finish").click();
    const facts = page.getByTestId("route-sheet-facts");
    await grantIfAsked(page, page.locator('[data-testid="route-sheet-facts"][data-state="sent"]'));
    await expect(facts).toHaveAttribute("data-state", "sent");
    await expect(refused).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a start refused for another open payment opens that payment's sheet (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "two-step-moving", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-continue").click();
    await page.getByTestId("pay-route-go").click();
    const refused = page.getByTestId("pay-route-refused");
    await grantIfAsked(page, refused);
    await expect(refused).toHaveText("Another payment is pending. Wait for it to finish or cancel it first.");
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

  test(`SEND-MATRIX the two-step route pays one recipient, and says to remove the others (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-add-recipient").click();
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await expect(page.getByTestId("pay-more-2")).toBeVisible();
    await expect(page.getByTestId("pay-continue")).toBeDisabled();
    await expect(page.getByTestId("pay-address-form")).toContainText("Remove the other recipients to send from your Platform balance.");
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
    ["two-step-ready-short", "route-short-action", "ready", "There are fewer funds available than expected."],
    ["two-step-not-moved-unknown", "route-notMoved-action", "notMoved", "Nothing was sent to the recipient. Check your Shielded balance before trying again."],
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
