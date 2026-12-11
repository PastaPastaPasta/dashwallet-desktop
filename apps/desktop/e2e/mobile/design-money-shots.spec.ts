import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openPhone, settle } from "./phone";

// The money screens' design shots: DW_DM_SHOTS=<dir> writes <dir>/{light,dark}/NN-name.png from
// iphone-webkit (390 × 844), <dir>/360/NN-name.png from android-chromium (360 × 740) and
// <dir>/inset{,-dark}/NN-name.png from iphone-webkit in an iPhone frame (402 × 874, safe areas 62 / 34).
// DW_DM_BEFORE=1 walks the same states on an earlier build, skipping what it does not have.
// Without DW_DM_SHOTS the spec only walks the states.

const OUT = process.env.DW_DM_SHOTS;
const BEFORE = !!process.env.DW_DM_BEFORE;
const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";

type Frame = "plain" | "inset";

async function phoneApis(page: Page, clip = "", frame: Frame = "plain") {
  await page.addInitScript(
    ([text, inset]) => {
      const w = window as unknown as { __clip: string; __shared: unknown[] };
      w.__clip = text;
      w.__shared = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: async () => w.__clip, writeText: async (t: string) => void (w.__clip = t) },
      });
      navigator.share = async (data) => void w.__shared.push(data);
      if (inset) {
        const set = () => {
          document.documentElement?.style.setProperty("--native-safe-top", "62px");
          document.documentElement?.style.setProperty("--native-safe-bottom", "34px");
        };
        document.addEventListener("DOMContentLoaded", set);
        set();
      }
    },
    [clip, frame === "inset"] as const,
  );
}

async function key(page: Page, keys: string) {
  for (const k of keys) await page.getByTestId(`amount-key-${k === "." ? "point" : k}`).tap();
}

async function openSend(page: Page, theme: "light" | "dark", frame: Frame, clip = "") {
  await phoneApis(page, clip, frame);
  await openPhone(page, "fiat-testnet-dashpay", theme);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-send").tap();
  await page.getByTestId("pay-address").waitFor();
}

async function filled(page: Page) {
  await page.getByTestId("pay-address").fill(ADDRESS);
  if (!(await page.getByTestId("amount-keypad").isVisible())) await page.getByTestId("pay-amount").tap();
  await expect(page.getByTestId("amount-keypad")).toBeVisible();
  await key(page, "0.25");
  await page.getByTestId("pay-fee-line").waitFor();
}

async function openReceive(page: Page, theme: "light" | "dark", frame: Frame, scenario = "fiat-testnet-dash-only") {
  await phoneApis(page, "", frame);
  await openPhone(page, scenario, theme);
  await page.getByTestId("tab-money").tap();
  await page.getByTestId("money-receive").tap();
  await page.getByTestId("receive-qr").waitFor();
}

async function pay(page: Page, duffs: number) {
  const to = (await page.getByTestId("receive-address").textContent())!.replace(/\s/g, "");
  await page.evaluate(`window.__dwFixture.receivePayment(${duffs}, undefined, ${JSON.stringify(to)}, "live")`);
}

type Shot = { name: string; go: (page: Page, theme: "light" | "dark", frame: Frame) => Promise<void> };

const SHOTS: Shot[] = [
  { name: "01-receive", go: (p, theme, frame) => openReceive(p, theme, frame) },
  {
    name: "02-receive-received",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      await p.evaluateHandle(() => (window as unknown as { __dwFixture: { hold(c: string): () => void } }).__dwFixture.hold("current_receive_address"));
      await pay(p, 150_000_000);
      await p.getByTestId(BEFORE ? "receive-received" : "receive-moment").waitFor();
      await p.waitForTimeout(400);
    },
  },
  {
    name: "03-receive-after-payment",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      const before = await p.getByTestId("receive-address").textContent();
      await pay(p, 150_000_000);
      await expect(p.getByTestId("receive-address")).not.toHaveText(before!, { timeout: 15_000 });
      await p.waitForTimeout(500);
    },
  },
  {
    name: "04-receive-kinds",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet-dashpay", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-receive").tap();
      await p.getByTestId("receive-qr").waitFor();
    },
  },
  {
    name: "05-receive-shielded",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet-dashpay", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-receive").tap();
      await p.getByTestId("receive-qr").waitFor();
      const open = p.getByTestId("shielded-receive-open");
      if (!(await open.isVisible())) await p.getByTestId("receive-kind-more").tap();
      await open.tap();
      await p.getByTestId("shielded-receive-qr").waitFor();
    },
  },
  {
    name: "06-request-amount",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      await p.getByTestId("request-fold").tap();
      await p.getByTestId("request-amount").tap();
      await expect(p.getByTestId("amount-keypad")).toBeVisible();
      await key(p, "1.5");
    },
  },
  {
    name: "07-request-qr",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      await p.getByTestId("request-fold").tap();
      await p.getByTestId("request-amount").tap();
      await key(p, "1.5");
      await p.getByTestId("request-create").tap();
      await p.getByTestId("request-qr").waitFor();
    },
  },
  {
    name: "08-requests-list",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      for (const amount of ["1.5", "0.2"]) {
        await p.getByTestId("request-fold").tap();
        await p.getByTestId("request-amount").tap();
        await key(p, amount);
        await p.getByTestId("request-create").tap();
        await p.getByTestId("request-qr").waitFor();
        await p.goBack();
        await expect(p.getByTestId("request-sheet")).toHaveCount(0);
      }
      await p.getByTestId("requests").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "09-receive-empty-requests",
    go: async (p, theme, frame) => {
      await openReceive(p, theme, frame);
      await p.getByTestId("requests").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "10-receive-syncing",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "catching-up-payment", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-receive").tap();
      await p.getByTestId("receive-qr").waitFor();
    },
  },
  { name: "20-send", go: (p, theme, frame) => openSend(p, theme, frame) },
  {
    name: "21-send-clipboard",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame, ADDRESS);
    },
  },
  {
    name: "22-send-search",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await p.getByTestId("pay-address").fill("bo");
      await p.waitForTimeout(800);
    },
  },
  {
    name: "23-send-amount",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await p.getByTestId("pay-address").fill(ADDRESS);
      if (!(await p.getByTestId("amount-keypad").isVisible())) await p.getByTestId("pay-amount").tap();
      await expect(p.getByTestId("amount-keypad")).toBeVisible();
    },
  },
  { name: "24-send-filled", go: async (p, theme, frame) => { await openSend(p, theme, frame); await filled(p); } },
  {
    name: "25-send-too-much",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await p.getByTestId("pay-address").fill(ADDRESS);
      if (!(await p.getByTestId("amount-keypad").isVisible())) await p.getByTestId("pay-amount").tap();
      await key(p, "9000");
      await p.waitForTimeout(800);
    },
  },
  {
    name: "26-send-from-sheet",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await p.getByTestId("pay-from-fold").tap();
      await p.getByTestId("pay-from-fold-sheet").waitFor();
    },
  },
  {
    name: "27-send-options",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await p.getByTestId("pay-options-fold").tap();
      await p.getByTestId("pay-options-fold-sheet").waitFor();
    },
  },
  {
    name: "28-review",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await filled(p);
      await p.getByTestId("pay-continue").tap();
      await p.getByTestId("pay-confirm-total").waitFor();
    },
  },
  {
    name: "29-sent",
    go: async (p, theme, frame) => {
      await openSend(p, theme, frame);
      await filled(p);
      await p.getByTestId("pay-continue").tap();
      await p.getByTestId("pay-confirm-passphrase").fill("demo");
      await p.getByTestId("pay-confirm-send").tap();
      await p.getByTestId("pay-result-sent").waitFor();
    },
  },
  {
    name: "30-scan",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-scan").tap();
      await p.getByTestId("scan-screen").waitFor();
      await p.waitForTimeout(600);
    },
  },
  {
    name: "31-scan-bad-code",
    go: async (p, theme, frame) => {
      await phoneApis(p, "hello there", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-scan").tap();
      await p.getByTestId("scan-screen-paste").tap();
      await expect(p.getByTestId("scan-screen-status")).toHaveAttribute("role", "alert");
    },
  },
  {
    name: "40-transfer",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-transfer").tap();
      await p.getByTestId("transfer-sheet").waitFor();
    },
  },
  {
    name: "41-transfer-amount",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-money").tap();
      await p.getByTestId("money-transfer").tap();
      await p.getByTestId("transfer-amount").tap();
      await key(p, "0.5");
      await p.waitForTimeout(600);
    },
  },
  {
    name: "50-tx-received",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-activity").tap();
      await p.getByTestId("tx-list").waitFor();
      await p.locator("button.tx-row[data-txid]").filter({ hasText: /\+\s?\d/ }).first().tap();
      await p.getByTestId("tx-detail-facts").waitFor();
    },
  },
  {
    name: "51-tx-sent",
    go: async (p, theme, frame) => {
      await phoneApis(p, "", frame);
      await openPhone(p, "fiat-testnet", theme);
      await p.getByTestId("tab-activity").tap();
      await p.getByTestId("tx-list").waitFor();
      await p.locator("button.tx-row[data-txid]").filter({ hasText: /[-−]\s?\d/ }).first().tap();
      await p.getByTestId("tx-detail-facts").waitFor();
    },
  },
];

const only = process.env.DW_DM_ONLY ? new RegExp(process.env.DW_DM_ONLY) : null;

for (const shot of SHOTS)
  for (const variant of ["light", "dark", "inset", "inset-dark"] as const)
    test(`${shot.name} ${variant}`, async ({ page }, info) => {
      test.setTimeout(120_000);
      const project = info.project.name;
      if (only && !only.test(shot.name)) test.skip();
      if (project === "iphone-chromium" || (project === "android-chromium" && variant !== "light")) test.skip();
      const frame: Frame = variant.startsWith("inset") && project === "iphone-webkit" ? "inset" : "plain";
      if (frame === "inset") await page.setViewportSize({ width: 402, height: 874 });
      await shot.go(page, variant.endsWith("dark") ? "dark" : "light", frame);
      await settle(page);
      if (!OUT) return;
      const dir = join(OUT, project === "android-chromium" ? "360" : variant);
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${shot.name}.png`), animations: "disabled", caret: "hide" });
    });

