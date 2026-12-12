import { mkdirSync } from "node:fs";
import { join } from "node:path";
import jsQR from "jsqr";
import { expect, test, type Page } from "@playwright/test";
import { stubMapTiles, THEMES, type Theme } from "../helpers";
import { fromMore, giftSignInOnPhone, horizontalOverflow, openGiftOnPhone, openPhone, settle } from "./phone";

// A bought gift card on a phone, at the till: the code first and large, the number and PIN one
// line each, the rest behind rows. One card per shape the fixture has: PiggyCards names Code 128;
// Bitrefill gives a number and a PIN only, its merchant's instructions asking for a QR.
// DW_REDEEM_SHOTS=<dir> writes <dir>/<theme>/NN-name-<width>.png.

const OUT = process.env.DW_REDEEM_SHOTS;

async function shot(page: Page, theme: Theme, name: string) {
  await settle(page);
  expect.soft(await horizontalOverflow(page), name).toEqual([]);
  if (!OUT) return;
  const dir = join(OUT, theme);
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}-${page.viewportSize()!.width}.png`) });
}

/** Pixel Arcade's $20 Bitrefill card, bought as a guest and delivered. */
async function bitrefillPaid(page: Page, theme: "light" | "dark", noBarcode = false) {
  await stubMapTiles(page);
  await openPhone(page, "funded", theme, "&network=mainnet");
  if (noBarcode) await page.evaluate(() => (window.__dwFixture!.world.bitrefillNoBarcode = true));
  await fromMore(page, "settings-advanced");
  await page.getByTestId("settings-gift-cards-bitrefill").check();
  await page.getByTestId("compact-back").tap();
  await fromMore(page, "explore");
  await page.getByTestId("explore-scope-all").tap();
  await openGiftOnPhone(page, "pixel arcade");
  await page.getByTestId("gift-mode-fixed").tap();
  await page.getByTestId("gift-amount-2000").tap();
  await page.getByTestId("bitrefill-guest-email-input").fill("guest@example.invalid");
  await pay(page);
}

/** What a camera reads from the drawn QR: the element's screenshot, decoded. */
async function decodeQr(page: Page, testId: string): Promise<string | null> {
  const png = await page.getByTestId(testId).screenshot();
  const { data, width, height } = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return { data: [...ctx.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  }, png.toString("base64"));
  return jsQR(Uint8ClampedArray.from(data), width, height)?.data ?? null;
}

async function pay(page: Page) {
  await page.getByTestId("gift-quote-submit").tap();
  await page.getByRole("button", { name: "Continue to Pay" }).tap();
  await page.getByTestId("pay-confirm").waitFor();
  const passphrase = page.getByTestId("pay-confirm-passphrase");
  if (await passphrase.isVisible()) await passphrase.fill("demo");
  await page.getByTestId("pay-confirm-send").tap();
  await page.getByTestId("gift-redeem").waitFor();
}

/** Each text row under the code holds one line. */
async function oneLine(page: Page, testId: string) {
  const box = (await page.getByTestId(testId).boundingBox())!;
  expect(box.height, testId).toBeLessThanOrEqual(48);
}

for (const theme of THEMES) {
  test(`a PiggyCards card shows the Code 128 it names, full screen on a tap (${theme})`, async ({ page }) => {
    await stubMapTiles(page);
    await openPhone(page, "funded", theme, "&network=mainnet");
    await fromMore(page, "settings-advanced");
    await page.getByTestId("settings-gift-cards-piggycards").check();
    await page.getByTestId("compact-back").tap();
    await fromMore(page, "explore");
    await giftSignInOnPhone(page);
    await openGiftOnPhone(page, "hudson market");
    await page.getByTestId("gift-amount-2500").tap();
    await pay(page);
    const code = page.getByTestId("gift-redeem-code");
    await expect(code).toHaveAttribute("data-format", "code128");
    await expect(code.getByTestId("gift-barcode-bars")).toBeVisible();
    await expect(page.getByTestId("gift-redeem-switch")).toHaveCount(0);
    await oneLine(page, "gift-redeem-number");
    await oneLine(page, "gift-redeem-pin");
    await expect(page.getByRole("button", { name: "Refresh order" })).toHaveCount(0);
    await shot(page, theme, "01-piggy-card");
    const bright = () => page.evaluate(() => (window as { __dwScreenBright?: boolean[] }).__dwScreenBright ?? []);
    await code.tap();
    await expect(page.getByTestId("gift-cashier-sheet").getByTestId("gift-barcode-bars")).toBeVisible();
    // The till's view asks the phone for a bright screen kept on, and gives it back on close.
    await expect.poll(async () => (await bright()).at(-1)).toBe(true);
    await shot(page, theme, "02-piggy-cashier");
    await page.getByTestId("gift-cashier-sheet").getByRole("button", { name: "Close" }).first().tap();
    await expect.poll(async () => (await bright()).at(-1)).toBe(false);
    // Closed and opened again at once, it ends bright.
    await code.tap();
    await page.getByTestId("gift-cashier-sheet").getByRole("button", { name: "Close" }).first().tap();
    await code.tap();
    await expect(page.getByTestId("gift-cashier-sheet")).toBeVisible();
    await expect.poll(async () => (await bright()).at(-1)).toBe(true);
    await page.getByTestId("gift-cashier-sheet").getByRole("button", { name: "Close" }).first().tap();
    await page.getByTestId("gift-order-details").tap();
    await expect(page.getByTestId("gift-order-details-sheet").getByTestId("gift-order-id")).toBeVisible();
    await oneLine(page, "gift-order-id");
    await shot(page, theme, "03-piggy-details");
  });

  test(`a Bitrefill card draws the QR it names, and reads back (${theme})`, async ({ page }) => {
    await bitrefillPaid(page, theme);
    const code = page.getByTestId("gift-redeem-code");
    await expect(code).toHaveAttribute("data-format", "qr");
    await expect(page.getByTestId("gift-redeem-switch")).toHaveCount(0);
    await expect.poll(() => decodeQr(page, "gift-redeem-code"), { timeout: 15_000 }).toBe("FIXTURE-BITREFILL-CODE");
    await oneLine(page, "gift-redeem-number");
    await oneLine(page, "gift-redeem-pin");
    await expect(page.getByTestId("gift-redeem-pin")).toContainText("4321");
    await shot(page, theme, "04-bitrefill-qr");
  });

  test(`a Bitrefill card with a number and PIN alone starts on the QR its instructions ask for, bars one tap away (${theme})`, async ({ page }) => {
    await bitrefillPaid(page, theme, true);
    const code = page.getByTestId("gift-redeem-code");
    await expect(code).toHaveAttribute("data-format", "qr");
    await expect.poll(() => decodeQr(page, "gift-redeem-code"), { timeout: 15_000 }).toBe("FIXTURE-BITREFILL-CODE");
    await page.getByTestId("gift-redeem-code128").tap();
    await expect(code).toHaveAttribute("data-format", "code128");
    await shot(page, theme, "05-bitrefill-bars");
    await page.getByTestId("gift-redeem-how").tap();
    await expect(page.getByTestId("gift-instructions")).toContainText("scan the QR code");
    await shot(page, theme, "06-bitrefill-how");
  });
}
