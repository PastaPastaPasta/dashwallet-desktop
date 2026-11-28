import { expect, test, type Locator, type Page } from "@playwright/test";
import { fixtureUrl, openToolsTab, trackPageErrors } from "./helpers";

// Always QR, always button (owner 11-28): every place that hands an address, a payment link or a
// DashPay link to someone else shows a QR code and a copy button together, on every window size
// down to the window's minimum (tauri.conf.json minWidth × minHeight), never one without the other.

const SIZES = [
  { name: "minimum", width: 920, height: 600 },
  { name: "default", width: 1280, height: 820 },
] as const;

/** On screen once scrolled to. Not ratio 1: WebKit reports 0.975 for a whole button at a fractional x. */
async function reachable(...targets: Locator[]) {
  for (const target of targets) {
    await expect(target).toBeVisible();
    await target.scrollIntoViewIfNeeded();
    await expect(target).toBeInViewport({ ratio: 0.9 });
  }
}

async function open(page: Page, scenario: string) {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl(scenario, "light"));
  await page.getByTestId("toolbar").waitFor();
  return errors;
}

const navigate = (page: Page, route: "profile" | "contacts") => page.evaluate((r) => window.__dwFixture!.shellCommand({ kind: "navigate", route: r }), route);

const SURFACES: Record<string, { scenario: string; show: (page: Page) => Promise<[Locator, ...Locator[]]> }> = {
  "Receive, Dash": {
    scenario: "funded",
    show: async (page) => {
      await page.getByTestId("sidebar-receive").click();
      return [page.getByTestId("receive-qr"), page.getByTestId("receive-copy-address"), page.getByTestId("receive-copy-uri")];
    },
  },
  "Receive, Platform": {
    scenario: "funded",
    show: async (page) => {
      await page.getByTestId("sidebar-receive").click();
      await page.getByTestId("platform-receive-toggle").click();
      return [page.getByTestId("platform-receive-qr"), page.getByTestId("platform-receive-copy")];
    },
  },
  "Receive, Shielded": {
    scenario: "funded",
    show: async (page) => {
      await page.getByTestId("sidebar-receive").click();
      await page.getByTestId("shielded-receive-open").click();
      return [page.getByTestId("shielded-receive-qr"), page.getByTestId("shielded-receive-address").getByRole("button")];
    },
  },
  "payment request": {
    scenario: "funded",
    show: async (page) => {
      await page.getByTestId("sidebar-receive").click();
      await page.getByTestId("request-label").fill("Rent");
      await page.getByTestId("request-amount").fill("0.25");
      const create = page.getByTestId("request-create");
      await expect(create).toBeEnabled();
      await create.click();
      const sheet = page.getByTestId("request-sheet");
      return [sheet.getByTestId("request-qr"), sheet.getByTestId("request-uri").getByRole("button")];
    },
  },
  "address book entry": {
    scenario: "funded",
    show: async (page) => {
      await openToolsTab(page, "addressBook");
      await page.getByTestId("address-book-receive").click();
      await page.getByTestId("address-book-table").locator("tr", { hasText: "Payroll" }).getByRole("button", { name: /QR code/ }).click();
      const sheet = page.getByTestId("address-book-qr");
      return [sheet.getByTestId("address-book-qr-code"), sheet.getByRole("button", { name: "Copy payment link" })];
    },
  },
  "Share username": {
    scenario: "dashpay-registered",
    show: async (page) => {
      await navigate(page, "profile");
      await page.getByTestId("profile-share").click();
      const sheet = page.getByTestId("profile-share-sheet");
      return [sheet.getByTestId("add-contact-qr"), sheet.getByTestId("add-contact-copy-link")];
    },
  },
  "Add contact, My QR": {
    scenario: "dashpay-registered",
    show: async (page) => {
      await navigate(page, "contacts");
      await page.getByTestId("contacts-add").click();
      await page.getByTestId("add-contact-tabs-myQr").click();
      return [page.getByTestId("add-contact-qr"), page.getByTestId("add-contact-copy-link")];
    },
  },
};

for (const size of SIZES) {
  for (const [name, surface] of Object.entries(SURFACES)) {
    test(`${name} shows its QR code and its copy button at the ${size.name} window size`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      const errors = await open(page, surface.scenario);
      const [qr, ...buttons] = await surface.show(page);
      await reachable(qr, ...buttons);
      for (const button of buttons) await expect(button).toBeEnabled();
      expect(errors).toEqual([]);
    });
  }
}
