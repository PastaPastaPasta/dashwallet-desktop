import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { THEMES, type Theme } from "../helpers";
import { fromMore, openPhone, settle, tab } from "./phone";

// The phone layout's core screens, light and dark, written as PNGs for review beside the official
// wallets: DW_MOBILE_SHOTS=<dir> writes <dir>/<theme>/NN-name.png (scripts/mobile-shots.sh). Without
// it the spec only walks the screens. One project takes the shots: the others run the walk.

const OUT = process.env.DW_MOBILE_SHOTS;
const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";

type Shot = { name: string; scenario?: string; go: (page: Page) => Promise<void> };

const SHOTS: Shot[] = [
  { name: "01-welcome", scenario: "no-wallet", go: async (p) => void (await p.getByTestId("onboarding-welcome").waitFor()) },
  {
    name: "02-create-passphrase",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-create").tap();
      await p.getByTestId("onboarding-choosePassphrase").waitFor();
    },
  },
  {
    name: "03-restore",
    scenario: "no-wallet",
    go: async (p) => {
      await p.getByTestId("onboarding-restore").tap();
      await p.getByTestId("onboarding").locator("textarea, input").first().waitFor();
    },
  },
  {
    name: "04-lock",
    go: async (p) => {
      await fromMore(p, "lock");
      await p.getByTestId("lock-screen").waitFor();
    },
  },
  { name: "05-home", go: async (p) => void (await p.getByTestId("hero").waitFor()) },
  {
    name: "06-home-scrolled",
    go: async (p) => {
      await p.getByTestId("hero").waitFor();
      await p.getByTestId("page-home").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    },
  },
  {
    name: "07-money-sheet",
    go: async (p) => {
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-sheet").waitFor();
    },
  },
  {
    name: "08-receive",
    go: async (p) => {
      await p.getByTestId("shortcut-receive").tap();
      await expect(p.getByTestId("receive-qr")).toBeVisible();
    },
  },
  {
    name: "09-send",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByTestId("pay-amount").waitFor();
    },
  },
  {
    name: "10-send-filled",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByRole("combobox", { name: "Send to" }).fill(ADDRESS);
      await p.getByTestId("pay-amount").fill("0.25");
      await p.getByTestId("pay-fee-line").waitFor();
    },
  },
  {
    name: "11-send-review",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByRole("combobox", { name: "Send to" }).fill(ADDRESS);
      await p.getByTestId("pay-amount").fill("0.25");
      await p.getByTestId("pay-fee-line").waitFor();
      await p.getByTestId("pay-continue").tap();
      await p.getByTestId("pay-confirm").waitFor();
    },
  },
  {
    name: "12-send-sent",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByRole("combobox", { name: "Send to" }).fill(ADDRESS);
      await p.getByTestId("pay-amount").fill("0.25");
      await p.getByTestId("pay-fee-line").waitFor();
      await p.getByTestId("pay-continue").tap();
      await p.getByTestId("pay-confirm-passphrase").fill("demo");
      await p.getByTestId("pay-confirm-send").tap();
      await p.getByTestId("pay-result-sent").waitFor();
    },
  },
  {
    name: "13-scan",
    go: async (p) => {
      await p.getByTestId("shortcut-scan").tap();
      await p.getByTestId("scan-screen").waitFor();
    },
  },
  {
    name: "14-activity",
    go: async (p) => {
      await tab(p, "activity");
      await p.getByTestId("tx-list").waitFor();
    },
  },
  {
    name: "15-tx-detail",
    go: async (p) => {
      await tab(p, "activity");
      await p.locator("[data-txid]").first().tap();
      await p.getByTestId("tx-detail-facts").waitFor();
    },
  },
  {
    name: "16-contacts",
    scenario: "dashpay-registered",
    go: async (p) => {
      await tab(p, "contacts");
      await p.getByTestId("contact-row").first().waitFor();
    },
  },
  {
    name: "17-contact",
    scenario: "dashpay-registered",
    go: async (p) => {
      await tab(p, "contacts");
      await p.getByTestId("contact-row").first().tap();
      await p.getByTestId("contact-detail-relation").waitFor();
    },
  },
  {
    name: "18-pay-contact",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByTestId("pay-address").tap();
      await p.getByTestId("pay-picker-row").first().waitFor();
    },
  },
  {
    name: "19-join-dashpay",
    go: async (p) => {
      await tab(p, "contacts");
      await p.getByTestId("page-joinDashPay").waitFor();
    },
  },
  {
    name: "20-profile",
    scenario: "dashpay-registered",
    go: async (p) => {
      await fromMore(p, "profile");
      await p.getByTestId("page-profile").waitFor();
    },
  },
  { name: "21-more", go: async (p) => void (await tab(p, "more")) },
  {
    name: "22-settings-general",
    go: async (p) => {
      await fromMore(p, "settings-general");
      await p.getByTestId("page-settings").waitFor();
    },
  },
  {
    name: "23-settings-security",
    go: async (p) => {
      await fromMore(p, "settings-security");
      await p.getByTestId("page-settings").waitFor();
    },
  },
  {
    name: "24-notifications",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("compact-bell").tap();
      await p.getByTestId("page-notifications").waitFor();
    },
  },
  {
    name: "25-wallet-menu",
    // The switcher is there only with two wallets or more.
    scenario: "two-wallets",
    go: async (p) => {
      await p.getByTestId("toolbar-wallet-picker").tap();
      await p.getByTestId("toolbar-wallet-menu").waitFor();
    },
  },
];

for (const theme of THEMES as Theme[]) {
  test.describe(theme, () => {
    for (const shot of SHOTS) {
      test(shot.name, async ({ page }, info) => {
        await openPhone(page, shot.scenario ?? "funded", theme);
        await shot.go(page);
        await settle(page);
        if (OUT && info.project.name === (process.env.DW_SHOT_PROJECT ?? "iphone-webkit")) {
          const dir = join(OUT, theme);
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: join(dir, `${shot.name}.png`) });
        }
      });
    }
  });
}
