import { expect, type Page } from "@playwright/test";
import { fixtureUrl, fontsReady, type Theme } from "../helpers";

/** Opens the fixture app in the phone layout and waits for the shell (or onboarding). */
export async function openPhone(page: Page, scenario = "funded", theme: Theme = "light", extra = "") {
  await page.goto(fixtureUrl(scenario, theme, `&device=ios${extra}`));
  await expect(page.locator("html")).toHaveAttribute("data-layout", "compact");
  await page.locator('[data-testid="compact-topbar"], [data-testid="onboarding"], [data-testid="lock-screen"]').first().waitFor();
}

/** Taps a tab in the bottom tab bar. */
export async function tab(page: Page, name: "home" | "activity" | "contacts" | "more") {
  await page.getByTestId(`tab-${name}`).tap();
}

/** Opens a More row by its test id suffix (`settings-general`, `swap`, …). */
export async function fromMore(page: Page, row: string) {
  await tab(page, "more");
  await page.getByTestId(`more-${row}`).tap();
}

/** The page's width against the viewport: no horizontal scroll anywhere. */
export async function horizontalOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > width + 1) out.push(`document ${document.documentElement.scrollWidth} > ${width}`);
    for (const el of document.querySelectorAll<HTMLElement>("main, main *, .sheet, .sheet *")) {
      const style = getComputedStyle(el);
      if (style.overflowX === "auto" || style.overflowX === "scroll") continue;
      if (el.closest(".tabs, [data-scroll-x]")) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && (r.right > width + 1 || r.left < -1) && style.position !== "fixed" && !el.closest(".sr-only")) {
        const sr = el.closest('[class*="sr-only"]') || (r.width <= 1 && r.height <= 1);
        if (!sr) out.push(`${el.tagName.toLowerCase()}.${[...el.classList].join(".")} [${Math.round(r.left)}, ${Math.round(r.right)}]`);
      }
    }
    return out.slice(0, 10);
  });
}

export async function settle(page: Page) {
  await fontsReady(page);
  // Sheets slide up in 240 ms; let every animation end.
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
}
