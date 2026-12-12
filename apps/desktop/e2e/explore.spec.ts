import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { fixtureUrl, fontsReady, stubMapTiles, THEMES, trackPageErrors, type Theme } from "./helpers";

// Spend & buy in a window: the directory's download (it starts by itself), Stores with its map and
// detail pane, ATMs, Buy Dash and Gift cards, all on the fixture's directory. The map's tiles are
// stubbed (helpers.ts `stubMapTiles`): the pins and the selection are the app's own.

const calls = (page: Page) => page.evaluate(() => window.__dwFixture!.calls);
const pin = (page: Page, name: string) => page.locator(`[data-testid="explore-map-pin"][aria-label="${name}"]`);

test.beforeEach(async ({ page }) => stubMapTiles(page));

async function openExplore(page: Page, theme: Theme = "light", network = "mainnet") {
  await page.goto(fixtureUrl("funded", theme, `&network=${network}`));
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("page-explore")).toBeVisible();
}

/** The directory downloads by itself when Explore opens: no question, no button. */
async function download(page: Page) {
  await expect(page.getByTestId("explore-footer")).toBeVisible();
  await expect(page.getByTestId("explore-agree")).toHaveCount(0);
  expect(await calls(page)).toContain("explore_sync");
}

async function near(page: Page, text: string, label: string) {
  await page.getByTestId("explore-location").click();
  await page.getByTestId("explore-place-input").fill(text);
  await page.getByTestId("explore-place-results").getByRole("button", { name: label }).click();
  await expect(page.getByTestId("explore-place-sheet")).toHaveCount(0);
}

for (const theme of THEMES) {
  test(`Where to Spend downloads only after consent, then lists merchants nearest first (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await openExplore(page, theme);
    await expect(page.getByTestId("explore-tabs").getByRole("tab", { name: "Stores" })).toHaveAttribute("aria-selected", "true");
    await download(page);
    await page.getByTestId("explore-privacy").click();
    await expect(page.getByTestId("explore-privacy-sheet")).toContainText("firebasestorage.googleapis.com");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("explore-need-place")).toBeVisible();
    await near(page, "Hobo", "Hoboken, New Jersey");
    await expect(page.getByTestId("explore-location")).toContainText("Hoboken, New Jersey");
    const rows = page.getByTestId("explore-merchant-row");
    await expect(rows.first()).toContainText("Ironside Hardware");
    await expect(rows.first()).toContainText("Gift card");
    await expect(rows.first()).toContainText("Save 2.8%");
    await expect(page.getByTestId("explore-detail-name")).toHaveText("Ironside Hardware");
    await rows.filter({ hasText: "Taqueria Sol" }).click();
    await expect(page.getByTestId("explore-detail-name")).toHaveText("Taqueria Sol");
    await expect(page.getByTestId("explore-detail")).toContainText("Dash accepted");
    await expect(page.getByTestId("explore-detail-actions-call")).toBeVisible();
    await expect(page.getByTestId("explore-detail-actions-website")).toHaveCount(0);
    // The map: a pin per listed place, the chosen one marked; a pin chooses its row.
    await expect(page.getByTestId("explore-map")).toHaveAttribute("data-state", "ready");
    await expect(pin(page, "Taqueria Sol")).toHaveAttribute("aria-current", "true");
    await pin(page, "Ironside Hardware").click();
    await expect(page.getByTestId("explore-detail-name")).toHaveText("Ironside Hardware");
    await expect(rows.filter({ hasText: "Ironside Hardware" })).toHaveAttribute("aria-current", "true");
    expect(errors).toEqual([]);
  });
}

test("search, scope and filters narrow the list, and a PiggyCards merchant offers its sign-in", async ({ page }) => {
  await openExplore(page);
  await download(page);
  await near(page, "10012", "New York, New York");
  await page.getByTestId("explore-search").fill("bean");
  await expect(page.getByTestId("explore-merchant-row")).toHaveCount(1);
  await expect(page.getByTestId("explore-location-count")).toHaveText("1 merchant");
  await page.getByTestId("explore-search").fill("");
  await page.getByTestId("explore-scope-online").click();
  await expect(page.getByTestId("explore-location")).toHaveCount(0);
  await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Cloudline VPN" })).toBeVisible();
  await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Taqueria Sol" })).toHaveCount(0);
  await page.getByTestId("explore-filters").click();
  await page.getByTestId("explore-filter-payment").getByRole("button", { name: "Gift card" }).click();
  await page.getByTestId("explore-filter-sort").getByRole("button", { name: "Discount" }).click();
  await page.getByTestId("explore-filter-apply").click();
  await expect(page.getByTestId("explore-filters")).toContainText("2");
  await expect(page.getByTestId("explore-merchant-row").first()).toContainText("Paragon Cinemas");
  await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Cloudline VPN" })).toHaveCount(0);
  // PiggyCards sells it but lists its cards only to its account holders: the card offers the sign-in.
  await page.getByTestId("explore-detail-pane").getByTestId("explore-piggy-sign-in").click();
  await expect(page.getByTestId("gift-accounts-drawer").getByTestId("piggy-account-panel")).toBeVisible();
});

test("one list: a provider's merchant joins Stores, a directory merchant gets the live offer, and buying starts from its card", async ({ page }) => {
  await openExplore(page);
  await download(page);
  await page.getByTestId("explore-scope-all").click();
  const rows = page.getByTestId("explore-merchant-row");
  // Only CTX lists Corner Roast Coffee: it is an online merchant in the list, sold as a gift card.
  const corner = rows.filter({ hasText: "Corner Roast Coffee" });
  await expect(corner).toHaveCount(1);
  await expect(corner).toContainText("Online");
  await expect(corner).toContainText("Save 6.5%");
  // Hudson Market is in the directory and in CTX's and Bitrefill's lists: one row.
  await expect(rows.filter({ hasText: "Hudson Market" })).toHaveCount(1);
  await page.getByTestId("explore-search").fill("corner");
  await expect(rows).toHaveCount(1);
  await page.getByTestId("explore-search").fill("");
  // A merchant sold as a gift card opens its purchase from its row, beside the list.
  await rows.filter({ hasText: "Hudson Market" }).click();
  await expect(page.getByTestId("gift-purchase-pane")).toContainText("Hudson Market");
  await expect(page.getByTestId("explore-merchants")).toBeVisible();
  await page.getByTestId("gift-back").click();
  // Its pin opens its card: the sellers side by side, the best first, and Buy.
  await near(page, "10012", "New York, New York");
  await expect(page.getByTestId("explore-map")).toHaveAttribute("data-state", "ready");
  await pin(page, "Hudson Market").click();
  const card = page.getByTestId("explore-detail-pane");
  await expect(card.getByTestId("explore-detail-name")).toHaveText("Hudson Market");
  const sellers = card.getByTestId("explore-seller");
  await expect(sellers).toHaveCount(3);
  await expect(sellers.first().getByRole("img", { name: "CTX" })).toBeVisible();
  await expect(sellers.first()).toContainText("Best");
  await expect(sellers.filter({ hasText: "PiggyCards" })).toContainText("Save 3%");
  await card.getByTestId("explore-buy-gift-card").click();
  await expect(page.getByTestId("gift-purchase-pane")).toContainText("Hudson Market");
  // Pay with Dash leaves the gift-card-only merchants out.
  await page.getByTestId("explore-filters").click();
  await page.getByTestId("explore-filter-payment").getByRole("button", { name: "Pay with Dash" }).click();
  await page.getByTestId("explore-filter-apply").click();
  await expect(corner).toHaveCount(0);
});

test("a failed download says why and keeps a way to try again", async ({ page, context }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  // Offline once the app's own chunks are in (app/lazyScreens.ts): only the directory is off.
  await page.waitForLoadState("networkidle");
  await context.setOffline(true);
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("explore-sync-failed")).toContainText("Can't reach the directory");
  await context.setOffline(false);
  await page.getByTestId("explore-retry").click();
  await expect(page.getByTestId("explore-footer")).toBeVisible();
});

test("the directory has no upkeep buttons; deleted in Settings, it stays deleted until its button brings it back", async ({ page }) => {
  await openExplore(page);
  await download(page);
  await expect(page.getByTestId("explore-footer").getByRole("button")).toHaveCount(1);
  await page.getByTestId("sidebar-settings").click();
  await page.getByRole("tab", { name: "Advanced" }).click();
  await page.getByTestId("explore-remove").click();
  await page.getByTestId("explore-remove-confirm").click();
  await expect(page.getByTestId("settings-directory")).toHaveCount(0);
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("explore-setup")).toBeVisible();
  await expect(page.getByTestId("explore-footer")).toHaveCount(0);
  // Gift cards bought stay a tap away while the directory is gone.
  await page.getByTestId("explore-gate-my-cards").click();
  await expect(page.getByTestId("gift-cards")).toBeVisible();
  await page.getByTestId("explore-my-cards-back").click();
  await page.getByTestId("explore-agree").click();
  await expect(page.getByTestId("explore-footer")).toBeVisible();
});

test("ATMs filter by what they do and show their details", async ({ page }) => {
  await openExplore(page);
  await page.getByTestId("explore-tabs").getByRole("tab", { name: "ATMs" }).click();
  await download(page);
  await expect(page.getByTestId("explore-atm-row")).toHaveCount(4);
  await page.getByTestId("explore-atm-filter-sell").click();
  await expect(page.getByTestId("explore-atm-row")).toHaveCount(2);
  await page.getByTestId("explore-atm-row").filter({ hasText: "Journal Square Market" }).click();
  await expect(page.getByTestId("explore-atm-detail")).toContainText("2 Journal Sq");
  await expect(page.getByTestId("explore-atm-actions-website")).toBeVisible();
  await page.getByTestId("explore-atm-actions-directions").click();
  expect(await calls(page)).toContain("explore_open");
  // No place chosen, no map; with one, a pin per ATM, and a pin opens its ATM.
  await expect(page.getByTestId("explore-atm-map")).toHaveCount(0);
  await page.getByTestId("explore-atm-location").click();
  await page.getByTestId("explore-place-input").fill("Hobo");
  await page.getByTestId("explore-place-results").getByRole("button", { name: "Hoboken, New Jersey" }).click();
  await expect(page.getByTestId("explore-atm-map")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("explore-map-pin")).toHaveCount(2);
  await pin(page, "Journal Square Market").click();
  await expect(page.getByTestId("explore-atm-detail")).toContainText("2 Journal Sq");
  await expect(pin(page, "Journal Square Market")).toHaveAttribute("aria-current", "true");
});

test("Buy Dash copies the receiving address before opening a provider in the browser", async ({ page, context, browserName }) => {
  // WebKit grants no clipboard permissions; its copy runs inside the click.
  if (browserName === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openExplore(page);
  await page.getByTestId("explore-tabs").getByRole("tab", { name: "Buy Dash" }).click();
  await expect(page.getByTestId("explore-buy-faucet")).toHaveCount(0);
  await page.getByTestId("explore-buy-topper").click();
  await expect.poll(async () => (await calls(page)).filter((c) => c === "explore_open_buy").length).toBe(1);
  expect(await calls(page)).toContain("current_receive_address");
  await expect(page.getByText(/Your Dash address is copied/)).toBeVisible();
});

test("testnet's Buy Dash offers the faucet", async ({ page }) => {
  await openExplore(page, "dark", "testnet");
  await page.getByTestId("explore-tabs").getByRole("tab", { name: "Buy Dash" }).click();
  await page.getByTestId("explore-buy-faucet").getByRole("button").click();
  await expect.poll(async () => (await calls(page)).filter((c) => c === "explore_open_buy").length).toBe(1);
});

test("gift cards turn on by themselves the first time Stores opens, and no provider is contacted before", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light", "&network=mainnet"));
  await expect(page.getByTestId("sidebar-explore")).toBeVisible();
  const giftCalls = async () => (await calls(page)).filter((c) => /^(ctx_gift|bitrefill_gift|gift_card)/.test(c));
  expect(await giftCalls()).toEqual([]);
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("explore-my-cards")).toBeVisible();
  await expect.poll(giftCalls).toContain("ctx_gift_card_merchants");
  await page.getByTestId("sidebar-settings").click();
  await expect(page.getByTestId("settings-gift-cards-piggycards")).toBeChecked();
  await expect(page.getByTestId("settings-gift-cards-ctx")).toBeChecked();
  // Turned off in Settings, they stay off.
  for (const id of ["piggycards", "ctx", "bitrefill"]) await page.getByTestId(`settings-gift-cards-${id}`).uncheck();
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("explore-scope")).toBeVisible();
  await expect(page.getByTestId("explore-my-cards")).toHaveCount(0);
  await page.getByTestId("sidebar-settings").click();
  await expect(page.getByTestId("settings-gift-cards-ctx")).not.toBeChecked();
});

// DW_EXPLORE_SHOTS=<dir> writes each state at 1280×820 to <dir>/<theme>/NN-name.png.
const SHOTS = process.env.DW_EXPLORE_SHOTS;
for (const theme of THEMES) {
  test(`Explore's states for review (${theme})`, async ({ page }, info) => {
    test.skip(!SHOTS || info.project.name !== "chromium", "DW_EXPLORE_SHOTS is not set");
    await page.setViewportSize({ width: 1280, height: 820 });
    const dir = join(SHOTS!, theme);
    mkdirSync(dir, { recursive: true });
    const shot = async (name: string) => {
      await fontsReady(page);
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
      await page.screenshot({ path: join(dir, `${name}.png`) });
    };
    await openExplore(page, theme);
    await download(page);
    await shot("02-need-place");
    await page.getByTestId("explore-set-place").click();
    await page.getByTestId("explore-place-input").fill("New");
    await page.getByTestId("explore-place-results").getByRole("button").first().waitFor();
    await shot("03-place-sheet");
    await page.getByTestId("explore-place-results").getByRole("button", { name: "New York, New York" }).click();
    await expect(page.getByTestId("explore-detail")).toBeVisible();
    await shot("04-nearby");
    await page.getByTestId("explore-merchant-row").filter({ hasText: "Hudson Market" }).click();
    await expect(page.getByTestId("explore-detail-name")).toHaveText("Hudson Market");
    await shot("05-merchant-gift-card");
    await page.getByTestId("explore-filters").click();
    await shot("06-filters");
    await page.getByTestId("explore-filter-sheet").getByRole("button", { name: "Close" }).first().click();
    await page.getByTestId("explore-scope-online").click();
    await expect(page.getByTestId("explore-merchant-row").filter({ hasText: "Cloudline VPN" })).toBeVisible();
    await shot("07-online");
    await page.getByTestId("explore-tabs").getByRole("tab", { name: "ATMs" }).click();
    await expect(page.getByTestId("explore-atm-detail")).toBeVisible();
    await shot("08-atms");
    await page.getByTestId("explore-tabs").getByRole("tab", { name: "Buy Dash" }).click();
    await shot("09-buy");
    await page.getByTestId("explore-tabs").getByRole("tab", { name: "Stores" }).click();
    await page.getByTestId("explore-my-cards").click();
    await expect(page.getByTestId("gift-cards")).toBeVisible();
    await shot("11-my-gift-cards");
  });
}
