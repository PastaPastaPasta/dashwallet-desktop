import { expect, test, type Page } from "@playwright/test";
import { fixtureUrl, THEMES, type Theme } from "./helpers";

const cardsrelayToggle = (page: Page) => page.getByRole("checkbox", { name: "CardsRelay", exact: true });

/** A merchant's row in Stores, by its gift card key. */
const giftRow = (page: Page, key: string) => page.locator(`[data-testid="explore-merchant-row"][data-gift-key="${key}"]`);

/** A testnet window with CardsRelay turned on in Settings, on Spend & buy ▸ Stores. */
async function openCardsRelay(page: Page, theme: Theme) {
  await page.goto(fixtureUrl("funded", theme, "&network=testnet"));
  await expect(page.getByTestId("sidebar-home")).toBeVisible();
  await page.getByTestId("sidebar-settings").click();
  await expect(cardsrelayToggle(page)).not.toBeChecked();
  await cardsrelayToggle(page).check({ timeout: 3000 });
  await page.getByTestId("sidebar-explore").click();
  await page.getByTestId("explore-scope-all").click();
  await expect(giftRow(page, "fixture barcode")).toBeVisible();
}

/** A merchant's purchase pane, from its Stores row. */
async function openGift(page: Page, key: string) {
  await giftRow(page, key).click();
  const buy = page.getByTestId("explore-detail-pane").getByTestId("explore-buy-gift-card");
  const pane = page.getByTestId("gift-purchase-pane");
  await expect(pane.or(buy)).toBeVisible();
  if (!(await pane.isVisible())) await buy.click();
  await expect(pane).toBeVisible();
}

/** An order's row in My gift cards. */
async function openOrder(page: Page, id: string) {
  await page.getByTestId("sidebar-explore").click();
  if (!(await page.getByTestId("explore-my-cards-back").isVisible())) await page.getByTestId("explore-my-cards").click();
  await page.getByTestId(`gift-order-${id}`).click();
}

async function signInInline(page: Page) {
  const panel = page.getByTestId("cardsrelay-account-panel");
  await expect(panel).toBeVisible();
  await panel.getByLabel("Email", { exact: true }).fill("buyer@example.invalid");
  await page.getByRole("button", { name: "Send login code" }).click();
  await expect(panel).toContainText("buyer@example.invalid");
  await page.getByLabel("Verification code", { exact: true }).fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(panel).toHaveCount(0);
}

async function pay(page: Page) {
  await page.getByRole("button", { name: "Continue to Pay" }).click();
  await expect(page.getByTestId("pay-confirm")).toBeVisible();
  await expect(page.getByTestId("pay-confirm-amount")).toContainText("0.12345678");
  const passphrase = page.getByTestId("pay-confirm-passphrase");
  if (await passphrase.isVisible()) await passphrase.fill("demo");
  await page.getByTestId("pay-confirm-send").click();
}

for (const theme of THEMES) {
  test(`a CardsRelay card is bought on testnet and shows its number, PIN and barcode (${theme})`, async ({ page }) => {
    await openCardsRelay(page, theme);
    await openGift(page, "fixture barcode");
    await expect(page.getByTestId("gift-purchase-pane").getByTestId("gift-provider-cardsrelay")).toContainText("CardsRelay");
    await page.getByTestId("gift-amount-2500").click();
    await expect(page.getByTestId("gift-summary-provider")).toHaveAttribute("data-provider", "cardsrelay");
    await expect(page.getByTestId("gift-summary")).toContainText("$24.83 USD");

    await page.getByTestId("gift-quote-submit").click();
    await signInInline(page);
    await page.getByTestId("gift-quote-submit").click();
    await expect(page.getByTestId("gift-order-pane")).toBeVisible();
    await expect(page.getByTestId("cardsrelay-refund-address")).toContainText("yMsgnH1xKGa85n4bq2imrZbG2KgrmGttAV");
    await pay(page);

    await expect(page.getByText("TEST-6A3A-36D8-F87E")).toBeVisible();
    await expect(page.getByText("4821", { exact: true })).toBeVisible();
    await expect(page.getByTestId("gift-barcode")).toBeVisible();
    await expect(page.getByTestId("gift-barcode-value")).toHaveText("4006381333931");
    const bars = await page.getByTestId("gift-barcode").locator("path").getAttribute("d");
    expect(bars?.match(/M/g)?.length).toBeGreaterThan(20);
    const calls = await page.evaluate(() => window.__dwFixture!.calls);
    expect(calls.filter((c) => c === "cardsrelay_gift_card_broadcast")).toHaveLength(1);

    await page.getByTestId("sidebar-explore").click();
    if (!(await page.getByTestId("explore-my-cards-back").isVisible())) await page.getByTestId("explore-my-cards").click();
    await expect(page.getByTestId("gift-order-cr-order-1")).toBeVisible();
  });
}

test("a card sold above face value says so before the quote", async ({ page }) => {
  await openCardsRelay(page, "light");
  await openGift(page, "fixture premium");
  await page.getByTestId("gift-amount-1000").click();
  await expect(page.getByTestId("gift-fee-row")).toContainText("Provider fee (+1.5%)");
  await expect(page.getByTestId("gift-summary")).toContainText("$10.15 USD");
});

test("a redemption page opens on its own host and shows the code to enter", async ({ page }) => {
  await openCardsRelay(page, "dark");
  await openGift(page, "fixture groceries");
  await page.getByTestId("gift-custom-input").fill("25");
  await page.getByTestId("gift-quote-submit").click();
  await signInInline(page);
  await page.getByTestId("gift-quote-submit").click();
  await pay(page);
  await expect(page.getByText("9034", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Redeem at redeem.fixture.invalid" }).click();
  await expect.poll(() => page.evaluate(() => window.__dwFixture!.world.giftClaimOpened)).toBe("redeem.fixture.invalid");
});

test("a refund CardsRelay sent shows its transaction even without an amount", async ({ page }) => {
  await openCardsRelay(page, "light");
  await openGift(page, "fixture barcode");
  await page.getByTestId("gift-amount-2500").click();
  await page.getByTestId("gift-quote-submit").click();
  await signInInline(page);
  await page.getByTestId("gift-quote-submit").click();
  await expect(page.getByRole("button", { name: "Continue to Pay" })).toBeVisible();
  await page.evaluate(() => {
    window.__dwFixture!.world.cardsrelayRefund = { sent: true, txid: "3f2a".repeat(16), duffs: null, address: null, cards: null };
  });
  await openOrder(page, "cr-order-1");
  await page.getByRole("button", { name: "Refresh order" }).click();
  await expect(page.getByTestId("cardsrelay-reason")).toContainText("CardsRelay refunded this order");
  await expect(page.getByTestId("cardsrelay-refund-sent")).toContainText("3f2a3f2a");
});

test("CardsRelay is offered on mainnet only once it is turned on", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await page.getByTestId("sidebar-settings").click();
  await expect(cardsrelayToggle(page)).toBeVisible();
  await expect(cardsrelayToggle(page)).not.toBeChecked();
  await expect(page.getByTestId("sidebar-explore")).toHaveCount(0);
});

test("devnet and regtest offer no CardsRelay setting", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=regtest"));
  await page.getByTestId("sidebar-settings").click();
  await expect(page.getByRole("checkbox", { name: "CTX", exact: true })).toBeVisible();
  await expect(cardsrelayToggle(page)).toHaveCount(0);
});
