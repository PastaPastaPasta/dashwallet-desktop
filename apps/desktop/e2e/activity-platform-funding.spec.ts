import { expect, test } from "@playwright/test";
import { FIXTURE_NOW } from "../src/fixture/wallet";
import { fixtureUrl, trackPageErrors } from "./helpers";

const LOCK = "ab".repeat(32);
const PENDING = "cd".repeat(32);
const PAYOUT = "ef".repeat(32);

test("Home and Activity show each Core ↔ Platform move once, with the credit on the lock's details", async ({ page }) => {
  const errors = trackPageErrors(page);
  await page.clock.setFixedTime(FIXTURE_NOW);
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("hero").waitFor();
  await page.evaluate(({ lock, pending, payout }) => {
    const fixture = window.__dwFixture!;
    const wallet = fixture.world.wallets[0];
    const platform = fixture.world.pending.platform!;
    const at = Math.floor(Date.now() / 1000) - 60;
    const address = "yPayoutFixtureAddress";
    const status = { kind: "confirmed", confirmations: 6, instantLocked: false, chainLocked: true, maturesIn: null } as const;
    const debit = { txType: "assetLock", category: "platform", recordIndex: 0, status, blockHeight: 1_352_000, fee: 254, address: null, label: null, countsTowardBalance: true, involvesWatchOnly: false } as const;
    wallet.rows.unshift(
      { ...debit, txid: lock, timestamp: at, amount: -2_000_000 },
      { ...debit, txid: pending, timestamp: at - 60, amount: -3_000_000 },
      { ...debit, txid: payout, timestamp: at - 120, txType: "platformTransfer", amount: 5_000_000, fee: null, address },
    );
    const credit = { kind: "fromCore", state: "done", address: platform.receive.address, to: null, expectedDuffs: null, feeCredits: null, mayLand: false, estimated: false } as const;
    platform.activity = [
      { ...credit, id: `fund-${lock}`, at: at + 5, credits: "1980000000" },
      { ...credit, id: `fund-${pending}`, at: at - 55, credits: "2980000000", state: "pending", pendingDispatch: "broadcast" },
      { ...credit, id: "return", at: at - 130, kind: "moveToCore", credits: "5020000000", address: null, to: address, expectedDuffs: 5_000_000 },
      ...platform.activity,
    ];
    const event = { network: fixture.world.launch.network.dirName, walletId: wallet.summary.walletId };
    fixture.emit({ ...event, kind: "historyChanged", txids: [lock, pending, payout] });
    fixture.emit({ ...event, kind: "platform", change: { domain: "platformAddresses" } });
  }, { lock: LOCK, pending: PENDING, payout: PAYOUT });

  const row = page.locator(`[data-txid="${LOCK}"]`);
  for (const screen of ["overview", "tx"]) {
    if (screen === "tx") await page.getByTestId("sidebar-activity").click();
    await page.getByTestId(`${screen}-group-0`).waitFor();
    await expect(row).toContainText("Moved to Platform");
    await expect(row.locator(".tx-row-amount")).not.toContainText("-");
    await expect(page.locator(`[data-txid="${PENDING}"]`)).toContainText("Pending");
    await expect(page.locator(`[data-txid="${PAYOUT}"]`)).toBeVisible();
    await expect(page.locator('[data-txid^="platform:fromCore:"], [data-txid="platform:moveToCore:return"]')).toHaveCount(0);
  }
  await row.click();
  await expect(page.getByTestId("tx-detail-title")).toHaveText("Moved to Platform");
  await expect(page.getByTestId("tx-detail-amount")).toContainText("0.02");
  await expect(page.getByTestId("tx-detail-facts")).toContainText("0.0198");
  await expect(page.getByTestId("tx-detail-facts")).toContainText("Platform address");
  await page.getByTestId("tx-detail-technical").locator("summary").click();
  await expect(page.getByTestId("tx-detail-txid")).toContainText(LOCK);
  await page.keyboard.press("Escape");
  const pending = page.locator(`[data-txid="${PENDING}"]`);
  await pending.click();
  await expect(page.getByTestId("tx-detail-status")).toHaveText("Pending");
  await expect(page.getByTestId("tx-detail-facts")).toContainText("Confirmed");
  await expect(page.getByTestId("tx-detail-platform-credit")).toHaveCount(0);
  await page.evaluate((txid) => {
    const fixture = window.__dwFixture!;
    const platform = fixture.world.pending.platform!;
    platform.activity = platform.activity.map((record) => record.id === `fund-${txid}` ? { ...record, state: "done", credits: "2970000000" } : record);
    fixture.emit({ kind: "platform", network: fixture.world.launch.network.dirName, walletId: fixture.world.wallets[0].summary.walletId, change: { domain: "platformAddresses" } });
  }, PENDING);
  await expect(page.getByTestId("tx-detail-platform-credit")).toContainText("0.0297");
  await expect(page.getByTestId("tx-detail-status")).toHaveText("Confirmed");
  await page.keyboard.press("Escape");
  await expect(pending).toContainText("Moved to Platform");
  await expect(pending).not.toContainText("Pending");
  await expect(page.locator('[data-txid^="platform:fromCore:"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
