import { expect, test } from "@playwright/test";
import { authorize, fixtureUrl, openTransfer } from "./helpers";
import { run } from "./transfer";

// Home's total while money moves between the wallet's own balances, on the fixture: a lock's coins
// leave the Dash wallet once proved and the total keeps them in flight; a move back to the Dash wallet
// arrives there as pending. Nothing reads higher or lower than the money the wallet holds.

const FUNDED = "32.04698287 tDASH";

test("a move from Shielded to the Dash wallet keeps the total: it arrives as Dash pending", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light"));
  const hero = page.getByTestId("hero-amount");
  await expect(hero).toHaveAccessibleName(FUNDED);
  await openTransfer(page, "shieldedToCore");
  await page.getByTestId("transfer-amount").fill("0.5");
  await page.getByTestId("transfer-continue").click();
  await page.getByTestId("shielded-go").click();
  await authorize(page);
  await page.getByTestId("shielded-done").click();
  await expect(page.getByTestId("breakdown-core")).toContainText("0.70 pending");
  // Only the move's fee (0.00275191) left the wallet; on the base the total dropped to 31.54.
  await expect(hero).toHaveAccessibleName("32.04423096 tDASH");
});

test("a proved lock on its way to Platform or Shielded is counted once", async ({ page }) => {
  for (const scenario of ["paddr-fund-resume-ended", "shielded-syncing-pending"]) {
    await page.goto(fixtureUrl(scenario, "light"));
    await expect(page.getByTestId("breakdown-core")).toContainText("29.89");
  }
  await page.goto(fixtureUrl("paddr-fund-resume-ended", "light"));
  await expect(page.getByTestId("hero-amount")).toHaveAccessibleName(FUNDED);
});

const duffsOf = (name: string | null) => Math.round(Number((name ?? "").replace(/[^\d.]/g, "")) * 1e8);

// The four routes the engine reports apart (`incoming_transfers`): held on their way, Home's total keeps the
// money and the destination says pending; landed, it is in the destination and the total is unchanged.
for (const [route, to] of [["platformToCore", "core"], ["platformToShielded", "shielded"], ["shieldedToPlatform", "platform"], ["shieldedToCore", "core"]] as const) {
  test(`${route}: on its way, the total keeps it and ${to} says pending; landed, nothing moves`, async ({ page }) => {
    await page.goto(fixtureUrl("funded", "light"));
    const hero = page.getByTestId("hero-amount");
    await expect(hero).toHaveAccessibleName(FUNDED);
    await page.evaluate(() => window.__dwFixture!.deferArrivals());
    await run(page, route);
    await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "home" }));
    const arriving = await page.evaluate(() => window.__dwFixture!.world.incoming!.arrivals.reduce((sum, a) => sum + a.transfer.duffs, 0));
    expect(arriving).toBeGreaterThan(0);
    // The destination's caption counts what is on its way (Dash's adds it to the 0.20 still confirming).
    const caption = page.getByTestId(`breakdown-${to}`);
    await expect(caption).toContainText("pending");
    const pendingShown = async () => duffsOf(/([\d.,]+) pending/.exec(await caption.innerText())?.[1] ?? "0");
    await expect.poll(pendingShown).toBeGreaterThanOrEqual(Math.floor(((to === "core" ? 20_000_000 : 0) + arriving) / 1_000_000) * 1_000_000);
    const held = duffsOf(await hero.innerText());
    // Only the move's fees left the wallet.
    expect(duffsOf(FUNDED) - held).toBeGreaterThanOrEqual(0);
    expect(duffsOf(FUNDED) - held).toBeLessThan(1_000_000);
    const reads = () => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "incoming_transfers").length);
    const before = await reads();
    await page.evaluate(() => window.__dwFixture!.landIncoming());
    // Landed: the list is read again after the destination's new reading, and the total has not moved.
    await expect.poll(reads).toBeGreaterThan(before);
    if (to !== "core") await expect(caption).not.toContainText("pending");
    await expect.poll(async () => duffsOf(await hero.innerText())).toBe(held);
    await page.waitForTimeout(300);
    expect(duffsOf(await hero.innerText())).toBe(held);
  });
}
