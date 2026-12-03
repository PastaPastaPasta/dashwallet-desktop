// Installed-app release smoke on testnet, driven over W3C WebDriver. Drives the installed binary
// DW_APP, not a build: through tauri-driver, or with DW_ATTACH_PORT (Windows) by starting the app
// with WebView2's DevTools port open and attaching msedgedriver to it.
//
//   DW_APP=<installed exe> DWCLI=unused DW_SMOKE_OUT=<dir> TAURI_DRIVER=<tauri-driver> \
//     DW_NATIVE_DRIVER=<msedgedriver> node ci/rc-smoke/flow.ts
//
// Steps: first launch (pre-release notice) ▸ Welcome ▸ create a wallet ▸ Add wallet ▸ restore the
// throwaway testnet phrase from testnet-restore.json (scan from its height) ▸ Receive address ▸
// Swap (DEX) ▸ Shielded (Receive ▸ Shielded, else Home ▸ Transfer) ▸ Pay to the review sheet
// once the faucet payment to that phrase has synced (cancelled there; nothing is broadcast).
// Writes a screenshot per step, steps.json and summary.md to DW_SMOKE_OUT. Phrase screens are
// never captured.

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP, driverReady, poll, tid, WebDriver } from "../../apps/desktop/e2e-tauri/driver.ts";

const OUT = resolve(process.env.DW_SMOKE_OUT ?? "rc-smoke-out");
const PORT = Number(process.env.DW_E2E_PORT ?? "4444");
const DRIVER = process.env.TAURI_DRIVER ?? "tauri-driver";
const NATIVE = process.env.DW_NATIVE_DRIVER;
const DATA = process.env.DW_SMOKE_DATA ?? mkdtempSync(join(process.env.RUNNER_TEMP ?? process.cwd(), "dw-smoke-"));
const SYNC_MS = Number(process.env.DW_SMOKE_SYNC_MS ?? "1200000");
const STEP_MS = 90_000;
const PASSPHRASE = `rc smoke ${process.env.GITHUB_RUN_ID ?? "local"} pass!`;
const fixture = JSON.parse(readFileSync(new URL("./testnet-restore.json", import.meta.url), "utf8")) as { phrase: string; firstAddress: string; scanHeight: number };
const CONTROL = "";
const BACKSPACE = "";

mkdirSync(OUT, { recursive: true });
type Step = { name: string; ok: boolean | null; detail: string; ms: number; shot?: string };
const steps: Step[] = [];
const save = () => {
  writeFileSync(join(OUT, "steps.json"), `${JSON.stringify(steps, null, 2)}\n`);
  const icon = (s: Step) => (s.ok === null ? "SKIP" : s.ok ? "PASS" : "FAIL");
  writeFileSync(join(OUT, "summary.md"), `| step | result | detail |\n|---|---|---|\n${steps.map((s) => `| ${s.name} | ${icon(s)} | ${s.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`).join("\n")}\n`);
};

let wd: WebDriver;
let shotN = 0;
async function shot(name: string): Promise<string | undefined> {
  const file = `${String(++shotN).padStart(2, "0")}-${name}`;
  try {
    await wd.screenshot(file);
    return `${file}.png`;
  } catch (e) {
    console.log(`screenshot ${file} failed: ${e}`);
    return undefined;
  }
}

/** Runs one step; a failure is recorded with a screenshot and the run goes on unless `fatal`. */
async function step(name: string, body: () => Promise<string | void>, opts: { fatal?: boolean; capture?: boolean } = {}): Promise<boolean> {
  const t0 = Date.now();
  try {
    const detail = (await body()) ?? "";
    const s: Step = { name, ok: true, detail, ms: Date.now() - t0 };
    if (opts.capture !== false) s.shot = await shot(name);
    steps.push(s);
    console.log(`PASS ${name} ${detail}`);
    save();
    return true;
  } catch (e) {
    const s: Step = { name, ok: false, detail: String((e as Error)?.message ?? e).slice(0, 600), ms: Date.now() - t0 };
    s.shot = await shot(`${name}-failed`);
    steps.push(s);
    console.log(`FAIL ${name}: ${s.detail}`);
    save();
    if (opts.fatal) throw e;
    return false;
  }
}
const skip = (name: string, why: string) => {
  steps.push({ name, ok: null, detail: why, ms: 0 });
  console.log(`SKIP ${name}: ${why}`);
  save();
};

const present = async (css: string) => (await wd.find(css)) !== null;
const waitAny = (csss: string[], what: string, ms = STEP_MS) =>
  poll(ms, what, async () => {
    for (const c of csss) if (await present(c)) return c;
    return undefined;
  });
const texts = (css: string) => wd.script<string[]>(`return [...document.querySelectorAll(arguments[0])].map((e) => e.textContent.trim())`, [css]);
const textOf = (css: string) => wd.script<string>(`const e = document.querySelector(arguments[0]); return e ? (e.value || e.textContent || "").trim() : ""`, [css]);
const clickText = async (css: string, text: string) => {
  for (const el of await wd.findAll(css)) if ((await wd.text(el)).trim() === text) return void (await wd.click(el));
  throw new Error(`no ${css} reads the expected text`);
};
async function enter(css: string, text: string) {
  for (let i = 0; i < 3; i++) {
    const el = await wd.waitFor(css);
    if (i > 0) await wd.type(el, `${CONTROL}a${CONTROL}${BACKSPACE}`);
    await wd.type(el, text);
    const length = await wd.script<number>(`return document.querySelector(arguments[0])?.value.length ?? -1`, [css]);
    if (length === text.length) return;
  }
  throw new Error(`${css} did not take the text`);
}
const press = (css: string, ms = STEP_MS) => poll(ms, css, async () => {
  const el = await wd.find(css);
  if (!el) return undefined;
  if (await wd.script<boolean>(`return !!document.querySelector(arguments[0])?.disabled`, [css])) return undefined;
  await wd.click(el);
  return true;
});

let driver: ChildProcess | undefined;
let app: ChildProcess | undefined;
async function main() {
  // As `--name=value` switches: Microsoft Edge WebDriver hands a WebView2 app its arguments only so.
  const appArgs = [`--datadir=${DATA}`, "--network=testnet", "--window-size=1280x800", `--theme=${process.env.DW_SMOKE_THEME ?? "light"}`];
  const log = openSync(join(OUT, "driver.log"), "w");
  const attach = process.env.DW_ATTACH_PORT;
  if (attach) {
    // Attach mode (Windows): the installed app is started as a user starts it, with WebView2's
    // DevTools port open (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS), and msedgedriver attaches to it.
    const appLog = openSync(join(OUT, "app.log"), "w");
    app = spawn(APP, appArgs, {
      stdio: ["ignore", appLog, appLog],
      env: { ...process.env, DW_LOG: process.env.DW_LOG ?? "info", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${attach}` },
    });
    closeSync(appLog);
    let exited: number | null = null;
    app.on("exit", (c) => (exited = c ?? -1));
    app.on("error", (e) => {
      console.log(`cannot start the app: ${e.message}`);
      exited = -1;
    });
    const version = await poll(180_000, "the app's WebView2 DevTools port", async () => {
      if (exited !== null) throw new Error(`the app exited with ${exited}`);
      return fetch(`http://127.0.0.1:${attach}/json/version`).then((r) => (r.ok ? r.json() : undefined), () => undefined);
    });
    console.log(`app ${app.pid} up; DevTools: ${JSON.stringify(version)}`);
    driver = spawn(NATIVE ?? "msedgedriver", [`--port=${PORT}`], { stdio: ["ignore", log, log] });
    driver.on("error", (e) => console.log(`cannot start msedgedriver: ${e.message}`));
    closeSync(log);
    wd = new WebDriver(await driverReady(PORT), OUT);
    await wd.start({ alwaysMatch: { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: `127.0.0.1:${attach}` } } });
  } else {
    const args = ["--port", String(PORT), ...(NATIVE ? ["--native-driver", NATIVE] : [])];
    driver = spawn(DRIVER, args, { stdio: ["ignore", log, log], env: { ...process.env, DW_LOG: process.env.DW_LOG ?? "info" } });
    closeSync(log);
    wd = new WebDriver(await driverReady(PORT), OUT);
    await wd.start({ alwaysMatch: { "tauri:options": { application: APP, args: appArgs } } });
  }
  console.log(`session ${wd.session}: ${APP} ${appArgs.join(" ")}`);

  await step("first-launch", async () => {
    const seen = await waitAny([tid("pre-release-notice"), tid("onboarding-welcome")], "the first screen", 180_000);
    const title = await wd.call<string>("GET", wd.s("/title"));
    return `${seen === tid("pre-release-notice") ? "pre-release notice" : "Welcome"} shown; window title "${title}"`;
  }, { fatal: true });
  if (await present(tid("pre-release-notice"))) {
    await press(tid("pre-release-dismiss"));
    await wd.waitGone(tid("pre-release-notice"), "the notice");
  }
  await step("welcome", async () => {
    await wd.waitFor(tid("onboarding-welcome"), "Welcome");
    if (await wd.script<boolean>("return !!window.__dwFixture")) throw new Error("the app runs a fixture backend");
    const net = await textOf(tid("onboarding-network"));
    return `Welcome; network picker: ${net || "(none)"}`;
  }, { fatal: true });

  const created = await step("create-wallet", async () => {
    await press(tid("onboarding-create"));
    await enter(tid("onboarding-passphrase-new"), PASSPHRASE);
    await enter(tid("onboarding-passphrase-repeat"), PASSPHRASE);
    await press(tid("onboarding-passphrase-submit"));
    await wd.waitFor(tid("onboarding-phrase-words"), "the recovery phrase");
    const words = await texts(`${tid("onboarding-phrase-words")} .phrase-word`);
    if (words.length !== 12) throw new Error(`the phrase step shows ${words.length} words`);
    await press(tid("onboarding-written-down"));
    await press(tid("onboarding-phrase-continue"));
    await wd.waitFor(tid("onboarding-verifyPhrase"), "the verify step");
    const positions = (await texts(`${tid("verify-slot")} .verify-slot-label`)).map((l) => Number(l.replace(/\D+/g, "")) - 1);
    if (positions.length < 1) throw new Error("verify asks for no words");
    for (const p of positions) await clickText(tid("verify-chip"), words[p]!);
    await wd.waitFor(tid("onboarding-done"), "Done after verifying");
    return `12-word phrase shown, ${positions.length} words verified`;
  });
  if (created) {
    await step("created-overview", async () => {
      await press(tid("onboarding-open"));
      await wd.waitFor(tid("hero"), "the Overview of the created wallet");
      return `Overview: ${(await textOf(tid("hero-sync-line"))) || "(no sync line)"}`;
    });
  } else skip("created-overview", "create failed");

  const restored = await step("restore-wallet", async () => {
    if (created) {
      await press(tid("sidebar-settings"));
      await press(tid("settings-tabs-wallets"));
      await press(tid("settings-add-wallet"));
      await wd.waitFor(tid("onboarding-cancel"), "Add wallet");
    }
    await press(tid("onboarding-restore"));
    const first = await waitAny([tid("onboarding-unlock-field"), tid("restore-input")], "the phrase field or unlock");
    if (first === tid("onboarding-unlock-field")) {
      await enter(tid("onboarding-unlock-field"), PASSPHRASE);
      await press(tid("onboarding-unlock-submit"));
    }
    const input = await wd.waitFor(tid("restore-input"), "the phrase field");
    await wd.type(input, fixture.phrase);
    await wd.waitFor(tid("restore-valid"), "the valid-phrase note");
    await press(tid("restore-continue"));
    await wd.waitFor(tid("onboarding-restoreOptions"), "the restore options");
    await press(tid("restore-scan-height"));
    await enter(tid("restore-height"), String(fixture.scanHeight));
    await shot("restore-options");
    await press(tid("restore-finish"));
    if (!created) {
      // A first wallet: the passphrase step comes after the options.
      const next = await waitAny([tid("onboarding-passphrase-new"), tid("onboarding-done")], "the passphrase or Done");
      if (next === tid("onboarding-passphrase-new")) {
        await enter(tid("onboarding-passphrase-new"), PASSPHRASE);
        await enter(tid("onboarding-passphrase-repeat"), PASSPHRASE);
        await press(tid("onboarding-passphrase-submit"));
      }
    }
    await wd.waitFor(tid("onboarding-done"), "Done after the restore", 180_000);
    await press(tid("onboarding-open"));
    await wd.waitFor(tid("hero"), "the Overview of the restored wallet");
    const names = await texts(`${tid("toolbar-wallet-picker")} option`);
    return `restored from height ${fixture.scanHeight}; wallets: ${names.length}`;
  });

  await step("receive-address", async () => {
    await press(tid("sidebar-receive"));
    const addr = await poll(STEP_MS, "a receive address", async () => {
      const t = await textOf(tid("receive-address"));
      return /^y[1-9A-HJ-NP-Za-km-z]{33}$/.test(t) ? t : undefined;
    });
    return `testnet address ${addr}`;
  });

  await step("swap-dex", async () => {
    await press(tid("sidebar-swap"));
    await wd.waitFor(tid("page-swap"), "the Swap page");
    const seen = await waitAny([tid("dex-unavailable"), tid("dex-portal"), tid("dex-buy-card"), tid("dex-sell-card"), tid("dex-buy-unavailable"), tid("dex-orders")], "the Swap content");
    await new Promise((r) => setTimeout(r, 3000));
    if (!(await present(tid("page-swap")))) throw new Error("the Swap page went away");
    return `Swap rendered (${seen}): ${(await textOf(seen)).slice(0, 120)}`;
  });

  await step("shielded", async () => {
    await press(tid("sidebar-receive"));
    await wd.waitFor(tid("receive-select-dash"), "the Receive pool picker");
    const enabled = await poll(30_000, "the Shielded pool state", async () => {
      const d = await wd.script<boolean | null>(`const e = document.querySelector(arguments[0]); return e ? !e.disabled : null`, [tid("shielded-receive-open")]);
      return d === true ? true : undefined;
    }).catch(() => false);
    if (enabled) {
      await press(tid("shielded-receive-open"));
      await wd.waitFor(tid("shielded-receive-section"), "the Shielded receive card");
      await poll(STEP_MS, "Shielded content", async () => ((await textOf(tid("shielded-receive-section"))).length > 20 ? true : undefined));
      return `Receive ▸ Shielded: ${(await textOf(tid("shielded-receive-section"))).slice(0, 160)}`;
    }
    await press(tid("sidebar-home"));
    await press(tid("shortcut-transfer"));
    const seen = await waitAny(['[role="dialog"]', tid("transfer-sheet"), tid("shielded-body")], "the Transfer sheet");
    const body = await textOf(seen);
    return `Receive ▸ Shielded disabled (not active yet); Home ▸ Transfer sheet: ${body.slice(0, 160)}`;
  });
  // Close any sheet left open.
  for (let i = 0; i < 3 && (await present('[role="dialog"]')); i++) await wd.call("POST", wd.s("/actions"), { actions: [{ type: "key", id: "k", actions: [{ type: "keyDown", value: "" }, { type: "keyUp", value: "" }] }] }).catch(() => undefined);

  await step("send-form", async () => {
    await press(tid("sidebar-pay"));
    if (!(await present(tid("pay-address")))) {
      await press(tid("sidebar-home"));
      await press(tid("shortcut-send"));
    }
    await wd.waitFor(tid("pay-address"), "the Pay form");
    return "Pay ▸ To an address form open";
  });

  let funded = false;
  await step("restored-balance", async () => {
    if (!restored) throw new Error("no restored wallet");
    await press(tid("sidebar-home"));
    const t0 = Date.now();
    let last = "";
    const amount = await poll(SYNC_MS, "the faucet payment through SPV", async () => {
      const a = await textOf(tid("hero-amount"));
      const line = await textOf(tid("hero-sync-line"));
      if (line !== last && Date.now() - t0 > 0) {
        last = line;
        console.log(`  sync: ${line} | balance ${a}`);
      }
      return /[1-9]/.test(a.replace(/[^\d]/g, "")) ? a : undefined;
    });
    funded = true;
    return `balance ${amount} after ${Math.round((Date.now() - t0) / 1000)} s`;
  });

  if (funded) {
    await step("send-review", async () => {
      await press(tid("sidebar-pay"));
      if (!(await present(tid("pay-address")))) {
        await press(tid("sidebar-home"));
        await press(tid("shortcut-send"));
      }
      await enter(tid("pay-address"), fixture.firstAddress);
      await enter(tid("pay-amount"), "0.01");
      await press(tid("pay-continue"), 120_000);
      await wd.waitFor(tid("pay-confirm-facts"), "the review sheet");
      const facts = await textOf(tid("pay-confirm-facts"));
      return `review sheet: ${facts.slice(0, 200)}`;
    });
    if (await present(tid("pay-confirm-cancel"))) await press(tid("pay-confirm-cancel")).catch(() => undefined);
  } else {
    await step("send-review", async () => {
      await enter(tid("pay-address"), fixture.firstAddress).catch(() => undefined);
      throw new Error(`Review not reachable: the restored wallet showed no balance within ${SYNC_MS / 1000} s`);
    });
  }

  await step("still-running", async () => {
    const title = await wd.call<string>("GET", wd.s("/title"));
    return `session alive, window "${title}"`;
  });
}

let code = 0;
try {
  await main();
} catch (e) {
  console.log(`fatal: ${e}`);
  code = 1;
} finally {
  try {
    await wd?.end();
  } catch {
    // gone
  }
  driver?.kill();
  app?.kill();
  if (steps.some((s) => s.ok === false)) code = 1;
  save();
  console.log(readFileSync(join(OUT, "summary.md"), "utf8"));
  process.exit(code);
}
