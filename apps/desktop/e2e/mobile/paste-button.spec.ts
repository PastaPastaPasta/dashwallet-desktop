import { expect, test, type Page } from "@playwright/test";
import { openPhone } from "./phone";

// iOS's one-tap Paste: the system's Paste button (UIPasteControl) over the app's own, its text back as the
// shell event `pasted`, with no clipboard read and so no "Allow Paste" prompt. The fixture's phone records
// each placement (`&pasteButton=1`).

const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";
type Place = { x: number; y: number; width: number; height: number; mode?: string } | null;

async function countReads(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __reads: number };
    w.__reads = 0;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => (w.__reads++, "nothing"), writeText: async () => {} },
    });
  });
}

async function openSend(page: Page) {
  await countReads(page);
  await openPhone(page, "funded", "light", "&pasteButton=1");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await expect(page.getByTestId("pay-paste")).toBeVisible();
}

const places = (page: Page) => page.evaluate(() => (window as unknown as { __dwPastePlaces: Place[] }).__dwPastePlaces);
const last = async (page: Page) => (await places(page)).at(-1);

async function over(page: Page, testId: string) {
  await expect.poll(async () => {
    const box = (await page.getByTestId(testId).boundingBox())!;
    const p = await last(page);
    return p ? [p.x, p.y, p.width, p.height].map((v, i) => Math.abs(v - [box.x, box.y, box.width, box.height][i]) < 1) : null;
  }).toEqual([true, true, true, true]);
}

const shell = (page: Page, event: unknown) => page.evaluate((e) => window.__dwFixture!.shellEvent(e as never), event);

test("Send: the system Paste lies over Paste and pastes a link in one tap, reading no clipboard", async ({ page }) => {
  await openSend(page);
  await over(page, "pay-paste");
  await shell(page, { kind: "pasted", text: `dash:${ADDRESS}?amount=0.1` });
  await expect(page.getByTestId("pay-recipient-chip")).toBeVisible();
  await expect(page.getByTestId("pay-amount")).toHaveValue(/^0\.10?$/);
  // The recipient chosen, Paste is gone, and the system button with it.
  await expect(page.getByTestId("pay-paste")).toHaveCount(0);
  await expect.poll(() => last(page)).toBeNull();
  expect(await page.evaluate(() => (window as unknown as { __reads: number }).__reads)).toBe(0);
});

test("an empty clipboard: Paste is not offered and no system button shows", async ({ page }) => {
  await page.addInitScript(() => ((window as unknown as { __dwPasteHint: boolean }).__dwPasteHint = false));
  await openSend(page);
  await expect(page.getByTestId("pay-paste")).toBeDisabled();
  await page.waitForTimeout(300);
  expect((await places(page)).filter(Boolean)).toEqual([]);
});

test("the scanner's Paste takes the system button over, and gives it back on close", async ({ page }) => {
  await openSend(page);
  await over(page, "pay-paste");
  await page.getByTestId("pay-scan-open").tap();
  await over(page, "pay-scanner-paste");
  expect((await last(page))!.mode).toBe("iconAndLabel");
  await shell(page, { kind: "pasted", text: "hello there" });
  await expect(page.getByTestId("pay-scanner-status")).toHaveAttribute("role", "alert");
  await page.goBack();
  await expect(page.getByTestId("pay-scanner")).toHaveCount(0);
  await over(page, "pay-paste");
});

test("back in front, the system Paste is placed again (the shell removed it in the background)", async ({ page }) => {
  await openSend(page);
  await over(page, "pay-paste");
  const before = (await places(page)).length;
  await shell(page, { kind: "presence", state: "away" });
  await shell(page, { kind: "presence", state: "front" });
  await expect.poll(async () => (await places(page)).length).toBeGreaterThan(before);
  await over(page, "pay-paste");
});

test("without the system button (Android), Paste reads the clipboard itself", async ({ page }) => {
  await countReads(page);
  await openPhone(page, "funded", "light", "", "android");
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-paste").tap();
  expect(await page.evaluate(() => (window as unknown as { __reads: number }).__reads)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __dwPastePlaces?: unknown }).__dwPastePlaces)).toBeUndefined();
});

test("covered (not away), the system Paste stays placed, so a button gone meanwhile still takes it away", async ({ page }) => {
  await openSend(page);
  await over(page, "pay-paste");
  await shell(page, { kind: "presence", state: "covered" });
  await page.getByTestId("pay-address").fill(ADDRESS);
  await expect(page.getByTestId("pay-paste")).toHaveCount(0);
  await expect.poll(() => last(page)).toBeNull();
});
