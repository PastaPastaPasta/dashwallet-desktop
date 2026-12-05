import { expect, test, type Page } from "@playwright/test";
import type { Route } from "../src/api/generated/Route";
import { fixtureUrl, SHELL_WIDTHS } from "./helpers";

// The page shell: at a narrow, the default and a wide window, with the sidebar open and collapsed,
// every page's column (its header included) and every sheet are centred in the content pane, the
// window less the sidebar, and never wider than it.

const ROUTES: Route[] = ["home", "settings", "coinJoin", "activity", "receive", "contacts", "pay", "joinDashPay"];
/** Form-wide forms and cards inside a column: each centres in the pane too, not only its column. */
const NARROW = ".pay-form, .registration";

/** The content pane's centre and width as `el` sees it: its scroller's client box (no scrollbar
 * gutter), and where the sidebar ends. */
async function placement(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => {
    let scroller: Element | null = el.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const area = (scroller ?? document.querySelector(".app-body > main")!) as HTMLElement;
    const a = area.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    return { paneLeft: a.left, paneCentre: a.left + area.clientWidth / 2, paneWidth: area.clientWidth, centre: b.left + b.width / 2, width: b.width, sidebarRight: document.querySelector(".sidebar")!.getBoundingClientRect().right };
  });
}

async function setCollapsed(page: Page, collapsed: boolean) {
  const toggle = page.getByTestId("sidebar-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === String(collapsed)) await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", String(!collapsed));
}

for (const [name, size] of Object.entries(SHELL_WIDTHS)) {
  for (const collapsed of [false, true]) {
    test(`the column and sheets are centred in the content pane at the ${name} width, sidebar ${collapsed ? "collapsed" : "open"}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto(fixtureUrl("dashpay-registered", "light"));
      await page.getByTestId("toolbar").waitFor();
      await setCollapsed(page, collapsed);
      for (const route of ROUTES) {
        await page.evaluate((r) => window.__dwFixture!.shellCommand({ kind: "navigate", route: r }), route);
        await page.getByTestId(`page-${route}`).locator(".page-column").first().waitFor();
        const c = await placement(page, `[data-testid="page-${route}"] .page-column`);
        expect(c.sidebarRight, `${route}: the pane starts after the sidebar`).toBeLessThanOrEqual(c.paneLeft + 1);
        expect(Math.abs(c.centre - c.paneCentre), `${route} at ${name}: column centre`).toBeLessThanOrEqual(1);
        expect(c.width, `${route} at ${name}`).toBeLessThanOrEqual(c.paneWidth + 0.5);
        const narrow = page.locator(`[data-testid="page-${route}"] .page-column`).first().locator(NARROW);
        if (await narrow.count()) {
          const f = await placement(page, `[data-testid="page-${route}"] .page-column :is(${NARROW})`);
          expect(Math.abs(f.centre - f.paneCentre), `${route} at ${name}: form centre`).toBeLessThanOrEqual(1);
        }
      }
      // A sheet centres in the pane too (the scrim still covers the window).
      await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "home" }));
      await page.getByTestId("shortcut-transfer").click();
      const sheet = page.getByTestId("transfer-sheet");
      await sheet.waitFor();
      // The scrim spans the window; the pane is the window less the sidebar.
      const box = (await sheet.boundingBox())!;
      const sidebarRight = (await page.getByTestId("sidebar").boundingBox())!;
      const paneCentre = (sidebarRight.x + sidebarRight.width + size.width) / 2;
      expect(Math.abs(box.x + box.width / 2 - paneCentre), `transfer sheet at ${name}`).toBeLessThanOrEqual(1);
    });
  }
}

for (const [name, size] of Object.entries(SHELL_WIDTHS)) {
  for (const collapsed of [false, true]) {
    test(`Join DashPay's registration card centres in the content pane at the ${name} width, sidebar ${collapsed ? "collapsed" : "open"}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto(fixtureUrl("funded", "light"));
      await page.getByTestId("toolbar").waitFor();
      await setCollapsed(page, collapsed);
      await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "navigate", route: "joinDashPay" }));
      await page.getByTestId("join-create").click();
      await page.locator('[data-testid="page-joinDashPay"] .registration').first().waitFor();
      const f = await placement(page, '[data-testid="page-joinDashPay"] .registration');
      expect(Math.abs(f.centre - f.paneCentre), `registration at ${name}`).toBeLessThanOrEqual(1);
      const card = (await page.locator('[data-testid="page-joinDashPay"] .registration').first().boundingBox())!;
      const h1 = (await page.locator('[data-testid="page-joinDashPay"] .page-column h1').first().boundingBox())!;
      expect(Math.abs(h1.x - card.x), `title and card share a left edge at ${name}`).toBeLessThanOrEqual(1);
    });
  }
}

test("the sidebar collapses to an icon rail by its button or Ctrl+B, keeps each item's name, and stays so after a restart", async ({ page }) => {
  await page.goto(fixtureUrl("funded", "light"));
  await page.getByTestId("toolbar").waitFor();
  const toggle = page.getByTestId("sidebar-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAccessibleName(/^Collapse sidebar \((Ctrl\+B|⌘B)\)$/);
  const shortcut = (await toggle.getAttribute("aria-label"))!.includes("⌘") ? "Meta+b" : "Control+b";
  const before = (await page.getByTestId("sidebar").boundingBox())!.width;
  // Behind a sheet the shortcut does nothing: the open sheet does not move.
  await page.getByTestId("shortcut-transfer").click();
  await page.getByTestId("transfer-body").waitFor();
  await page.keyboard.press(shortcut);
  await page.waitForTimeout(300);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("transfer-body")).toHaveCount(0);
  await page.keyboard.press(shortcut);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAccessibleName(/^Expand sidebar/);
  const rail = (await page.getByTestId("sidebar").boundingBox())!.width;
  expect(rail).toBe(64);
  await expect(page.getByTestId("sidebar-pay")).toHaveAccessibleName("Pay");
  await expect(page.getByTestId("sidebar-pay")).toHaveAttribute("title", "Pay");
  await page.reload();
  await page.getByTestId("toolbar").waitFor();
  await expect(page.getByTestId("sidebar-toggle")).toHaveAttribute("aria-expanded", "false");
  await page.getByTestId("sidebar-toggle").click();
  await expect(page.getByTestId("sidebar-toggle")).toHaveAttribute("aria-expanded", "true");
  expect((await page.getByTestId("sidebar").boundingBox())!.width).toBe(before);
});
