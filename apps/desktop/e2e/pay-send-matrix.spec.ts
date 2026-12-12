import { expect, test, type Locator, type Page } from "@playwright/test";
import { artifactPath, authorize, fixtureUrl, fontsReady, THEMES, trackPageErrors, type Theme } from "./helpers";

// Pay ▸ every source to every kind of address: each of the twelve pairs is selectable and says how
// it pays. Shielded or Platform to a Dash address warns and offers the two-step route; a source that
// pays an address through that address's own balance offers the move first. A two-step payment that
// a relaunch interrupted is offered to finish or cancel on Home and on Pay.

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
    await expect(page.getByTestId("pay-route-confirm-to")).toHaveText(ADDRESSES.core);
    await expect(page.getByTestId("pay-route-confirm-amount")).toContainText("0.1");
    await expect(sheet).not.toContainText(/credit/i);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm.png`), fullPage: true });
    await page.getByTestId("pay-route-go").click();
    await authorize(page);
    await expect(sheet).toHaveCount(0);
    const row = page.getByTestId("pay-route-row");
    await expect(row).toHaveAttribute("data-state", "moving");
    await expect(page.getByTestId("pay-route-row-to")).toHaveText(ADDRESSES.core);
    // This wallet asks for the passphrase every payment: nothing runs on its own, Finish sends step 2.
    await expect(row).toHaveAttribute("data-auto", "off");
    await expect(page.getByTestId("pay-route-row-text")).toHaveText("Step 1: moving the funds to your Dash wallet. This can take a few minutes.");
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-moving.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX with the signing window, step 2 is set to send on its own when the funds arrive (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const note = page.getByTestId("pay-route-finish-note");
    await expect(note).toHaveAttribute("data-auto", "true");
    await expect(note).toContainText("When the funds arrive, they're sent automatically");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-auto.png`), fullPage: true });
    await page.getByTestId("pay-route-go").click();
    const row = page.getByTestId("pay-route-row");
    await grantIfAsked(page, row);
    await expect(row).toHaveAttribute("data-state", "moving");
    await expect(row).toHaveAttribute("data-auto", "armed");
    await expect(page.getByTestId("pay-route-row-text")).toHaveText("Moving the funds to your Dash wallet. They're sent when they arrive.");
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-moving-auto.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX the step 2 note waits for its reads without moving Start, then says step 2 runs on its own (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1", "&hold=quick_unlock_policy");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const note = page.getByTestId("pay-route-finish-note");
    const go = page.getByTestId("pay-route-go");
    await expect(note).toHaveAttribute("data-note", "checking");
    await expect(note).toHaveText("Checking whether step 2 can run on its own…");
    await expect(note).toHaveAttribute("data-auto", "false");
    await expect(go).toBeDisabled();
    await fontsReady(page);
    const before = await go.boundingBox();
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-checking.png`), fullPage: true });
    await page.evaluate(() => window.__dwFixture!.release("quick_unlock_policy"));
    await expect(note).toHaveAttribute("data-note", "auto");
    await expect(note).toContainText("When the funds arrive, they're sent automatically");
    await expect(go).toBeEnabled();
    expect(await go.boundingBox()).toEqual(before);
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a failed read of the step 2 note leaves step 2 to Finish, and Start records that (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await payTo(page, "funded-signing-window", theme, ADDRESSES.core, "0.1", "&fail=quick_unlock_policy:none");
    await page.getByTestId("pay-from-platform").getByRole("radio").check();
    await page.getByTestId("pay-route-start").click();
    const note = page.getByTestId("pay-route-finish-note");
    await expect(note).toHaveAttribute("data-note", "unknown");
    await expect(note).toHaveText(
      "When the funds arrive, Finish sends them. You can cancel before then and keep the funds in your Dash wallet.",
    );
    await expect(note).toHaveAttribute("data-auto", "false");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-confirm-unknown.png`), fullPage: true });
    await page.getByTestId("pay-route-go").click();
    const row = page.getByTestId("pay-route-row");
    await grantIfAsked(page, row);
    await expect(row).toHaveAttribute("data-state", "moving");
    // The wallet's settings would allow it, but the note said Finish: step 2 is not armed.
    await expect(row).toHaveAttribute("data-auto", "off");
    await expect(page.getByTestId("pay-route-row-text")).toHaveText("Step 1: moving the funds to your Dash wallet. This can take a few minutes.");
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a refused automatic step 2 says why in plain words, and Finish still pays (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-auto-refused", theme));
    await page.getByTestId("hero-amount").waitFor();
    // Home shows it as one pending payment; Pay keeps its route card.
    await page.getByTestId("sidebar-pay").click();
    const refused = page.getByTestId("pay-route-row-auto-refused");
    await expect(refused).toHaveText(
      "Couldn't send automatically. The network rejected the transaction. The payment was not sent.",
    );
    await expect(refused).not.toContainText("send.");
    await expect(page.getByTestId("pay-route-cancel")).toBeEnabled();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-auto-refused.png`), fullPage: true });
    await page.getByTestId("pay-route-finish").click();
    await grantIfAsked(page, page.locator('[data-testid="pay-route-row"][data-state="sent"]'));
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "sent");
    await expect(refused).toHaveCount(0);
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

  test(`SEND-MATRIX a two-step payment a relaunch left ready is offered to finish on Pay and pays once (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-ready", theme));
    await page.getByTestId("hero-amount").waitFor();
    // Home shows it as one pending payment; Pay keeps its route card.
    await page.getByTestId("sidebar-pay").click();
    await expect(page.getByTestId("pay-routes")).toBeVisible();
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "ready");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-resume-home.png`), fullPage: true });
    await page.getByTestId("pay-route-finish").click();
    await authorize(page);
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "sent");
    await expect(page.getByTestId("pay-route-finish")).toHaveCount(0);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-sent.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a moving two-step payment can be cancelled, and says moved funds go to the Dash wallet (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-moving", theme));
    await page.getByTestId("hero-amount").waitFor();
    await page.getByTestId("sidebar-pay").click();
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "moving");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-resume-pay.png`), fullPage: true });
    await page.getByTestId("pay-route-cancel").click();
    await expect(page.getByTestId("pay-route-cancel-ask")).toBeVisible();
    await page.getByTestId("pay-route-cancel-yes").click();
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "cancelled");
    await expect(page.getByTestId("pay-route-row-text")).toHaveText("Cancelled. Nothing was sent to the recipient. Moved funds go to your Dash wallet.");
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-cancelled.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  test(`SEND-MATRIX a Finish refused for want of funds says why in plain words, and Finish and Cancel stay (${theme})`, async ({ page }, info) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("two-step-finish-short", theme));
    await page.getByTestId("hero-amount").waitFor();
    // Home shows it as one pending payment; Pay keeps its route card.
    await page.getByTestId("sidebar-pay").click();
    await page.getByTestId("pay-route-finish").click();
    await authorize(page);
    const refused = page.getByTestId("pay-route-row-refused");
    await expect(refused).toHaveText("Your Dash wallet doesn't have enough to pay the recipient. Add funds and Finish again, or Cancel.");
    await expect(refused).not.toContainText("send.");
    await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", "ready");
    await expect(page.getByTestId("pay-route-finish")).toBeEnabled();
    await expect(page.getByTestId("pay-route-cancel")).toBeEnabled();
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `send-route-${theme}-finish-short.png`), fullPage: true });
    expect(errors).toEqual([]);
  });

  const KNOWN: [string, string, string][] = [
    ["two-step-ready-short", "ready", "Less arrived than this payment needs. Finish can still pay"],
    ["two-step-cancelled-unknown", "cancelled", "Cancelled. Nothing was sent to the recipient. Any funds that moved go to your Dash wallet."],
    ["two-step-not-moved-unknown", "notMoved", "Nothing was sent to the recipient. Your Shielded balance shows no record of step 1, so nothing is known to have moved. Anything from it that does reach your Dash wallet stays there."],
  ];
  for (const [scenario, state, text] of KNOWN) {
    test(`SEND-MATRIX a two-step payment says only what is known: ${scenario} (${theme})`, async ({ page }, info) => {
      const errors = trackPageErrors(page);
      await page.goto(fixtureUrl(scenario, theme));
      await page.getByTestId("hero-amount").waitFor();
      await page.getByTestId("sidebar-pay").click();
      await expect(page.getByTestId("pay-route-row")).toHaveAttribute("data-state", state);
      await expect(page.getByTestId("pay-route-row-text")).toContainText(text);
      await expect(page.getByTestId("pay-route-row-text")).not.toContainText("The funds are in your Dash wallet");
      await fontsReady(page);
      await page.screenshot({ path: artifactPath(info, `send-route-${theme}-${scenario}.png`), fullPage: true });
      expect(errors).toEqual([]);
    });
  }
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
