import { expect, test, type Page } from "@playwright/test";
import { seriousAxeViolations } from "./axe";
import { contrast } from "./contrast";
import { artifactPath, fixtureUrl, fontsReady, THEMES, trackPageErrors } from "./helpers";
import { FIXTURE_PASSPHRASE } from "../src/fixture/scenarios";

// Receive's Dash / Platform / Shielded tabs switch the address only: the request column keeps its
// place and size on every tab, and on Platform and Shielded it says requests are for Dash addresses.

const TAB = { dash: "receive-select-dash", platform: "platform-receive-toggle", shielded: "shielded-receive-open" } as const;
type Tab = keyof typeof TAB;
type Box = { x: number; y: number; width: number; height: number };

async function open(page: Page, theme: (typeof THEMES)[number]) {
  const errors = trackPageErrors(page);
  await page.goto(fixtureUrl("funded", theme));
  await page.getByTestId("hero").waitFor();
  await page.getByTestId("sidebar-receive").click();
  await expect(page.getByTestId("receive-qr")).toBeVisible();
  return errors;
}

/** Picks `tab` and waits for its address; the boxes of the request column, the card it shows and the address column. */
async function pick(page: Page, tab: Tab) {
  await page.getByTestId(TAB[tab]).click();
  await expect(page.getByTestId(TAB[tab])).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId(tab === "dash" ? "receive-qr" : `${tab}-receive-qr`)).toBeVisible();
  const column = page.getByTestId("receive-request-column");
  const card = page.getByTestId(tab === "dash" ? "request-form" : "receive-request-unavailable");
  await expect(column).toBeVisible();
  await expect(card).toBeVisible();
  const box = async (l: ReturnType<Page["locator"]>) => (await l.boundingBox()) as Box;
  return { column: await box(column), card: await box(card), left: await box(page.locator(".receive-columns > section").first()), tabs: await box(page.getByRole("group", { name: "Receive in" })) };
}

function same(a: Box, b: Box, what: string) {
  for (const k of ["x", "y", "width", "height"] as const) expect(Math.abs(a[k] - b[k]), `${what} ${k}: ${a[k]} vs ${b[k]}`).toBeLessThanOrEqual(1);
}

for (const theme of THEMES) {
  test(`Quick Receive on the lock screen shows a QR and the address without unlocking (${theme})`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.goto(fixtureUrl("funded", theme));
    await page.getByTestId("hero").waitFor();
    await page.getByTestId("toolbar-lock").click();
    await expect(page.getByTestId("lock-screen")).toBeVisible();
    await page.getByTestId("lock-quick-receive").click();
    await expect(page.getByTestId("quick-receive")).toBeVisible();
    await expect(page.getByTestId("quick-receive-qr")).toBeVisible();
    await expect(page.getByTestId("quick-receive-address")).not.toBeEmpty();
    await page.getByTestId("quick-receive-done").click();
    await expect(page.getByTestId("quick-receive")).toHaveCount(0);
    await expect(page.getByTestId("lock-screen")).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const theme of THEMES) {
  test(`the request column keeps its place and size on every tab, both ways (${theme})`, async ({ page }) => {
    const errors = await open(page, theme);
    const first = await pick(page, "dash");
    // The tabs are above both columns.
    expect(first.tabs.y + first.tabs.height).toBeLessThanOrEqual(Math.min(first.left.y, first.column.y));
    for (const tab of ["platform", "shielded", "dash", "shielded", "platform", "dash"] as const) {
      const now = await pick(page, tab);
      same(now.column, first.column, `${tab} request column`);
      same(now.card, first.column, `${tab} request card`);
      expect(Math.abs(now.left.y - first.left.y), `${tab} address column top`).toBeLessThanOrEqual(1);
      same(now.tabs, first.tabs, `${tab} tabs`);
    }
    expect(errors).toEqual([]);
  });
}

for (const theme of THEMES) {
  test(`#67 a payment that arrived says so with a tick and text that meet AA contrast (${theme})`, async ({ page }, info) => {
    const errors = await open(page, theme);
    const address = page.getByTestId("receive-address");
    const paidTo = (await address.textContent())!;
    // The next address read waits until released: RECEIVED_HOLD_MS starts only once it answers, so the
    // Received line stays through the measurement, the axe scan and the screenshot.
    const release = await page.evaluateHandle(() => window.__dwFixture!.hold("current_receive_address"));
    await page.evaluate(`window.__dwFixture.receivePayment(150000000, undefined, ${JSON.stringify(paidTo)})`);
    const received = page.getByTestId("receive-received");
    await expect(received).toHaveText("✓ Received 1.50 tDASH");
    // The tick is aria-hidden, so axe skips it; as a graphic it needs 3:1 against the tint it sits on.
    expect(await contrast(received.locator("span"))).toBeGreaterThanOrEqual(3);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-receive-received.png`) });
    await expect(received).toBeVisible();
    await expect(address).toHaveText(paidTo);
    await release.evaluate((r) => r());
    expect(errors).toEqual([]);
  });
}

for (const pool of ["platform", "shielded"] as const) {
  test(`${pool}: the request column says what the address is for, and that requests are for Dash addresses`, async ({ page }) => {
    await open(page, "light");
    await page.getByTestId("request-label").fill("Draft rent");
    await pick(page, pool);
    const panel = page.getByTestId("receive-request-unavailable");
    await expect(panel).toHaveAttribute("data-pool", pool);
    await expect(panel.getByRole("heading")).toHaveText("About this address");
    await expect(panel).toContainText(pool === "platform" ? "This address holds Dash on Dash Platform. Anyone with a Platform address can pay it." : "Money sent to this address stays private. Anyone with a Shielded balance can pay it.");
    await expect(panel).toContainText("Payment requests are for Dash addresses only.");
    if (pool === "platform") await expect(panel.getByTestId("platform-receive-warning")).toHaveText("Most Dash wallets and exchanges cannot pay this address.");
    else await expect(page.getByTestId("platform-receive-warning")).toHaveCount(0);
    // No request form: not shown, not reachable.
    for (const id of ["request-form", "request-label", "request-create"]) await expect(page.getByTestId(id)).toBeHidden();
    expect(await page.getByTestId("request-form").evaluate((f) => (f as HTMLFormElement).inert)).toBe(true);
    expect(await seriousAxeViolations(page)).toEqual([]);
    // Back on Dash the form is as it was left.
    await pick(page, "dash");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("request-label")).toHaveValue("Draft rent");
    await expect(page.getByTestId("request-create")).toBeEnabled();
  });
}

for (const theme of THEMES) {
  test(`Shielded Receive checks for new notes only while showing the address (${theme})`, async ({ page }, info) => {
    await page.clock.install();
    const errors = await open(page, theme);
    const checks = () => page.evaluate(() => window.__dwFixture!.calls.filter((cmd) => cmd === "shielded_check_notes").length);
    expect(await checks()).toBe(0);
    const release = await page.evaluateHandle(() => window.__dwFixture!.hold("shielded_check_notes"));
    await pick(page, "shielded");
    await fontsReady(page);
    await page.screenshot({ path: artifactPath(info, `${theme}-receive-shielded.png`) });
    await expect.poll(checks).toBe(1);
    // One check at a time.
    await page.clock.fastForward(12_000);
    expect(await checks()).toBe(1);
    await page.evaluate(() => window.__dwFixture!.fail("shielded_check_notes", "none"));
    await release.evaluate((resume) => resume());
    await page.clock.fastForward(5_000);
    await expect.poll(checks).toBe(2);
    await expect(page.getByTestId("shielded-receive-qr")).toBeVisible();
    // Failed: the next waits 10 s, then 20 s.
    await page.clock.fastForward(5_000);
    expect(await checks()).toBe(2);
    await page.clock.fastForward(5_000);
    await expect.poll(checks).toBe(3);
    await page.evaluate(() => window.__dwFixture!.fail("shielded_check_notes", null));
    await page.clock.fastForward(10_000);
    expect(await checks()).toBe(3);
    await page.clock.fastForward(10_000);
    await expect.poll(checks).toBe(4);
    // Answered: back to every 5 s.
    await page.clock.fastForward(5_000);
    await expect.poll(checks).toBe(5);
    await pick(page, "platform");
    await page.clock.fastForward(12_000);
    expect(await checks()).toBe(5);
    await pick(page, "shielded");
    await expect.poll(checks).toBe(6);
    await page.getByTestId("sidebar-home").click();
    await expect(page.getByTestId("hero")).toBeVisible();
    await page.clock.fastForward(12_000);
    expect(await checks()).toBe(6);
    expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("shielded_sync");
    expect(errors).toEqual([]);
  });
}

// Receive in Shielded while the first scan runs shows the address with the scan's progress; while the
// viewing key waits for a full unlock it says so with no address, and its Unlock binds the key.
test("Shielded shows its address while the first scan runs", async ({ page }) => {
  await page.goto(fixtureUrl("shielded-syncing", "light"));
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-address")).toBeVisible();
  await expect(page.getByTestId("shielded-receive-scan")).toContainText("Syncing Shielded… 42.0%");
  await expect(page.getByTestId("shielded-receive-scan")).toContainText("You can receive now.");
});

test("Shielded waiting for an unlock says so and shows no address", async ({ page }) => {
  await page.goto(fixtureUrl("shielded-locked", "light"));
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-locked")).toContainText("Unlock the wallet to show your Shielded address.");
  await expect(page.getByTestId("shielded-receive-unlock")).toHaveText("Unlock");
  await expect(page.getByTestId("shielded-receive-address")).toHaveCount(0);
  expect(await page.evaluate(() => window.__dwFixture!.calls)).not.toContain("shielded_check_notes");
});

test("Shielded unlocked for mixing only shows no address, and its Unlock fully shows it", async ({ page }) => {
  await page.goto(fixtureUrl("shielded-mixing-only", "light"));
  await page.getByTestId("sidebar-receive").click();
  await page.getByTestId("shielded-receive-open").click();
  await expect(page.getByTestId("shielded-receive-locked")).toContainText("The wallet is unlocked for mixing only. Unlock it fully to show your Shielded address.");
  await expect(page.getByTestId("shielded-receive-unlock")).toHaveText("Unlock fully");
  await expect(page.getByTestId("shielded-receive-address")).toHaveCount(0);
  await expect(page.getByTestId("shielded-receive-progress")).toHaveCount(0);
  await page.getByTestId("shielded-receive-unlock").click();
  await page.getByTestId("unlock-sheet-field").fill(FIXTURE_PASSPHRASE);
  await page.getByTestId("unlock-sheet-submit").click();
  await expect(page.getByTestId("shielded-receive-address")).toBeVisible();
  await expect(page.getByTestId("shielded-receive-locked")).toHaveCount(0);
});
