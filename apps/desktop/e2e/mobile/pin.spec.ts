import { expect, test, type Page } from "@playwright/test";
import { MAIN_PHRASE } from "../../src/fixture/vault";
import { seriousAxeViolations } from "../axe";
import { trackPageErrors } from "../helpers";
import { backUpNow, fromMore, openActivity, openPhone, settle, tab } from "./phone";
import { enterPin, FIXTURE_PIN_DIGITS as PIN } from "./pin";

// The app PIN on a phone (briefs/pin-unlock.md): the fixture phone's default wallet is a PIN wallet
// with Face ID; `unlock=pin-nobio` has no biometric on it, `pinFailed=<n>` counts wrong PINs.

const world = <T,>(page: Page, read: string) => page.evaluate(`window.__dwFixture.world.${read}`) as Promise<T>;
const prompts = (page: Page) => world<number>(page, "phone.prompts");
const lockState = (page: Page) => world<string>(page, "lock.state");
const answer = (page: Page, a: "ok" | "cancel") => page.evaluate((x) => window.__dwFixture!.setPromptAnswers([x]), a);

async function lock(page: Page) {
  await fromMore(page, "lock");
  await page.getByTestId("lock-screen").waitFor();
}

/** Locks from a page without the tab bar (Settings ▸ Security), as the auto-lock would. */
async function lockedOrLock(page: Page) {
  await expect(page.getByTestId("settings-pin-sheet")).toHaveCount(0);
  await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "lock" }));
  await page.getByTestId("lock-screen").waitFor();
}

/** The lock screen with the Face ID prompt cancelled: the pad is what is left. */
async function lockToPad(page: Page, extra = "") {
  await openPhone(page, "funded", "light", `&prompt=cancel${extra}`);
  await lock(page);
  await expect(page.getByTestId("lock-screen")).toHaveAttribute("data-unlock", "pin");
  await expect(page.getByTestId("lock-pin-keys")).toBeVisible();
}

const dots = (page: Page, pad: string) => page.getByTestId(`${pad}-dots`);
const home = (page: Page) => expect(page.getByTestId("compact-topbar")).toBeVisible({ timeout: 15_000 });
/** Onboarding closed onto Home (the shell's top bar draws under it meanwhile). */
async function onboarded(page: Page) {
  await expect(page.getByTestId("onboarding")).toHaveCount(0, { timeout: 15_000 });
  await home(page);
}

test.describe.configure({ timeout: 120_000 });

test.describe("lock screen", () => {
  test("Face ID asks once by itself and opens the wallet", async ({ page }) => {
    const errors = trackPageErrors(page);
    await openPhone(page);
    const before = await prompts(page);
    await lock(page);
    await home(page);
    expect(await prompts(page)).toBe(before + 1);
    expect(await lockState(page)).toBe("unlocked");
    expect(errors).toEqual([]);
  });

  test("a cancelled Face ID leaves the pad, silent; the PIN opens the wallet", async ({ page }) => {
    await lockToPad(page);
    await expect(page.getByTestId("lock-error")).toHaveText("");
    await expect(page.getByTestId("lock-screen").locator("input")).toHaveCount(0);
    await enterPin(page, "lock-pin", "123");
    await expect(dots(page, "lock-pin")).toHaveAttribute("data-count", "3");
    await expect(page.getByRole("status").filter({ hasText: "3 of 6 entered" })).toHaveCount(1);
    await enterPin(page, "lock-pin", "456");
    await home(page);
  });

  test("a wrong PIN shakes, clears and says Wrong PIN where the eye is; the wallet stays locked", async ({ page }) => {
    await lockToPad(page);
    await enterPin(page, "lock-pin", "000000");
    await expect(dots(page, "lock-pin")).toHaveClass(/is-shaking/);
    await expect(dots(page, "lock-pin")).toHaveAttribute("data-count", "0");
    await expect(page.getByTestId("lock-error")).toHaveText("Wrong PIN");
    await expect(page.getByTestId("lock-error")).toBeVisible();
    await expect(page.getByTestId("lock-error")).toHaveAttribute("role", "alert");
    // Said once: the dots' own line is quiet while the refusal is.
    await expect(page.getByTestId("lock-pin-said")).toHaveText("");
    // It stays while the next PIN is typed, as the official apps keep it, and is not said again.
    await page.getByTestId("lock-pin-key-1").tap();
    await expect(page.getByTestId("lock-error")).toHaveText("Wrong PIN");
    await expect(page.getByTestId("lock-pin-said")).toHaveText("1 of 6 entered");
    await page.getByTestId("lock-pin-delete").tap();
    await expect(page.getByTestId("lock-pin-said")).toHaveText("0 of 6 entered");
    // Face ID asked instead: the wrong PIN is no longer the news.
    await page.getByTestId("lock-pin-biometric").tap();
    await expect(page.getByTestId("lock-error")).toHaveText("");
    expect(await lockState(page)).toBe("locked");
    // The PIN's own counter (the native lane's), not the vault's passphrase count.
    expect(await world<number>(page, "phone.pinFailed")).toBe(1);
  });

  test("a failure that is not a wrong PIN: no shake, no Wrong PIN, its own line", async ({ page }) => {
    await lockToPad(page, "&fail=unlock:none");
    await enterPin(page, "lock-pin", PIN);
    await expect(page.getByTestId("lock-error")).not.toHaveText("");
    await expect(page.getByTestId("lock-error")).not.toContainText("Wrong PIN");
    await expect(dots(page, "lock-pin")).not.toHaveClass(/is-shaking/);
    expect(await lockState(page)).toBe("locked");
  });

  test("with few attempts left the wait line says how many", async ({ page }) => {
    await openPhone(page, "funded", "light", "&prompt=cancel&pinFailed=6");
    await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
    await lock(page);
    await expect(page.getByTestId("lock-pin-key-1")).toBeEnabled();
    await enterPin(page, "lock-pin", "000000");
    const line = /^Try again in \d+ h \d+ min · 3 attempts left, then only your recovery phrase opens this wallet$/;
    await expect(page.getByTestId("lock-error")).toHaveText(line);
    await expect(page.getByTestId("lock-error")).toBeVisible();
    await expect(page.getByTestId("lock-error-wait-said")).toHaveText(line);
  });

  test("with few attempts left the lock screen says what the last one does before any attempt", async ({ page }) => {
    await openPhone(page, "funded", "light", "&prompt=cancel&pinFailed=9");
    await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
    await lock(page);
    await expect(page.getByTestId("lock-pin-key-1")).toBeEnabled();
    await expect(page.getByTestId("lock-error")).toHaveText("1 attempt left, then only your recovery phrase opens this wallet");
    await expect(page.getByTestId("lock-error")).toBeVisible();
  });

  test("a wallet never backed up keeps its PIN: no count of attempts, the tenth wrong one waits", async ({ page }) => {
    await openPhone(page, "funded", "light", "&prompt=cancel&pinFailed=9&backup=pending");
    await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
    await lock(page);
    await expect(page.getByTestId("lock-pin-key-1")).toBeEnabled();
    await expect(page.getByTestId("lock-error")).toHaveText("");
    await enterPin(page, "lock-pin", "000000");
    await expect(page.getByTestId("lock-error")).toHaveText(/^Try again in /);
    await expect(page.getByTestId("lock-error")).not.toContainText("attempt");
    expect(await world<boolean>(page, "phone.pinDestroyed")).toBe(false);
    await expect(page.getByTestId("lock-forgot")).toBeVisible();
  });

  test("after an unlock the user is where they were: the same tab, the same open sheet", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await openActivity(page);
    await page.locator("button.tx-row[data-txid]").first().tap();
    await page.getByTestId("tx-detail").waitFor();
    await page.evaluate(() => window.__dwFixture!.shellCommand({ kind: "lock" }));
    await page.getByTestId("lock-screen").waitFor();
    await enterPin(page, "lock-pin", PIN);
    await expect(page.getByTestId("tx-list")).toBeVisible();
    await expect(page.getByTestId("tx-detail")).toBeVisible();
    await expect(page.getByTestId("tab-activity")).toHaveAttribute("aria-current", /page|true/);
  });

  test("Delete takes back a digit; a hardware keyboard types and deletes too", async ({ page }) => {
    await lockToPad(page);
    await enterPin(page, "lock-pin", "12");
    await page.getByTestId("lock-pin-delete").tap();
    await expect(dots(page, "lock-pin")).toHaveAttribute("data-count", "1");
    await page.keyboard.press("Backspace");
    await expect(dots(page, "lock-pin")).toHaveAttribute("data-count", "0");
    await page.keyboard.type(PIN);
    await home(page);
  });

  test("the pad's Face ID key asks again", async ({ page }) => {
    await lockToPad(page);
    const before = await prompts(page);
    await answer(page, "ok");
    await page.getByTestId("lock-pin-biometric").tap();
    await home(page);
    expect(await prompts(page)).toBe(before + 1);
  });

  test("a wallet without Face ID: no prompt, no biometric key", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    const before = await prompts(page);
    await lock(page);
    await expect(page.getByTestId("lock-pin-keys")).toBeVisible();
    await expect(page.getByTestId("lock-pin-biometric")).toHaveCount(0);
    expect(await prompts(page)).toBe(before);
    await enterPin(page, "lock-pin", PIN);
    await home(page);
  });

  test("a wait is a countdown, and the keys wait with it", async ({ page }) => {
    await lockToPad(page, "&pinFailed=4");
    await expect(page.getByTestId("lock-error")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("lock-pin-key-1")).toBeDisabled();
  });

  test("a wait of hours reads in hours and minutes, not as a clock", async ({ page }) => {
    // Seven wrong: three left, so the line also says what the last one does.
    const line = /^Try again in 21 h \d+ min · 3 attempts left, then only your recovery phrase opens this wallet$/;
    await lockToPad(page, "&pinFailed=7");
    await expect(page.getByTestId("lock-error")).toHaveText(line);
    await expect(page.getByTestId("lock-error-wait-said")).toHaveText(line);
  });

  test("the third wrong PIN starts a wait", async ({ page }) => {
    await lockToPad(page, "&pinFailed=2");
    await enterPin(page, "lock-pin", "000000");
    await expect(page.getByTestId("lock-error")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("lock-error")).toHaveAttribute("role", "timer");
    // A screen reader hears the wait as shown when it starts, then again only when a minute
    // passes: never each second.
    await expect(page.getByTestId("lock-error-wait-said")).toHaveText(/^Try again in \d+:\d\d$/);
    const minute = (text: string | null) => Number(/in (\d+):/.exec(text ?? "")![1]);
    const said = await page.getByTestId("lock-error-wait-said").textContent();
    await page.waitForTimeout(2_100);
    const later = await page.getByTestId("lock-error-wait-said").textContent();
    if (minute(later) === minute(said)) expect(later).toBe(said);
    await expect(page.getByTestId("lock-pin-key-5")).toBeDisabled();
  });

  test("after the last attempt only the recovery phrase is offered", async ({ page }) => {
    await lockToPad(page, "&pinFailed=10").catch(() => undefined);
    await expect(page.getByTestId("lock-pin-keys")).toHaveCount(0);
    await expect(page.getByTestId("lock-quick")).toHaveCount(0);
    await expect(page.getByTestId("lock-forgot")).toHaveText("Restore with recovery phrase");
  });

  test("a PIN the phone invalidated says so, never Wrong PIN; with no biometric only the recovery phrase is offered", async ({ page }) => {
    await lockToPad(page, "&pinInvalidated=1");
    await enterPin(page, "lock-pin", PIN);
    await expect(page.getByTestId("lock-error")).toHaveText("This phone's security changed, so the PIN no longer opens this wallet.");
    await expect(dots(page, "lock-pin")).not.toHaveClass(/is-shaking/);
    expect(await world<number>(page, "phone.pinFailed")).toBe(0);
    expect(await lockState(page)).toBe("locked");

    await lockToPad(page, "&unlock=pin-nobio&pinInvalidated=1").catch(() => undefined);
    await expect(page.getByTestId("lock-pin-keys")).toHaveCount(0);
    await expect(page.getByTestId("lock-forgot")).toHaveText("Restore with recovery phrase");
  });

  test("Forgot PIN: the recovery phrase, then a new PIN twice; the new PIN opens the wallet", async ({ page }) => {
    await lockToPad(page, "&unlock=pin-nobio");
    await page.getByTestId("lock-forgot").tap();
    await page.getByTestId("forgot-passphrase").waitFor();
    // A PIN wallet's reset says PIN, never passphrase.
    await expect(page.getByRole("dialog", { name: "Reset PIN" })).toBeVisible();
    await page.locator('[data-testid="forgot-wallet"], [data-testid="forgot-accept"], [data-testid="forgot-phrase-input"]').first().waitFor();
    if (await page.getByTestId("forgot-wallet").count()) await page.getByTestId("forgot-wallet").first().tap();
    if (await page.getByTestId("forgot-accept").count()) await page.getByTestId("forgot-accept").tap();
    await page.getByTestId("forgot-phrase-input").fill(MAIN_PHRASE);
    await page.getByTestId("forgot-continue").tap();
    await expect(page.getByTestId("forgot-pin-keys")).toBeVisible();
    await expect(page.getByTestId("forgot-new-new")).toHaveCount(0);
    await enterPin(page, "forgot-pin", "246810");
    await enterPin(page, "forgot-pin", "246811");
    await expect(page.getByTestId("forgot-pin-status")).toHaveText("Doesn't match");
    await enterPin(page, "forgot-pin", "246810");
    await page.getByTestId("forgot-done").waitFor({ timeout: 15_000 });
    await expect(page.getByTestId("forgot-done")).toHaveText("Your PIN was reset.");
    expect(await world<boolean>(page, "phone.pin")).toBe(true);
    await page.getByTestId("forgot-close").tap();
    await expect(page.getByTestId("forgot-passphrase")).toHaveCount(0);
    await lockedOrLock(page);
    await enterPin(page, "lock-pin", PIN);
    await expect(dots(page, "lock-pin")).toHaveClass(/is-shaking/);
    await enterPin(page, "lock-pin", "246810");
    await home(page);
  });

  test("Quick Receive and Scan to pay sit above the pad, apart from it, on a small phone", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await lockToPad(page);
    const keys = (await page.getByTestId("lock-pin-keys").boundingBox())!;
    for (const id of ["lock-receive", "lock-scan-pay", "lock-pin-key-1", "lock-pin-key-0", "lock-pin-delete"]) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect(box.y + box.height, id).toBeLessThanOrEqual(640);
      expect(box.height, id).toBeGreaterThanOrEqual(44);
      if (!id.startsWith("lock-pin")) expect(box.y + box.height, id).toBeLessThanOrEqual(keys.y);
    }
  });

  test("while mixing goes on, the PIN lock screen says so in one line; not otherwise", async ({ page }) => {
    await openPhone(page, "coinjoin-locked-mixing", "light", "&prompt=cancel&coinjoin=on");
    await page.getByTestId("lock-screen").waitFor();
    await expect(page.getByTestId("lock-screen")).toHaveAttribute("data-unlock", "pin");
    await expect(page.getByTestId("lock-mixing-continues")).toHaveText("Mixing continues while locked.");
    await lockToPad(page);
    await expect(page.getByTestId("lock-mixing-continues")).toHaveCount(0);
  });

  test("the dots sit at the optical middle, and Forgot PIN? clears a Face ID badge in the screen's centre", async ({ page }) => {
    await lockToPad(page);
    const brand = (await page.locator(".pin-lock-brand").boundingBox())!;
    const dots = (await page.getByTestId("lock-pin-dots").boundingBox())!;
    const tiles = (await page.getByTestId("lock-quick").boundingBox())!;
    const above = dots.y - (brand.y + brand.height);
    const below = tiles.y - (dots.y + dots.height);
    expect(above).toBeLessThanOrEqual(below);
    expect(above).toBeGreaterThan(below * 0.4);
    // A Face ID iPhone (812 pt tall or more) draws its 156 pt badge in the middle of the screen;
    // an SE has Touch ID, and Android's prompt is a sheet from the foot.
    const forgot = (await page.getByTestId("lock-forgot").boundingBox())!;
    const height = page.viewportSize()!.height;
    if (height >= 812) expect(forgot.y + forgot.height).toBeLessThanOrEqual(height / 2 - 78);
  });

  test("the pad has no serious axe violation", async ({ page }) => {
    await lockToPad(page);
    expect(await seriousAxeViolations(page)).toEqual([]);
    await expect(page.getByTestId("lock-pin-key-5")).toHaveAccessibleName(/^5/);
    await expect(page.getByTestId("lock-pin-delete")).toHaveAccessibleName("Delete");
    await expect(page.getByTestId("lock-pin-biometric")).toHaveAccessibleName("Face ID");
  });

  test("a passphrase wallet's field waits for a tap on a phone", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=passphrase");
    await lock(page);
    const field = page.getByTestId("lock-field");
    await expect(field).toBeVisible();
    await expect(field).not.toBeFocused();
    await field.tap();
    await expect(field).toBeFocused();
  });
});

test.describe("onboarding", () => {
  /** Counts taps on the way: a key of the pad is one tap. */
  const counter = (page: Page) => {
    const c = {
      taps: 0,
      tap: async (id: string) => {
        c.taps++;
        await page.getByTestId(id).tap();
      },
      pin: async (digits: string) => {
        c.taps += digits.length;
        await enterPin(page, "onboarding-pin", digits);
      },
    };
    return c;
  };

  test("create in 15 taps: Set a PIN, Confirm PIN, Use Face ID?, Later, Home; Home and Security ask for the backup", async ({ page }) => {
    await openPhone(page, "no-wallet");
    const c = counter(page);
    await c.tap("onboarding-create");
    await expect(page.getByRole("heading", { name: "Set a PIN" })).toBeVisible();
    await expect(page.getByTestId("onboarding-choosePassphrase").locator("input")).toHaveCount(0);
    await c.pin(PIN);
    await expect(page.getByRole("heading", { name: "Confirm PIN" })).toBeVisible();
    await c.pin(PIN);
    await expect(page.getByRole("heading", { name: "Use Face ID?" })).toBeVisible();
    // A step of its own: the bar moves on from Set a PIN.
    await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuenow", "2");
    await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuemax", "4");
    // The question names it; the button does not say it again.
    await expect(page.getByTestId("onboarding-biometric-yes")).toHaveText("Turn on");
    await c.tap("onboarding-biometric-yes");
    await expect(page.getByRole("heading", { name: "Back up your wallet" })).toBeVisible();
    await expect(page.getByTestId("onboarding-progress")).toHaveAttribute("aria-valuenow", "3");
    await expect(page.getByTestId("onboarding-phrase-words")).toHaveCount(0);
    await c.tap("onboarding-backup-later");
    await onboarded(page);
    // 1 Create + 6 + 6 + Use Face ID + Later (and one Face ID glance); official iOS: 4 + 8 digits.
    expect(c.taps).toBe(15);
    expect(await world<boolean>(page, "phone.pin")).toBe(true);
    // Face ID is turned on once the wallet is added.
    await expect.poll(() => world<boolean>(page, "lock.quickUnlockEnrolled")).toBe(true);
    // One quiet row on Home; the same entry in Security.
    const row = page.getByTestId("home-phrase-backup");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Back up your wallet");
    await fromMore(page, "settings-security");
    await expect(page.getByTestId("settings-backup-phrase")).toHaveText("Back up your wallet");
    await expect(page.getByTestId("settings-security-recovery-phrase")).toHaveCount(0);
  });

  test("Back up your wallet: the PIN, the phrase, its check; then the row goes and Security shows the phrase again", async ({ page }) => {
    await openPhone(page, "empty-activity", "light", "&backup=pending");
    const row = page.getByTestId("home-phrase-backup");
    await expect(row).toBeVisible();
    await page.getByTestId("home-phrase-backup-action").tap();
    await enterPin(page, "recovery-passphrase-pin", PIN);
    const words = await page.getByTestId("recovery-words").locator(".phrase-word").allTextContents();
    expect(words.length).toBeGreaterThanOrEqual(12);
    await page.getByTestId("recovery-continue").tap();
    await expect(page.getByTestId("recovery-words")).toHaveCount(0);
    // A wrong word says so and stays; the right ones in order finish it.
    const slots = await page.getByTestId("verify-slot").all();
    const firstAsked = Number((await slots[0].locator(".verify-slot-label").textContent())!.replace(/\D/g, ""));
    const wrong = page.getByTestId("verify-chip").filter({ hasNotText: new RegExp(`^${words[firstAsked - 1].trim()}$`) }).first();
    await wrong.tap();
    await expect(page.getByTestId("verify-mistake")).not.toBeEmpty();
    await expect(row).toBeVisible();
    for (const slot of slots) {
      const n = Number((await slot.locator(".verify-slot-label").textContent())!.replace(/\D/g, ""));
      await page.getByTestId("verify-chip").filter({ hasText: new RegExp(`^${words[n - 1].trim()}$`) }).first().tap();
    }
    await expect(page.getByTestId("recovery-phrase")).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await fromMore(page, "settings-security");
    await expect(page.getByTestId("settings-security-recovery-phrase")).toBeVisible();
    await expect(page.getByTestId("settings-backup-phrase")).toHaveCount(0);
  });

  test("a funded wallet never backed up: its row is only put off, and returns a day later", async ({ page }) => {
    await openPhone(page, "funded", "light", "&backup=pending");
    const row = page.getByTestId("home-phrase-backup");
    await expect(row).toBeVisible();
    await page.getByTestId("home-phrase-backup-dismiss").tap();
    await expect(row).toHaveCount(0);
    const backHome = async () => {
      await openActivity(page);
      await tab(page, "home");
      await page.getByTestId("hero").waitFor();
    };
    await backHome();
    await expect(row).toHaveCount(0);
    await page.evaluate(() => {
      const f = window.__dwFixture!;
      f.now = new Date(f.now.getTime() + 86_400_000);
    });
    await backHome();
    await expect(row).toBeVisible();
    await expect(row).toHaveCount(1);
  });

  test("an empty wallet's row, dismissed, stays away", async ({ page }) => {
    await openPhone(page, "empty-activity", "light", "&backup=pending");
    const row = page.getByTestId("home-phrase-backup");
    await expect(row).toBeVisible();
    await page.getByTestId("home-phrase-backup-dismiss").tap();
    await expect(row).toHaveCount(0);
    await page.evaluate(() => {
      const f = window.__dwFixture!;
      f.now = new Date(f.now.getTime() + 30 * 86_400_000);
    });
    // Its Activity is empty: there is no list to wait for.
    await tab(page, "activity");
    await expect(page.getByTestId("hero")).toHaveCount(0);
    await tab(page, "home");
    await page.getByTestId("hero").waitFor();
    await expect(row).toHaveCount(0);
  });

  test("a backed-up wallet has no row; nor has a watch-only one, whatever its record says", async ({ page }) => {
    const row = page.getByTestId("home-phrase-backup");
    await openPhone(page, "funded");
    await page.getByTestId("hero").waitFor();
    await expect(row).toHaveCount(0);
    expect(Object.values(await world<Record<string, string>>(page, "phraseBackups ?? {}"))).not.toContain("pending");

    await openPhone(page, "dashpay-watch-only", "light", "&backup=pending");
    await page.getByTestId("hero").waitFor();
    // A watch-only wallet has no phrase to back up, whatever the record says.
    await page.evaluate(() => {
      const w = window.__dwFixture!.world;
      w.phraseBackups = { ...w.phraseBackups, [w.wallets[0].summary.walletId]: "pending" };
    });
    await openActivity(page);
    await tab(page, "home");
    await page.getByTestId("hero").waitFor();
    await expect(row).toHaveCount(0);
  });

  test("closing the backup before its check leaves the row; a put-off row stays in Security", async ({ page }) => {
    await openPhone(page, "funded", "light", "&backup=pending");
    const row = page.getByTestId("home-phrase-backup");
    await expect(row).toBeVisible();
    await page.getByTestId("home-phrase-backup-action").tap();
    await enterPin(page, "recovery-passphrase-pin", PIN);
    await page.getByTestId("recovery-words").waitFor();
    await page.getByTestId("recovery-phrase").locator(".sheet-close").tap();
    await expect(page.getByTestId("recovery-phrase")).toHaveCount(0);
    await expect(row).toBeVisible();
    // Put off, the row goes for now; Security's entry is the same backup.
    await page.getByTestId("home-phrase-backup-dismiss").tap();
    await expect(row).toHaveCount(0);
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-backup-phrase").tap();
    await expect(page.getByTestId("recovery-passphrase-pin-keys")).toBeVisible();
  });

  test("create, Back up now: the phrase and its check, then Home with no backup row", async ({ page }) => {
    await openPhone(page, "no-wallet");
    await page.getByTestId("onboarding-create").tap();
    await enterPin(page, "onboarding-pin", PIN);
    await enterPin(page, "onboarding-pin", PIN);
    await page.getByTestId("onboarding-biometric-no").tap();
    await backUpNow(page);
    const words = await page.getByTestId("onboarding-phrase-words").locator(".phrase-word").allTextContents();
    await page.getByTestId("onboarding-written-down").check();
    await page.getByTestId("onboarding-phrase-continue").tap();
    await page.getByTestId("onboarding-verifyPhrase").waitFor();
    for (const slot of await page.getByTestId("verify-slot").all()) {
      const n = Number((await slot.locator(".verify-slot-label").textContent())!.replace(/\D/g, ""));
      await page.getByTestId("verify-chip").filter({ hasText: new RegExp(`^${words[n - 1].trim()}$`) }).first().tap();
    }
    await onboarded(page);
    await expect(page.getByTestId("home-phrase-backup")).toHaveCount(0);
  });

  test("Confirm PIN: a mismatch asks again, a second one starts over at Set a PIN", async ({ page }) => {
    await openPhone(page, "no-wallet");
    await page.getByTestId("onboarding-create").tap();
    await enterPin(page, "onboarding-pin", PIN);
    await enterPin(page, "onboarding-pin", "654321");
    await expect(page.getByTestId("onboarding-pin-status")).toHaveText("Doesn't match");
    await expect(page.getByRole("heading", { name: "Confirm PIN" })).toBeVisible();
    await enterPin(page, "onboarding-pin", "654321");
    await expect(page.getByRole("heading", { name: "Set a PIN" })).toBeVisible();
    await expect(page.getByTestId("onboarding-pin-status")).toHaveText("Doesn't match");
    await enterPin(page, "onboarding-pin", "246810");
    await expect(page.getByRole("heading", { name: "Confirm PIN" })).toBeVisible();
    await enterPin(page, "onboarding-pin", "246810");
    await expect(page.getByRole("heading", { name: "Use Face ID?" })).toBeVisible();
  });

  test("restore: the phrase, Restore, 12 digits, Home (Face ID asks by itself); the PIN opens it", async ({ page }) => {
    await openPhone(page, "no-wallet");
    const c = counter(page);
    await c.tap("onboarding-restore");
    await page.getByTestId("restore-input").fill(MAIN_PHRASE);
    await c.tap("restore-continue");
    const before = await world<number>(page, "phone.prompts");
    await c.pin(PIN);
    await c.pin(PIN);
    await onboarded(page);
    // Restore + Continue + 6 + 6, and the phrase typed; official iOS: 2 + the phrase + 8 digits.
    expect(c.taps).toBe(14);
    // Asked once the wallet is added, over Home.
    await expect.poll(() => world<number>(page, "phone.prompts")).toBe(before + 1);
    await expect.poll(() => world<boolean>(page, "lock.quickUnlockEnrolled")).toBe(true);
    await expect(page.getByTestId("home-phrase-backup")).toHaveCount(0);
    await page.evaluate(() => window.__dwFixture!.setPromptAnswers(["cancel"]));
    await lock(page);
    await enterPin(page, "lock-pin", PIN);
    await home(page);
  });

  test("restore with Face ID turned down at its prompt: the PIN alone", async ({ page }) => {
    await openPhone(page, "no-wallet", "light", "&prompt=cancel");
    await page.getByTestId("onboarding-restore").tap();
    await page.getByTestId("restore-input").fill(MAIN_PHRASE);
    await page.getByTestId("restore-continue").tap();
    await enterPin(page, "onboarding-pin", PIN);
    await enterPin(page, "onboarding-pin", PIN);
    await onboarded(page);
    expect(await world<boolean>(page, "lock.quickUnlockEnrolled")).toBe(false);
    await lock(page);
    await expect(page.getByTestId("lock-pin-biometric")).toHaveCount(0);
  });

  test("restore whose Face ID prompt never answers: the wallet is added, the PIN opens it", async ({ page }) => {
    await openPhone(page, "no-wallet", "light", "&prompt=hold");
    await page.getByTestId("onboarding-restore").tap();
    await page.getByTestId("restore-input").fill(MAIN_PHRASE);
    await page.getByTestId("restore-continue").tap();
    await enterPin(page, "onboarding-pin", PIN);
    await enterPin(page, "onboarding-pin", PIN);
    // The prompt is up and unanswered; nothing waits on it.
    await page.getByTestId("fixture-system-prompt").waitFor();
    await onboarded(page);
    await page.evaluate(() => window.__dwFixture!.answerPrompt("timeout"));
    await expect(page.getByTestId("fixture-system-prompt")).toHaveCount(0);
    expect(await world<boolean>(page, "lock.quickUnlockEnrolled")).toBe(false);
    await lock(page);
    await expect(page.getByTestId("lock-pin-biometric")).toHaveCount(0);
    await enterPin(page, "lock-pin", PIN);
    await home(page);
  });

  test("a phone without Face ID or a fingerprint is not asked about it", async ({ page }) => {
    await openPhone(page, "no-wallet", "light", "&phoneLock=passcode");
    await page.getByTestId("onboarding-create").tap();
    await enterPin(page, "onboarding-pin", PIN);
    await enterPin(page, "onboarding-pin", PIN);
    await backUpNow(page);
  });

  test("a passphrase is under Advanced, and the PIN is one tap back", async ({ page }) => {
    await openPhone(page, "no-wallet");
    await page.getByTestId("onboarding-create").tap();
    await expect(page.getByTestId("onboarding-use-passphrase")).toBeHidden();
    await page.getByTestId("onboarding-pin-advanced").tap();
    await page.getByTestId("onboarding-use-passphrase").tap();
    await expect(page.getByTestId("onboarding-passphrase-new")).toBeVisible();
    await expect(page.getByTestId("onboarding-passphrase-new")).not.toBeFocused();
    await page.getByTestId("onboarding-use-pin").tap();
    await expect(page.getByTestId("onboarding-pin-keys")).toBeVisible();
  });

  test("Set a PIN has no serious axe violation", async ({ page }) => {
    await openPhone(page, "no-wallet");
    await page.getByTestId("onboarding-create").tap();
    await page.getByTestId("onboarding-pin-keys").waitFor();
    expect(await seriousAxeViolations(page)).toEqual([]);
  });
});

/** Send 0.25 DASH to a sample address up to the review sheet, once Send takes a press. */
async function toReview(page: Page) {
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-amount").waitFor();
  await page.getByTestId("pay-address").fill("yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf");
  await page.getByTestId("pay-amount").fill("0.25");
  await page.getByTestId("pay-fee-line").waitFor();
  await page.getByTestId("pay-continue").tap();
  await page.getByTestId("pay-confirm-send").or(page.getByTestId("pay-confirm-pin-keys")).first().waitFor();
  await page.waitForTimeout(3500);
}

test.describe("credential prompts", () => {
  test("Send with Face ID sends", async ({ page }) => {
    await openPhone(page);
    await toReview(page);
    await expect(page.getByTestId("pay-confirm-send")).toHaveText("Send with Face ID", { timeout: 15_000 });
    await expect(page.getByTestId("pay-confirm-pin-keys")).toHaveCount(0);
    await page.getByTestId("pay-confirm-send").tap();
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "draft_broadcast").length), { timeout: 20_000 }).toBe(1);
  });

  test("a cancelled Face ID shows the pad in the sheet; a wrong PIN shakes; the right one sends", async ({ page }) => {
    await openPhone(page, "funded", "light", "&prompt=cancel");
    await toReview(page);
    await page.getByTestId("pay-confirm-send").tap();
    await expect(page.getByTestId("pay-confirm-pin-keys")).toBeVisible();
    await expect(page.getByTestId("pay-confirm-send")).toHaveCount(0);
    await enterPin(page, "pay-confirm-pin", "000000");
    await expect(dots(page, "pay-confirm-pin")).toHaveClass(/is-shaking/);
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "draft_broadcast").length)).toBe(0);
    await enterPin(page, "pay-confirm-pin", PIN);
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "draft_broadcast").length), { timeout: 20_000 }).toBe(1);
  });

  test("a wallet without Face ID shows the pad right away", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await toReview(page);
    await expect(page.getByTestId("pay-confirm-pin-keys")).toBeVisible();
    await enterPin(page, "pay-confirm-pin", PIN);
    await expect.poll(() => page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "draft_broadcast").length), { timeout: 20_000 }).toBe(1);
  });

  test("the recovery phrase takes the PIN itself, never Face ID", async ({ page }) => {
    await openPhone(page);
    await fromMore(page, "settings-security");
    const before = await prompts(page);
    await page.getByTestId("settings-security-recovery-phrase").tap();
    await expect(page.getByTestId("recovery-passphrase-pin-keys")).toBeVisible();
    await expect(page.getByTestId("recovery-passphrase-pin-biometric")).toHaveCount(0);
    await expect(page.getByTestId("recovery-passphrase-biometric")).toHaveCount(0);
    await enterPin(page, "recovery-passphrase-pin", "000000");
    await expect(dots(page, "recovery-passphrase-pin")).toHaveClass(/is-shaking/);
    await enterPin(page, "recovery-passphrase-pin", PIN);
    await expect(page.getByTestId("recovery-words")).toBeVisible();
    expect(await prompts(page)).toBe(before);
  });
});

/** An open wallet one wrong PIN from losing it: nine failures and no wait. */
async function lastAttempt(page: Page, extra = "") {
  await openPhone(page, "funded", "light", `&unlock=pin-nobio&pinFailed=9${extra}`);
  await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
}

test.describe("PIN in sheets", () => {
  test("the last wrong PIN in a sheet leaves only the recovery phrase", async ({ page }) => {
    await lastAttempt(page);
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-security-recovery-phrase").tap();
    await enterPin(page, "recovery-passphrase-pin", "000000");
    await expect(page.getByTestId("recovery-passphrase-gone")).toBeVisible();
    await expect(page.getByTestId("recovery-passphrase-pin-keys")).toHaveCount(0);
    await expect(page.getByTestId("recovery-words")).toHaveCount(0);
    await page.getByTestId("recovery-passphrase-restore").tap();
    // The sheet the PIN was asked in closes first.
    await expect(page.getByTestId("recovery-phrase")).toHaveCount(0);
    await expect(page.getByTestId("forgot-passphrase")).toBeVisible();
  });

  test("Send's last wrong PIN leaves only the recovery phrase, and closes the review for it", async ({ page }) => {
    await lastAttempt(page);
    await toReview(page);
    await enterPin(page, "pay-confirm-pin", "000000");
    await expect(page.getByTestId("pay-confirm-pin-gone")).toBeVisible();
    await expect(page.getByTestId("pay-confirm-pin-keys")).toHaveCount(0);
    await expect(page.getByTestId("pay-confirm-send")).toHaveCount(0);
    await expect(page.getByTestId("pay-confirm")).not.toContainText("Something went wrong");
    await page.getByTestId("pay-confirm-pin-restore").tap();
    await expect(page.getByTestId("pay-confirm")).toHaveCount(0);
    await expect(page.getByTestId("forgot-passphrase")).toBeVisible();
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "draft_broadcast").length)).toBe(0);
  });

  test("the wrong PIN that starts a wait shows its countdown on Send's pad at once", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio&pinFailed=2");
    await toReview(page);
    await enterPin(page, "pay-confirm-pin", "000000");
    await expect(page.getByTestId("pay-confirm-pin-status")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("pay-confirm-pin-key-1")).toBeDisabled();
    // What a screen reader is told is what the screen shows (both tick from the same start).
    const shown = (await page.getByTestId("pay-confirm-pin-status").textContent())!;
    await expect(page.getByTestId("pay-confirm-pin-status-wait-said")).toContainText(shown.replace(/\d$/, ""));
  });

  test("a wrong PIN shows Wrong PIN on every pad: Send, Change PIN, a vote", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await toReview(page);
    await enterPin(page, "pay-confirm-pin", "000000");
    await expect(page.getByTestId("pay-confirm-pin-status")).toHaveText("Wrong PIN");
    await expect(page.getByTestId("pay-confirm-pin-status")).toBeVisible();
    await page.getByTestId("pay-confirm-pin-key-1").tap();
    await expect(page.getByTestId("pay-confirm-pin-status")).toHaveText("Wrong PIN");

    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-change-pin").tap();
    await enterPin(page, "settings-pin", "000000");
    await expect(page.getByTestId("settings-pin-status")).toHaveText("Wrong PIN");
    await expect(page.getByTestId("settings-pin-status")).toBeVisible();

    await openPhone(page, "governance", "light", "&unlock=pin-nobio");
    await fromMore(page, "masternodes");
    await page.getByTestId("masternodes-tabs-governance").tap();
    await page.getByTestId("proposal-row-dash-incubator-nov").tap();
    await page.getByTestId("proposal-vote").tap();
    await page.getByTestId("vote-sheet").waitFor();
    await page.getByTestId("vote-outcome-yes").tap();
    await enterPin(page, "vote-pin", "000000");
    await page.getByTestId("vote-send").tap();
    await expect(page.getByTestId("vote-pin-status")).toHaveText("Wrong PIN");
    await expect(page.getByTestId("vote-pin-status")).toBeVisible();
  });

  test("Send's pad: with few attempts left a wrong PIN says how many", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio&pinFailed=7");
    await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
    await toReview(page);
    await enterPin(page, "pay-confirm-pin", "000000");
    await expect(page.getByTestId("pay-confirm-pin-status")).toHaveText(/^Try again in \d+ h \d+ min · 2 attempts left, then only your recovery phrase opens this wallet$/);
  });

  test("a wait the phone reports shows on Send's pad before any attempt", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio&pinFailed=4");
    await toReview(page);
    await expect(page.getByTestId("pay-confirm-pin-status")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("pay-confirm-pin-key-1")).toBeDisabled();
  });

  test("a vote's last wrong PIN leaves only the recovery phrase", async ({ page }) => {
    await openPhone(page, "governance", "light", "&unlock=pin-nobio&pinFailed=9");
    await page.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
    await fromMore(page, "masternodes");
    await page.getByTestId("masternodes-tabs-governance").tap();
    await page.getByTestId("proposal-row-dash-incubator-nov").tap();
    await page.getByTestId("proposal-vote").tap();
    await page.getByTestId("vote-sheet").waitFor();
    await page.getByTestId("vote-outcome-yes").tap();
    await enterPin(page, "vote-pin", "000000");
    await page.getByTestId("vote-send").tap();
    await expect(page.getByTestId("vote-pin-gone")).toBeVisible();
    await expect(page.getByTestId("vote-pin-keys")).toHaveCount(0);
    await page.getByTestId("vote-pin-restore").tap();
    await expect(page.getByTestId("vote-sheet")).toHaveCount(0);
    await expect(page.getByTestId("forgot-passphrase")).toBeVisible();
  });

  test("a wait the phone reports shows on a vote's pad before any attempt", async ({ page }) => {
    await openPhone(page, "governance", "light", "&unlock=pin-nobio&pinFailed=4");
    await fromMore(page, "masternodes");
    await page.getByTestId("masternodes-tabs-governance").tap();
    await page.getByTestId("proposal-row-dash-incubator-nov").tap();
    await page.getByTestId("proposal-vote").tap();
    await page.getByTestId("vote-sheet").waitFor();
    await expect(page.getByTestId("vote-pin-status")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("vote-pin-key-1")).toBeDisabled();
  });

  test("a wait the phone reports shows on Change PIN's pad before any attempt", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio&pinFailed=4");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-change-pin").tap();
    await expect(page.getByTestId("settings-pin-status")).toHaveText(/^Try again in \d+:\d\d$/);
    await expect(page.getByTestId("settings-pin-key-1")).toBeDisabled();
  });

  test("Change PIN's last wrong PIN closes onto the recovery phrase", async ({ page }) => {
    await lastAttempt(page);
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-change-pin").tap();
    await enterPin(page, "settings-pin", "000000");
    await expect(page.getByTestId("settings-pin-gone")).toBeVisible();
    await expect(page.getByTestId("settings-pin-keys")).toHaveCount(0);
    await page.getByTestId("settings-pin-restore").tap();
    await expect(page.getByTestId("settings-pin-sheet")).toHaveCount(0);
    await expect(page.getByTestId("forgot-passphrase")).toBeVisible();
  });

  test("a refused Change PIN asks for the new PIN again; the old PIN still opens the wallet", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio&fail=change_passphrase:none");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-change-pin").tap();
    await enterPin(page, "settings-pin", PIN);
    await enterPin(page, "settings-pin", "246810");
    await enterPin(page, "settings-pin", "246810");
    await expect(page.getByTestId("settings-pin-sheet")).toContainText("New PIN");
    await expect(page.getByTestId("settings-pin-status")).not.toBeEmpty();
    await expect(page.getByTestId("settings-pin-key-1")).toBeEnabled();
    await page.getByTestId("settings-pin-sheet").locator(".sheet-close").tap();
    await lockedOrLock(page);
    await enterPin(page, "lock-pin", PIN);
    await home(page);
  });

  test("a vote's PIN is held until Send: Delete drops it", async ({ page }) => {
    await openPhone(page, "governance", "light", "&prompt=cancel");
    await fromMore(page, "masternodes");
    await page.getByTestId("masternodes-tabs-governance").tap();
    await page.getByTestId("proposal-row-dash-incubator-nov").tap();
    await page.getByTestId("proposal-vote").tap();
    await page.getByTestId("vote-sheet").waitFor();
    await page.getByTestId("vote-outcome-yes").tap();
    await page.getByTestId("vote-send").tap();
    await expect(page.getByTestId("vote-pin-keys")).toBeVisible();
    await enterPin(page, "vote-pin", PIN);
    await expect(dots(page, "vote-pin")).toHaveAttribute("data-count", "6");
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "authorize").length)).toBe(1);
    await page.getByTestId("vote-pin-delete").tap();
    // The pad handed the whole PIN on: Delete drops all of it, and it is typed again.
    await expect(dots(page, "vote-pin")).toHaveAttribute("data-count", "0");
    await page.getByTestId("vote-send").tap();
    expect(await page.evaluate(() => window.__dwFixture!.calls.filter((c) => c === "authorize").length)).toBe(1);
    await enterPin(page, "vote-pin", PIN);
    await page.getByTestId("vote-send").tap();
    await expect(page.getByTestId("vote-result-title")).toBeVisible({ timeout: 15_000 });
  });
});

test.describe("a pending transfer's Finish where every payment asks", () => {
  /** The Shielded balance's sheet, its Finish tapped. */
  async function finish(page: Page) {
    await expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).toHaveText(/pending$/);
    await expect(page.getByTestId("grant-sheet")).toHaveCount(0);
    await page.getByTestId("breakdown-shielded").tap();
    await settle(page);
    await page.getByTestId("balance-info-sheet").getByTestId("pending-finish").tap();
  }
  const finished = (page: Page) => expect(page.getByTestId("breakdown-shielded").locator(".breakdown-subtitle")).not.toHaveText(/pending/, { timeout: 20_000 });

  test("Face ID finishes it", async ({ page }) => {
    await openPhone(page, "home-pending-shield-ask");
    await finish(page);
    const before = await prompts(page);
    await page.getByTestId("grant-sheet-biometric").tap();
    await finished(page);
    expect(await prompts(page)).toBe(before + 1);
  });

  test("a cancelled Face ID leaves the pad; a wrong PIN shakes; the PIN finishes it", async ({ page }) => {
    await openPhone(page, "home-pending-shield-ask", "light", "&prompt=cancel");
    await finish(page);
    await page.getByTestId("grant-sheet-biometric").tap();
    await expect(page.getByTestId("grant-sheet-pin-keys")).toBeVisible();
    await expect(page.getByTestId("grant-sheet")).not.toContainText(/passphrase/i);
    await enterPin(page, "grant-sheet-pin", "000000");
    await expect(dots(page, "grant-sheet-pin")).toHaveClass(/is-shaking/);
    await enterPin(page, "grant-sheet-pin", PIN);
    await finished(page);
  });

  test("without Face ID the pad shows at once", async ({ page }) => {
    await openPhone(page, "home-pending-shield-ask", "light", "&unlock=pin-nobio");
    await finish(page);
    await expect(page.getByTestId("grant-sheet-biometric")).toHaveCount(0);
    await enterPin(page, "grant-sheet-pin", PIN);
    await finished(page);
  });
});

test.describe("Security", () => {
  test("Android: the fingerprint by its own name, Advanced options a row like the others", async ({ page }) => {
    await openPhone(page, "funded", "light", "", "android");
    await fromMore(page, "settings-security");
    await expect(page.getByTestId("settings-biometric-row")).toHaveText("Fingerprint");
    await expect(page.getByTestId("page-settings")).not.toContainText("your fingerprint");
    const advanced = page.getByTestId("settings-protection-advanced");
    await expect(advanced).toHaveClass(/settings-row/);
    await expect(advanced.locator(".settings-row-icon, .row-icon, svg").first()).toBeVisible();
    const row = await page.getByTestId("settings-change-pin").boundingBox();
    const adv = await advanced.boundingBox();
    expect(adv!.height).toBeCloseTo(row!.height, 0);
    expect(adv!.width).toBeCloseTo(row!.width, 0);
  });

  test("a PIN wallet's page: PIN, Face ID, Confirm every payment; no passphrase, no Forgot", async ({ page }) => {
    await openPhone(page);
    await fromMore(page, "settings-security");
    await expect(page.getByTestId("settings-encryption-state")).toHaveText("Protected by your PIN");
    await expect(page.getByTestId("settings-change-pin")).toHaveText("Change PIN");
    await expect(page.getByTestId("settings-change-passphrase")).toHaveCount(0);
    await expect(page.getByTestId("settings-forgot")).toHaveCount(0);
    await expect(page.getByTestId("settings-biometric-row")).toHaveText("Face ID");
    await expect(page.getByTestId("settings-payments")).toContainText("Confirm every payment");
    await expect(page.getByTestId("settings-use-passphrase")).toBeHidden();
  });

  test("Change PIN: the current PIN, then the new one twice; the new PIN opens the wallet", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-change-pin").tap();
    await expect(page.getByTestId("settings-pin-sheet")).toContainText("Current PIN");
    await enterPin(page, "settings-pin", "000000");
    await expect(dots(page, "settings-pin")).toHaveClass(/is-shaking/);
    await enterPin(page, "settings-pin", PIN);
    await expect(page.getByTestId("settings-pin-sheet")).toContainText("New PIN");
    await enterPin(page, "settings-pin", "246810");
    await expect(page.getByTestId("settings-pin-sheet")).toContainText("Confirm PIN");
    await enterPin(page, "settings-pin", "246811");
    await expect(page.getByTestId("settings-pin-status")).toHaveText("Doesn't match");
    await enterPin(page, "settings-pin", "246810");
    await expect(page.getByTestId("settings-pin-sheet")).toHaveCount(0);
    await lockedOrLock(page);
    await enterPin(page, "lock-pin", PIN);
    await expect(dots(page, "lock-pin")).toHaveClass(/is-shaking/);
    await enterPin(page, "lock-pin", "246810");
    await home(page);
  });

  test("Face ID off, then on again with the PIN", async ({ page }) => {
    await openPhone(page);
    await fromMore(page, "settings-security");
    const toggle = page.getByTestId("settings-biometric-unlock");
    await expect(toggle).toBeChecked();
    // Off takes the PIN too (setPinBiometric), never the biometric itself.
    await toggle.click();
    await enterPin(page, "settings-biometric-passphrase-pin", PIN);
    await expect(toggle).not.toBeChecked({ timeout: 15_000 });
    await toggle.click();
    await expect(page.getByTestId("settings-biometric-passphrase-pin-keys")).toBeVisible();
    await expect(page.getByTestId("settings-biometric-passphrase-pin-biometric")).toHaveCount(0);
    await enterPin(page, "settings-biometric-passphrase-pin", PIN);
    await expect(toggle).toBeChecked({ timeout: 15_000 });
  });

  test("Advanced: a passphrase instead of the PIN; the lock screen then asks for it", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=pin-nobio");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-protection-advanced").tap();
    await page.getByTestId("settings-use-passphrase").tap();
    await enterPin(page, "settings-pin", PIN);
    await page.getByTestId("settings-pin-passphrase-new").fill("Fixture pass 42!");
    await page.getByTestId("settings-pin-passphrase-repeat").fill("Fixture pass 42!");
    await page.getByTestId("settings-pin-passphrase-submit").tap();
    await expect.poll(() => world<boolean>(page, "phone.pin")).toBe(false);
    await lockedOrLock(page);
    await expect(page.getByTestId("lock-field")).toBeVisible();
  });

  test("a wallet the phone's lock protects can set a PIN", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=device");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-protection-advanced").tap();
    await page.getByTestId("settings-set-pin").tap();
    await expect(page.getByTestId("settings-pin-sheet")).toContainText("Set a PIN");
    await enterPin(page, "settings-pin", PIN);
    await enterPin(page, "settings-pin", PIN);
    await expect.poll(() => world<boolean>(page, "phone.pin")).toBe(true);
    expect(await world<boolean>(page, "phone.protected")).toBe(false);
  });

  test("a passphrase wallet can use a PIN instead", async ({ page }) => {
    await openPhone(page, "funded", "light", "&unlock=passphrase");
    await fromMore(page, "settings-security");
    await page.getByTestId("settings-protection-advanced").tap();
    await page.getByTestId("settings-use-pin").tap();
    await page.getByTestId("settings-pin-current-field").fill("demo");
    await page.getByTestId("settings-pin-current-submit").tap();
    await enterPin(page, "settings-pin", PIN);
    await enterPin(page, "settings-pin", PIN);
    await expect.poll(() => world<boolean>(page, "phone.pin")).toBe(true);
  });
});
