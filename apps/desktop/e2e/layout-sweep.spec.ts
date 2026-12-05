import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Route } from "../src/api/generated/Route";
import type { ShellCommand } from "../src/api/generated/ShellCommand";
import type { ToolsTab } from "../src/api/generated/ToolsTab";
import { FIXTURE_NOW } from "../src/fixture/wallet";
import { FIXTURE_WALLET_ID } from "../src/fixture/scenarios";
import { seedExplainerDismissed } from "./coinjoin";
import { EXPLORE_NETWORK, fixtureUrl, fontsReady, openExplore, openTransfer, THEMES } from "./helpers";
import { PAYEE } from "./wallet";

// The layout sweep: every screen and the sheets that open over one, at three window sizes, with
// the sidebar open (and collapsed, where the shell can collapse it), in light and dark. Each shot
// also records where the page's header, column and blocks sit, so edges that don't line up can be
// listed without measuring by eye. Opt-in: `scripts/layout-sweep.sh <dir>` runs it in the
// Playwright image and writes each PNG with a .json of its metrics beside it.

const DIR = process.env.DW_SWEEP_DIR;
test.skip(!DIR, "the layout sweep runs only with DW_SWEEP_DIR (scripts/layout-sweep.sh)");
test.skip(({ browserName }) => browserName !== "chromium", "the sweep shoots Chromium");

const SIZES = (process.env.DW_SWEEP_SIZES ?? "1024x700,1280x820,1920x1080").split(",").map((s) => s.split("x").map(Number) as [number, number]);
const SIDEBARS = (process.env.DW_SWEEP_SIDEBAR ?? "open").split(",") as ("open" | "collapsed")[];
const ONLY = process.env.DW_SWEEP_ONLY ? new RegExp(process.env.DW_SWEEP_ONLY) : null;

type Go = (page: Page) => Promise<unknown>;
/** `covered`: the screen covers the sidebar (onboarding, the lock screen, a launch sheet), so it has no collapsed variant. */
type State = { scenario: string; extra?: string; clock?: boolean; covered?: boolean; go: Go };

const command = (page: Page, c: ShellCommand) => page.evaluate((c) => window.__dwFixture!.shellCommand(c), c);
const navigate = (route: Route) => async (page: Page) => {
  await command(page, { kind: "navigate", route });
  await page.getByTestId(`page-${route}`).waitFor();
};
const tools = (tab: ToolsTab, ready: string) => async (page: Page) => {
  await command(page, { kind: "tools", tab });
  await page.getByTestId(ready).waitFor();
};
const settings = (tab: string, open?: [button: string, ready: string]) => async (page: Page) => {
  await navigate("settings")(page);
  await page.getByTestId(`settings-tabs-${tab}`).click();
  if (open) {
    await page.getByTestId(open[0]).click();
    await page.getByTestId(open[1]).waitFor();
  }
};
const masternodes = (ready: string) => async (page: Page) => {
  await page.getByTestId("sidebar-masternodes").click();
  await page.getByTestId(ready).waitFor();
};
const profile = (ready: string) => async (page: Page) => {
  await navigate("profile")(page);
  await page.getByTestId(ready).waitFor();
};

const STATES: Record<string, State> = {
  // Pages.
  home: { scenario: "funded", go: (page) => page.getByTestId("hero").waitFor() },
  "home-dashpay": { scenario: "dashpay-registered", go: (page) => page.getByTestId("home-frequent").waitFor() },
  "home-empty": { scenario: "empty", go: (page) => page.getByTestId("hero").waitFor() },
  pay: { scenario: "funded", go: navigate("pay") },
  receive: { scenario: "funded", go: async (page) => (await navigate("receive")(page), page.getByTestId("receive-qr").waitFor()) },
  contacts: { scenario: "dashpay-registered", go: navigate("contacts") },
  activity: { scenario: "funded", go: async (page) => (await navigate("activity")(page), page.getByTestId("tx-list").waitFor()) },
  "activity-table": {
    scenario: "funded",
    go: async (page) => {
      await navigate("activity")(page);
      await page.getByTestId("tx-mode-table").click();
      await page.getByTestId("tx-table").waitFor();
    },
  },
  coinjoin: { scenario: "funded", go: navigate("coinJoin") },
  explore: { scenario: "funded", extra: EXPLORE_NETWORK, go: openExplore },
  marketplace: { scenario: "dashpay-registered", go: navigate("marketplace") },
  notifications: { scenario: "dashpay-registered", go: async (page) => (await navigate("notifications")(page), page.getByTestId("notifications-earlier").waitFor()) },
  profile: { scenario: "dashpay-registered", go: profile("profile-outcomes") },
  "profile-no-username": { scenario: "dashpay-no-username", go: profile("profile-choose-name") },
  "join-dashpay": { scenario: "dashpay-no-identity", go: navigate("joinDashPay") },
  "settings-general": { scenario: "funded", go: settings("general") },
  "settings-security": { scenario: "funded", go: settings("security") },
  "settings-wallets": { scenario: "funded", go: settings("wallets") },
  "settings-coinjoin": { scenario: "funded", go: settings("coinjoin") },
  "settings-backups": { scenario: "funded", go: settings("backups") },
  "settings-advanced": { scenario: "funded", go: settings("advanced") },
  "settings-about": { scenario: "funded", go: settings("about") },
  "tools-information": { scenario: "funded", go: tools("information", "tools-information") },
  "tools-console": { scenario: "funded", go: tools("console", "console-line") },
  "tools-peers": { scenario: "funded", go: tools("peers", "peers-table") },
  "tools-repair": { scenario: "funded", go: tools("repair", "tools-repair") },
  "tools-address-book": { scenario: "funded", go: tools("addressBook", "address-book-table") },
  "tools-sign-verify": { scenario: "funded", go: tools("signVerify", "tools-signVerify") },
  "tools-psbt": { scenario: "funded", go: tools("psbt", "psbt-paste") },
  "tools-coin-selection": { scenario: "funded", go: tools("coinSelection", "coin-table") },
  governance: { scenario: "governance", clock: true, go: masternodes("proposal-pane-chip") },
  "governance-names": {
    scenario: "names-vote-mixed",
    clock: true,
    go: async (page) => {
      await masternodes("page-masternodes")(page);
      await page.getByTestId("masternodes-tabs-names").click();
      await page.getByTestId("name-pane-lead").waitFor();
    },
  },
  "my-masternodes": { scenario: "mn-list", clock: true, go: masternodes("mn-facts") },
  "my-masternodes-empty": { scenario: "mn-empty", clock: true, go: masternodes("mn-empty") },
  "onboarding-welcome": { scenario: "no-wallet", covered: true, go: (page) => page.getByTestId("onboarding-welcome").waitFor() },
  "onboarding-passphrase": {
    scenario: "no-wallet",
    covered: true,
    go: async (page) => {
      await page.getByTestId("onboarding-create").click();
      await page.getByTestId("onboarding-passphrase-new").waitFor();
    },
  },
  "onboarding-restore": {
    scenario: "no-wallet",
    covered: true,
    go: async (page) => {
      await page.getByTestId("onboarding-restore").click();
      await page.getByTestId("restore-input").waitFor();
    },
  },
  lock: { scenario: "locked", covered: true, go: (page) => page.getByTestId("lock-screen").waitFor() },

  // Sheets and popovers.
  "sheet-tx-detail": {
    scenario: "funded",
    go: async (page) => {
      await navigate("activity")(page);
      await page.locator("[data-txid]").first().click();
      await page.getByTestId("tx-detail-facts").waitFor();
    },
  },
  "sheet-balance-info": {
    scenario: "funded",
    go: async (page) => {
      await page.getByTestId("breakdown-core").click();
      await page.getByTestId("balance-info-sheet").waitFor();
    },
  },
  "sheet-sync": { scenario: "funded", go: async (page) => (await page.getByTestId("status-sync").click(), page.getByTestId("sync-sheet").waitFor()) },
  "sheet-transfer": { scenario: "funded", go: (page) => openTransfer(page, "coreToShielded") },
  "sheet-request": {
    scenario: "funded",
    go: async (page) => {
      await navigate("receive")(page);
      await page.getByTestId("request-label").fill("Rent");
      await page.getByTestId("request-amount").fill("0.25");
      const create = page.getByTestId("request-create");
      await create.and(page.locator(":enabled")).waitFor();
      await create.click();
      await page.getByTestId("request-qr").waitFor();
    },
  },
  "sheet-pay-confirm": {
    scenario: "funded",
    go: async (page) => {
      await navigate("pay")(page);
      await page.getByTestId("pay-address").fill(PAYEE);
      await page.getByTestId("pay-amount").fill("0.5");
      await page.getByTestId("pay-continue").and(page.locator(":enabled")).click();
      await page.getByTestId("pay-confirm-passphrase").waitFor();
    },
  },
  "sheet-about": { scenario: "funded", go: async (page) => (await command(page, { kind: "about" }), page.getByTestId("about").waitFor()) },
  "sheet-open-uri": { scenario: "funded", go: async (page) => (await command(page, { kind: "openUri" }), page.getByTestId("open-uri").waitFor()) },
  "sheet-recovery-phrase": {
    scenario: "funded",
    go: async (page) => (await command(page, { kind: "recoveryPhrase" }), page.getByTestId("recovery-passphrase-field").waitFor()),
  },
  "sheet-saved-links": { scenario: "saved-links", covered: true, go: (page) => page.getByTestId("saved-links").getByTestId("saved-link").nth(2).waitFor() },
  "sheet-change-passphrase": { scenario: "funded", go: settings("security", ["settings-change-passphrase", "settings-change-current"]) },
  "sheet-wipe": { scenario: "funded", go: settings("security", ["settings-wipe", "settings-wipe-sentence"]) },
  "sheet-xpub": { scenario: "funded", go: settings("wallets", [`settings-wallet-${FIXTURE_WALLET_ID.slice(0, 8)}-xpub`, "settings-xpub-key"]) },
  "sheet-coinjoin-explainer": {
    scenario: "funded",
    go: async (page) => {
      await navigate("coinJoin")(page);
      await page.getByTestId("coinjoin-explainer-open").click();
      await page.getByTestId("coinjoin-explainer").waitFor();
    },
  },
  "sheet-dashpay-faq": {
    scenario: "dashpay-no-identity",
    go: async (page) => {
      await navigate("joinDashPay")(page);
      await page.getByTestId("join-faq").click();
      await page.getByTestId("dashpay-faq").waitFor();
    },
  },
  "sheet-voting-info": {
    scenario: "dashpay-no-identity",
    go: async (page) => {
      await navigate("joinDashPay")(page);
      await page.getByTestId("join-voting-info").click();
      await page.getByTestId("voting-info").waitFor();
    },
  },
  "sheet-add-contact": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await navigate("contacts")(page);
      await page.getByTestId("contacts-add").click();
      await page.getByRole("searchbox", { name: "Search username" }).waitFor();
    },
  },
  "sheet-profile-share": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await profile("profile-outcomes")(page);
      await page.getByTestId("profile-share").click();
      await page.getByTestId("profile-share-sheet").getByTestId("add-contact-qr").waitFor();
    },
  },
  "sheet-edit-profile": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await profile("profile-outcomes")(page);
      await page.getByTestId("profile-edit").click();
      await page.getByTestId("edit-profile-sheet").waitFor();
    },
  },
  "sheet-top-up": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await profile("profile-outcomes")(page);
      await page.getByTestId("profile-top-up").click();
      await page.getByTestId("topup-next").waitFor();
    },
  },
  "sheet-withdraw": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await profile("profile-outcomes")(page);
      await page.getByTestId("profile-withdraw").click();
      await expect(page.getByTestId("withdraw-next")).toBeEnabled();
    },
  },
  "popover-bell": {
    scenario: "dashpay-registered",
    go: async (page) => {
      await page.getByTestId("home-frequent").waitFor();
      await page.getByTestId("toolbar-bell").click();
      await page.getByTestId("bell-new").waitFor();
    },
  },
  "popover-wallet-menu": {
    scenario: "dashpay-two-wallets",
    go: async (page) => {
      await page.getByTestId("toolbar-wallet-picker").click();
      await page.getByTestId("toolbar-wallet-menu").waitFor();
    },
  },
  "sheet-governance-vote": {
    scenario: "governance-vote-refused",
    clock: true,
    go: async (page) => {
      await masternodes("proposal-pane-chip")(page);
      await page.getByTestId("proposal-row-dashcon-2027-venue").click();
      await page.getByTestId("proposal-vote").click();
      await page.getByTestId("vote-outcome-yes").click();
      await page.getByTestId("vote-privacy").waitFor();
    },
  },
  "sheet-governance-numbers": {
    scenario: "governance",
    clock: true,
    go: async (page) => {
      await masternodes("proposal-pane-chip")(page);
      await page.getByTestId("governance-more").click();
      await page.getByTestId("governance-more-numbers").click();
      await page.getByTestId("numbers-votes").waitFor();
    },
  },
  "sheet-governance-create": {
    scenario: "governance",
    clock: true,
    go: async (page) => {
      await masternodes("proposal-pane-chip")(page);
      await page.getByTestId("governance-create").click();
      await page.getByTestId("create-name").waitFor();
    },
  },
  "sheet-mn-keys": {
    scenario: "mn-list",
    clock: true,
    go: async (page) => {
      await masternodes("mn-facts")(page);
      await page.getByTestId("mn-page-more").click();
      await page.getByRole("menuitem", { name: "Masternode keys…" }).click();
      await page.getByTestId("mn-keys").waitFor();
    },
  },
  "sheet-mn-register": {
    scenario: "reg",
    clock: true,
    go: async (page) => {
      await masternodes("page-masternodes")(page);
      await page.getByTestId("mn-set-up").click();
      await page.getByTestId("reg-step-type").waitFor();
    },
  },
};

/** Where the shell, the page and its blocks sit: the left and right edge of each, in px. */
function measure(page: Page) {
  return page.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    };
    const name = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.getAttribute("data-testid") ? `[${el.getAttribute("data-testid")}]` : ""}${[...el.classList].map((c) => `.${c}`).join("")}`;
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const framed = (el: Element) => {
      const s = getComputedStyle(el);
      return s.borderTopWidth !== "0px" || s.borderLeftWidth !== "0px" || (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent");
    };
    const main = document.querySelector(".app-body > main, main.page");
    const column = main?.querySelector(".page-column") ?? main;
    const blocks: { name: string; depth: number; left: number; right: number; width: number; top: number }[] = [];
    const walk = (el: Element, depth: number) => {
      for (const child of el.children) {
        if (!visible(child)) continue;
        const b = box(child)!;
        const wide = column && b.width >= column.getBoundingClientRect().width * 0.3;
        if (depth === 0 || (wide && framed(child))) blocks.push({ name: name(child), depth, left: b.left, right: b.right, width: b.width, top: b.top });
        if (depth < 4) walk(child, depth + 1);
      }
    };
    if (column) walk(column, 0);
    const sheet = document.querySelector("[role=dialog]");
    const inner = (el: Element | null) => {
      const b = box(el);
      if (!b || !el) return null;
      const s = getComputedStyle(el);
      return { ...b, left: b.left + Math.round(parseFloat(s.paddingLeft)), right: b.right - Math.round(parseFloat(s.paddingRight)) };
    };
    return {
      window: { width: innerWidth, height: innerHeight },
      nav: box(document.querySelector("[data-testid=sidebar]")),
      main: box(main),
      column: box(column),
      content: inner(column),
      header: box(main?.querySelector("[data-testid=page-header]") ?? null),
      sideways: [...document.querySelectorAll("body *")]
        .filter((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1)
        .map((el) => `${name(el)} ${el.scrollWidth} > ${el.clientWidth}`),
      title: box(main?.querySelector("h1") ?? null),
      sheet: sheet && { name: name(sheet), ...box(sheet)! },
      popover: box(document.querySelector("[data-testid=toolbar-wallet-menu], [data-testid=bell-popover], [role=menu]")),
      scrollWidth: document.scrollingElement!.scrollWidth,
      blocks,
    };
  });
}

/** Collapses the sidebar when the shell offers it; false when it can't. */
async function collapseSidebar(page: Page): Promise<boolean> {
  const toggle = page.locator("[data-testid=sidebar-toggle], [data-testid=sidebar-collapse]").first();
  if ((await toggle.count()) === 0) return false;
  if ((await toggle.getAttribute("aria-expanded")) !== "false") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  return true;
}

const settle = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

for (const sidebar of SIDEBARS) {
  for (const theme of THEMES) {
    for (const [name, state] of Object.entries(STATES)) {
      if (ONLY && !ONLY.test(name)) continue;
      test(`sweep ${name} ${theme} sidebar-${sidebar}`, async ({ page }) => {
        await seedExplainerDismissed(page);
        if (state.clock) await page.clock.setFixedTime(FIXTURE_NOW);
        await page.setViewportSize({ width: SIZES[0][0], height: SIZES[0][1] });
        await page.goto(fixtureUrl(state.scenario, theme, state.extra ?? ""));
        await page.locator("[data-testid=toolbar], [data-testid=lock-screen], [data-testid=onboarding-welcome]").first().waitFor();
        if (sidebar === "collapsed" && state.covered) test.skip(true, "this screen covers the sidebar");
        if (sidebar === "collapsed" && !(await collapseSidebar(page))) test.skip(true, "this build's sidebar does not collapse");
        await state.go(page);
        await page.mouse.move(0, 0);
        const dir = join(DIR!, `sidebar-${sidebar}`, theme);
        mkdirSync(dir, { recursive: true });
        for (const [width, height] of SIZES) {
          await page.setViewportSize({ width, height });
          await settle(page);
          await fontsReady(page);
          const shot = `${name}@${width}x${height}`;
          await page.screenshot({ path: join(dir, `${shot}.png`), animations: "disabled", caret: "hide" });
          const metrics = { ...(await measure(page)), state: name, theme, sidebar, size: `${width}x${height}` };
          writeFileSync(join(dir, `${shot}.json`), JSON.stringify(metrics));
        }
      });
    }
  }
}
