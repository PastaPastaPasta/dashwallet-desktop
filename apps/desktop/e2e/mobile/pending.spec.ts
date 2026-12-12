import { expect, test } from "@playwright/test";
import { confirmPrompt, openPhone, settle } from "./phone";

// A transfer on its way to Shielded or Platform is pending: on its balance row and in history, never
// a card. The wallet finishes it by itself once its lock is proved; only what needs the user asks.

const NO_CARD = /unfinished|locked to add|not applied/i;

test.describe("a transfer on its way is pending", () => {
  test("Shielded's row says pending, history titles it To Shielded, and Home has no card", async ({ page }) => {
    await openPhone(page, "home-pending-shield");
    await expect(page.getByTestId("breakdown-shielded")).toContainText(/1(\.0+)? .*pending|pending/);
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).toHaveText(/^1(\.0+)? ?\S* pending$/);
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(NO_CARD);
    const row = page.locator(".tx-row", { hasText: "To Shielded" }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText("Pending");
    await expect(page.locator("main")).not.toContainText(/^Sent$/m);
  });

  test("Platform's row says pending for an add on its way", async ({ page }) => {
    await openPhone(page, "home-pending-fund");
    await expect(page.getByTestId("breakdown-platform").locator(".breakdown-subtitle")).toHaveText(/pending$/);
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    await expect(page.locator(".tx-row", { hasText: "To Platform" }).first()).toContainText("Pending");
  });

  test("the wallet finishes it by itself once the lock is proved: no button, no prompt, no shift", async ({ page }) => {
    await page.clock.install();
    await openPhone(page, "home-pending-shield-auto");
    const caption = page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle");
    await expect(caption).toHaveText(/pending$/);
    const amount = await page.getByTestId("breakdown-shielded").locator(".breakdown-amount").first().innerText();
    const box = await page.getByTestId("hero-breakdown").boundingBox();
    // The lock's proof lands at 2 s; the wallet reads the list again within its poll.
    await page.clock.runFor(20_000);
    await expect(caption).not.toHaveText(/pending/);
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-amount").first()).not.toHaveText(amount);
    await expect(page.getByTestId("grant-sheet")).toHaveCount(0);
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    expect((await page.getByTestId("hero-breakdown").boundingBox())?.height).toBe(box?.height);
  });

  test("where every payment asks, the Shielded sheet's Finish asks; Home asks nothing by itself", async ({ page }) => {
    await openPhone(page, "home-pending-shield-ask");
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).toHaveText(/pending$/);
    await page.waitForTimeout(500);
    await expect(page.getByTestId("grant-sheet")).toHaveCount(0);
    await page.getByTestId("breakdown-shielded").tap();
    await settle(page);
    const sheet = page.getByTestId("balance-info-sheet");
    await expect(sheet.getByTestId("pending-row")).toHaveAttribute("data-state", "needsUser");
    await expect(sheet.getByTestId("pending-finish")).toBeVisible();
  });

  test("a finish that failed asks for attention in one line with Try again", async ({ page }) => {
    await openPhone(page, "home-pending-failed");
    const line = page.getByTestId("pending-failed");
    await expect(line).toBeVisible();
    await expect(line).toContainText("Couldn't add");
    await expect(page.getByTestId("pending-failed-action")).toHaveText("Try again");
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).not.toHaveText(/pending/);
  });

  test("a restore's lock is pending on its row, and its sheet offers Finish", async ({ page }) => {
    await openPhone(page, "recovery-one");
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).toHaveText(/pending$/);
    await expect(page.getByTestId("transfer-attention")).toHaveCount(0);
    await page.getByTestId("breakdown-shielded").tap();
    await settle(page);
    await page.getByTestId("balance-info-sheet").getByTestId("unfinished-finish").tap();
    // A restored lock's destination is reviewed before its grant.
    await page.getByTestId("restore-to-self").tap();
    await confirmPrompt(page, "grant-sheet");
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).not.toHaveText(/pending/, { timeout: 15_000 });
  });
});

test.describe("a two-step payment is one pending payment", () => {
  test("Home shows it as a pending row To the recipient, no card, and its sheet opens from the row", async ({ page }) => {
    await openPhone(page, "two-step-ready");
    await expect(page.getByTestId("pay-routes")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/two-step|unfinished/i);
    const row = page.locator('[data-txid="route:route-1"]');
    await expect(row).toContainText("Pending");
    await row.tap();
    await settle(page);
    await expect(page.getByTestId("route-sheet").getByTestId("route-sheet-finish")).toBeVisible();
    await expect(page.getByTestId("route-sheet").getByTestId("route-sheet-cancel")).toBeVisible();
  });
});
