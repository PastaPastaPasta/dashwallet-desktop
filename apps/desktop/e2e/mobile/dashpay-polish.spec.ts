import { expect, test, type Page } from "@playwright/test";
import { authorize, trackPageErrors } from "../helpers";
import { IDENTITY } from "../../src/fixture/dashpay";
import { fromMore, horizontalOverflow, openPhone, settle, tab } from "./phone";

// The DashPay tab says only what a person needs: no IDs or links on the social screens (Details
// keeps them in a sheet), no question of where a username is paid from, no accept box, no lines
// for what runs on its own, and addresses and balances as the rest of the phone shows them.

async function noOverflow(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

async function toFee(page: Page, label: string) {
  await page.getByTestId("registration-name-field").fill(label);
  await expect(page.getByTestId("registration-next")).toBeEnabled();
  await page.getByTestId("registration-next").tap();
  const decline = page.getByTestId("instant-offer-decline");
  await expect(decline.or(page.getByTestId("registration-fee"))).toBeVisible();
  if (await decline.isVisible()) await decline.tap();
  await expect(page.getByTestId("registration-fee")).toBeVisible();
}

test.describe("joining", () => {
  test("no privacy question: Shielded pays when it can, and Pay with on the fee screen changes it", async ({ page }) => {
    const errors = trackPageErrors(page);
    await openPhone(page, "dashpay-no-identity");
    await tab(page, "contacts");
    await page.getByTestId("join-create").tap();
    await expect(page.getByTestId("registration-name-field")).toBeVisible();
    await expect(page.getByText("Make your username private")).toHaveCount(0);
    await toFee(page, "satoshi42");
    const source = page.getByTestId("registration-source");
    await expect(source).toContainText("Shielded");
    await expect(page.getByTestId("registration-accept")).toHaveCount(0);
    await source.tap();
    const sheet = page.getByTestId("registration-source-sheet");
    await expect(sheet).toBeVisible();
    // Balances read as Home's, the exact amount is the fee screen's.
    for (const balance of await sheet.locator(".pay-with-balance").allTextContents()) expect(balance).not.toMatch(/\.\d{5,}/);
    await sheet.getByTestId("pay-with-core").tap();
    await expect(sheet).toHaveCount(0);
    await expect(source).toContainText("Dash");
    await expect(page.getByTestId("registration-offer")).toBeVisible();
    await expect(page.getByTestId("registration-pay")).toBeEnabled();
    await noOverflow(page);
    expect(errors).toEqual([]);
  });

  test("the name step's Cancel leaves the wizard instead of showing the step it skipped", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity");
    await tab(page, "contacts");
    await page.getByTestId("join-create").tap();
    await expect(page.getByTestId("registration-name-field")).toBeVisible();
    await expect(page.getByTestId("registration-back")).toHaveCount(0);
    await page.getByTestId("registration-cancel").tap();
    await expect(page.getByTestId("join-create")).toBeVisible();
    await expect(page.getByTestId("registration-pay-with")).toHaveCount(0);
  });

  test("on Mainnet, where only the Dash wallet pays, there is no Pay with row", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity-mainnet");
    await tab(page, "contacts");
    await page.getByTestId("join-create").tap();
    await toFee(page, "satoshi42");
    await expect(page.getByTestId("registration-offer")).toBeVisible();
    await expect(page.getByTestId("registration-source")).toHaveCount(0);
  });

  test("the progress screen says it with its stepper; the welcome's one way on is its primary", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity", "dark");
    await tab(page, "contacts");
    await page.getByTestId("join-create").tap();
    await toFee(page, "satoshi42");
    await page.getByTestId("registration-pay").tap();
    await authorize(page);
    const screen = page.getByTestId("registration-screen");
    await expect(page.getByTestId("registration-stepper")).toBeVisible();
    await expect(screen).not.toContainText("Waiting for the network to confirm the payment.");
    await expect(screen).not.toContainText("You can leave this screen.");
    await page.evaluate(() => {
      const d = window.__dwFixture!.world.dashpay.registrations.at(-1)!.draft;
      while (window.__dwFixture!.advanceRegistration(d));
    });
    await expect(screen).toHaveAttribute("data-kind", "done");
    await expect(page.getByTestId("registration-wallet")).toHaveClass(/dash-button-filledBlue/);
  });
});

test.describe("profiles", () => {
  test("My Profile: no link under the code and no ID; Details opens the ID on one line; Share on one line", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    await expect(page.getByTestId("profile-qr").getByTestId("add-contact-qr")).toBeVisible();
    await expect(page.getByTestId("page-profile")).not.toContainText("dashpay://");
    await expect(page.getByTestId("page-profile")).not.toContainText("DashPay ID");
    await expect(page.getByTestId("profile-share")).toHaveText("Share");
    const [edit, share] = await Promise.all(["profile-edit", "profile-share"].map((id) => page.getByTestId(id).boundingBox()));
    expect(Math.abs(edit!.height - share!.height)).toBeLessThan(1);
    await page.getByTestId("profile-details-more").tap();
    const sheet = page.getByTestId("profile-details-more-sheet");
    await expect(sheet.getByTestId("profile-identity").locator(".address-line")).toHaveText(IDENTITY.alice);
    await expect(sheet.getByRole("button", { name: "Copy DashPay ID" })).toBeVisible();
    await noOverflow(page);
  });

  test("Add contact ▸ My QR: the code, with no link under it", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await tab(page, "contacts");
    await page.getByTestId("contacts-add").tap();
    await page.getByTestId("add-contact-tabs-myQr").tap();
    await expect(page.getByTestId("add-contact-qr")).toBeVisible();
    await expect(page.getByTestId("add-contact-qr-link")).toHaveCount(0);
    await expect(page.getByTestId("add-contact-copy-link")).toBeVisible();
  });

  test("Edit Profile: a field's count shows only near its limit", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    await page.getByTestId("profile-edit").tap();
    const count = page.getByTestId("edit-profile-name-count");
    await expect(count).toBeHidden();
    await page.getByTestId("edit-profile-name").fill("A name of twenty-two c");
    await expect(count).toBeVisible();
  });

  test("Edit Profile with an upload host: the picture's sheet picks a photo with the OS picker", async ({ page }) => {
    await openPhone(page, "dashpay-avatar-upload");
    await fromMore(page, "profile");
    await page.getByTestId("profile-edit").tap();
    await page.getByTestId("edit-profile-change").tap();
    const pick = page.getByTestId("edit-profile-file");
    await expect(pick).toBeVisible();
    await expect(pick.locator('input[type="file"]')).toHaveAttribute("accept", "image/*");
  });
});

test.describe("contacts", () => {
  test("the list says nothing of what finishes on its own or can't be acted on", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await tab(page, "contacts");
    await expect(page.getByTestId("contact-row").first()).toBeVisible();
    await expect(page.getByTestId("contacts-setup-hint")).toHaveCount(0);
    await expect(page.getByTestId("contact-chip-unavailable")).toBeHidden();
  });

  test("a contact's page: no DashPay ID on it; a request's Details row opens the ID and the date", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await tab(page, "contacts");
    await page.getByTestId("contact-row").filter({ hasText: "heidi" }).first().tap();
    await expect(page.getByTestId("contact-detail")).not.toContainText("DashPay ID");
    await page.getByTestId("contact-detail-more").tap();
    const sheet = page.getByTestId("contact-detail-more-sheet");
    await expect(sheet).toContainText("DashPay ID");
    await expect(sheet).toContainText("Request received");
    await noOverflow(page);
  });
});

test.describe("the DashPay balance", () => {
  test("Top up: each source's balance as the phone shows balances", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    await page.getByTestId("profile-top-up").tap();
    const sources = page.getByTestId("topup-pay-with");
    await expect(sources).toBeVisible();
    await expect(sources).not.toContainText(/\d\.\d{5,}/);
  });

  test("Withdraw: the address on one line until edited, and no hint lines", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    await page.getByTestId("profile-withdraw").tap();
    const to = page.getByTestId("withdraw-to");
    await expect(to).not.toHaveValue("");
    const line = page.locator(".withdraw-to-line .address-line");
    await expect(line).toBeVisible();
    await expect(line).toHaveText(await to.inputValue());
    expect(await line.evaluate((el) => el.getClientRects().length)).toBe(1);
    const sheet = page.locator(".sheet").last();
    await expect(sheet).not.toContainText("Your own address.");
    await expect(sheet).not.toContainText("Enter an amount first.");
    await to.tap();
    await expect(line).toBeHidden();
    await to.fill("");
    await expect(page.getByTestId("withdraw-next")).toBeDisabled();
    await noOverflow(page);
  });
});

test("the marketplace says nothing once every name is read", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await fromMore(page, "marketplace");
  const check = page.getByTestId("marketplace-check");
  await expect(check).toHaveText(/names checked/);
  await expect(check.locator("p")).toHaveAttribute("data-state", "done");
  // Only the screen reader's line is left: nothing else in it has text.
  const seen = await check.locator("p").evaluate((p) => [...p.childNodes].filter((n) => !(n instanceof HTMLElement && n.classList.contains("sr-only"))).map((n) => n.textContent).join(""));
  expect(seen.trim()).toBe("");
});
