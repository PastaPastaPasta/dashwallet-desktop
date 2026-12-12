import { expect, test } from "@playwright/test";
import { openPhone, settle } from "./phone";

// Home's balance on a phone: CoinJoin's money is one Mixing row while the mixer runs and part of
// Dash once it stops; the total waits for every balance that feeds it; no network says so.

test("a stopped mixer leaves no Mixing or Mixed row: that money is part of Dash, and the total is unchanged", async ({ page }) => {
  await openPhone(page, "coinjoin-resume", "light", "&coinjoin=on");
  await settle(page);
  const breakdown = page.getByTestId("hero-breakdown");
  await expect(breakdown.getByTestId("breakdown-core")).toBeVisible();
  await expect(breakdown.getByTestId("breakdown-mixing")).toHaveCount(0);
  await expect(breakdown.getByTestId("breakdown-mixed")).toHaveCount(0);
  await expect(page.getByText("Mixing stopped", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("hero-amount")).toHaveText(/32\.34/);
  await expect(breakdown.getByTestId("breakdown-core")).toContainText("30.69");
});

test("a running mixer is one Mixing row holding what CoinJoin has", async ({ page }) => {
  await openPhone(page, "coinjoin-mixing", "light", "&coinjoin=on");
  await settle(page);
  const breakdown = page.getByTestId("hero-breakdown");
  await expect(breakdown.getByTestId("breakdown-mixing")).toContainText("30.19");
  await expect(breakdown.getByTestId("breakdown-mixed")).toHaveCount(0);
  await expect(breakdown.getByTestId("breakdown-core")).toContainText("0.20");
});

test("the total shows no number until Shielded is read, then the whole of it", async ({ page }) => {
  await openPhone(page, "funded", "light", "&hold=shielded_status");
  const hero = page.getByTestId("hero-amount");
  await expect(hero).toHaveAttribute("data-settling", "");
  await expect(hero).toHaveAccessibleName("Loading…");
  await expect(hero).not.toHaveText(/\d/);
  const band = (await page.getByTestId("hero-band").boundingBox())!.height;
  await page.evaluate(() => window.__dwFixture!.release("shielded_status"));
  await expect(hero).not.toHaveAttribute("data-settling");
  await expect(hero).toHaveText(/32\.04/);
  expect((await page.getByTestId("hero-band").boundingBox())!.height).toBe(band);
});

for (const os of ["ios", "android"] as const) {
  test(`${os}: no peers says No connection, not syncing`, async ({ page }) => {
    await openPhone(page, "funded", "light", "&offline=1", os);
    await settle(page);
    await expect(page.getByTestId("hero-sync")).toHaveText("No connection");
    await expect(page.getByTestId("hero-sync-line")).toHaveText("No connection");
    await expect(page.getByText(/^Syncing/)).toHaveCount(0);
  });
}

test("the device going offline says No connection at once, and coming back clears it", async ({ page, context }) => {
  await openPhone(page, "funded");
  await settle(page);
  await expect(page.getByTestId("hero-sync")).toHaveCount(0);
  await context.setOffline(true);
  await expect(page.getByTestId("hero-sync")).toHaveText("No connection");
  await context.setOffline(false);
  await expect(page.getByTestId("hero-sync")).toHaveCount(0);
});

test("Home's frequent contacts need three to show, and each name is whole", async ({ page }) => {
  await openPhone(page, "dashpay-history-contacts");
  await settle(page);
  await expect(page.locator(".tx-row").first()).toBeVisible();
  await expect(page.getByTestId("home-frequent")).toHaveCount(0);
  await openPhone(page, "dashpay-frequent-many");
  await settle(page);
  const names = page.getByTestId("home-frequent").locator(".pay-frequent-name");
  await expect(names.first()).toBeVisible();
  expect(await names.count()).toBeGreaterThanOrEqual(3);
  for (const name of await names.all()) expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a balance that cannot be read yet is not waited for: watch-only, mixing-only and locked Shielded accounts leave the total at once", async ({ page }) => {
  for (const scenario of ["shielded-watch-only", "shielded-mixing-only", "shielded-locked"]) {
    await openPhone(page, scenario);
    await settle(page);
    const hero = page.getByTestId("hero-amount").or(page.getByTestId("lock-screen"));
    await expect(hero.first()).toBeVisible();
    if (await page.getByTestId("hero-amount").isVisible()) await expect(page.getByTestId("hero-amount"), scenario).not.toHaveAttribute("data-settling");
  }
});

test("the total waits 30 s at most for a read that does not answer, then shows what is known", async ({ page }) => {
  await page.clock.install();
  await openPhone(page, "funded", "light", "&hold=shielded_status");
  const hero = page.getByTestId("hero-amount");
  await expect(hero).toHaveAttribute("data-settling", "");
  await page.clock.runFor(31_000);
  await expect(hero).not.toHaveAttribute("data-settling");
  await expect(hero).toHaveText(/\d/);
});
