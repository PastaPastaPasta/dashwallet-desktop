import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_NOW } from "../src/fixture/wallet";
import { fixtureUrl, trackPageErrors } from "./helpers";

// A transaction's confirmation or InstantSend lock reaches every open view in place: Home's row,
// Activity's row and an open details sheet re-read on the engine's history change, with no
// navigation (#1967). An Unshield's Core side is an asset unlock: it has no inputs, so no
// InstantSend lock settles it and it reads Pending until its block, and Abandon is never offered for
// it (nothing can replace it, and an Abandon frees no coin).

const TXID = "ab".repeat(32);
const ADDR = "yLiveStatusFixtureAddr0000000000";

type Status = { kind: "unconfirmed" | "confirming"; confirmations: number; instantLocked: boolean };
type Kind = "unshield" | "payment";

async function addRow(page: Page, kind: Kind) {
  await page.evaluate(
    ({ txid, addr, kind }) => {
      const f = window.__dwFixture!;
      const w = f.world.wallets[0];
      w.rows.unshift({
        txid,
        recordIndex: 0,
        txType: kind === "unshield" ? "platformTransfer" : "recvWithAddress",
        category: kind === "unshield" ? "platform" : "received",
        status: { kind: "unconfirmed", confirmations: 0, instantLocked: false, chainLocked: false, maturesIn: null },
        timestamp: Math.floor(Date.now() / 1000) - 60,
        blockHeight: null,
        amount: 349_999_810,
        fee: null,
        address: addr,
        label: kind === "unshield" ? "Unshield" : null,
        countsTowardBalance: true,
        involvesWatchOnly: false,
      } as never);
      f.emit({ kind: "historyChanged", network: f.world.launch.network.dirName, walletId: w.summary.walletId, txids: [txid] } as never);
    },
    { txid: TXID, addr: ADDR, kind },
  );
}

/** The engine's block or lock for the row, then its history change. */
async function settle(page: Page, status: Status) {
  await page.evaluate(
    ({ txid, status }) => {
      const f = window.__dwFixture!;
      const w = f.world.wallets[0];
      const row = w.rows.find((r) => r.txid === txid)!;
      row.status = { ...row.status, ...status };
      row.blockHeight = status.confirmations > 0 ? 1_000 : null;
      f.emit({ kind: "historyChanged", network: f.world.launch.network.dirName, walletId: w.summary.walletId, txids: [txid] } as never);
    },
    { txid: TXID, status },
  );
}

const row = (page: Page) => page.locator(`[data-txid="${TXID}"]`);

async function open(page: Page, kind: Kind, where: "home" | "activity") {
  await page.clock.setFixedTime(FIXTURE_NOW);
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("hero").waitFor();
  await addRow(page, kind);
  if (where === "activity") {
    await page.getByTestId("sidebar-activity").click();
    await page.getByTestId("tx-list").waitFor();
  }
  await expect(row(page)).toContainText("Pending");
  await row(page).click();
  const sheet = page.getByTestId("tx-detail");
  await expect(sheet).toContainText("Waiting for confirmation");
  return sheet;
}

for (const where of ["home", "activity"] as const) {
  test(`a pending Unshield offers no Abandon and confirms in place on ${where}`, async ({ page }) => {
    const errors = trackPageErrors(page);
    const sheet = await open(page, "unshield", where);
    // The details' actions read with the status: give them the moment a payment's Abandon takes to show.
    await page.waitForTimeout(500);
    await expect(sheet.getByTestId("tx-abandon")).toHaveCount(0);

    await settle(page, { kind: "confirming", confirmations: 1, instantLocked: false });

    await expect(sheet).toContainText("Confirmed");
    await expect(sheet).not.toContainText("Waiting for confirmation");
    await expect(sheet.getByTestId("tx-abandon")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(row(page)).toBeVisible();
    await expect(row(page)).not.toContainText("Pending");
    expect(errors).toEqual([]);
  });
}

test("an InstantSend lock reaches an open row and details in place, and Abandon goes", async ({ page }) => {
  const errors = trackPageErrors(page);
  const sheet = await open(page, "payment", "home");
  await expect(sheet.getByTestId("tx-abandon")).toBeVisible();

  await settle(page, { kind: "unconfirmed", confirmations: 0, instantLocked: true });

  await expect(sheet).toContainText("InstantSend");
  await expect(sheet.getByTestId("tx-abandon")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(row(page)).toContainText("InstantSend");
  await expect(row(page)).not.toContainText("Pending");
  expect(errors).toEqual([]);
});
