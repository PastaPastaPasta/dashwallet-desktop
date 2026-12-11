import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { fixtureUrl, type Theme } from "../helpers";
import { fromMore, settle, tab } from "./phone";

// The phone shell, Home, Activity and the shared primitives in every state they show, written as
// PNGs for design review: DW_DESIGN_SHOTS=<dir> writes <dir>/{light,dark,360,inset}/NN-name.png.
// `inset` is an iPhone 17 frame (402×874) with its safe areas (top 62, bottom 34) through the
// fixture's `&safeTop=&safeBottom=` switch. Without DW_DESIGN_SHOTS the spec walks the light set.

const OUT = process.env.DW_DESIGN_SHOTS;

type Variant = { dir: string; theme: Theme; width: number; height: number; extra: string };
const VARIANTS: Variant[] = OUT
  ? [
      { dir: "light", theme: "light", width: 390, height: 844, extra: "&device=ios" },
      { dir: "dark", theme: "dark", width: 390, height: 844, extra: "&device=ios" },
      { dir: "360", theme: "light", width: 360, height: 740, extra: "&device=android&safeBottom=16" },
      { dir: "inset", theme: "light", width: 402, height: 874, extra: "&device=ios&safeTop=62&safeBottom=34" },
    ]
  : [{ dir: "light", theme: "light", width: 390, height: 844, extra: "&device=ios" }];

/** `instant`: shoot as soon as `go` returns (a toast leaves after 1.5 s). */
type Shot = { name: string; scenario?: string; instant?: boolean; go: (page: Page) => Promise<void> };

const home = async (p: Page) => void (await p.getByTestId("hero").waitFor());

const SHOTS: Shot[] = [
  { name: "01-home-new-syncing", scenario: "empty-syncing", go: home },
  { name: "02-home-empty", scenario: "empty", go: home },
  { name: "03-home-funded", scenario: "fiat", go: home },
  { name: "04-home-testnet", scenario: "funded", go: home },
  { name: "05-home-dashpay", scenario: "dashpay-registered", go: home },
  {
    name: "06-home-hidden",
    scenario: "fiat",
    go: async (p) => {
      await home(p);
      await p.getByTestId("compact-discreet").tap();
    },
  },
  { name: "07-home-attention", scenario: "dropped-several", go: home },
  { name: "08-home-stopped", scenario: "wallet-behind-stopped", go: home },
  {
    name: "09-home-scrolled",
    scenario: "fiat",
    go: async (p) => {
      await home(p);
      await p.getByTestId("page-home").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    },
  },
  { name: "10-activity", scenario: "fiat", go: async (p) => void (await tab(p, "activity"), await p.getByTestId("tx-list").waitFor()) },
  { name: "11-activity-empty", scenario: "empty", go: async (p) => void (await tab(p, "activity"), await p.waitForTimeout(500)) },
  { name: "12-activity-syncing", scenario: "empty-syncing", go: async (p) => void (await tab(p, "activity"), await p.waitForTimeout(500)) },
  {
    name: "13-money-sheet",
    scenario: "fiat",
    go: async (p) => {
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-sheet").waitFor();
    },
  },
  { name: "14-tab-join", scenario: "dashpay-no-identity", go: async (p) => void (await tab(p, "contacts"), await p.getByTestId("page-joinDashPay").waitFor()) },
  { name: "15-tab-contacts", scenario: "dashpay-registered", go: async (p) => void (await tab(p, "contacts"), await p.getByTestId("contact-row").first().waitFor()) },
  {
    name: "16-contact",
    scenario: "dashpay-registered",
    go: async (p) => {
      await tab(p, "contacts");
      await p.getByTestId("contact-row").first().tap();
      await p.locator("#contact-detail-name").waitFor();
    },
  },
  { name: "17-more", scenario: "dashpay-registered", go: async (p) => void (await tab(p, "more"), await p.getByTestId("page-more").waitFor()) },
  {
    name: "18-settings-general",
    scenario: "fiat",
    go: async (p) => {
      await fromMore(p, "settings-general");
      await p.getByTestId("page-settings").waitFor();
    },
  },
  { name: "19-wallet-switcher", scenario: "two-wallets", go: home },
  {
    name: "20-wallet-switcher-open",
    scenario: "two-wallets",
    go: async (p) => {
      await home(p);
      await p.getByTestId("toolbar-wallet-picker").tap();
      await p.getByTestId("toolbar-wallet-menu").waitFor();
    },
  },
  {
    name: "21-notifications",
    scenario: "dashpay-registered",
    go: async (p) => {
      await p.getByTestId("compact-bell").tap();
      await p.getByTestId("page-notifications").waitFor();
    },
  },
  {
    name: "22-send",
    scenario: "fiat",
    go: async (p) => {
      await p.getByTestId("shortcut-send").tap();
      await p.getByTestId("pay-amount").waitFor();
    },
  },
  {
    name: "23-receive",
    scenario: "fiat",
    go: async (p) => {
      await p.getByTestId("shortcut-receive").tap();
      await expect(p.getByTestId("receive-qr")).toBeVisible();
    },
  },
  {
    name: "24-toast",
    scenario: "fiat",
    instant: true,
    go: async (p) => {
      await p.getByTestId("shortcut-receive").tap();
      await p.getByTestId("receive-copy-address").tap();
      await p.getByTestId("toast").first().waitFor();
    },
  },
  {
    name: "25-tx-detail",
    scenario: "fiat",
    go: async (p) => {
      await home(p);
      await p.locator("[data-txid]").first().tap();
      await p.getByTestId("tx-detail-facts").waitFor();
    },
  },
  {
    name: "26-balance-sheet",
    scenario: "fiat",
    go: async (p) => {
      await home(p);
      await p.getByTestId("breakdown-core").tap();
      await p.getByTestId("balance-info-sheet").waitFor();
    },
  },
  {
    name: "27-security",
    scenario: "fiat",
    go: async (p) => {
      await fromMore(p, "settings-security");
      await p.getByTestId("page-settings").waitFor();
    },
  },
];

for (const v of VARIANTS) {
  test.describe(v.dir, () => {
    test.use({ viewport: { width: v.width, height: v.height } });
    for (const shot of SHOTS) {
      test(shot.name, async ({ page }, info) => {
        test.skip(!!OUT && info.project.name !== (process.env.DW_SHOT_PROJECT ?? "iphone-webkit"), "one project takes the shots");
        await page.goto(fixtureUrl(shot.scenario ?? "funded", v.theme, v.extra));
        // A base revision without the inset switch gets the same insets the way the shell sets them.
        if (process.env.DW_INJECT_INSETS) {
          const top = /safeTop=(\d+)/.exec(v.extra)?.[1];
          const bottom = /safeBottom=(\d+)/.exec(v.extra)?.[1];
          await page.evaluate(([t, b]) => {
            if (t) document.documentElement.style.setProperty("--native-safe-top", `${t}px`);
            if (b) document.documentElement.style.setProperty("--native-safe-bottom", `${b}px`);
          }, [top, bottom]);
        }
        await expect(page.locator("html")).toHaveAttribute("data-layout", "compact");
        await page.locator('[data-testid="compact-topbar"], [data-testid="onboarding"], [data-testid="lock-screen"]').first().waitFor();
        await shot.go(page);
        if (!shot.instant) {
          await settle(page);
          await page.waitForTimeout(150);
        }
        if (OUT) {
          const dir = join(OUT, v.dir);
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: join(dir, `${shot.name}.png`) });
        }
      });
    }
  });
}
