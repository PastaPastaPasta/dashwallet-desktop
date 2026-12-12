import { expect, test, type Page } from "@playwright/test";
import { openPhone, overlayBox, settle, tab } from "./phone";

// The overlay gate: on every main screen, at 360 (Android), 390 (iOS) and SE, every control is
// pressed once, and every tip, menu, dropdown, popover, toast and sheet it opens sits inside the
// screen and its safe areas: a sheet below the status bar, anything else clear of both insets.
// Each failure names the screen, the control and the overlay; all are listed at once.

const SIZES = [
  { name: "360", os: "android", project: "android-chromium", width: 360, height: 740, insets: "&safeTop=24&safeBottom=16" },
  { name: "390", os: "ios", project: "iphone-webkit", width: 390, height: 844, insets: "&safeTop=47&safeBottom=34" },
  { name: "SE", os: "ios", project: "iphone-webkit", width: 375, height: 667, insets: "&safeTop=20&safeBottom=0" },
] as const;

type Screen = { name: string; scenario: string; extra?: string; open: (page: Page) => Promise<void>; root: string };
const onTab = (name: "home" | "activity" | "contacts" | "more", root: string) => async (page: Page) => {
  if (name !== "home") await tab(page, name);
  await page.getByTestId(root).waitFor();
};
const SCREENS: Screen[] = [
  { name: "Home", scenario: "dashpay-frequent-many", open: onTab("home", "page-home"), root: "page-home" },
  { name: "Home, CoinJoin on", scenario: "coinjoin-resume", extra: "&coinjoin=on", open: onTab("home", "page-home"), root: "page-home" },
  { name: "Activity", scenario: "fiat-contacts", open: onTab("activity", "page-activity"), root: "page-activity" },
  { name: "DashPay", scenario: "fiat-contacts", open: onTab("contacts", "page-contacts"), root: "page-contacts" },
  { name: "Join DashPay", scenario: "funded", open: onTab("contacts", "page-joinDashPay"), root: "page-joinDashPay" },
  { name: "More", scenario: "fiat-contacts", open: onTab("more", "page-more"), root: "page-more" },
  {
    name: "Money sheet",
    scenario: "funded",
    open: async (page) => {
      await page.getByTestId("tab-money").tap();
      await page.getByTestId("money-sheet").waitFor();
    },
    root: "money-sheet",
  },
];

const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], .toast, .bell-popover, .info-tip-bubble';
const CONTROLS = 'button, [role="button"], [role="tab"], [role="switch"], [role="combobox"], summary, a[href]';
const PER_SCREEN = 70;

/** Visible overlays, each with its name and whether it is a sheet; marks them so a later open is new. */
async function overlays(page: Page, before: Set<string>) {
  return page.evaluate(
    ({ sel, seen }) => {
      const out: { key: string; label: string; sheet: boolean; whole: boolean }[] = [];
      document.querySelectorAll<HTMLElement>(sel).forEach((el, i) => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === "hidden") return;
        if (el.closest('[aria-hidden="true"]') && !el.matches(".toast")) return;
        // The fixture's stand-in for the system's prompt is not the app's.
        if (el.closest('[data-testid^="fixture-"]')) return;
        // A screen that covers the whole display (Scan, the lock screen, a full-height sheet) runs
        // under the insets on purpose: what it shows and offers must clear them.
        const whole = r.left <= 0 && r.top <= 0 && r.right >= window.innerWidth && r.bottom >= window.innerHeight;
        el.dataset.gateOverlay ??= `o${i}-${Math.random().toString(36).slice(2, 7)}`;
        const key = el.dataset.gateOverlay;
        if (seen.includes(key)) return;
        out.push({ key, label: el.dataset.testid ?? el.getAttribute("aria-label") ?? el.className, sheet: el.matches('.sheet, [role="dialog"]:not(.bell-popover)'), whole });
      });
      return out;
    },
    { sel: OVERLAYS, seen: [...before] },
  );
}

/** The controls in `scope` (a screen's page and its top bar, or an open overlay), numbered in
 * document order under `attr`; the tab bar and a sheet's Close are left out. */
async function markControls(page: Page, root: string, attr = "gate"): Promise<string[]> {
  return page.evaluate(
    ({ sel, root, attr }) => {
      const scope = document.querySelector<HTMLElement>(attr === "gate" ? `[data-testid="${root}"]` : `[data-gate-overlay="${root}"]`);
      const bar = attr === "gate" && root !== "money-sheet" ? document.querySelector('[data-testid="compact-topbar"]') : null;
      const els = [...(scope?.querySelectorAll<HTMLElement>(sel) ?? []), ...(bar?.querySelectorAll<HTMLElement>(sel) ?? [])];
      const names: string[] = [];
      els.forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || (el as HTMLButtonElement).disabled || el.closest("[inert], .tab-bar") || el.matches(".sheet-close")) return;
        el.dataset[attr] = String(names.length);
        names.push(el.dataset.testid ?? el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30) ?? el.tagName);
      });
      return names;
    },
    { sel: CONTROLS, root, attr },
  );
}

/** What is wrong with an open overlay's place, if anything. A whole-screen cover is judged by what
 * it holds: its headings, text and controls between the insets. */
async function misplaced(page: Page, o: { key: string; sheet: boolean; whole: boolean }): Promise<string[]> {
  const el = page.locator(`[data-gate-overlay="${o.key}"]`);
  if (o.whole) {
    const inner = await el
      .evaluate((root) => {
        let top = Infinity;
        let bottom = -Infinity;
        for (const c of root.querySelectorAll<HTMLElement>("h1, h2, h3, button, input, [role=button], p")) {
          const r = c.getBoundingClientRect();
          if (r.width < 2 || r.height < 2 || getComputedStyle(c).visibility === "hidden" || r.bottom < 0 || r.top > window.innerHeight) continue;
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
        return { top, bottom };
      })
      .catch(() => null);
    const box = await overlayBox(el).catch(() => null);
    if (!inner || !box || inner.top === Infinity) return [];
    const bad: string[] = [];
    if (inner.top < box.safeTop - 1) bad.push(`content top ${inner.top.toFixed(0)} < safe ${box.safeTop}`);
    if (inner.bottom > box.height - box.safeBottom + 1) bad.push(`content bottom ${inner.bottom.toFixed(0)} > ${box.height - box.safeBottom}`);
    return bad;
  }
  const box = await overlayBox(el).catch(() => null);
  // A toast that went between the listing and this measure has an empty box, not a place.
  if (!box || box.right - box.left < 2) return [];
  const bad: string[] = [];
  if (box.left < -1) bad.push(`left ${box.left.toFixed(0)}`);
  if (box.right > box.width + 1) bad.push(`right ${box.right.toFixed(0)} > ${box.width}`);
  if (box.top < box.safeTop - 1) bad.push(`top ${box.top.toFixed(0)} < safe ${box.safeTop}`);
  const floor = o.sheet ? box.height : box.height - box.safeBottom;
  if (box.bottom > floor + 1) bad.push(`bottom ${box.bottom.toFixed(0)} > ${floor}`);
  return bad;
}

const press = async (control: import("@playwright/test").Locator) => {
  await control.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
  await control.tap({ timeout: 2_000 }).catch(() => control.click({ timeout: 2_000, force: true }).catch(() => undefined));
};
const NESTED = 25;

for (const size of SIZES)
  for (const screen of SCREENS)
    test(`${size.name}: every overlay ${screen.name} opens sits inside the screen and its safe areas`, async ({ page }, info) => {
      test.skip(info.project.name !== size.project);
      test.setTimeout(360_000);
      await page.setViewportSize({ width: size.width, height: size.height });
      const failures: string[] = [];
      const checked: string[] = [];
      let reopen = async () => {
        await openPhone(page, screen.scenario, "light", `${size.insets}${screen.extra ?? ""}`, size.os);
        await settle(page);
        await screen.open(page);
        await settle(page);
      };
      const base = new Set<string>();
      const reopenScreen = reopen;
      reopen = async () => {
        await reopenScreen();
        base.clear();
        for (const o of await overlays(page, new Set())) base.add(o.key);
      };
      await reopen();
      const names = await markControls(page, screen.root);
      if (process.env.DW_GATE_LOG) console.log(`${screen.name} controls: ${names.join(" | ")}`);
      // Rows of one kind (history rows, contacts) open the same overlay: three of each are pressed.
      const kinds = new Map<string, number>();
      for (let i = 0; i < Math.min(names.length, PER_SCREEN); i++) {
        const kind = names[i].replace(/[-:][0-9a-z]{6,}(-\d+)?$/i, "");
        kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        if (kinds.get(kind)! > 3) continue;
        if ((await page.locator(`[data-gate="${i}"]`).count()) === 0) {
          await reopen();
          await markControls(page, screen.root);
        }
        const control = page.locator(`[data-gate="${i}"]`).first();
        if (!(await control.isVisible().catch(() => false))) continue;
        await press(control);
        await page.waitForTimeout(350);
        await settle(page).catch(() => undefined);
        const opened = await overlays(page, base);
        for (const o of opened) {
          checked.push(`${names[i]} › ${o.label}`);
          const bad = await misplaced(page, o);
          if (bad.length) failures.push(`${screen.name} › ${names[i]} › ${o.label}: ${bad.join(", ")}`);
        }
        // One level down: what the sheet that opened opens in turn (its menus, pickers, tips).
        const sheet = opened.find((o) => o.sheet);
        if (sheet) {
          const inner = await markControls(page, sheet.key, "gateInner");
          const seen = new Set([...base, ...opened.map((o) => o.key)]);
          for (let j = 0; j < Math.min(inner.length, NESTED); j++) {
            const nested = page.locator(`[data-gate-inner="${j}"]`).first();
            if (!(await nested.isVisible().catch(() => false))) break;
            await press(nested);
            await page.waitForTimeout(300);
            await settle(page).catch(() => undefined);
            const next = (await overlays(page, seen)).filter((o) => o.key !== sheet.key);
            for (const o of next) {
              checked.push(`${names[i]} › ${inner[j]} › ${o.label}`);
              const bad = await misplaced(page, o);
              if (bad.length) failures.push(`${screen.name} › ${names[i]} › ${inner[j]} › ${o.label}: ${bad.join(", ")}`);
            }
            // A toast goes by itself; anything else closes before the next press.
            if (next.some((o) => o.label !== "toast")) await page.keyboard.press("Escape");
            await page.waitForTimeout(200);
            // The sheet gone (a step moved on, a page opened): stop here for this sheet.
            if (!(await page.locator(`[data-gate-overlay="${sheet.key}"]`).isVisible().catch(() => false))) break;
          }
        }
        // Back to the screen: close what opened, else load it again.
        for (let n = 0; n < 3 && (await overlays(page, base)).length > 0; n++) {
          await page.keyboard.press("Escape");
          await page.waitForTimeout(250);
        }
        // Anything the press changed (a page pushed, balances hidden, a list folded): start afresh.
        const away = (await overlays(page, base)).length > 0 || !(await page.getByTestId(screen.root).isVisible().catch(() => false));
        if (away || JSON.stringify(await markControls(page, screen.root)) !== JSON.stringify(names)) {
          await reopen();
          await markControls(page, screen.root);
        }
      }
      if (process.env.DW_GATE_LOG) console.log(`${size.name} ${screen.name}: ${checked.length} overlays\n  ${checked.join("\n  ")}`);
      expect(checked.length, "overlays checked").toBeGreaterThan(0);
      expect(failures, failures.join("\n")).toEqual([]);
    });
