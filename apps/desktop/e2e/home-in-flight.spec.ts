import { expect, test } from "@playwright/test";
import { authorize, fixtureUrl, openTransfer } from "./helpers";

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
