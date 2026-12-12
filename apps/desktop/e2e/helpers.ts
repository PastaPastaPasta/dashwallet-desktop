import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { ToolsTab } from "../src/api/generated/types";

export type Theme = "light" | "dark";
export const THEMES: Theme[] = ["light", "dark"];
export const SCREENS = ["overview", "transactions", "txDetail", "unlock"] as const;
export type Screen = (typeof SCREENS)[number];

/** Opens the fixture app's `funded` wallet and shows `screen`. */
export async function show(page: Page, screen: Screen, theme: Theme) {
  await page.goto(fixtureUrl("funded", theme));
  await page.getByTestId("hero").waitFor();
  if (screen === "transactions" || screen === "txDetail") {
    await page.getByTestId("sidebar-activity").click();
    await page.getByTestId("tx-list").waitFor();
  }
  if (screen === "txDetail") {
    await page.locator("[data-txid]").first().click();
    await page.getByTestId("tx-detail-facts").waitFor();
  }
  if (screen === "unlock") {
    await page.getByTestId("toolbar-lock").click();
    await page.getByTestId("lock-screen").waitFor();
  }
  await fontsReady(page);
}

/** The fixture build's URL for a scenario (src/fixture/index.ts `fixtureOptionsFromUrl`). */
export function fixtureUrl(scenario: string, theme: Theme, extra = ""): string {
  return `/?scenario=${scenario}&theme=${theme}${extra}`;
}

/** Explore is the experimental gift cards: a mainnet window (`EXPLORE_NETWORK` in the fixture URL)
 * shows it once Settings turns it on. Turns it on, opens it and waits for its first panel. */
export const EXPLORE_NETWORK = "&network=mainnet";
export async function openExplore(page: Page) {
  await page.getByTestId("sidebar-settings").click();
  await page.getByTestId("settings-gift-cards-piggycards").check();
  await page.getByTestId("sidebar-explore").click();
  await expect(page.getByTestId("page-explore").locator(".gift-panel").first()).toBeVisible();
}

/** Fills a search field and waits until the field holds the text, refilling if a remount of the
 * screen under it dropped the value (WebKit under load). */
export async function fillSearch(field: Locator, text: string) {
  await field.fill(text);
  await expect
    .poll(async () => {
      const value = await field.inputValue().catch(() => "");
      if (value !== text) await field.fill(text).catch(() => undefined);
      return field.inputValue().catch(() => "");
    })
    .toBe(text);
}

/** Collects the page's uncaught errors; the returned list fills as they happen. */
export function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

/** Waits for web fonts, so text metrics and screenshots are final. */
export async function fontsReady(page: Page) {
  await page.evaluate(() => document.fonts.ready);
}

const repo = resolve(import.meta.dirname, "../../..");

/** Writes into docs/screenshots/gate when DW_WRITE_SCREENSHOTS=1, else into the test output. */
export function artifactPath(info: TestInfo, name: string): string {
  if (process.env.DW_WRITE_SCREENSHOTS === "1") {
    const p = resolve(repo, "docs/screenshots/gate", `playwright-${info.project.name}`, name);
    mkdirSync(dirname(p), { recursive: true });
    return p;
  }
  return info.outputPath(name);
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** The passphrase sheet of a pending grant, answered (the fixture's passphrase by default); on a
 * fixture phone's device-protected wallet, its button raises the phone's prompt instead, and on its
 * PIN wallet the biometric button, or the pad (the fixture PIN), answers. */
export async function authorize(page: Page, passphrase = "demo") {
  const sheet = page.getByTestId("grant-sheet");
  const field = sheet.locator("input[type=password]");
  const deviceButton = page.getByTestId("grant-sheet-device").or(page.getByTestId("grant-sheet-biometric"));
  const pad = page.getByTestId("grant-sheet-pin-keys");
  await field.or(deviceButton).or(pad).first().waitFor();
  if (await deviceButton.isVisible()) await deviceButton.click();
  else if (await pad.isVisible()) for (const d of "123456") await page.getByTestId(`grant-sheet-pin-key-${d}`).click();
  else {
    await field.fill(passphrase);
    await field.press("Enter");
  }
  await expect(sheet).toHaveCount(0);
}

/** Switches the active wallet through the header wallet switcher menu. */
export async function selectWallet(page: Page, target: { label?: string; id?: string; index?: number }) {
  const trigger = page.getByTestId("toolbar-wallet-picker");
  await trigger.click();
  const menu = page.getByTestId("toolbar-wallet-menu");
  await menu.waitFor();
  if (target.id !== undefined) {
    await menu.locator(`[role="menuitemradio"][data-wallet-id="${target.id}"]`).click();
  } else if (target.label !== undefined) {
    await menu.getByRole("menuitemradio", { name: target.label }).click();
  } else if (target.index !== undefined) {
    await menu.getByRole("menuitemradio").nth(target.index).click();
  }
}

/** Opens My Profile via the header wallet switcher menu. */
export async function openProfileFromHeader(page: Page) {
  await page.getByTestId("toolbar-wallet-picker").click();
  await page.getByTestId("toolbar-menu-profile").click();
}

/** Opens a Tools tab as the menu does. The command focuses the page's heading on the next frame;
 * under load that frame came after the tab showed and took the focus from a fill in progress,
 * which then typed nowhere (U-05 D25). So the focus is let go first and the heading's is waited for. */
export async function openToolsTab(page: Page, tab: ToolsTab) {
  await page.evaluate((t) => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.__dwFixture!.shellCommand({ kind: "tools", tab: t });
  }, tab);
  await expect(page.getByTestId(`tools-tabs-${tab}`)).toHaveAttribute("aria-selected", "true");
  await page.waitForFunction(() => {
    const main = document.querySelector<HTMLElement>(".app-body > main");
    return document.activeElement !== null && document.activeElement === (main?.querySelector("h1") ?? main);
  });
}

/** Frames that come late, on demand: once `late(true)` runs, each `requestAnimationFrame`
 * callback waits `ms` first, as WebKit's frames do under load (BL-165). `settled()` switches it
 * off and waits until none is pending (a late frame may ask for another: that one is not late);
 * `window.__lateRan` counts the late callbacks run so far. Install before the page loads. */
export async function lateFrames(page: Page, ms = 500) {
  await page.addInitScript((ms) => {
    const w = window as unknown as { __late: boolean; __latePending: number; __lateRan: number };
    const raf = window.requestAnimationFrame.bind(window);
    w.__late = false;
    w.__latePending = 0;
    w.__lateRan = 0;
    window.requestAnimationFrame = (f) => {
      if (!w.__late) return raf(f);
      w.__latePending += 1;
      window.setTimeout(() => raf((t) => (w.__latePending -= 1, (w.__lateRan += 1), f(t))), ms);
      return 0;
    };
  }, ms);
  return {
    late: (on: boolean) => page.evaluate((on) => void ((window as unknown as { __late: boolean }).__late = on), on),
    settled: async () => {
      await page.evaluate(() => void ((window as unknown as { __late: boolean }).__late = false));
      await expect.poll(() => page.evaluate(() => (window as unknown as { __latePending: number }).__latePending)).toBe(0);
    },
  };
}

export type TransferRoute = "coreToShielded" | "coreToPlatform" | "coreToMixing" | "shieldedToCore" | "shieldedToPlatform" | "platformToCore" | "platformToShielded";

/** Home's Transfer shortcut, choosing the requested source and destination pools. */
export async function openTransfer(page: Page, route: TransferRoute) {
  const body = page.getByTestId("transfer-body");
  await page.getByTestId("shortcut-transfer").click();
  await body.waitFor();
  if (route === "platformToCore" || route === "platformToShielded" || route === "shieldedToCore" || route === "shieldedToPlatform") {
    const pool = route === "platformToCore" || route === "platformToShielded" ? "platform" : "shielded";
    if (!(await page.getByTestId(`transfer-picker-${pool}`).isVisible())) await page.getByTestId("transfer-from").click();
    await page.getByTestId(`transfer-picker-${pool}`).click();
    if ((await body.getAttribute("data-route")) !== route) {
      await page.getByTestId("transfer-to").click();
      await page.getByTestId(route === "shieldedToPlatform" ? "transfer-picker-platform" : route === "platformToShielded" ? "transfer-picker-shielded" : "transfer-picker-core").click();
    }
  } else if ((await body.getAttribute("data-route")) !== route) {
    await page.getByTestId("transfer-to").click();
    await page.getByTestId(route === "coreToShielded" ? "transfer-picker-shielded" : route === "coreToMixing" ? "transfer-picker-mixing" : "transfer-picker-platform").click();
  }
  await expect(body).toHaveAttribute("data-route", route);
}

/** Whether Transfer offers `pool` as the source (an empty pool is not offered); the sheet closes again. */
export async function transferSourceOffered(page: Page, pool: "shielded" | "platform"): Promise<boolean> {
  await page.getByTestId("shortcut-transfer").click();
  await page.getByTestId("transfer-body").waitFor();
  await page.getByTestId("transfer-from").click();
  const offered = (await page.getByTestId(`transfer-picker-${pool}`).getAttribute("aria-disabled")) !== "true";
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("transfer-picker")).toHaveCount(0);
  await page.getByTestId("transfer-cancel").click();
  await expect(page.getByTestId("transfer-sheet")).toHaveCount(0);
  return offered;
}

/** Transfer does not offer `pool` as the source: it has nothing to move. Its From row is shown,
 * not chosen, and the swap does not make it the source either. */
export async function transferSourceNotOffered(page: Page, pool: "shielded" | "platform") {
  await page.getByTestId("shortcut-transfer").click();
  await page.getByTestId("transfer-body").waitFor();
  await page.getByTestId("transfer-from").click();
  await expect(page.getByTestId(`transfer-picker-${pool}`)).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("transfer-picker")).toHaveCount(0);
  await expect(page.getByTestId("transfer-from")).not.toHaveAttribute("data-pool", pool);
  if ((await page.getByTestId("transfer-to").getAttribute("data-pool")) === pool) await expect(page.getByTestId("transfer-swap")).toBeDisabled();
}

/** Platform → Dash wallet through Transfer, at the move's own confirmation. */
export async function moveFromPlatform(page: Page) {
  await openTransfer(page, "platformToCore");
  await page.getByTestId("transfer-continue").click();
  await expect(page.getByTestId("platform-move-body")).toBeVisible();
}

/** What Transfer from Platform says while it can't move (Continue waits); the sheet is closed after. */
export async function platformMoveWhy(page: Page): Promise<string | null> {
  if (!(await transferSourceOffered(page, "platform"))) return null;
  await openTransfer(page, "platformToCore");
  await expect(page.getByTestId("transfer-continue")).toBeDisabled();
  const why = await page.getByTestId("transfer-unavailable").textContent();
  await page.getByTestId("transfer-cancel").click();
  await expect(page.getByTestId("transfer-sheet")).toHaveCount(0);
  return why;
}

/** Pay: opens one of the form's folded sections, "Add note" (`pay-add-note`) or "Advanced"
 * (`pay-more-options`), by its button in the options row, unless it is already open. */
export async function openPaySection(page: Page, section: "pay-add-note" | "pay-more-options") {
  const toggle = page.getByTestId(`${section}-toggle`);
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(page.getByTestId(section)).toBeVisible();
}

/** The page shell's checks: a narrow (the smallest window), the default and a wide window. */
export const SHELL_WIDTHS = { narrow: { width: 920, height: 600 }, default: { width: 1280, height: 820 }, wide: { width: 1920, height: 1080 } } as const;

/** A balance row's pending caption (a transfer on its way to it). */
export const pendingCaption = (page: Page, pool: "shielded" | "platform") => page.getByTestId(`breakdown-${pool}`).locator(".breakdown-subtitle");

/** Opens a balance's sheet and taps the Finish of the transfer on its way that only the user can finish. */
export async function finishFromBalance(page: Page, pool: "shielded" | "platform") {
  await page.getByTestId(`breakdown-${pool}`).click();
  await page.getByTestId("balance-info-sheet").getByTestId("pending-finish").click();
}

/** The map's tile host, stubbed: a style with only a land-coloured background, so a run never
 * depends on live tiles. `DW_LIVE_TILES=1` lets screenshot runs load the real ones. */
export async function stubMapTiles(page: Page) {
  if (process.env.DW_LIVE_TILES === "1") return;
  await page.route("https://tiles.openfreemap.org/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/styles/"))
      return route.fulfill({
        contentType: "application/json",
        // A blank style in the theme's tone that still carries the map's credit.
        body: JSON.stringify({
          version: 8,
          sources: { credit: { type: "geojson", data: { type: "FeatureCollection", features: [] }, attribution: "OpenFreeMap © OpenStreetMap" } },
          layers: [
            { id: "land", type: "background", paint: { "background-color": path.includes("dark") ? "#1f2326" : "#e6ebe4" } },
            { id: "credit", type: "circle", source: "credit" },
          ],
        }),
      });
    return route.fulfill({ status: 404, body: "" });
  });
}
