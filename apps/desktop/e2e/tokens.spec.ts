import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../src/fixture/tokens";
import { seriousAxeViolations } from "./axe";
import { fixtureUrl, THEMES, trackPageErrors, type Theme } from "./helpers";

// My Profile's Tokens card on the fixture: the wallet's list with each token's balance placed by its
// decimals, a token's sheet with its transfers (or the note that the token keeps none), adding a
// token by its ID with the refusals in plain words, and removing a token the user added.

async function openProfile(page: Page, scenario: string, theme: Theme = "light") {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl(scenario, theme));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "profile" }));
  await page.getByTestId("profile-tokens").waitFor();
  return errors;
}

const row = (page: Page, token: string) => page.locator(`[data-testid=tokens-row][data-token="${token}"]`);

for (const theme of THEMES) {
  test(`tokens ${theme}: balances by decimals, a token's transfers, 0 serious axe issues`, async ({ page }) => {
    const errors = await openProfile(page, "dashpay-tokens", theme);
    await expect(page.getByTestId("tokens-row")).toHaveCount(3);
    await expect(row(page, TOKEN.gem).getByTestId("tokens-row-balance")).toHaveText("12,500");
    await expect(row(page, TOKEN.ticket).getByTestId("tokens-row-balance")).toHaveText("0");
    await expect(row(page, TOKEN.loyalty).getByTestId("tokens-row-balance")).toHaveText("42.5");
    await expect(row(page, TOKEN.loyalty)).toContainText("Added");
    expect(await seriousAxeViolations(page)).toEqual([]);

    await row(page, TOKEN.gem).click();
    const sheet = page.getByTestId("token-sheet");
    await expect(sheet.getByTestId("tokens-transfer")).toHaveCount(3);
    await expect(sheet.getByTestId("tokens-transfer").first()).toHaveAttribute("data-direction", "sent");
    await expect(sheet.getByTestId("tokens-transfer").first()).toContainText("−250");
    await expect(sheet.getByTestId("tokens-transfer").first()).toContainText("Note: Lunch");
    await expect(sheet.getByTestId("token-listed")).toContainText("Default token");
    await expect(sheet.getByTestId("token-remove")).toHaveCount(0);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await sheet.getByTestId("token-close").click();

    await row(page, TOKEN.ticket).click();
    await expect(page.getByTestId("token-history")).toHaveAttribute("data-state", "notKept");
    await expect(page.getByTestId("token-history")).toContainText("doesn't keep a history");
    expect(errors).toEqual([]);
  });
}

test("tokens: a token Platform has no record of stays removable, a failed read offers a retry", async ({ page }) => {
  await openProfile(page, "dashpay-tokens-unreadable");
  await expect(row(page, TOKEN.gone)).toContainText("Unknown token");
  await expect(row(page, TOKEN.gone).getByTestId("tokens-row-balance")).toHaveText("Can't read");
  await row(page, TOKEN.gone).click();
  // Platform has no record of it: said as unreadable, with removal as the way out.
  await expect(page.getByTestId("token-unreadable")).toHaveAttribute("data-reason", "notFound");
  await expect(page.getByTestId("token-unreadable")).toContainText("If you added it by mistake, remove it.");
  await expect(page.getByTestId("token-history")).toHaveCount(0);
  await page.getByTestId("token-remove").click();
  await expect(row(page, TOKEN.gone)).toHaveCount(0);
  await expect(page.getByTestId("tokens-row")).toHaveCount(3);

  await openProfile(page, "dashpay-tokens-unverified");
  await expect(row(page, TOKEN.forged).getByTestId("tokens-row-balance")).toHaveText("Can't read");
  await row(page, TOKEN.forged).click();
  await expect(page.getByTestId("token-unreadable")).toHaveText("Couldn't verify this token's balance. Try again later.");
  await expect(page.getByTestId("token-remove")).toBeVisible();
  await page.getByTestId("token-close").click();

  await openProfile(page, "dashpay-tokens-error");
  await expect(page.getByTestId("profile-tokens")).toHaveAttribute("data-state", "error");
  await expect(page.getByTestId("tokens-retry")).toBeVisible();
  await expect(page.getByTestId("tokens-add")).toBeDisabled();
});

test("tokens: add a token by its ID with the refusals in plain words, then remove it", async ({ page }) => {
  const errors = await openProfile(page, "dashpay-registered");
  await expect(page.getByTestId("tokens-empty")).toContainText("No tokens on the list yet");

  await page.getByTestId("tokens-add").click();
  const input = page.getByTestId("token-add-input");
  const problem = page.getByTestId("token-add-problem");
  await input.fill("not a token");
  await expect(problem).toHaveText("This isn't a token ID.");
  await expect(page.getByTestId("token-add-submit")).toBeDisabled();

  await input.fill("Unknown1111111111111111111111111111111111111");
  await page.getByTestId("token-add-submit").click();
  await expect(problem).toHaveText("Dash Platform has no token with this ID.");

  await input.fill(TOKEN.loyalty);
  await page.getByTestId("token-add-submit").click();
  await expect(page.getByTestId("token-add-sheet")).toHaveCount(0);
  await expect(row(page, TOKEN.loyalty)).toContainText("Loyalty point");
  await expect(row(page, TOKEN.loyalty).getByTestId("tokens-row-balance")).toHaveText("0");

  await page.getByTestId("tokens-add").click();
  await page.getByTestId("token-add-input").fill(TOKEN.loyalty);
  await expect(page.getByTestId("token-add-problem")).toHaveText("This token is already on the list.");
  await page.getByTestId("token-add-cancel").click();

  await row(page, TOKEN.loyalty).click();
  await expect(page.getByTestId("token-listed")).toContainText("Added by you");
  await page.getByTestId("token-remove").click();
  await expect(page.getByTestId("token-sheet")).toHaveCount(0);
  await expect(page.getByTestId("tokens-empty")).toBeVisible();
  expect(errors).toEqual([]);
});
