import type { Page } from "@playwright/test";

/** The fixture PIN wallet's PIN (src/fixture/phone.ts `FIXTURE_PIN`). */
export const FIXTURE_PIN_DIGITS = "123456";

/** Taps `digits` on the pad whose test id prefix is `pad` (`<pad>-key-<d>`). */
export async function enterPin(page: Page, pad: string, digits: string) {
  for (const d of digits) await page.getByTestId(`${pad}-key-${d}`).tap();
}
