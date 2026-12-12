import { expect, test, type Page } from "@playwright/test";
import { authorize, trackPageErrors } from "../helpers";
import { IDENTITY } from "../../src/fixture/dashpay";
import { fromMore, horizontalOverflow, openPhone, settle, tab } from "./phone";

// The DashPay tab on a phone, as a reviewer meets it: a contact's page led by who they are, its
// payments by day with their value, the user's own profile over the contacts, notifications that
// name each person once, a join price that says what it buys, a picture from a link, and the OS
// notification "Let me know when it's done" promises, where the phone has one.

/** Mainnet with a USD price: the screens show fiat. */
const PRICED = "&mainnetLook=1";

const notified = (page: Page) => page.evaluate(() => (window as { __dwNotified?: unknown[] }).__dwNotified);

async function noOverflow(page: Page) {
  await settle(page);
  expect(await horizontalOverflow(page)).toEqual([]);
}

async function openContact(page: Page, name: string, scenario = "dashpay-registered", extra = "") {
  await openPhone(page, scenario, "light", extra);
  await tab(page, "contacts");
  await page.getByTestId("contact-row").filter({ hasText: name }).first().tap();
  await expect(page.locator(".pushed-pane")).toBeVisible();
}

/** Through Join's name step (a phone picks where it is paid from) to the cost of `label`, declining
 * an instant name for a contested one. */
async function toFee(page: Page, label: string) {
  await tab(page, "contacts");
  await page.getByTestId("join-create").tap();
  await page.getByTestId("registration-name-field").fill(label);
  await expect(page.getByTestId("registration-next")).toBeEnabled();
  await page.getByTestId("registration-next").tap();
  const decline = page.getByTestId("instant-offer-decline");
  await expect(decline.or(page.getByTestId("registration-fee"))).toBeVisible();
  if (await decline.isVisible()) await decline.tap();
  await expect(page.getByTestId("registration-fee")).toBeVisible();
}

test.describe("a contact's page", () => {
  test("a request: avatar, name and @username once, Accept and Ignore, the request's time once under Details", async ({ page }) => {
    const errors = trackPageErrors(page);
    await openContact(page, "heidi");
    await expect(page.getByTestId("compact-title")).toHaveText("");
    await expect(page.locator("#contact-detail-name")).toHaveText("heidi");
    await expect(page.getByTestId("contact-detail-username")).toHaveText("@heidi");
    await expect(page.getByTestId("contact-detail-relation")).toBeHidden();
    await expect(page.getByTestId("contact-detail").getByText("Request received", { exact: true }).filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("contact-accept-pay")).toHaveText("Accept and pay");
    const accept = (await page.getByTestId("contact-accept").boundingBox())!;
    const ignore = (await page.getByTestId("contact-ignore").boundingBox())!;
    expect(Math.abs(accept.y - ignore.y)).toBeLessThan(2);
    await noOverflow(page);
    await page.getByTestId("contact-detail-more").tap();
    await expect(page.getByTestId("contact-detail-more-sheet").getByText("Request received", { exact: true }).filter({ visible: true })).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("the DashPay ID is not on the page; Details opens it in a sheet, its copy button centred on its line", async ({ page }) => {
    await openContact(page, "Bob Builder");
    await expect(page.getByTestId("contact-detail-identity")).toHaveCount(0);
    await expect(page.getByTestId("contact-detail")).not.toContainText("DashPay ID");
    await page.getByTestId("contact-detail-more").tap();
    const sheet = page.getByTestId("contact-detail-more-sheet");
    await expect(sheet).toBeVisible();
    await settle(page);
    const id = sheet.getByTestId("contact-detail-identity");
    await expect(id.locator(".address-line")).toHaveText(IDENTITY.bob);
    expect(await id.locator(".address-line").evaluate((el) => el.getClientRects().length)).toBe(1);
    // Both in one read: the contact's activity above may still be loading and move the line.
    const [text, button] = await id.evaluate((el) =>
      [el.querySelector(".copy-value > :first-child")!, el.querySelector('button[aria-label="Copy DashPay ID"]')!].map((e) => {
        const r = e.getBoundingClientRect();
        return { y: r.y, height: r.height };
      }),
    );
    expect(Math.abs(text.y + text.height / 2 - (button.y + button.height / 2))).toBeLessThan(3);
  });

  test("a contact: Pay leads, and its payments are grouped by day, each with its time on one line and its value", async ({ page }) => {
    await openContact(page, "Bob Builder", "dashpay-registered", PRICED);
    await expect(page.getByTestId("contact-pay")).toHaveText("Pay");
    await expect(page.getByTestId("contact-detail-channel")).toBeHidden();
    const days = page.locator('[data-testid^="contact-activity-day-"]');
    await expect(days.nth(1)).toBeVisible();
    const row = page.getByTestId("contact-activity-row").first();
    const sub = row.locator(".tx-row-subtitle");
    await expect(sub).toHaveText(/^\d{1,2}:\d\d\s?(AM|PM)$/);
    expect(await sub.evaluate((el) => el.getClientRects().length)).toBe(1);
    await expect(row.getByTestId("contact-activity-fiat")).toHaveText(/^(< )?\$\d/);
    await noOverflow(page);
  });
});

test.describe("Contacts", () => {
  test("the user's own profile leads the list and opens My Profile", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await tab(page, "contacts");
    const own = page.getByTestId("contacts-own-profile");
    await expect(own).toContainText("Alice Liddell");
    await expect(own).toContainText("@alice");
    const ownBox = (await own.boundingBox())!;
    const search = (await page.getByTestId("contacts-search").boundingBox())!;
    expect(ownBox.y).toBeLessThan(search.y);
    expect(ownBox.height).toBeGreaterThanOrEqual(44);
    await own.tap();
    await expect(page.getByTestId("page-profile")).toBeVisible();
  });

  test("a search that finds no one else on DashPay says nothing of it, and × clears the field", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await tab(page, "contacts");
    const field = page.getByTestId("contacts-search").locator("input");
    // "gr" finds Grace among the requests and no one else on the network.
    await field.fill("gr");
    await expect(page.getByTestId("contacts-group-requests")).toBeVisible();
    // The network search runs after a pause; once it is back it shows nothing.
    await page.waitForTimeout(800);
    await expect(page.getByTestId("contacts-network")).toHaveCount(0);
    const clear = page.getByTestId("contacts-search-clear");
    const box = (await clear.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await clear.tap();
    await expect(field).toHaveValue("");
    await expect(clear).toHaveCount(0);
  });
});

test("Notifications name a waiting request once, under Contact requests", async ({ page }) => {
  await openPhone(page, "dashpay-registered");
  await page.getByTestId("compact-bell").tap();
  await expect(page.getByTestId("notifications-requests").getByText("heidi", { exact: true })).toBeVisible();
  await expect(page.getByTestId("bell-event").filter({ hasText: "heidi sent you a contact request" })).toHaveCount(0);
  await expect(page.getByTestId("bell-event").filter({ hasText: "Grace Hopper sent you a contact request" })).toHaveCount(0);
  await expect(page.getByTestId("bell-event").filter({ hasText: "Bob Builder sent you a payment" })).toHaveCount(1);
  await noOverflow(page);
});

test.describe("the join price", () => {
  test("an ordinary name: its price with its value, then the network fee and the total; no vote, no I accept", async ({ page }) => {
    const errors = trackPageErrors(page);
    await openPhone(page, "dashpay-no-identity", "light", PRICED);
    await toFee(page, "satoshi42");
    await expect(page.getByTestId("registration-confirm")).toContainText("@satoshi42 can't be changed once it's registered.");
    await expect(page.getByTestId("registration-offer")).not.toContainText("Friends find you");
    await expect(page.getByTestId("registration-fee")).toHaveText("0.03 DASH");
    await expect(page.getByTestId("registration-fee-fiat")).toHaveText(/^\$\d+\.\d\d$/);
    await expect(page.getByTestId("registration-offer-includes")).toHaveCount(0);
    await expect(page.getByTestId("registration-network-fee")).toContainText("0.0000226 DASH");
    await expect(page.getByTestId("registration-total")).toContainText("0.0300226 DASH");
    await expect(page.getByTestId("registration-confirm-contested")).toHaveCount(0);
    await expect(page.getByTestId("registration-accept")).toHaveCount(0);
    await expect(page.getByTestId("registration-pay")).toBeEnabled();
    await noOverflow(page);
    expect(errors).toEqual([]);
  });

  test("a contested name: its higher price and the vote in one sentence; Pay is the acceptance", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity", "light", PRICED);
    await toFee(page, "satoshi-fan");
    await expect(page.getByTestId("registration-fee")).toHaveText(/^0\.(1|2)\d* DASH$/);
    await expect(page.getByTestId("registration-confirm-contested")).toHaveText(
      "The network votes on this name for 2 weeks. If someone else gets it, the voting fee isn't returned.",
    );
    await expect(page.getByTestId("registration-accept")).toHaveCount(0);
    await expect(page.getByTestId("registration-pay")).toBeEnabled();
  });
});

test.describe("Let me know when it's done", () => {
  async function register(page: Page) {
    await toFee(page, "satoshi42");
    await page.getByTestId("registration-pay").tap();
    await authorize(page);
    await expect(page.getByTestId("registration-screen")).toHaveAttribute("data-kind", "progress");
  }

  test("a phone with no notifications says OK and goes Home, where the progress shows", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity");
    await register(page);
    const button = page.getByTestId("registration-screen").getByRole("button", { name: "OK", exact: true });
    await button.tap();
    await expect(page.getByTestId("hero")).toBeVisible();
  });

  test("a phone with notifications asks, then posts one when the username is ready", async ({ page }) => {
    await openPhone(page, "dashpay-no-identity", "light", "&notifications=1");
    await register(page);
    await page.getByTestId("registration-screen").getByRole("button", { name: "Let me know when it's done" }).tap();
    await expect(page.getByTestId("hero")).toBeVisible();
    expect(await notified(page)).toEqual([]);
    await page.evaluate(() => {
      const d = window.__dwFixture!.world.dashpay.registrations.at(-1)!.draft;
      while (window.__dwFixture!.advanceRegistration(d));
    });
    await expect.poll(() => notified(page)).toEqual([
      { title: "Your username is ready", body: "@satoshi42 is yours. Friends can now find you and pay you by name." },
    ]);
  });
});

test("a contact request that arrives is an OS notification naming the person", async ({ page }) => {
  await openPhone(page, "dashpay-registered", "light", "&notifications=granted");
  await page.getByTestId("hero").waitFor();
  await page.evaluate(
    ({ ivan, alice }) => {
      const f = window.__dwFixture!;
      const c = f.world.dashpay.contacts.find((x) => x.summary.contact === ivan)!;
      c.summary.relation = "pendingIncoming";
      f.emit({
        kind: "dashPayNews",
        network: f.world.launch.network.dirName,
        walletId: f.world.wallets[0].summary.walletId,
        identity: alice,
        events: [{ id: 9001, kind: "requestReceived", contact: ivan, reference: null, at: 1, readAt: null }],
        more: 0,
      });
    },
    { ivan: IDENTITY.ivan, alice: IDENTITY.alice },
  );
  await expect.poll(() => notified(page)).toEqual([
    { title: "New contact request", body: "Ivan wants to add you as a contact." },
  ]);
});

test.describe("My Profile", () => {
  test("Edit Profile offers a picture from a link or Gravatar, never a disabled file button or an apology", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    await page.getByTestId("profile-edit").tap();
    await expect(page.getByTestId("edit-profile-sheet")).toBeVisible();
    await expect(page.getByTestId("edit-profile-file-hint")).toBeHidden();
    // The picture is the button: its sources open in a sheet.
    await page.getByTestId("edit-profile-change").tap();
    await expect(page.getByTestId("edit-profile-change-sheet")).toBeVisible();
    await expect(page.getByTestId("edit-profile-file")).toHaveCount(0);
    await expect(page.getByTestId("edit-profile-url")).toHaveText("Paste image link");
    await expect(page.getByTestId("edit-profile-gravatar")).toHaveText("Use Gravatar");
    await page.getByTestId("edit-profile-url").tap();
    await expect(page.getByTestId("edit-profile-url-field")).toHaveAttribute("type", "url");
    await expect(page.getByTestId("edit-profile-url-field")).toHaveAttribute("enterkeyhint", "go");
    await noOverflow(page);
  });

  test("Tokens with none listed is one row with Add token, and no paragraph about what Platform cannot list", async ({ page }) => {
    await openPhone(page, "dashpay-registered");
    await fromMore(page, "profile");
    const tokens = page.getByTestId("profile-tokens");
    await expect(tokens).toHaveAttribute("data-state", "empty");
    await expect(page.getByTestId("tokens-why")).toHaveCount(0);
    const add = (await page.getByTestId("tokens-add").boundingBox())!;
    const title = (await tokens.locator(".card-title").boundingBox())!;
    expect(add.y).toBeLessThan(title.y + title.height);
    expect((await tokens.boundingBox())!.height).toBeLessThan(120);
  });
});
