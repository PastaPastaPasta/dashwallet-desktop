import { expect, test, type Page } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { PAYEE } from "./wallet";
import { artifactPath, authorize, fixtureUrl, fontsReady, THEMES, trackPageErrors, type Theme } from "./helpers";

// Pay ▸ To a contact ▸ From (C-funding D-C5, P13–P16) on the fixture backend
// (src/fixture/payFromBalance.test.ts): the Dash wallet each time, each source with its balance or
// its reason, a payment from the Platform or the Shielded balance through its confirm and result,
// and the locked banner an unknown one leaves.

const world = <T>(page: Page, fn: (w: NonNullable<Window["__dwFixture"]>["world"]) => T) =>
  page.evaluate(`(${fn.toString()})(window.__dwFixture.world)`) as Promise<T>;

/** The Dash wallet's one coin still confirming goes too, so the wallet is empty: with Spend
 * unconfirmed funds on (owner ruling 2026-12-12) a normal payment would spend it. */
async function emptyDashWallet(page: Page) {
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    const wallet = f.world.wallets[0];
    wallet.coins = wallet.coins.filter((c) => c.confirmations > 0 || c.instantLocked);
    const b = wallet.summary.balances!;
    wallet.summary = { ...wallet.summary, balances: { ...b, total: b.total - b.unconfirmed, unconfirmed: 0 } };
    f.emit({ kind: "balances", network: f.world.launch.network.dirName, walletId: wallet.summary.walletId, balances: wallet.summary.balances });
  });
}

async function openBob(page: Page, theme: Theme = "light", extra = "") {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl("dashpay-registered", theme, extra));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "pay" }));
  await page.getByTestId("pay-contacts").click();
  await page.getByTestId("pay-frequent-chip").first().click();
  await expect(page.getByTestId("pay-payee-name")).toHaveText("Bob Builder");
  await page.getByTestId("pay-from").waitFor();
  return errors;
}

async function reviewFromPlatform(page: Page, amount = "0.1") {
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill(amount);
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  await page.getByTestId("pay-balance-confirm").waitFor();
}

async function payFromPlatform(page: Page) {
  await reviewFromPlatform(page);
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await page.getByTestId("pay-balance-outcome-title").waitFor();
}

test("PAY-FROM the form opens on the Dash wallet, every source listed with its balance or reason", async ({ page }) => {
  const errors = await openBob(page);
  const from = page.getByTestId("pay-from");
  await expect(from.getByRole("radio", { name: /Dash wallet/ })).toBeChecked();
  // Every source can be picked; one that cannot pay says why beside it.
  await expect(from.getByRole("radio", { name: /Mixed/ })).toBeEnabled();
  await expect(page.getByTestId("pay-from-platform-balance")).toHaveText("0.40000000 tDASH");
  await expect(page.getByTestId("pay-from-shielded-balance")).toHaveText("1.25000000 tDASH");
  await expect(page.getByTestId("pay-from-shielded-reason")).toHaveCount(0);
  await expect(from.getByRole("radio", { name: /Shielded balance/ })).toBeEnabled();
  // The Dash wallet's form is the one it always was.
  await expect(page.getByTestId("pay-max")).toBeVisible();
  expect(await seriousAxeViolations(page)).toEqual([]);
  // Platform: no Max, no "subtract fee", no coin control.
  await page.getByTestId("pay-from-platform").locator("input").check();
  await expect(page.getByTestId("pay-max")).toHaveCount(0);
  await expect(page.getByTestId("pay-subtract-fee")).toHaveCount(0);
  // Never remembered: the next form opens on the Dash wallet again.
  await page.getByTestId("pay-payee-change").click();
  await page.getByTestId("pay-contacts").click();
  await page.getByTestId("pay-frequent-chip").first().click();
  await expect(page.getByTestId("pay-from").getByRole("radio", { name: /Dash wallet/ })).toBeChecked();
  expect(errors).toEqual([]);
});

test("PAY-FROM pays a contact from the Platform balance", async ({ page }) => {
  const errors = await openBob(page);
  await reviewFromPlatform(page);
  await expect(page.getByTestId("pay-balance-confirm")).toHaveText(
    "Send 0.10000000 tDASH to Bob Builder from your Platform balance. They receive about 0.09999774 tDASH. Network fee 0.00002000 tDASH.",
  );
  // What tells two contacts of one name apart, and the whole debit: the amount and the fee.
  await expect(page.getByTestId("pay-balance-payee")).toHaveText("Bob Builder@bob");
  await expect(page.getByTestId("pay-balance-total")).toHaveText("About 0.10002000 tDASH leaves your Platform balance: 0.10000000 tDASH to Bob Builder and about 0.00002000 tDASH in Platform fees.");
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment sent");
  await expect(page.getByTestId("pay-balance-outcome-text")).toHaveText("The payment is on its way to Bob Builder’s wallet.");
  await page.getByTestId("pay-balance-done").click();
  await expect(page.getByTestId("pay-amount")).toHaveValue("");
  // The next payment opens on the Dash wallet again (P16).
  await expect(page.getByTestId("pay-from").getByRole("radio", { name: /Dash wallet/ })).toBeChecked();
  // Activity names who was paid, on the row itself (P10).
  await page.getByTestId("sidebar-activity").click();
  const row = page.locator('[data-txid^="platform:contactPayment:"]').first();
  await expect(row.locator(".tx-row-title")).toHaveText("Paid from Platform");
  await expect(row.locator(".tx-row-party")).toHaveText("Bob Builder");
  await expect(row.locator(".tx-row-party")).toBeVisible();
  expect(errors).toEqual([]);
});

for (const network of ["mainnet", "testnet"]) test(`PAY-FROM pays a contact directly from Shielded on ${network}`, async ({ page }) => {
  const errors = await openBob(page, "light", `&network=${network}`);
  const unit = network === "mainnet" ? "DASH" : "tDASH";
  await page.getByTestId("pay-from-shielded").locator("input").check();
  await expect(page.getByTestId("pay-problem")).toHaveCount(0);
  await page.getByTestId("pay-amount").fill("0.1");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  await expect(page.getByTestId("pay-balance-confirm")).toContainText(`Send 0.10000000 ${unit} to Bob Builder from your Shielded balance.`);
  await expect(page.getByTestId("pay-balance-total")).toContainText(`leaves your Shielded balance: 0.10000000 ${unit} to Bob Builder`);
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment sent");
  await expect(page.getByTestId("pay-balance-outcome-text")).toHaveText("The payment is on its way to Bob Builder’s wallet.");
  await page.getByTestId("pay-balance-done").click();
  await expect(page.getByTestId("pay-amount")).toHaveValue("");
  expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("send_route_start");
  expect(await world(page, (w) => w.pending.shielded!.activity[0])).toMatchObject({ kind: "withdrawal", status: "confirmed", credits: "10000000000", contact: { username: "bob" } });
  expect(errors).toEqual([]);
});

test("PAY-FROM a Shielded payment refused for an unrecorded spend can be sent anyway", async ({ page }) => {
  const errors = await openBob(page);
  await world(page, (w) => {
    w.pending.shielded!.unrecorded = [{ activityId: "sh-9", since: 1_700_000_000 }];
  });
  await page.getByTestId("pay-from-shielded").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.1");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-refusal")).toHaveText("A shielded payment from before the restart may still go through. Confirm to send anyway.");
  await expect(page.getByTestId("pay-balance-unrecorded")).toBeVisible();
  await page.getByTestId("pay-balance-anyway").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment sent");
  expect(errors).toEqual([]);
});

test("PAY-FROM a lost Shielded reply settles from the contact's payments, never from Platform activity", async ({ page }) => {
  const errors = await openBob(page);
  await page.getByTestId("pay-from-shielded").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.1");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").click();
  // The payout is sent, but its reply is lost.
  await world(page, (w) => {
    w.pending.platform!.loseReply = true;
  });
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment status unknown");
  await page.getByTestId("pay-balance-done").click();
  await expect(page.getByTestId("pay-lock-resolve")).toHaveText("The payment was sent. You can pay this contact again.");
  expect(errors).toEqual([]);
});

test("PAY-FROM a lost reply keeps the contact held until a later read settles it", async ({ page }) => {
  const errors = await openBob(page);
  await reviewFromPlatform(page);
  // The payout is recorded and sent, but its reply is lost, and the reads that would settle it fail.
  await world(page, (w) => {
    w.pending.platform!.loseReply = true;
  });
  await page.evaluate(() => window.__dwFixture!.fail("platform_activity", "feature"));
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment status unknown");
  await page.getByTestId("pay-balance-done").click();
  // No reference and no engine lock: the form still holds the contact, and Check again with the
  // read still failing settles nothing.
  await expect(page.getByTestId("pay-banner-text")).toHaveText("A payment to this contact from your Platform balance may have been sent.");
  await expect(page.getByTestId("pay-from")).toHaveCount(0);
  await expect(page.getByTestId("pay-amount")).toHaveCount(0);
  await page.getByTestId("pay-banner-check").click();
  await expect(page.getByTestId("pay-banner-check")).toBeEnabled();
  await expect(page.getByTestId("pay-banner")).toBeVisible();
  await expect(page.getByTestId("pay-from")).toHaveCount(0);
  // Check again after the read answers: the payout was recorded sent.
  await page.evaluate(() => window.__dwFixture!.fail("platform_activity", null));
  await page.getByTestId("pay-banner-check").click();
  await expect(page.getByTestId("pay-lock-resolve")).toHaveText("The payment was sent. You can pay this contact again.");
  await expect(page.getByTestId("pay-banner")).toHaveCount(0);
  await expect(page.getByTestId("pay-from")).toBeVisible();
  expect(errors).toEqual([]);
});

test("PAY-FROM a chosen balance that empties holds Review with its reason, never pays from the Dash wallet", async ({ page }) => {
  const errors = await openBob(page);
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.1");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    f.world.pending.platform!.addresses = f.world.pending.platform!.addresses.map((a) => ({ ...a, credits: "0" }));
    f.emit({ kind: "platform", network: f.world.launch.network.dirName, walletId: f.world.wallets[0].summary.walletId, change: { domain: "startup" } });
  });
  await expect(page.getByTestId("pay-from-platform-reason")).toHaveText("No balance to send from.");
  await expect(page.getByTestId("pay-from").getByRole("radio", { name: /Platform balance/ })).toBeChecked();
  await expect(page.getByTestId("pay-problem")).toHaveText("No balance to send from.");
  await expect(page.getByTestId("pay-continue")).toBeDisabled();
  // Still the Platform form: no Max or coin control of the Dash wallet's.
  await expect(page.getByTestId("pay-max")).toHaveCount(0);
  await expect(page.getByTestId("pay-amount")).toHaveValue("0.1");
  expect(errors).toEqual([]);
});

test("PAY-FROM the form quotes again after a refused attempt and once a held transfer settles", async ({ page }) => {
  await openBob(page);
  const quotes = () => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "contact_pay_quote").length);
  // A transfer holds the balance: the quote is refused until it settles, with no edit of the amount.
  await world(page, (w) => {
    const p = w.pending.platform!;
    p.activity = [{ id: "held-1", kind: "moveToCore", state: "pending", credits: "1000000000", address: null, to: "yheld", expectedDuffs: null, feeCredits: null, at: 1, mayLand: true, estimated: false }, ...p.activity];
  });
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.1");
  await expect(page.getByTestId("pay-problem")).toHaveText("Another Platform transfer is still being confirmed. Try again when it is done.");
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    f.world.pending.platform!.activity = f.world.pending.platform!.activity.filter((a) => a.id !== "held-1");
    f.emit({ kind: "platform", network: f.world.launch.network.dirName, walletId: f.world.wallets[0].summary.walletId, change: { domain: "startup" } });
  });
  await expect(page.getByTestId("pay-continue")).toBeEnabled();
  // A refused attempt (a grant too small) closes to a new quote, not the one it was refused under.
  await page.evaluate(() => window.__dwFixture!.fail("contact_pay", "budget"));
  await page.getByTestId("pay-continue").click();
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-refusal")).toBeVisible();
  const before = await quotes();
  await page.getByTestId("pay-balance-close").click();
  await expect.poll(quotes).toBeGreaterThan(before);
  await expect(page.getByTestId("pay-continue")).toBeEnabled();
});

test("PAY-FROM retries the contact check before returning to review", async ({ page }) => {
  await openBob(page);
  await reviewFromPlatform(page);
  const pays = () => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "contact_pay").length);
  await world(page, (w) => {
    const dashpay = w.dashpay!;
    dashpay.contacts.find((c) => c.summary.displayName === "Bob Builder")!.summary.unverified = true;
    dashpay.unverifiedPrepare = "contextUnavailable";
  });
  // Pay checks the unverified contact against Platform, which cannot answer: nothing is paid, and the
  // sheet waits with Try again, not a refusal.
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-updating")).toHaveAttribute("role", "status");
  await expect(page.getByTestId("pay-balance-refusal")).toHaveCount(0);
  expect(await pays()).toBe(1);
  // The quote checks the payee as a draft does, without Pay's check: Try again returns to review.
  await page.getByTestId("pay-balance-retry").click();
  await expect(page.getByTestId("pay-balance-confirm")).toBeVisible();
  await expect(page.getByTestId("pay-balance-updating")).toHaveCount(0);
  // Pay again while Platform still cannot answer: the same wait, still no dead end.
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-updating")).toHaveAttribute("role", "status");
  await expect(page.getByTestId("pay-balance-refusal")).toHaveCount(0);
  expect(await pays()).toBe(2);
  // Once Platform answers, Try again returns to review and Pay goes through.
  await world(page, (w) => {
    w.dashpay!.unverifiedPrepare = undefined;
  });
  await page.getByTestId("pay-balance-retry").click();
  await expect(page.getByTestId("pay-balance-confirm")).toBeVisible();
  await page.getByTestId("pay-balance-go").click();
  await authorize(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment sent");
  expect(await pays()).toBe(3);
});

test("PAY-FROM discreet mode masks the amounts a refusal names", async ({ page }) => {
  await openBob(page);
  await page.getByTestId("toolbar-discreet").click();
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.5");
  await expect(page.getByTestId("pay-problem")).toBeVisible();
  await expect(page.getByTestId("pay-problem")).not.toContainText("0.4");
  await expect(page.getByTestId("pay-problem")).not.toContainText("0.5");
});

test("PAY-FROM below the minimum names it and points to the Dash wallet", async ({ page }) => {
  await openBob(page);
  await page.getByTestId("pay-from-platform").locator("input").check();
  await page.getByTestId("pay-amount").fill("0.000001");
  await expect(page.getByTestId("pay-problem")).toHaveText("The smallest payment from here is 0.00001190 tDASH. Send a smaller amount from your Dash wallet.");
  await expect(page.getByTestId("pay-continue")).toBeDisabled();
});

test("PAY-FROM an unknown payment locks the contact with the Platform banner", async ({ page }) => {
  const errors = await openBob(page);
  await world(page, (w) => {
    w.pending.platform!.nextPayout = "pending";
  });
  await payFromPlatform(page);
  await expect(page.getByTestId("pay-balance-outcome-title")).toHaveText("Payment status unknown");
  await expect(page.getByTestId("pay-balance-outcome-text")).toHaveText("We couldn't confirm this payment. It may still go through. Don't pay again until it's settled.");
  await page.getByTestId("pay-balance-done").click();
  await expect(page.getByTestId("pay-banner-text")).toHaveText("A payment to this contact from your Platform balance may have been sent.");
  await expect(page.getByTestId("pay-banner-check")).toBeVisible();
  // A payout's reference is no Core transaction.
  await expect(page.getByTestId("pay-banner-show")).toHaveCount(0);
  await expect(page.getByTestId("pay-from")).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const theme of THEMES) {
  test(`PAY-FROM screenshots ${theme}`, async ({ page }, info) => {
    await openBob(page, theme);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-form.png`), fullPage: true });
    await page.getByTestId("pay-from-platform").locator("input").check();
    await page.getByTestId("pay-amount").fill("0.1");
    await page.getByTestId("pay-fee-line").waitFor();
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-platform.png`), fullPage: true });
    await page.getByTestId("pay-continue").click();
    await page.getByTestId("pay-balance-confirm").waitFor();
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-confirm.png`), fullPage: true });
    await page.getByTestId("pay-balance-go").click();
    await authorize(page);
    await page.getByTestId("pay-balance-outcome-title").waitFor();
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-sent.png`), fullPage: true });
    await page.getByTestId("pay-balance-done").click();
    await page.getByTestId("pay-from-platform").locator("input").check();
    await world(page, (w) => {
      w.pending.platform!.nextPayout = "pending";
    });
    await page.getByTestId("pay-amount").fill("0.1");
    await page.getByTestId("pay-fee-line").waitFor();
    await page.getByTestId("pay-continue").click();
    await page.getByTestId("pay-balance-go").click();
    await authorize(page);
    await page.getByTestId("pay-balance-outcome-title").waitFor();
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-unknown.png`), fullPage: true });
    await page.getByTestId("pay-balance-done").click();
    await page.getByTestId("pay-banner").waitFor();
    await page.screenshot({ path: artifactPath(info, `pay-from-${theme}-locked.png`), fullPage: true });
  });
}


test("PAY-FROM mixed coins held after a mixing session: the Mixed row shows them and says they are held, not that there are none", async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl("coinjoin-held", "light"));
  await page.getByTestId("shortcut-send").click();
  await expect(page.getByTestId("pay-from-mixed-balance")).toHaveText("0.10000100 tDASH");
  await expect(page.getByTestId("pay-from-mixed-reason")).toHaveText("None of your mixed coins can be sent right now. Some are held after mixing: Return to wallet in Settings ▸ CoinJoin frees them.");
  await expect(page.getByTestId("pay-from-mixed").getByRole("radio")).toBeEnabled();
  await expect(page.getByTestId("pay-from-core").getByRole("radio")).toBeChecked();
  expect(errors).toEqual([]);
});

test("PAY-FROM an address payment uses the Mixed source", async ({ page }) => {
  await page.goto(fixtureUrl("coinjoin-mixing", "light"));
  await page.getByTestId("shortcut-send").waitFor();
  await emptyDashWallet(page);
  await page.getByTestId("shortcut-send").click();
  await expect(page.getByTestId("pay-from-core-balance")).toHaveText("0.00000000 tDASH");
  await expect(page.getByTestId("pay-from-mixed-balance")).toHaveText("0.20000200 tDASH");
  await page.getByTestId("pay-from-mixed").getByRole("radio").check();
  await expect(page.getByTestId("pay-address-form")).toContainText("Available (fully mixed): 0.200002");
  await page.getByTestId("pay-address").fill(PAYEE);
  await page.getByTestId("pay-max").click();
  await expect(page.getByTestId("pay-amount")).toHaveValue("0.20000200");
  await expect(page.getByTestId("pay-continue")).toBeEnabled();
  await page.getByTestId("pay-from-core").getByRole("radio").check();
  await expect(page.getByTestId("pay-address-form")).toContainText("Available: 0.00000000");
});
