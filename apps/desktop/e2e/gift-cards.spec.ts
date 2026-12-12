import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";
import { fixtureUrl, selectWallet, THEMES, type Theme } from "./helpers";

const piggyToggle = (page: Page) => page.getByRole("checkbox", { name: "PiggyCards", exact: true });
const ctxToggle = (page: Page) => page.getByRole("checkbox", { name: "CTX", exact: true });
const bitrefillToggle = (page: Page) => page.getByRole("checkbox", { name: "Bitrefill", exact: true });


/** Spend & buy ▸ Stores, every scope: the one list gift card merchants are in. */
async function toStores(page: Page) {
  await page.getByTestId("sidebar-explore").click();
  const all = page.getByTestId("explore-scope-all");
  if (await page.getByTestId("explore-my-cards-back").isVisible()) await page.getByTestId("explore-my-cards-back").click();
  await all.click();
}

/** A merchant's row in Stores, by its gift card key. */
const giftRow = (page: Page, key: string) => page.locator(`[data-testid="explore-merchant-row"][data-gift-key="${key}"]`);

/** Starts buying a merchant's gift card: its row, then (for a directory merchant) its card's Buy. */
async function openGift(page: Page, key: string) {
  await giftRow(page, key).click();
  const buy = page.getByTestId("explore-detail-pane").getByTestId("explore-buy-gift-card");
  const pane = page.getByTestId("gift-purchase-pane");
  await expect(pane.or(buy)).toBeVisible();
  if (!(await pane.isVisible())) {
    await expect(buy).toBeEnabled();
    await buy.click();
  }
  await expect(pane).toBeVisible();
}

/** My gift cards, from Stores. */
async function openMyCards(page: Page) {
  if (!(await page.getByTestId("explore-my-cards-back").isVisible())) await page.getByTestId("explore-my-cards").click();
  await expect(page.getByTestId("gift-cards")).toBeVisible();
}

/** The providers' accounts, behind My gift cards. */
async function openAccounts(page: Page) {
  await openMyCards(page);
  await page.getByTestId("gift-accounts-toggle").click();
}

/** Bitrefill's country, in the Stores filters. */
async function pickCountry(page: Page, code: string) {
  await page.getByTestId("explore-filters").click();
  await page.getByTestId("gift-country-select").click();
  await page.getByTestId(`gift-country-select-${code}`).click();
  await page.getByTestId("explore-filter-apply").click();
}

/** PiggyCards' sign-up in its account panel. */
async function piggySignUp(page: Page, email = "fixture@example.invalid", checkDisabled = false) {
  await page.getByLabel("First name").fill("Fixture");
  await page.getByLabel("Last name").fill("Buyer");
  await page.getByLabel("US state").click();
  await page.getByTestId("gift-state-CA").click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  if (checkDisabled) await expect(page.getByRole("button", { name: "Send email code" })).toBeDisabled();
  await page.getByLabel("I accept the PiggyCards terms and conditions").check();
  await page.getByRole("button", { name: "Send email code" }).click();
  await page.getByLabel("Email code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify email" }).click();
}

/** Signed in to PiggyCards, back on Stores. */
async function piggySignedIn(page: Page) {
  await toStores(page);
  await openAccounts(page);
  await piggySignUp(page, "fixture@example.invalid", true);
  await expect(page.getByTestId("piggy-account-panel").getByRole("button", { name: "Sign out" })).toBeVisible();
  await page.getByTestId("gift-accounts-drawer").getByRole("button", { name: "Close", exact: true }).click();
  await toStores(page);
}

async function signIn(page: Page, theme: Theme) {
  await page.goto(fixtureUrl("funded", theme, "&network=mainnet"));
  await expect(page.getByTestId("sidebar-home")).toBeVisible();
  await expect(page.getByTestId("sidebar-explore")).toBeVisible();
  await page.getByTestId("sidebar-settings").click();
  await page.getByTestId("settings-subtract-fee").check();
  await piggyToggle(page).check({ timeout: 3000 });
  await piggySignedIn(page);
}

async function quote(page: Page, theme: Theme, cents = 2500) {
  await signIn(page, theme);
  await page.getByLabel("Search merchants").fill("Market");
  await expect(giftRow(page, "pagebound books")).toHaveCount(0);
  await expect(page.getByText("1 merchant", { exact: true })).toBeVisible();
  await openGift(page, "hudson market");
  await page.getByTestId(`gift-amount-${cents}`).click();
  await page.getByTestId("gift-quote-submit").click();
}

for (const theme of THEMES) {
  test(`catalog distinguishes an empty merchant from stock (${theme})`, async ({ page }) => {
    await signIn(page, theme);
    const groceries = giftRow(page, "hudson market");
    const books = giftRow(page, "pagebound books");
    await page.getByLabel("Search merchants").fill("HUDSON-market");
    await expect(groceries).toBeVisible();
    await expect(books).toHaveCount(0);
    await page.getByLabel("Search merchants").fill("");
    const logo = groceries.locator("img:not(.gift-provider-logo)");
    await expect(logo).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    await expect(books.locator("img:not(.gift-provider-logo)")).toHaveCount(0);
    const noStock = page.getByText("This merchant has no gift cards in stock right now.");
    await openGift(page, "hudson market");
    await expect(page.getByTestId("gift-fixed-chips").locator("button")).toHaveText(["$25", "$50", "$100"]);
    await expect(noStock).toHaveCount(0);
    await openGift(page, "pagebound books");
    await expect(noStock).toBeVisible();
    await expect(page.getByTestId("gift-fixed-chips")).toHaveCount(0);
  });
}

for (const theme of THEMES) {
  test(`unified CTX and PiggyCards catalog picks the better discount automatically (${theme})`, async ({ page }) => {
    await signIn(page, theme);
    await page.getByTestId("sidebar-settings").click();
    await ctxToggle(page).check({ timeout: 3000 });
    await toStores(page);

    // Both providers appear in one unified merchant grid without duplicate Hudson Market.
    await expect(giftRow(page, "hudson market")).toHaveCount(1);
    await expect(giftRow(page, "corner roast coffee")).toBeVisible();
    await expect(giftRow(page, "hudson market")).toContainText("Save 5%");

    // Selecting merged merchant shows both Fixed and Custom amount modes.
    await openGift(page, "hudson market");
    await expect(page.getByTestId("gift-mode-fixed")).toBeVisible();
    await expect(page.getByTestId("gift-mode-custom")).toBeVisible();

    // Selecting $25 in Fixed mode automatically chooses CTX (5% discount > PiggyCards 3.5%).
    await page.getByTestId("gift-mode-fixed").click();
    await page.getByTestId("gift-amount-2500").click();
    await expect(page.getByTestId("gift-summary")).toContainText("5%");
    await expect(page.getByTestId("gift-summary")).toContainText("-$1.25");
    await expect(page.getByTestId("gift-summary")).toContainText("$23.75 USD");
    await expect(page.getByTestId("gift-provider-note")).toHaveAttribute("data-provider", "ctx");

    // Clicking Continue to payment prompts inline CTX sign-in when not yet signed in.
    await page.getByTestId("gift-quote-submit").click();
    await expect(page.getByTestId("ctx-account-panel")).toBeVisible();
    await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
    await page.getByRole("button", { name: "Send login code" }).click();
    await expect(page.getByLabel("Verification code", { exact: true })).toHaveValue("");
    await page.getByLabel("Verification code", { exact: true }).fill("123456");
    await page.getByRole("button", { name: "Start over" }).click();
    await expect(page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true })).toHaveValue("");
    await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
    await page.getByRole("button", { name: "Send login code" }).click();
    await page.getByLabel("Verification code", { exact: true }).fill("123456");
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByTestId("ctx-account-panel")).toHaveCount(0);

    // Custom amount mode also works cleanly and transitions straight into fulfillment without a blocking ResultSheet.
    await page.getByTestId("gift-mode-custom").click();
    await expect(page.locator(".field-hint", { hasText: /^From \$5\.00 to \$250\.00$/ })).toBeVisible();
    await page.getByTestId("gift-custom-input").fill("3");
    await expect(page.getByText("The smallest amount is $5.00.", { exact: true })).toBeVisible();
    await page.getByTestId("gift-custom-input").fill("12.345");
    await expect(page.getByText("Use at most two decimal places.", { exact: true })).toBeVisible();
    await page.getByTestId("gift-custom-input").fill("37.50");
    await expect(page.getByTestId("gift-summary")).toContainText("$37.50");
    await page.getByTestId("gift-quote-submit").click();
    await page.getByRole("button", { name: "Continue to Pay" }).click();
    await expect(page.getByTestId("pay-confirm")).toBeVisible();
    await send(page);
    await expect(page.getByTestId("pay-result-sent")).toHaveCount(0);
    await expect(page.getByTestId("gift-fulfilling")).toBeVisible();

    // Unified My gift cards tab shows the CTX order cleanly.
    await openMyCards(page);
    await expect(page.getByTestId("gift-order-ctx-order-1")).toBeVisible();
    await page.getByTestId("gift-tab-shop").click();
    const pinned = page.getByTestId("gift-pinned-grid");
    await expect(pinned.getByTestId("gift-merchant-fixture groceries")).toBeVisible();
    const coffee = page.getByRole("button", { name: "Favorite Fixture Coffee" });
    await coffee.click();
    await expect(page.getByTestId("gift-purchase-pane")).toHaveCount(0);
    await expect(pinned.locator("li")).toHaveCount(1);
    await expect(pinned.getByTestId("gift-merchant-fixture coffee")).toBeVisible();
    await expect(page.getByTestId("gift-merchant-fixture coffee")).toHaveCount(1);
    await page.getByTestId("sidebar-home").click();
    await page.getByTestId("sidebar-explore").click();
    await expect(coffee).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("gift-search").fill("groceries");
    await expect(pinned).toHaveCount(0);
    await expect(coffee).toHaveCount(0);
    await page.getByTestId("gift-search").clear();
    await coffee.press("Space");
    await expect(coffee).toBeFocused();
    await expect(coffee).toHaveAttribute("aria-pressed", "false");
    await expect(pinned.getByTestId("gift-merchant-fixture groceries")).toBeVisible();
  });
}

for (const theme of THEMES) {
  test(`both providers' offers sit side by side, and the quote, order and confirmation name the provider paid (${theme})`, async ({ page }) => {
    await signIn(page, theme);
    await page.getByTestId("sidebar-settings").click();
    await ctxToggle(page).check({ timeout: 3000 });
    await toStores(page);

    await openGift(page, "hudson market");
    await expect(page.getByTestId("gift-purchase-pane").getByTestId("gift-merchant-providers")).toContainText("Sold by CTX");

    const offers = page.getByTestId("gift-provider-offers");
    await expect(offers.getByTestId("gift-offer-ctx")).toContainText("Save 5%");
    await expect(offers.getByTestId("gift-offer-ctx")).toContainText("From $5.00 to $250.00");
    await expect(offers.getByTestId("gift-offer-piggy")).toContainText("Save 3.5%");
    await expect(offers.getByTestId("gift-offer-piggy")).toContainText("$25.00, $50.00, $100.00");
    await expect(offers.getByRole("radio", { name: /CTX/ })).toBeChecked();

    await page.getByTestId("gift-mode-fixed").click();
    await page.getByTestId("gift-amount-2500").click();
    await expect(page.getByTestId("gift-summary-provider")).toHaveAttribute("data-provider", "ctx");
    await expect(page.getByTestId("gift-summary")).toContainText("$23.75 USD");

    await offers.getByRole("radio", { name: /PiggyCards/ }).check();
    await expect(page.getByTestId("gift-summary-provider")).toHaveAttribute("data-provider", "piggy");
    await expect(page.getByTestId("gift-summary")).toContainText("Pay to");
    await expect(page.getByTestId("gift-summary")).toContainText("$24.13 USD");

    await page.getByTestId("gift-quote-submit").click();
    const order = page.getByTestId("gift-order-pane");
    await expect(order).toContainText("Sold by PiggyCards");
    await expect(order).toContainText("Payment goes to PiggyCards");
    await page.getByRole("button", { name: "Continue to Pay" }).click();
    await expect(page.getByTestId("pay-confirm-address")).toContainText("PiggyCards");
    const calls = await page.evaluate(() => window.__dwFixture!.calls);
    expect(calls).toContain("gift_card_create_order");
    expect(calls).not.toContain("ctx_gift_card_purchase");
  });
}

async function openConfirmation(page: Page) {
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-amount")).toContainText("0.12345678");
  await expect(page.getByTestId("pay-confirm-unsigned")).toHaveCount(0);
  const calls = await page.evaluate(() => window.__dwFixture!.calls);
  expect(calls).not.toContain("draft_prepare");
  expect(calls).not.toContain("gift_card_broadcast");
}

async function send(page: Page) {
  const passphrase = page.getByTestId("pay-confirm-passphrase");
  if (await passphrase.isVisible()) await passphrase.fill("demo");
  await page.getByTestId("pay-confirm-send").click();
}

for (const theme of THEMES) {
  test(`gift cards are opt-in and use the normal Pay confirmation (${theme})`, async ({ page }) => {
    await quote(page, theme);
    await openConfirmation(page);
    await send(page);
    await expect(page.getByTestId("pay-result-sent")).toHaveCount(0);
    await expect(page.getByText("FIXTURE-GIFT-CODE")).toBeVisible();
    await expect(page.getByText("0000", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue to Pay" })).toHaveCount(0);
    const paid = await page.evaluate(() => window.__dwFixture!.calls);
    expect(paid.filter((c) => c === "draft_prepare")).toHaveLength(1);
    expect(paid.filter((c) => c === "gift_card_broadcast")).toHaveLength(1);
  });
}

for (const theme of THEMES) {
  test(`a paid card shows its barcode and a full-screen view for the cashier (${theme})`, async ({ page }, info) => {
    const shots = process.env.DW_EXPLORE_SHOTS && info.project.name === "chromium" ? `${process.env.DW_EXPLORE_SHOTS}/${theme}` : null;
    await quote(page, theme);
    await openConfirmation(page);
    await send(page);
    // The code first: PiggyCards names Code 128; the number and PIN one line each under it.
    const barcode = page.getByTestId("gift-redeem-code");
    await expect(barcode).toHaveAttribute("data-format", "code128");
    await expect(barcode.getByTestId("gift-barcode-bars")).toBeVisible();
    await expect(page.getByTestId("gift-redeem-switch")).toHaveCount(0);
    for (const row of ["gift-redeem-number", "gift-redeem-pin"]) {
      const box = (await page.getByTestId(row).boundingBox())!;
      expect(box.height).toBeLessThanOrEqual(48);
    }
    await expect(page.getByTestId("gift-copy-code")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refresh order" })).toHaveCount(0);
    if (shots) await page.screenshot({ path: `${shots}/12-gift-card-barcode.png` });
    await barcode.click();
    const sheet = page.getByTestId("gift-cashier-sheet");
    await expect(sheet.getByTestId("gift-barcode-bars")).toBeVisible();
    if (shots) {
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      await page.screenshot({ path: `${shots}/13-show-to-cashier.png` });
    }
    await expect(sheet.getByText("FIXTURE-GIFT-CODE", { exact: true })).toBeVisible();
    await expect(sheet.getByText("0000", { exact: true })).toBeVisible();
    const paper = await sheet.locator(".gift-barcode-paper").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(paper).toBe("rgb(255, 255, 255)");
    await sheet.getByRole("button", { name: "Close" }).first().click();
    await expect(sheet).toHaveCount(0);
    // The order's id and Delete wait in Details.
    await page.getByTestId("gift-order-details").click();
    await expect(page.getByTestId("gift-order-details-sheet").getByTestId("gift-order-id")).toContainText("fixture-order-1");
    await expect(page.getByTestId("gift-order-details-sheet").getByTestId("gift-order-delete")).toBeVisible();
  });
}

/** The Dash wallet left one 0.05 DASH coin, below the fixture quote of 0.12345678 DASH. */
async function lowBalance(page: Page) {
  await page.evaluate(() => {
    const f = window.__dwFixture!;
    const w = f.world.wallets[0];
    w.coins = w.coins.map((c, i) =>
      i === 0 ? { ...c, amount: 5_000_000, spendable: true, reserved: false, userLocked: false } : { ...c, spendable: false },
    );
    f.emit({ kind: "balances", network: f.world.launch.network.dirName, walletId: w.summary.walletId, balances: null });
  });
}

/** Prices on, with a fresh USD price. */
async function pricesOn(page: Page, price: string) {
  await page.evaluate((price) => {
    const f = window.__dwFixture!;
    f.world.rates.settings = { enabled: true, currency: "USD", disclosed: true };
    f.world.rates.cached = [{ code: "USD", price, rateAt: Math.floor(Date.now() / 1000), source: "ctx" }];
    f.emit({ kind: "rates" });
  }, price);
}

async function pickGroceries(page: Page, cents: number) {
  await page.getByLabel("Search merchants").fill("Market");
  await openGift(page, "hudson market");
  await page.getByTestId(`gift-amount-${cents}`).click();
}

for (const theme of THEMES) {
  test(`a card the Dash wallet can't afford is refused before any order is placed (${theme})`, async ({ page }) => {
    await signIn(page, theme);
    await lowBalance(page);
    await pricesOn(page, "30");
    await pickGroceries(page, 10000);
    const short = page.getByTestId("gift-insufficient");
    await expect(short).toContainText("Not enough DASH in your Dash wallet for this card.");
    // $100 less 3.5% at $30: 3.21666667 DASH; the wallet can spend 0.05000000 DASH.
    await expect(short).toContainText("About 3.21666667 DASH needed");
    await expect(short).toContainText("your Dash wallet has 0.05000000 DASH");
    await expect(short).toContainText("Add about 3.16666667 DASH");
    await expect(page.getByTestId("gift-quote-submit")).toBeDisabled();
    await page.getByTestId("gift-quote-submit").click({ force: true });
    await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
    const calls = await page.evaluate(() => window.__dwFixture!.calls);
    expect(calls).not.toContain("gift_card_create_order");
  });
}

test("without a price, a quote the Dash wallet can't pay with its fee is not kept and says so", async ({ page }) => {
  await signIn(page, "light");
  await lowBalance(page);
  await pickGroceries(page, 10000);
  await expect(page.getByTestId("gift-insufficient")).toHaveCount(0);
  await page.getByTestId("gift-quote-submit").click();
  const short = page.getByTestId("gift-insufficient");
  // The fixture quote, 0.12345678 DASH, and its 226-duff network fee.
  await expect(short).toContainText("0.12345904 DASH needed with the network fee; you have 0.05000000 DASH");
  await expect(short).toContainText("Nothing was paid");
  await expect(short).toContainText("Add 0.07345904 DASH");
  await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
  await expect(page.getByText("PiggyCards hasn't confirmed this price", { exact: false })).toHaveCount(0);
  const calls = await page.evaluate(() => window.__dwFixture!.calls);
  expect(calls).toContain("gift_card_create_order");
  expect(calls).not.toContain("gift_card_delete_order");
  expect(calls).not.toContain("gift_card_draft");
  const kept = await page.evaluate(() =>
    (window as unknown as { __TAURI_INTERNALS__: { invoke(c: string, a: unknown): Promise<unknown[]> } }).__TAURI_INTERNALS__.invoke(
      "gift_card_orders",
      { walletId: window.__dwFixture!.world.wallets[0].summary.walletId },
    ),
  );
  expect(kept).toEqual([]);
});

for (const theme of THEMES) {
  test(`an unconfirmed quote shows one Refresh and turns payable once PiggyCards confirms it (${theme})`, async ({ page }) => {
    await signIn(page, theme);
    await page.evaluate(() => (window.__dwFixture!.world.giftCardQuoteUnconfirmed = true));
    await pickGroceries(page, 2500);
    await page.getByTestId("gift-quote-submit").click();
    const order = page.getByTestId("gift-order-pane");
    await expect(order.getByTestId("gift-invoice-unverifiable")).toContainText("PiggyCards hasn't confirmed this price");
    await expect(order.getByRole("button", { name: "Refresh order" })).toHaveCount(1);
    await expect(order.getByRole("button", { name: "Continue to Pay" })).toHaveCount(0);
    // Still confirming is no problem: no new price offered.
    await expect(order.getByRole("button", { name: "Get a new price" })).toHaveCount(0);
    await page.evaluate(() => (window.__dwFixture!.world.giftCardQuoteUnconfirmed = false));
    await expect(order.getByRole("button", { name: "Continue to Pay" })).toBeVisible({ timeout: 15_000 });
    await expect(order.getByTestId("gift-invoice-unverifiable")).toHaveCount(0);
    await expect(order.getByRole("button", { name: "Refresh order" })).toHaveCount(1);
  });
}

test("an order fulfilled only by a link can be redeemed", async ({ page }) => {
  await quote(page, "light", 5000);
  await openConfirmation(page);
  await send(page);
  await expect(page.getByTestId("pay-result-sent")).toHaveCount(0);
  await expect(page.getByTestId("gift-redeem-online")).toHaveAttribute("title", "link-only.fixture.invalid");
  await page.getByRole("button", { name: "Redeem online" }).click();
  await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.giftClaimOpened)).toBe("link-only.fixture.invalid");
});

test("returning to an order with an unknown broadcast cannot start a second payment", async ({ page }) => {
  await page.clock.install();
  await quote(page, "light");
  await openConfirmation(page);
  await page.evaluate(() => { window.__dwFixture!.world.send.broadcast = "unknown"; });
  await send(page);
  await expect(page.getByTestId("pay-result-unknown")).toBeVisible();
  await expect(page.getByTestId("pay-result-retry")).toBeVisible();
  const copy = page.getByRole("button", { name: "Copy transaction ID" });
  await copy.focus();
  // The quote window bounds signing only: the signed payment can still be relayed.
  await page.clock.fastForward(125_000);
  await expect(page.getByTestId("pay-result-retry")).toBeVisible();
  await expect(copy).toBeFocused();
  await expect(page.getByTestId("pay-result-unknown")).toBeVisible();
  await page.getByTestId("pay-result-close").click();
  await page.getByTestId("sidebar-home").click();
  await toStores(page);
  await openMyCards(page);
  await page.getByTestId("gift-order-fixture-order-1").click();
  await expect(page.getByText(/contact support@piggy.cards with order fixture-order-1/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resend original payment" })).toBeVisible();
});

test("an in-flight retry remains visible if its quote expires", async ({ page }) => {
  await page.clock.install();
  await quote(page, "light");
  await openConfirmation(page);
  await page.evaluate(() => { window.__dwFixture!.world.send.broadcast = "unknown"; });
  await send(page);
  await expect(page.getByTestId("pay-result-unknown")).toBeVisible();
  const release = await page.evaluateHandle(() => window.__dwFixture!.hold("gift_card_broadcast"));
  const retry = page.getByTestId("pay-result-retry");
  await retry.click();
  await expect(retry).toBeHidden();
  await page.clock.fastForward(125_000);
  await expect(retry).toBeHidden();
  await expect(page.getByTestId("pay-result").getByRole("status")).toHaveText("The payment is being sent. Its result shows here.");
  await release.evaluate((settle) => settle());
  await release.dispose();
  // Still maybe sent, so the same payment can be relayed again.
  await expect(retry).toBeEnabled();
  await expect(page.getByTestId("pay-result-close")).toBeEnabled();
});

for (const network of ["testnet", "regtest"]) {
  test(`the ${network} opt-in never opens the production PiggyCards account`, async ({ page }) => {
    await page.goto(fixtureUrl("funded", "light", `&network=${network}`));
    await expect(page.getByTestId("sidebar-home")).toBeVisible();
    await page.getByTestId("sidebar-settings").click();
    await expect(piggyToggle(page)).not.toBeChecked();
    await piggyToggle(page).check();
    // PiggyCards works on mainnet only: Stores lists its gift cards nowhere else. Testnet has CardsRelay's
    // test cards on by default, so My gift cards shows there; regtest has none.
    await toStores(page);
    await expect(page.getByTestId("explore-merchants")).toBeVisible();
    await expect(page.getByTestId("explore-my-cards")).toHaveCount(network === "testnet" ? 1 : 0);
    expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("gift_card_account");
    await page.getByTestId("sidebar-settings").click();
    await piggyToggle(page).uncheck();
    // Settings were already chosen here once: nothing turns on by itself again.
    await toStores(page);
    await expect(page.getByTestId("explore-my-cards")).toHaveCount(0);
    await page.getByTestId("sidebar-settings").click();
    await expect(ctxToggle(page)).not.toBeChecked();
    expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("gift_card_account");
  });
}

test("an open gift card confirmation closes at the wallet quote deadline", async ({ page }) => {
  await page.clock.install();
  await quote(page, "light");
  await openConfirmation(page);
  await page.clock.fastForward(125_000);
  await expect(page.getByTestId("pay-confirm")).toHaveCount(0);
  await expect(page.getByText(/This price expired/)).toBeVisible();
  expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("draft_prepare");
});

test("a second account keeps the first one selectable, and each signup accepts the terms anew", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await piggyToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await openAccounts(page);
  const terms = page.getByLabel("I accept the PiggyCards terms and conditions");
  const signUp = async (email: string) => {
    await page.getByLabel("First name").fill("Fixture");
    await page.getByLabel("Last name").fill("Buyer");
    await page.getByLabel("US state").click();
    await page.getByTestId("gift-state-CA").click();
    await page.getByLabel("Email", { exact: true }).fill(email);
    await expect(terms).not.toBeChecked();
    await terms.check();
    await page.getByRole("button", { name: "Send email code" }).click();
    await page.getByLabel("Email code", { exact: true }).fill("123456");
    await page.getByRole("button", { name: "Verify email" }).click();
    await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  };
  await signUp("first@example.invalid");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Use another account" }).click();
  await signUp("second@example.invalid");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Use another account" }).click();
  await page.getByRole("button", { name: "Sign in as first@example.invalid" }).click();
  await expect(page.getByText("Signed in as first@example.invalid")).toBeVisible();
});

test("expired unpaid orders delete in one click while paid orders ask for confirmation", async ({ page }) => {
  await page.clock.install();
  await quote(page, "light");
  // Let the unpaid quote expire, then delete it from My gift cards in one click.
  await page.clock.fastForward(125_000);
  await openMyCards(page);
  await expect(page.getByTestId("gift-order-fixture-order-1")).toBeVisible();
  await page.getByTestId("gift-order-fixture-order-1").click();
  await expect(page.getByText(/This price expired/)).toBeVisible();
  await page.getByTestId("gift-order-delete").click();
  await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
  await expect(page.getByTestId("gift-order-fixture-order-1")).toHaveCount(0);
  await expect(page.getByTestId("gift-orders-empty")).toBeVisible();

  // Create and pay a new order, then verify deletion requires confirmation with a warning.
  await toStores(page);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-amount-2500").click();
  await page.getByTestId("gift-quote-submit").click();
  await openConfirmation(page);
  await send(page);
  await expect(page.getByText("FIXTURE-GIFT-CODE")).toBeVisible();

  // A card that arrived keeps Delete in Details.
  await page.getByTestId("gift-order-details").click();
  await page.getByTestId("gift-order-delete").click();
  await expect(page.getByTestId("gift-order-delete-confirm-box")).toContainText("Save any card code or PIN first.");
  await page.getByTestId("gift-order-delete-cancel").click();
  await expect(page.getByTestId("gift-order-delete-confirm-box")).toHaveCount(0);

  await page.getByTestId("gift-order-delete").click();
  await page.getByTestId("gift-order-delete-confirm").click();
  await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
  await openMyCards(page);
  await expect(page.getByTestId("gift-orders-empty")).toBeVisible();
});

test("CTX orders can be deleted from My gift cards", async ({ page }) => {
  await signIn(page, "dark");
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-custom").click();
  await page.getByTestId("gift-custom-input").fill("25");
  await page.getByTestId("gift-quote-submit").click();
  await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).click();
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByTestId("ctx-account-panel")).toHaveCount(0);
  await page.getByTestId("gift-quote-submit").click();
  await expect(page.getByTestId("gift-order-pane")).toBeVisible();

  await openMyCards(page);
  await expect(page.getByTestId("gift-order-ctx-order-1")).toBeVisible();
  await page.getByTestId("gift-order-ctx-order-1").click();
  await page.getByTestId("gift-order-delete").click();
  await page.getByTestId("gift-order-delete-confirm").click();
  await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
  await expect(page.getByTestId("gift-order-ctx-order-1")).toHaveCount(0);
  await expect(page.getByTestId("gift-orders-empty")).toBeVisible();
});

test("an unpaid CTX order still offers Continue to Pay after a relaunch", async ({ page }) => {
  await signIn(page, "light");
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-custom").click();
  await page.getByTestId("gift-custom-input").fill("25");
  await page.getByTestId("gift-quote-submit").click();
  await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).click();
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByTestId("ctx-account-panel")).toHaveCount(0);
  await page.getByTestId("gift-quote-submit").click();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toBeVisible();

  await page.evaluate(() => window.__dwFixture!.relaunch());
  await page.getByTestId("lock-field").fill(FIXTURE_PASSPHRASE);
  await page.keyboard.press("Enter");
  await toStores(page);
  await openMyCards(page);
  await page.getByTestId("gift-order-ctx-order-1").click();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toBeVisible();
  await expect(page.getByTestId("ctx-invoice-unverifiable")).toHaveCount(0);

  // CTX re-quoted the order: no Pay, the reason, and a way to a new price.
  await page.evaluate(() => {
    window.__dwFixture!.world.ctxInvoiceProblem = "changed";
  });
  await page.getByRole("button", { name: "Refresh order" }).click();
  await expect(page.getByTestId("ctx-invoice-unverifiable")).toContainText("CTX changed this order's price.");
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toHaveCount(0);
  await page.getByTestId("ctx-new-price").click();
  await expect(page.getByTestId("gift-purchase-pane")).toBeVisible();

  // The same problem on a merchant the catalog no longer has.
  await page.evaluate(() => {
    window.__dwFixture!.world.ctxGiftCards!.orders[0].merchantName = "Closed Bakery";
  });
  await page.getByTestId("gift-purchase-pane").locator(".gift-close").click();
  await expect(page.getByTestId("gift-cards")).toBeVisible();
  await page.getByTestId("gift-order-ctx-order-1").click();
  await expect(page.getByTestId("ctx-invoice-unverifiable")).toContainText("CTX changed this order's price.");
  await expect(page.getByTestId("ctx-new-price")).toHaveCount(0);
  // The way on is another store: Stores, every merchant, nothing typed.
  await page.getByTestId("gift-other-store").click();
  await expect(page.getByTestId("gift-cards")).toHaveCount(0);
  await expect(page.getByTestId("explore-search")).toHaveValue("");
  await expect(page.getByTestId("explore-scope-all")).toHaveAttribute("aria-pressed", "true");
});

test("post-send shows exponential fulfillment progress for 30s before delayed fallback", async ({ page }) => {
  await page.clock.install();
  await signIn(page, "dark");
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-custom").click();
  await page.getByTestId("gift-custom-input").fill("25");
  await page.getByTestId("gift-quote-submit").click();
  await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).click();
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByTestId("ctx-account-panel")).toHaveCount(0);
  await page.getByTestId("gift-quote-submit").click();
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await send(page);

  // Transitions immediately to fulfillment progress bar with no blocking "Payment sent" sheet.
  await expect(page.getByTestId("pay-result-sent")).toHaveCount(0);
  await expect(page.getByTestId("gift-fulfilling")).toBeVisible();
  await expect(page.getByTestId("gift-fulfilling")).toContainText("Payment sent — issuing your gift card");

  // At 7 seconds, progress bar reaches ~90%.
  await page.clock.fastForward(7_000);
  await expect(page.getByTestId("gift-fulfilling-bar")).toHaveAttribute("aria-valuenow", "90");

  // Past 30 seconds, the grace window finishes and shows the delayed processing follow-up.
  await page.clock.fastForward(24_000);
  await expect(page.getByTestId("gift-fulfilling")).toHaveCount(0);
  await expect(page.getByText(/Taking longer than usual/)).toBeVisible();
});

test("signing out of a provider hides an open completed voucher immediately", async ({ page }) => {
  await quote(page, "dark", 5000);
  await openConfirmation(page);
  await send(page);
  await expect(page.getByRole("button", { name: "Redeem online" })).toBeVisible();

  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await openMyCards(page);
  await page.getByTestId("gift-order-fixture-order-1").click();
  await expect(page.getByTestId("gift-order-pane")).toBeVisible();
  await expect(page.getByRole("button", { name: "Redeem online" })).toBeVisible();

  await openAccounts(page);
  await page.getByTestId("piggy-account-panel").getByRole("button", { name: "Sign out" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("gift-order-pane")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Redeem online" })).toHaveCount(0);
});

test("Bitrefill multi-country guest checkout works in EUR and shows provider fee and instructions", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await expect(page.getByTestId("sidebar-home")).toBeVisible();
  await page.getByTestId("sidebar-settings").click();
  await bitrefillToggle(page).check({ timeout: 3000 });
  await toStores(page);

  // US Bitrefill catalog loads immediately without login.
  await expect(giftRow(page, "pixel arcade")).toBeVisible();

  // Switch to Germany (EUR) — shows EUR catalog.
  await pickCountry(page, "DE");
  await expect(giftRow(page, "amazon de")).toBeVisible();
  await openGift(page, "amazon de");

  // Select €25 — shows €26.25 total (+5% provider fee) and guest receipt email field.
  await page.getByTestId("gift-amount-2500").click();
  await expect(page.getByTestId("gift-fee-row")).toContainText("+5%");
  await expect(page.getByTestId("gift-summary")).toContainText("26.25");
  await expect(page.getByTestId("gift-summary")).toContainText("EUR");
  await expect(page.getByTestId("gift-quote-submit")).toBeDisabled();

  await page.getByTestId("bitrefill-guest-email-input").fill("guest@example.invalid");
  await expect(page.getByTestId("gift-quote-submit")).toBeEnabled();
  await page.getByTestId("gift-quote-submit").click();

  // Standard Dash confirmation & fulfillment.
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await send(page);
  await expect(page.getByTestId("pay-result-sent")).toHaveCount(0);
  await expect(page.getByText("FIXTURE-BITREFILL-CODE")).toBeVisible();
  await expect(page.getByText("4321", { exact: true })).toBeVisible();
  // Bitrefill names a QR code for this card: drawn as given, with no switch.
  await expect(page.getByTestId("gift-redeem-code")).toHaveAttribute("data-format", "qr");
  await expect(page.getByTestId("gift-barcode-qr")).toBeVisible();
  await expect(page.getByTestId("gift-redeem-switch")).toHaveCount(0);
  await page.getByTestId("gift-redeem-how").click();
  await expect(page.getByTestId("gift-instructions")).toContainText("amazon.de/einloesen");
  await page.getByTestId("gift-instructions").getByRole("button", { name: "Close" }).first().click();

  // Unified My gift cards tab displays the EUR order cleanly.
  await openMyCards(page);
  await expect(page.getByTestId("gift-order-br-order-1")).toContainText("EUR");
});

test("a Bitrefill order whose payment request contradicts its quote says so and offers a new price", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await expect(page.getByTestId("sidebar-home")).toBeVisible();
  await page.getByTestId("sidebar-settings").click();
  await bitrefillToggle(page).check({ timeout: 3000 });
  await toStores(page);
  await page.evaluate(() => (window.__dwFixture!.world.giftCardQuoteUnconfirmed = true));
  await openGift(page, "pixel arcade");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-2000").click();
  await page.getByTestId("bitrefill-guest-email-input").fill("guest@example.invalid");
  await page.getByTestId("gift-quote-submit").click();
  const state = page.getByTestId("bitrefill-invoice-unverifiable");
  await expect(state).toContainText("Bitrefill's payment request doesn't match this price.");
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toHaveCount(0);
  await state.getByRole("button", { name: "Get a new price" }).click();
  await expect(page.getByTestId("gift-purchase-pane")).toBeVisible();
});

test("Bitrefill OAuth sign-in removes guest email prompt and merges with CTX in US", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "dark", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await bitrefillToggle(page).check({ timeout: 3000 });
  await toStores(page);

  // Hudson Market merges CTX + Bitrefill without duplication and picks CTX's 5% discount,
  // while still letting a signed-out user switch to Bitrefill guest checkout.
  await expect(giftRow(page, "hudson market")).toHaveCount(1);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-5000").click();
  await expect(page.getByTestId("gift-provider-note")).toHaveAttribute("data-provider", "ctx");
  await expect(page.getByTestId("gift-switch-bitrefill-guest")).toBeVisible();
  await page.getByTestId("gift-switch-bitrefill-guest").click();
  await expect(page.getByTestId("bitrefill-guest-email")).toBeVisible();
  await expect(page.getByTestId("gift-switch-best-offer")).toBeVisible();
  await page.getByTestId("gift-switch-best-offer").click();
  await expect(page.getByTestId("gift-provider-note")).toHaveAttribute("data-provider", "ctx");

  // Switching to Japan preserves non-Latin merchants, formats ¥1,000 chips accurately, and avoids fake fee-free totals.
  await pickCountry(page, "JP");
  await expect(giftRow(page, "楽天ポイント")).toBeVisible();
  await openGift(page, "amazon co jp");
  await expect(page.getByTestId("gift-amount-100000")).toContainText("1,000");
  await page.getByTestId("gift-amount-100000").click();
  await expect(page.getByTestId("gift-estimate-unavailable")).toBeVisible();
  await pickCountry(page, "US");

  // Sign in with Bitrefill in one click directly from the purchase pane — guest email prompt disappears immediately.
  await openGift(page, "pixel arcade");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-2000").click();
  await expect(page.getByTestId("bitrefill-guest-email")).toBeVisible();
  await page.getByTestId("bitrefill-inline-signin").click();
  await expect(page.getByTestId("bitrefill-guest-email")).toHaveCount(0);
  await expect(page.getByTestId("gift-quote-submit")).toBeEnabled();

  // Once signed in to Bitrefill, a merged merchant's alternate button labels it as an account purchase (not guest).
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-5000").click();
  await expect(page.getByTestId("gift-switch-bitrefill-guest")).toContainText("Or buy with Bitrefill ($52.50 USD)");
  await expect(page.getByTestId("gift-switch-bitrefill-guest")).not.toContainText("guest");
  await page.getByTestId("gift-switch-bitrefill-guest").click();
  await expect(page.getByTestId("bitrefill-guest-email")).toHaveCount(0);
  await expect(page.getByTestId("gift-quote-submit")).toBeEnabled();

  // Accounts modal also reflects the signed-in Bitrefill state.
  await openAccounts(page);
  await expect(page.getByTestId("bitrefill-sign-out")).toBeVisible();
});

test("gift-card confirmation sheet stays up when a quote expires mid-send and closes when idle", async ({ page }) => {
  // PiggyCards: quote expiring mid-send keeps ConfirmSheet open and hides the expired notice.
  await page.clock.install();
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet&hold=draft_prepare"));
  await page.getByTestId("sidebar-settings").click();
  await piggyToggle(page).check({ timeout: 3000 });
  await piggySignedIn(page);
  await openGift(page, "hudson market");
  await page.getByTestId("gift-amount-2500").click();
  await page.getByTestId("gift-quote-submit").click();
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();

  await send(page);
  await page.waitForFunction(() => window.__dwFixture!.calls.includes("draft_prepare"));
  await page.clock.fastForward(125_000);
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await expect(page.getByText(/This price expired/)).toHaveCount(0);

  // Releasing the held send settles cleanly without leaving the user stranded.
  await page.evaluate(() => window.__dwFixture!.release("draft_prepare"));
  await expect(page.getByTestId("pay-confirm")).toHaveCount(0);

  // Control: an idle confirmation sheet (Send not pressed) still closes when its quote expires.
  await openGift(page, "hudson market");
  await page.getByTestId("gift-amount-2500").click();
  await page.getByTestId("gift-quote-submit").click();
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await page.clock.fastForward(125_000);
  await expect(page.getByTestId("pay-confirm")).toHaveCount(0);
  await expect(page.getByText(/This price expired/)).toBeVisible();
});

test("CTX and Bitrefill confirmation sheets stay up when a quote expires mid-send", async ({ page }) => {
  await page.clock.install();
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check({ timeout: 3000 });
  await bitrefillToggle(page).check({ timeout: 3000 });
  await toStores(page);

  // CTX checkout: hold draft_prepare, press Send, expire the 120s quote.
  await openGift(page, "hudson market");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-5000").click();
  await page.getByTestId("gift-quote-submit").click();
  await page.getByTestId("ctx-account-panel").getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).click();
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await page.getByTestId("gift-quote-submit").click();
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();

  const ctxPrepareCount = await page.evaluate(() => {
    (window as unknown as { __release?: () => void }).__release = window.__dwFixture!.hold("draft_prepare");
    return window.__dwFixture!.calls.filter((c) => c === "draft_prepare").length;
  });
  await send(page);
  await page.waitForFunction((n) => window.__dwFixture!.calls.filter((c) => c === "draft_prepare").length > n, ctxPrepareCount);
  await page.clock.fastForward(125_000);
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await expect(page.getByText(/This price expired/)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __release?: () => void }).__release?.());
  await expect(page.getByTestId("pay-confirm")).toHaveCount(0);

  // Bitrefill checkout: hold draft_prepare, press Send, expire the 900s quote.
  await openGift(page, "pixel arcade");
  await page.getByTestId("gift-mode-fixed").click();
  await page.getByTestId("gift-amount-2000").click();
  await page.getByTestId("bitrefill-inline-signin").click();
  await page.getByTestId("gift-quote-submit").click();
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();

  const bitrefillPrepareCount = await page.evaluate(() => {
    (window as unknown as { __release?: () => void }).__release = window.__dwFixture!.hold("draft_prepare");
    return window.__dwFixture!.calls.filter((c) => c === "draft_prepare").length;
  });
  await send(page);
  await page.waitForFunction((n) => window.__dwFixture!.calls.filter((c) => c === "draft_prepare").length > n, bitrefillPrepareCount);
  await page.clock.fastForward(905_000);
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await expect(page.getByText(/This price expired/)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __release?: () => void }).__release?.());
  await expect(page.getByTestId("pay-confirm")).toHaveCount(0);
});

test("CTX offers stay visible when switching A to B and back", async ({ page }) => {
  await page.goto(fixtureUrl("two-wallets", "light", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check();
  await bitrefillToggle(page).check();
  await toStores(page);
  const picker = page.getByTestId("toolbar-wallet-picker");
  const row = giftRow(page, "hudson market");

  const assertProviders = async () => {
    await expect(row).toContainText("Gift card");
    await expect(giftRow(page, "corner roast coffee")).toBeVisible();
  };
  await assertProviders();
  await selectWallet(page, { index: 1 });
  await assertProviders();
  await selectWallet(page, { index: 0 });
  await assertProviders();
  await selectWallet(page, { index: 1 });
  const selected = await picker.getAttribute("data-wallet-id");
  await page.reload();
  await expect(picker).toHaveAttribute("data-wallet-id", selected!);
});

test("a $100 CTX amount can be quoted while Bitrefill details are loading", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await ctxToggle(page).check();
  await bitrefillToggle(page).check();
  await toStores(page);
  await openAccounts(page);
  const ctx = page.getByTestId("ctx-account-panel");
  await ctx.getByLabel("Email", { exact: true }).fill("ctx@example.invalid");
  await ctx.getByRole("button", { name: "Send login code" }).click();
  await ctx.getByLabel("Verification code", { exact: true }).fill("123456");
  await ctx.getByRole("button", { name: "Verify", exact: true }).click();
  await expect(ctx.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
  await page.getByTestId("gift-accounts-drawer").getByRole("button", { name: "Close", exact: true }).click();
  await toStores(page);
  const release = await page.evaluateHandle(() => window.__dwFixture!.hold("bitrefill_gift_card_merchant"));
  try {
    await openGift(page, "hudson market");
    await page.getByTestId("gift-custom-input").fill("100");
    await expect(page.getByTestId("gift-summary")).toContainText("$100.00");
    await expect(page.getByText("Comparing provider rates…", { exact: true })).toBeVisible();
    await page.getByTestId("gift-quote-submit").click();
    const order = page.getByTestId("gift-order-pane");
    await expect(order).toContainText("Sold by CTX");
    await expect(order).toContainText("$100.00");
    await expect(order.getByRole("button", { name: "Continue to Pay" })).toBeEnabled();
  } finally {
    await release.evaluate((done) => done());
  }
});
