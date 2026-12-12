import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type Page } from "@playwright/test";
import { THEMES, type Theme } from "../helpers";
import { fromMore, openPhone, settle } from "./phone";
import { enterPin, FIXTURE_PIN_DIGITS } from "./pin";

// The app PIN's screens on a phone, light and dark (briefs/pin-unlock.md): DW_PIN_SHOTS=<dir>
// writes <dir>/<theme>/NN-name.png from the project DW_SHOT_PROJECT names (iphone-webkit by
// default); DW_PIN_ONLY=<substring> takes some of them; DW_SHOT_SIZE=se|360 sets the viewport.

const OUT = process.env.DW_PIN_SHOTS;
const ONLY = process.env.DW_PIN_ONLY;
const SIZE = process.env.DW_SHOT_SIZE === "se" ? { width: 375, height: 667 } : process.env.DW_SHOT_SIZE === "360" ? { width: 360, height: 640 } : null;

type Shot = { name: string; scenario?: string; extra?: string; device?: "ios" | "android"; go: (page: Page) => Promise<void> };

const create = async (p: Page) => {
  await p.getByTestId("onboarding-create").tap();
  await p.getByTestId("onboarding-pin-keys").waitFor();
};

const toLock = async (p: Page) => {
  await fromMore(p, "lock");
  await p.getByTestId("lock-screen").waitFor();
  await p.getByTestId("fixture-system-prompt").waitFor({ state: "detached" }).catch(() => undefined);
  await p.waitForTimeout(700);
};

const toReview = async (p: Page) => {
  await p.getByTestId("tab-money").tap();
  await p.getByTestId("money-send").tap();
  await p.getByTestId("pay-amount").waitFor();
  await p.getByTestId("pay-address").fill("XNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf");
  await p.getByTestId("pay-amount").fill("0.25");
  await p.getByTestId("pay-fee-line").waitFor();
  await p.getByTestId("pay-continue").tap();
  await p.getByTestId("pay-confirm-send").or(p.getByTestId("pay-confirm-pin-keys")).first().waitFor();
  await p.waitForTimeout(3500);
};

const toSecurity = (p: Page) => fromMore(p, "settings-security").then(() => p.getByTestId("page-settings").waitFor());

const SHOTS: Shot[] = [
  { name: "01-set-pin", scenario: "no-wallet", go: create },
  {
    name: "02-set-pin-typing",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", "123");
    },
  },
  {
    name: "03-confirm-pin",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByText("Confirm PIN").waitFor();
    },
  },
  {
    name: "04-confirm-mismatch",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", "654321");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "05-biometric-offer",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-yes").waitFor();
    },
  },
  {
    name: "06-set-pin-advanced",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await p.getByTestId("onboarding-pin-advanced").tap();
    },
  },
  {
    // Before this round: the phrase itself, straight after the PIN.
    name: "07-backup-offer",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-no").tap();
      await p.getByTestId("onboarding-backup-now").or(p.getByTestId("onboarding-showPhrase")).first().waitFor();
    },
  },
  {
    name: "08-confirm-second-mismatch",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", "654321");
      await enterPin(p, "onboarding-pin", "654321");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "09-welcome-advanced",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-advanced").tap();
      await p.waitForTimeout(400);
    },
  },
  {
    name: "45-restore-marks",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-restore").tap();
      await p.getByTestId("restore-input").fill("abandon zzzz ability able about above absent absorb abstrac");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "46-restore-advanced",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-restore").tap();
      await p.getByTestId("restore-advanced").tap();
      await p.waitForTimeout(400);
    },
  },
  {
    name: "47-phrase-step",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-no").tap();
      await p.getByTestId("onboarding-backup-now").or(p.getByTestId("onboarding-showPhrase")).first().waitFor();
      if (await p.getByTestId("onboarding-backup-now").isVisible()) await p.getByTestId("onboarding-backup-now").tap();
      await p.getByTestId("onboarding-showPhrase").waitFor();
    },
  },
  {
    name: "48-lock-device-prompt",
    extra: "&unlock=device&prompt=hold",
    go: async (p) => {
      await fromMore(p, "lock");
      await p.getByTestId("fixture-system-prompt").waitFor();
    },
  },
  { name: "10-lock", extra: "&prompt=cancel", go: toLock },
  { name: "11-lock-face-id", extra: "&prompt=hold", go: (p) => fromMore(p, "lock").then(() => p.getByTestId("fixture-system-prompt").waitFor()) },
  {
    name: "12-lock-wrong",
    extra: "&prompt=cancel&pinFailed=4",
    go: async (p) => {
      await toLock(p);
      await p.waitForTimeout(300);
    },
  },
  { name: "14-lock-gone", extra: "&prompt=cancel&pinFailed=10", go: toLock },
  { name: "15-lock-no-biometric", extra: "&unlock=pin-nobio", go: toLock },
  {
    name: "16-lock-quick-receive",
    extra: "&prompt=cancel",
    go: async (p) => {
      await toLock(p);
      await p.getByTestId("lock-receive").tap();
      await p.getByTestId("quick-receive-qr").waitFor();
    },
  },
  { name: "17-lock-passphrase", extra: "&unlock=passphrase", go: toLock },
  {
    name: "18-lock-mixing",
    scenario: "coinjoin-locked-mixing",
    extra: "&prompt=cancel&coinjoin=on",
    go: async (p) => {
      await p.getByTestId("lock-screen").waitFor();
      await p.waitForTimeout(700);
    },
  },
  { name: "20-review-face-id", scenario: "fiat", go: toReview },
  {
    name: "21-review-pin-after-cancel",
    scenario: "fiat",
    extra: "&prompt=cancel",
    go: async (p) => {
      await toReview(p);
      await p.getByTestId("pay-confirm-send").tap();
      await p.getByTestId("pay-confirm-pin-keys").waitFor();
    },
  },
  { name: "22-review-pin-only", scenario: "fiat", extra: "&unlock=pin-nobio", go: toReview },
  {
    name: "23-recovery-phrase-pin",
    go: async (p) => {
      await toSecurity(p);
      await p.getByTestId("settings-security-recovery-phrase").tap();
      await p.getByTestId("recovery-passphrase-pin-keys").waitFor();
    },
  },
  {
    name: "24-vote-sheet",
    scenario: "governance",
    extra: "&prompt=cancel",
    go: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("masternodes-tabs-governance").tap();
      await p.getByTestId("proposal-row-dash-incubator-nov").tap();
      await p.getByTestId("proposal-vote").tap();
      await p.getByTestId("vote-sheet").waitFor();
    },
  },
  {
    name: "25-review-pin-gone",
    scenario: "fiat",
    extra: "&unlock=pin-nobio&pinFailed=9",
    go: async (p) => {
      await p.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
      await toReview(p);
      await enterPin(p, "pay-confirm-pin", "000000");
      await p.getByTestId("pay-confirm-pin-gone").or(p.getByTestId("pay-confirm-error")).first().waitFor();
    },
  },
  { name: "26-review-pin-wait", scenario: "fiat", extra: "&unlock=pin-nobio&pinFailed=4", go: toReview },
  {
    name: "27-vote-pin-wait",
    scenario: "governance",
    extra: "&unlock=pin-nobio&pinFailed=4",
    go: async (p) => {
      await fromMore(p, "masternodes");
      await p.getByTestId("masternodes-tabs-governance").tap();
      await p.getByTestId("proposal-row-dash-incubator-nov").tap();
      await p.getByTestId("proposal-vote").tap();
      await p.getByTestId("vote-sheet").waitFor();
    },
  },
  { name: "30-security-pin", go: toSecurity },
  { name: "31-security-pin-nobio", extra: "&unlock=pin-nobio", go: toSecurity },
  {
    name: "32-security-advanced",
    go: async (p) => {
      await toSecurity(p);
      await p.getByTestId("settings-protection-advanced").tap();
    },
  },
  {
    name: "33-change-pin",
    go: async (p) => {
      await toSecurity(p);
      await p.getByTestId("settings-change-pin").tap();
      await p.getByTestId("settings-pin-keys").waitFor();
    },
  },
  { name: "34-security-device-wallet", extra: "&unlock=device", go: toSecurity },
  { name: "35-security-passphrase", extra: "&unlock=passphrase", go: toSecurity },
  // Before this round there was no backup row: Home and Security as they were.
  { name: "36-home-backup", scenario: "empty-activity", extra: "&backup=pending", go: (p) => p.getByTestId("hero").waitFor() },
  { name: "37-home-backup-funded", extra: "&backup=pending", go: (p) => p.getByTestId("hero").waitFor() },
  { name: "38-security-backup", extra: "&backup=pending", go: toSecurity },
  {
    name: "39-backup-verify",
    extra: "&backup=pending",
    go: async (p) => {
      await p.getByTestId("home-phrase-backup-action").tap();
      await enterPin(p, "recovery-passphrase-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("recovery-continue").tap();
      await p.getByTestId("verify-slot").first().waitFor();
    },
  },
  { name: "40-lock-android", device: "android", extra: "&prompt=cancel", go: toLock },
  { name: "41-set-pin-android", device: "android", scenario: "no-wallet", go: create },
  { name: "42-review-pin-android", device: "android", scenario: "fiat", extra: "&unlock=pin-nobio", go: toReview },
  {
    name: "44-biometric-offer-android",
    device: "android",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-yes").waitFor();
    },
  },
  {
    name: "28-finish-pin",
    scenario: "home-pending-shield-ask",
    extra: "&prompt=cancel",
    go: async (p) => {
      await p.getByTestId("breakdown-shielded").tap();
      await settle(p);
      await p.getByTestId("balance-info-sheet").getByTestId("pending-finish").tap();
      await p.getByTestId("grant-sheet-biometric").tap();
      await p.getByTestId("grant-sheet-pin-keys").waitFor();
    },
  },
  {
    name: "50-lock-wrong-pin",
    extra: "&prompt=cancel",
    go: async (p) => {
      await toLock(p);
      await enterPin(p, "lock-pin", "000000");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "51-lock-wrong-few-left",
    extra: "&prompt=cancel&pinFailed=6",
    go: async (p) => {
      await p.evaluate(() => void (window.__dwFixture!.world.phone!.pinWaitUntil = null));
      await toLock(p);
      await enterPin(p, "lock-pin", "000000");
      await p.waitForTimeout(800);
    },
  },
  {
    name: "52-review-wrong-pin",
    scenario: "fiat",
    extra: "&unlock=pin-nobio",
    go: async (p) => {
      await toReview(p);
      await enterPin(p, "pay-confirm-pin", "000000");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "53-change-pin-wrong",
    go: async (p) => {
      await toSecurity(p);
      await p.getByTestId("settings-change-pin").tap();
      await enterPin(p, "settings-pin", "000000");
      await p.waitForTimeout(500);
    },
  },
  {
    name: "54-restore-two-unknown",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-restore").tap();
      await p.getByTestId("restore-input").fill("abandon zzzz ability able yyyy above ");
      await p.getByTestId("restore-input").blur();
      await p.waitForTimeout(500);
    },
  },
  {
    name: "55-restore-advanced-date",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-restore").tap();
      await p.getByTestId("restore-advanced").tap();
      await p.getByTestId("restore-scan-date").tap();
      await p.waitForTimeout(400);
    },
  },
  { name: "56-welcome-android", device: "android", scenario: "no-wallet-mainnet", go: (p) => p.getByTestId("onboarding-create").waitFor() },
  {
    name: "57-welcome-advanced-android",
    device: "android",
    scenario: "no-wallet-mainnet",
    go: async (p) => {
      await p.getByTestId("onboarding-advanced").tap();
      await p.waitForTimeout(400);
    },
  },
  {
    name: "58-create-fingerprint-android",
    device: "android",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-yes").waitFor();
    },
  },
  { name: "59-security-android", device: "android", go: toSecurity },
  {
    name: "43-backup-offer-android",
    device: "android",
    scenario: "no-wallet",
    go: async (p) => {
      await create(p);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await enterPin(p, "onboarding-pin", FIXTURE_PIN_DIGITS);
      await p.getByTestId("onboarding-biometric-no").tap();
      await p.getByTestId("onboarding-backup-now").or(p.getByTestId("onboarding-showPhrase")).first().waitFor();
    },
  },
];

const project = process.env.DW_SHOT_PROJECT ?? "iphone-webkit";
for (const theme of THEMES as readonly Theme[])
  for (const shot of SHOTS.filter((s) => !ONLY || s.name.includes(ONLY)))
    test(`pin shot ${theme} ${shot.name}`, async ({ page }, info) => {
      test.skip(info.project.name !== project && !!OUT, "shots come from one project");
      test.setTimeout(120_000);
      if (SIZE) await page.setViewportSize(SIZE);
      const os = shot.device ?? (process.env.DW_SHOT_OS as "ios" | "android" | undefined) ?? (info.project.name === "android-chromium" ? "android" : "ios");
      await openPhone(page, shot.scenario ?? "funded", theme, shot.extra ?? "", os);
      await shot.go(page);
      await settle(page);
      if (!OUT) return;
      const dir = join(OUT, theme);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${shot.name}.png`) });
    });
