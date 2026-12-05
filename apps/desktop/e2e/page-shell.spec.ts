import { expect, test, type Page } from "@playwright/test";
import type { Route } from "../src/api/generated/Route";
import { fixtureUrl, SHELL_WIDTHS } from "./helpers";

// The page shell: at a narrow, the default and a wide window, every page's column (its header
// included) is centred in the content area, the window less the sidebar, and never wider than it.

const ROUTES: Route[] = ["settings", "coinJoin", "activity", "receive", "contacts", "pay"];

/** The column's and the content area's horizontal centres and widths, in CSS pixels. */
async function placement(page: Page, route: Route) {
  return page.getByTestId(`page-${route}`).evaluate((main) => {
    const area = main.getBoundingClientRect();
    const column = main.querySelector(":scope > .page-column")!.getBoundingClientRect();
    // The content area is the page's client box: the scrollbar gutter on the end side is not part of it.
    const inner = { left: area.left, width: (main as HTMLElement).clientWidth };
    return { areaCentre: inner.left + inner.width / 2, columnCentre: column.left + column.width / 2, areaWidth: inner.width, columnWidth: column.width, sidebarRight: document.querySelector(".sidebar")!.getBoundingClientRect().right };
  });
}

for (const [name, size] of Object.entries(SHELL_WIDTHS)) {
  test(`the page column is centred in the content area at the ${name} width`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto(fixtureUrl("dashpay-registered", "light"));
    await page.getByTestId("toolbar").waitFor();
    for (const route of ROUTES) {
      await page.evaluate((r) => window.__dwFixture!.shellCommand({ kind: "navigate", route: r }), route);
      await page.getByTestId(`page-${route}`).locator("h1").waitFor();
      const p = await placement(page, route);
      expect(p.sidebarRight, `${route}: the content area starts after the sidebar`).toBeLessThanOrEqual(p.areaCentre - p.areaWidth / 2 + 1);
      expect(Math.abs(p.columnCentre - p.areaCentre), `${route} at ${name}: column centre ${p.columnCentre} vs area ${p.areaCentre}`).toBeLessThanOrEqual(1);
      expect(p.columnWidth, `${route} at ${name}`).toBeLessThanOrEqual(p.areaWidth + 0.5);
    }
  });
}
