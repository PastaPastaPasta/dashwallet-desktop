import { expect, test, type Page } from "@playwright/test";
import { bytesToBase64 } from "../src/app/files";
import { fixtureQrImage } from "../src/fixture/scan";
import { seriousAxeViolations } from "./axe";
import { APP_ID, quoted } from "./connect";
import { fixtureUrl, fontsReady, trackPageErrors } from "./helpers";
import { toAdvanced } from "./identities";

const FIXTURE_CONNECT_LINK = "dashpay://connect?v=2&fixture=1";

async function openConnectedApps(page: Page) {
  await page.goto(fixtureUrl("dashpay-connected-apps", "light"));
  await page.getByTestId("toolbar").waitFor();
  await toAdvanced(page);
  await page.getByTestId("connected-apps-card").waitFor();
}

async function openProfile(page: Page) {
  await page.goto(fixtureUrl("dashpay-registered", "light"));
  await page.getByTestId("toolbar").waitFor();
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "profile" }));
  await page.getByTestId("profile-header").waitFor();
}

test("Settings > Connected Apps entry pastes a connect link and opens AppConnectSheet", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openConnectedApps(page);

  await page.getByTestId("connected-apps-connect").click();
  const sheet = page.getByTestId("connect-app-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("heading", { name: "Connect an app" })).toBeVisible();
  await expect(sheet.getByTestId("connect-app-return-note")).toContainText("can't send you back to the app automatically");
  await expect(sheet.getByTestId("connect-app-submit")).toBeDisabled();

  await fontsReady(page);
  expect(await seriousAxeViolations(page)).toEqual([]);

  // Paste via the Paste button using a stubbed clipboard API so Chromium and WebKit behave identically.
  await page.evaluate((link) => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => link },
    });
  }, FIXTURE_CONNECT_LINK);
  await sheet.getByTestId("connect-app-paste").click();
  await expect(sheet.getByTestId("connect-app-input")).toHaveValue(FIXTURE_CONNECT_LINK);
  await expect(sheet.getByTestId("connect-app-submit")).toBeEnabled();

  await sheet.getByTestId("connect-app-submit").click();
  await expect(sheet).toHaveCount(0);
  await page.locator("[data-testid=connect-body][data-phase=sheet]").waitFor();
  await expect(page.getByTestId("connect-claim")).toHaveText("“Yappr” (name given by the app, not verified)");
  await expect(page.getByTestId("connect-app-id")).toHaveText(APP_ID);
  await expect(page.getByTestId("connect-returns-to")).toHaveCount(0);
  await quoted(page);
  expect(errors).toEqual([]);
});

test("My Profile (DashPay screen) entry pastes a connect link and opens AppConnectSheet", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openProfile(page);

  await page.getByTestId("profile-connect-app").click();
  const sheet = page.getByTestId("connect-app-sheet");
  await expect(sheet).toBeVisible();

  await sheet.getByTestId("connect-app-input").fill(FIXTURE_CONNECT_LINK);
  await sheet.getByTestId("connect-app-submit").click();

  await expect(sheet).toHaveCount(0);
  await page.locator("[data-testid=connect-body][data-phase=sheet]").waitFor();
  await expect(page.getByTestId("connect-app-id")).toHaveText(APP_ID);
  await expect(page.getByTestId("connect-returns-to")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("invalid and non-connect links show an inline error and keep the sheet open", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openProfile(page);

  await page.getByTestId("profile-connect-app").click();
  const sheet = page.getByTestId("connect-app-sheet");
  await expect(sheet).toBeVisible();

  // Gibberish text.
  await sheet.getByTestId("connect-app-input").fill("not-a-valid-link");
  await sheet.getByTestId("connect-app-submit").click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("connect-app-error")).toHaveText("This is not a link DashPay Desktop can open");
  await expect(page.getByTestId("connect-sheet")).toHaveCount(0);

  // Malformed connect link.
  await sheet.getByTestId("connect-app-input").fill("dashpay://connect?broken=1");
  await expect(sheet.getByTestId("connect-app-error")).toHaveCount(0);
  await sheet.getByTestId("connect-app-submit").click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("connect-app-error")).toHaveText("This sign-in request can't be read. Ask the app for a new one.");
  await expect(page.getByTestId("connect-sheet")).toHaveCount(0);

  // Valid payment URI (non-connect link) stays in the sheet instead of navigating to Pay.
  await sheet.getByTestId("connect-app-input").fill("dash:yN2e5A9c2B7f3D1e4H6j8K9m2P3q5R7s9T");
  await sheet.getByTestId("connect-app-submit").click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("connect-app-error")).toHaveText("This isn't an app sign-in link. Paste a dashpay://connect link from the app.");
  await expect(page.getByTestId("page-profile")).toBeVisible();
  await expect(page.getByTestId("connect-sheet")).toHaveCount(0);

  await fontsReady(page);
  expect(await seriousAxeViolations(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("scanning a QR code image opens AppConnectSheet", async ({ page }) => {
  const errors = trackPageErrors(page);
  await openConnectedApps(page);

  const qrBase64 = bytesToBase64(fixtureQrImage(FIXTURE_CONNECT_LINK));
  await page.evaluate((data) => {
    window.__dwFixture!.world.tools.files.open = { name: "connect-qr.png", data };
  }, qrBase64);

  await page.getByTestId("connected-apps-connect").click();
  const sheet = page.getByTestId("connect-app-sheet");
  await sheet.getByTestId("connect-app-scan-image").click();

  await expect(sheet).toHaveCount(0);
  await page.locator("[data-testid=connect-body][data-phase=sheet]").waitFor();
  await expect(page.getByTestId("connect-app-id")).toHaveText(APP_ID);
  await expect(page.getByTestId("connect-returns-to")).toHaveCount(0);
  expect(errors).toEqual([]);
});
