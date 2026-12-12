import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_NOW } from "../../src/fixture/wallet";
import { trackPageErrors } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, pickDate, settle } from "./phone";

// The expert screens as phone screens: Governance's rows and stacked sheets, Repair by date with
// Reset behind Advanced, PSBT without files, Coin Selection's pills, CoinJoin's keypad, Swap's coin
// sheet and two-button review, a gift card's page, WalletConnect's words.

async function noSideways(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

/** The document is never taller than the screen: only the page scrolls, under a fixed top bar. */
async function documentFits(page: Page) {
  const { height, inner } = await page.evaluate(() => ({ height: document.documentElement.scrollHeight, inner: innerHeight }));
  expect(height).toBeLessThanOrEqual(inner);
}

async function governance(page: Page) {
  await page.clock.setFixedTime(FIXTURE_NOW);
  await openPhone(page, "governance");
  await fromMore(page, "masternodes");
  await page.getByTestId("masternodes-tabs-governance").tap();
  await page.getByTestId("governance-clock").waitFor();
}

test("Governance keeps its top bar, its tabs on one line, and its rows whole", async ({ page }) => {
  const errors = trackPageErrors(page);
  await governance(page);
  await settle(page);
  await documentFits(page);
  await expect(page.getByTestId("compact-back")).toBeInViewport();
  for (const id of ["myMasternodes", "governance", "names"]) expect((await page.getByTestId(`masternodes-tabs-${id}`).boundingBox())!.height).toBeLessThan(48);
  const row = page.getByTestId("proposal-row-translations-2027");
  const sub = row.locator(".mg-row-sub");
  await expect(sub).toContainText("seen voting");
  expect(await sub.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const bars = await page.getByTestId("proposal-list").locator(".mg-votebar").evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.right)].join();
  }));
  expect(new Set(bars).size).toBe(1);
  await noSideways(page);
  expect(errors).toEqual([]);
});

test("Vote opens over the proposal as the next screen, and closing it shows the proposal again", async ({ page }) => {
  await governance(page);
  await page.getByTestId("proposal-row-dash-incubator-nov").tap();
  const detail = page.getByTestId("proposal-detail-sheet");
  await detail.waitFor();
  await page.getByTestId("proposal-vote").tap();
  const vote = page.getByTestId("vote-sheet");
  await vote.waitFor();
  await settle(page);
  const [under, over] = [(await detail.boundingBox())!, (await vote.boundingBox())!];
  expect(over.y).toBeLessThanOrEqual(under.y + 1);
  expect(over.height).toBeGreaterThanOrEqual(under.height - 1);
  await page.goBack();
  await expect(vote).toHaveCount(0);
  await expect(detail).toBeVisible();
});

test("a contested username opens in a sheet, not under the list", async ({ page }) => {
  await page.clock.setFixedTime(FIXTURE_NOW);
  await openPhone(page, "names-vote-mixed");
  await fromMore(page, "masternodes");
  await page.getByTestId("masternodes-tabs-names").tap();
  await page.getByTestId("names-list").waitFor();
  await expect(page.getByTestId("name-pane")).toHaveCount(0);
  await page.locator("[data-testid^='name-row-']").first().tap();
  await expect(page.getByTestId("name-detail-sheet").getByTestId("name-pane-lead")).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("name-detail-sheet")).toHaveCount(0);
});

test("Repair rescans from a plain choice and shows the block it starts at", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page);
  await fromMore(page, "tools-repair");
  await page.getByTestId("repair-rescan-choices").waitFor();
  await expect(page.getByTestId("repair-rescan-height")).toHaveCount(0);
  await page.getByTestId("repair-from-month").tap();
  await expect(page.getByTestId("repair-rescan-start")).toContainText(/Starts at block [\d,]+/);
  await page.getByTestId("repair-from-date").tap();
  await expect(page.getByTestId("repair-rescan-start-button")).toBeDisabled();
  await pickDate(page, "repair-rescan-day", "2026-09-01");
  await expect(page.getByTestId("repair-rescan-start")).toContainText(/Starts at block [\d,]+, around/);
  await page.getByTestId("repair-rescan-start-button").tap();
  await expect(page.getByTestId("repair-progress")).toBeVisible();
  await noSideways(page);
  expect(errors).toEqual([]);
});

test("Repair keeps Reset chain data behind Advanced, and asks before it resets", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-repair");
  const reset = page.getByTestId("repair-reset-chain");
  await expect(reset).toBeHidden();
  await expect(page.getByTestId("repair-drop-unconfirmed")).toHaveText("Remove unconfirmed transactions");
  await page.getByTestId("repair-advanced").tap();
  await expect(page.getByTestId("repair-advanced-sheet")).toBeVisible();
  await expect(reset).toHaveText("Reset chain data and resync");
  await reset.tap();
  await expect(page.getByTestId("repair-confirm")).toContainText("downloads them again");
  await page.getByTestId("repair-confirm-cancel").tap();
  await expect(page.getByTestId("repair-confirm")).toHaveCount(0);
});

test("Repair sets the wallet's start from the day it was made", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-repair");
  const save = page.getByTestId("repair-birth-save");
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeDisabled();
  await pickDate(page, "repair-birth-day", "2026-01-15");
  await expect(page.getByTestId("repair-birth-start")).toContainText(/Starts at block [\d,]+/);
  await save.tap();
  await expect(page.getByTestId("repair-outcome")).toContainText("birth height is now");
});

test("Repair's block height takes the date's place, so nothing under it moves", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-repair");
  const save = page.getByTestId("repair-birth-save");
  await save.scrollIntoViewIfNeeded();
  const before = (await save.boundingBox())!.y;
  await page.getByTestId("repair-birth-by-height").tap();
  await expect(page.getByTestId("repair-birth-day")).toHaveCount(0);
  await page.getByTestId("repair-birth-height").fill("1200000");
  await expect(page.getByTestId("repair-birth-start")).toContainText("Starts at block 1,200,000");
  expect((await save.boundingBox())!.y).toBe(before);
  await page.getByTestId("repair-birth-by-height").tap();
  await expect(page.getByTestId("repair-birth-height")).toHaveCount(0);
  await expect(save).toBeDisabled();
});

test("PSBT on a phone: no file button, no coming-soon card, phone words for its actions", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-psbt");
  await page.getByTestId("psbt-paste").waitFor();
  await expect(page.getByTestId("psbt-open-file")).toHaveCount(0);
  await expect(page.getByTestId("psbt-external-signer-not-yet")).toBeHidden();
  await page.getByTestId("psbt-paste").fill(Buffer.from("psbt\xffunsigned", "latin1").toString("base64"));
  await page.getByTestId("psbt-load-text").tap();
  await expect(page.getByTestId("psbt-lines")).not.toContainText("*");
  await expect(page.getByTestId("psbt-sign")).toHaveText("Sign");
  await expect(page.getByTestId("psbt-copy")).toHaveText("Copy");
  await expect(page.getByTestId("psbt-save")).toHaveCount(0);
  await noSideways(page);
});

test("Information and Peers show what the wallet knows, without rows that only say why not", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-information");
  await page.getByTestId("tools-information").waitFor();
  await expect(page.getByTestId("information-network")).toContainText("Testnet");
  await expect(page.getByTestId("information-network")).not.toContainText("Local Addresses");
  await expect(page.getByTestId("tools-information")).not.toContainText("Requires full-node");
  await expect(page.getByTestId("tools-information")).not.toContainText("User Agent");
  // The fixture verifies Platform with the keys SPV verified: a phone has no DashPay card to show.
  await expect(page.getByTestId("information-dashpay")).toHaveCount(0);
  await page.goBack();
  // Before masternode sync, the trusted service: a phone keeps that warning and nothing else of the card.
  await openPhone(page, "dashpay-info-fallback");
  await fromMore(page, "tools-information");
  await expect(page.getByTestId("information-dashpay")).toContainText("Trusted service");
  await expect(page.getByTestId("information-dashpay-sync-now")).toHaveCount(0);
  await expect(page.getByTestId("information-dashpay")).not.toContainText("loop");
  await page.goBack();
  await fromMore(page, "tools-peers");
  await page.getByTestId("peers-table").waitFor();
  await expect(page.getByTestId("peers-administration")).toBeHidden();
});

test("Coin Selection's pills fit the screen in phone words", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "tools-coinSelection");
  await page.getByTestId("coin-table").waitFor();
  await expect(page.getByTestId("coins-mode-list")).toHaveText("All coins");
  await expect(page.getByTestId("coins-mode-tree")).toHaveText("By address");
  await expect(page.getByTestId("coins-toggle-locks")).toBeHidden();
  const width = page.viewportSize()!.width;
  for (const id of ["coins-coinjoin", "coins-select-all"]) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  await page.getByTestId("coins-mode-tree").tap();
  await noSideways(page);
});

test("CoinJoin's amount is typed on the app's keypad, and its status reads plainly", async ({ page }) => {
  await openPhone(page, "coinjoin-mixing");
  await fromMore(page, "coinJoin");
  await expect(page.getByTestId("coinjoin-status")).toContainText("Waiting for other people to mix with.");
  await page.getByTestId("mix-amount-amount").tap();
  await expect(page.getByTestId("amount-keypad")).toBeVisible();
  await page.getByTestId("amount-key-1").tap();
  await expect(page.getByTestId("mix-amount-amount")).toHaveValue("1");
});

test("Swap picks the coin in a sheet, and its review is one row of two buttons", async ({ page }) => {
  await openPhone(page, "funded", "light", "&network=mainnet");
  await fromMore(page, "swap");
  await page.getByTestId("dex-start-sell").tap();
  await expect(page.locator(".page-swap .dex-asset-list")).toHaveCount(0);
  await page.getByTestId("dex-asset-fold").tap();
  const sheet = page.getByTestId("dex-asset-fold-sheet");
  await sheet.getByLabel("Search coins").fill("eth");
  await sheet.getByTestId("dex-asset-ETH.ETH").tap();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("dex-asset-fold")).toContainText("ETH");
  await page.getByTestId("dex-sell-amount").fill("1.5");
  await page.getByTestId("dex-sell-dry-quote").waitFor();
  await page.getByTestId("dex-sell-next-dest").tap();
  await page.getByTestId("dex-sell-address").fill("0x52908400098527886E0F7030069857D2E4169EE7");
  await page.getByTestId("dex-sell-next-review").tap();
  await page.getByTestId("dex-sell-summary-line").waitFor();
  const bar = page.locator(".action-bar").filter({ has: page.getByTestId("dex-sell-confirm") });
  const shown = bar.locator(".dash-button:visible");
  await expect(shown).toHaveCount(2);
  const [back, confirm] = [(await shown.nth(0).boundingBox())!, (await shown.nth(1).boundingBox())!];
  expect(Math.abs(back.y - confirm.y)).toBeLessThan(2);
  expect(back.x).toBeLessThan(confirm.x);
  await noSideways(page);
});

test("WalletConnect's request says what the app may do in words, not method IDs", async ({ page }) => {
  await openPhone(page, "funded", "light", "&network=testnet");
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-walletconnect-toggle").check();
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "walletConnect");
  await expect(page.getByTestId("walletconnect-sessions")).toContainText("No apps connected yet.");
  await page.getByTestId("walletconnect-uri").fill(`wc:${"ab".repeat(32)}@2?relay-protocol=irn&symKey=${"cd".repeat(32)}`);
  await page.getByTestId("walletconnect-pair").tap();
  const sheet = page.getByTestId("walletconnect-proposal-sheet");
  await expect(sheet.getByTestId("wc-proposal-methods")).toContainText("See your public username");
  await expect(sheet.getByTestId("wc-proposal-methods").locator(".mono")).toHaveCount(0);
  await expect(sheet.getByTestId("wc-proposal-icon")).toHaveCount(0);
});

test("CoinJoin is off on a phone until its user turns it on", async ({ page }) => {
  await openPhone(page);
  await fromMore(page, "settings-coinjoin");
  await expect(page.getByTestId("settings-coinjoin-enabled")).not.toBeChecked();
  await openPhone(page, "funded", "light", "&coinjoin=on");
  await fromMore(page, "settings-coinjoin");
  await expect(page.getByTestId("settings-coinjoin-enabled")).toBeChecked();
});
