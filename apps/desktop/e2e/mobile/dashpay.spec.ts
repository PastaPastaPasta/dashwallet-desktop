import { expect, test, type Page } from "@playwright/test";
import { authorize, trackPageErrors } from "../helpers";
import { fromMore, horizontalOverflow, openPhone, settle, tab } from "./phone";

// DashPay on a phone: a contact and Add contact as pages of their own over the list, requests
// answered from their row, Join DashPay's pitch, wizard and progress, the identity card and the
// notifications. Every screen fits the phone's width.

async function noOverflow(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

/** The point is inside the viewport, above the tab bar. */
async function inThumbReach(page: Page, testId: string) {
  const box = (await page.getByTestId(testId).boundingBox())!;
  const bar = (await page.getByTestId("tab-bar").boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 0.5);
  expect(box.height).toBeGreaterThanOrEqual(44);
}

test("a contact opens as a page over the list; back, and the system's back, return to it", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  await expect(page.getByTestId("contacts-pane")).toHaveCount(0);
  await noOverflow(page);
  await page.getByTestId("contacts-group-contacts").getByTestId("contact-row").first().tap();
  await expect(page.locator(".pushed-pane")).toBeVisible();
  // The page names the person once, in its header; the top bar keeps only back.
  await expect(page.getByTestId("compact-title")).toHaveText("");
  await expect(page.locator("#contact-detail-name")).toHaveText("Bob Builder");
  await expect(page.getByTestId("contact-pay")).toBeVisible();
  await expect(page.getByTestId("contact-activity-row").first()).toBeVisible();
  await noOverflow(page);
  await page.getByTestId("compact-back").tap();
  await expect(page.locator(".pushed-pane")).toHaveCount(0);
  await expect(page.getByTestId("compact-bell")).toBeVisible();
  await page.getByTestId("contacts-group-contacts").getByTestId("contact-row").first().tap();
  await expect(page.locator(".pushed-pane")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".pushed-pane")).toHaveCount(0);
  await expect(page.getByTestId("page-contacts")).toBeVisible();
  expect(errors).toEqual([]);
});

test("Pay on a contact's page opens Send to that contact", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  await page.getByTestId("contacts-group-contacts").getByTestId("contact-row").first().tap();
  await page.getByTestId("contact-pay").tap();
  await expect(page.getByTestId("page-pay")).toBeVisible();
  await expect(page.locator(".pushed-pane")).toHaveCount(0);
});

test("Add contact is a page with Search, Scan and My QR; back closes it", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  await page.getByTestId("contacts-add").tap();
  await expect(page.getByTestId("compact-title")).toHaveText("Add a New Contact");
  await expect(page.getByTestId("add-contact-close")).toBeHidden();
  await page.getByTestId("add-contact-tabs-myQr").tap();
  await expect(page.getByTestId("add-contact-qr")).toBeVisible();
  await noOverflow(page);
  await page.getByTestId("compact-back").tap();
  await expect(page.getByTestId("add-contact")).toHaveCount(0);
});

test("a request is answered from its row with a tick and a cross that name the person", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  const requests = page.getByTestId("contacts-group-requests");
  const accept = requests.getByRole("button", { name: "Accept Grace Hopper" });
  const ignore = requests.getByRole("button", { name: "Ignore Grace Hopper" });
  for (const b of [accept, ignore]) {
    const box = (await b.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  // The name keeps its line beside them.
  const name = requests.getByTestId("contact-row").filter({ hasText: "Grace Hopper" }).locator(".contact-row-name");
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await accept.tap();
  const grant = page.getByTestId("grant-sheet");
  if (await grant.isVisible().catch(() => false)) await authorize(page);
  await expect(requests.getByText("Grace Hopper")).toHaveCount(0);
});

test("Join DashPay: the pitch, the cost in one line, and Create pinned in reach; Shielded funds that are ready need no card", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openPhone(page, "dashpay-no-identity");
  await tab(page, "contacts");
  await expect(page.getByTestId("join-intro")).toBeVisible();
  await expect(page.getByTestId("join-cost")).toHaveText(/^A username costs about [\d.]+ tDASH; names the network votes on cost more\.$/);
  await inThumbReach(page, "join-create");
  await expect(page.getByTestId("join-shielded-readiness")).toHaveAttribute("data-ready", "true");
  await expect(page.getByTestId("join-shielded-readiness")).toBeHidden();
  await noOverflow(page);
  expect(errors).toEqual([]);
});

test("the wizard: the name with its live checks, the cost, then the three steps under way", async ({ page }) => {
  await openPhone(page, "dashpay-no-identity");
  await tab(page, "contacts");
  await page.getByTestId("join-create").tap();
  await page.getByTestId("pay-with-core").getByRole("radio").check();
  await inThumbReach(page, "registration-next");
  await page.getByTestId("registration-next").tap();
  const mix = page.getByTestId("mix-dash-first-continue");
  await expect(mix.or(page.getByTestId("registration-name-field"))).toBeVisible();
  if (await mix.isVisible()) await mix.tap();
  const field = page.getByTestId("registration-name-field");
  await field.fill("satoshi-fan");
  await expect(page.getByTestId("registration-availability")).toHaveAttribute("data-tone", "ok");
  await expect(page.getByTestId("registration-rules").locator('[data-passed="true"]')).toHaveCount(5);
  await noOverflow(page);
  await page.getByTestId("registration-next").tap();
  const decline = page.getByTestId("instant-offer-decline");
  await expect(decline.or(page.getByTestId("registration-fee"))).toBeVisible();
  if (await decline.isVisible()) await decline.tap();
  await expect(page.getByTestId("registration-fee")).toBeVisible();
  await noOverflow(page);
  await page.getByTestId("registration-accept").check();
  await page.getByTestId("registration-pay").tap();
  await authorize(page);
  const stepper = page.getByTestId("registration-stepper");
  await expect(stepper).toBeVisible();
  await expect(stepper.locator("li")).toHaveCount(3);
  await expect(stepper.locator('[aria-current="step"]')).toHaveAttribute("data-state", "current");
  await noOverflow(page);
});

for (const os of ["ios", "android"] as const) {
  test(`a passphrase sheet that opens after a background step starts on ${os === "ios" ? "the dialog: iOS types only into a tapped field" : "its field"}`, async ({ page }) => {
    test.skip(test.info().project.name.startsWith(os === "ios" ? "android" : "iphone"), "one phone per variant");
    await openPhone(page, "dashpay-no-identity", "light", "&unlock=passphrase", os);
    await tab(page, "contacts");
    await page.getByTestId("join-create").tap();
    await page.getByTestId("pay-with-core").getByRole("radio").check();
    await page.getByTestId("registration-next").tap();
    const mix = page.getByTestId("mix-dash-first-continue");
    await expect(mix.or(page.getByTestId("registration-name-field"))).toBeVisible();
    if (await mix.isVisible()) await mix.tap();
    await page.getByTestId("registration-name-field").fill("satoshi-fan");
    await expect(page.getByTestId("registration-availability")).toHaveAttribute("data-tone", "ok");
    await page.getByTestId("registration-next").tap();
    const decline = page.getByTestId("instant-offer-decline");
    await expect(decline.or(page.getByTestId("registration-fee"))).toBeVisible();
    if (await decline.isVisible()) await decline.tap();
    await page.getByTestId("registration-accept").check();
    // The grant's sheet opens once the engine answers: here after the tap has been handled.
    const release = await page.evaluateHandle(() => window.__dwFixture!.hold("payment_authentication"));
    await page.getByTestId("registration-pay").tap();
    await page.waitForTimeout(300);
    await release.evaluate((resume) => resume());
    const sheet = page.getByTestId("grant-sheet");
    const field = sheet.locator("input[type=password]");
    await expect(field).toBeVisible();
    if (os === "ios") {
      await expect(field).not.toBeFocused();
      await expect(sheet).toBeFocused();
      await field.tap();
    }
    await expect(field).toBeFocused();
    await authorize(page);
    await expect(page.getByTestId("registration-stepper")).toBeVisible();
  });
}

test("a registration under way shows its steps again after leaving and coming back", async ({ page }) => {
  await openPhone(page, "dashpay-registering");
  await tab(page, "contacts");
  await expect(page.getByTestId("registration-stepper")).toBeVisible();
  await tab(page, "home");
  await tab(page, "contacts");
  await expect(page.getByTestId("registration-stepper").locator('[aria-current="step"]')).toBeVisible();
});

test("My Profile is an identity card: the code that adds you, then Edit, Share and Connect", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await fromMore(page, "profile");
  await expect(page.getByTestId("profile-qr").getByTestId("add-contact-qr")).toBeVisible();
  for (const id of ["profile-edit", "profile-share", "profile-connect-app", "profile-top-up", "profile-withdraw"]) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(box.height, id).toBeGreaterThanOrEqual(44);
  }
  await noOverflow(page);
});

test("Notifications: requests answered in place, an event opens its contact's page", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await page.getByTestId("compact-bell").tap();
  await expect(page.getByTestId("notifications-requests").getByRole("button", { name: "Accept heidi" })).toBeVisible();
  await expect(page.getByTestId("notifications-new").locator(".bell-row.is-new").first()).toBeVisible();
  await noOverflow(page);
  await page.getByTestId("notifications-earlier").getByTestId("bell-event").filter({ hasText: "Carol" }).first().locator("button").tap();
  await expect(page.getByTestId("page-contacts")).toBeVisible();
  await expect(page.locator("#contact-detail-name")).toHaveText("Carol");
});

test("a contact's page holds the list under it inert, keeps its edits across a rotation, and gives focus back", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await tab(page, "contacts");
  const row = page.getByTestId("contacts-group-contacts").getByTestId("contact-row").first();
  await row.tap();
  await expect(page.getByTestId("contacts-list")).toHaveJSProperty("inert", true);
  const alias = page.getByTestId("contact-alias");
  await alias.fill("Bobby");
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 1000, height: size.height });
  await expect(page.locator("html")).not.toHaveAttribute("data-layout", "compact");
  await expect(alias).toHaveValue("Bobby");
  await expect(page.getByTestId("contacts-list")).toHaveJSProperty("inert", false);
  await page.setViewportSize(size);
  await expect(page.locator(".pushed-pane")).toBeVisible();
  await expect(alias).toHaveValue("Bobby");
  await page.getByTestId("compact-back").tap();
  await expect(page.getByTestId("contacts-list")).toHaveJSProperty("inert", false);
  await expect(row).toBeFocused();
});
