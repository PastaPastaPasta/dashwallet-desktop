// The shared masternode's Start or join sheet (`sh-start`) opens on one question: two choices, with
// sessions in progress beneath. The terms and the paste box wait for their own steps. Where starting
// is off, the reason under Start one names starting only and Join is the choice; a watch-only wallet
// can do neither, and step 1 says so. A double click on Continue moves one step.

import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../../api/backend";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { SharedCapability } from "../../api/generated/SharedCapability";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { BackendContext } from "../../api/queries";
import { participantSession } from "../../fixture/shared";
import { t } from "../../i18n";
import { mnKeys } from "../../masternodes/queries";
import { useOneStepPerClick } from "./common";
import { LandingMessage, SharedStartSheet } from "./Shared";

vi.mock("../../app/ui", async (original) => ({
  ...(await original<typeof import("../../app/ui")>()),
  useUi: (select: (state: unknown) => unknown) => select({ discreet: false, prefs: { unit: "dash", decimalDigits: 8, language: null } }),
}));

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const MAINNET: NetworkInfo = { kind: "mainnet", dirName: "mainnet", unitName: "DASH" };
const W = "fixture";
const P = "masternodes.shared";
const ACTIVE: SharedCapability = { v24: "active", evonodeShares: "inactive", canSend: true };
const UNSEEN: SharedCapability = { ...ACTIVE, v24: "unknown" };

function landing(network: NetworkInfo, { watchOnly = false, sessions = [] as ReturnType<typeof participantSession>[], capability = ACTIVE as SharedCapability | null } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (capability) client.setQueryData(mnKeys.sharedCapability(W), capability);
  client.setQueryData(mnKeys.sharedSessions(W), sessions);
  client.setQueryData(mnKeys.sharedUnreadable(W), []);
  const wallet = { walletId: W, watchOnly } as WalletSummary;
  const el = createElement(SharedStartSheet, { wallet, network, onClose: () => {}, onOpen: () => {} });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BackendContext.Provider, { value: {} as Backend }, el)));
}

/** `text` as the server renderer escapes it. */
const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/'/g, "&#x27;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The radio inside the choice labelled `testId`. */
const radio = (html: string, testId: string) => html.match(new RegExp(`data-testid="${testId}"><input [^>]*>`))?.[0] ?? "";
/** The opening tag of the element with `testId`. */
const tag = (html: string, testId: string) => html.match(new RegExp(`<[a-z]+ [^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
/** An attribute's value in a tag. */
const attr = (el: string, name: string) => el.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? null;
/** The text of the element whose id is `id`. */
const byId = (html: string, id: string) => html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1] ?? null;

describe("shared masternode Start or join", () => {
  it("asks one question first: Start one or Join or continue; with Start one it promises no later steps (issue 1667)", () => {
    const html = landing(TESTNET);
    expect(html).toContain('data-testid="sh-start-step-choose"');
    expect(html).toContain(t(`${P}.landing.start`));
    expect(html).toContain(t(`${P}.landing.join`));
    expect(html).not.toContain(t(`${P}.setup.stepOf`, { step: "1", total: "3" }));
    expect(html).not.toContain(`>${t(`${P}.landing.steps.terms`)}</li>`);
    // Where Join is the choice, the stepper and the count name Terms and Message.
    const join = landing(MAINNET);
    expect(join).toContain(t(`${P}.setup.stepOf`, { step: "1", total: "3" }));
    expect(join).toContain(`>${t(`${P}.landing.steps.terms`)}</li>`);
    expect(radio(html, "sh-start-one")).toContain("checked");
    expect(radio(html, "sh-start-one"), "the sheet opens on the chosen radio").toContain("data-autofocus");
    expect(radio(html, "sh-start-one")).not.toContain("disabled");
    expect(radio(html, "sh-join")).not.toContain("checked");
    expect(tag(html, "sh-start-continue")).not.toContain("disabled");
    for (const later of ["sh-paste", "sh-open-file", "sh-read", "sh-facts"]) expect(html).not.toContain(`data-testid="${later}"`);
  });

  it("Join takes any shared-masternode message, not only an invitation", () => {
    const html = landing(TESTNET);
    const join = t(`${P}.landing.joinText`);
    expect(html).toContain(esc(join));
    for (const kind of ["invitation", "reply", "signing request", "dissolve-together", "key-change", "standby file"]) expect(join).toContain(kind);
    expect(t(`${P}.landing.join`)).not.toMatch(/invitation/i);
  });

  it("names each radio by its title and describes it by its line, so nothing is read twice", () => {
    const html = landing(MAINNET);
    for (const choice of ["sh-start-one", "sh-join"]) {
      const r = radio(html, choice);
      const name = attr(r, "aria-labelledby")!;
      expect(html).toMatch(new RegExp(`<strong id="${name}">[^<]+</strong>`));
      for (const described of attr(r, "aria-describedby")!.split(" ")) expect(described).not.toBe(name);
    }
    const reason = attr(radio(html, "sh-start-one"), "aria-describedby");
    expect(byId(html, reason!)).toBe(esc(t(`${P}.landing.startOff.mainnet`)));
  });

  it("keeps sessions in progress on the first step", () => {
    const s = participantSession("signing");
    const html = landing(TESTNET, { sessions: [s] });
    expect(html).toContain('data-testid="sh-in-progress"');
    expect(html).toContain(`data-testid="sh-session-${s.code}"`);
  });

  it.each([
    ["mainnet", MAINNET, ACTIVE, "mainnet"],
    ["a network where v24 isn't seen yet", TESTNET, UNSEEN, "v24"],
  ] as const)("on %s, Start one is off with a reason about starting only, and Join is the choice and says what it still does", (_, network, capability, off) => {
    const html = landing(network, { capability });
    const start = radio(html, "sh-start-one");
    expect(start).toContain("disabled");
    expect(start).not.toContain("checked");
    const reason = t(`${P}.landing.startOff.${off}`, { network: "Testnet" });
    expect(reason, "the reason doesn't speak for Join").not.toMatch(/join/i);
    expect(html).toContain(`data-testid="sh-start-off">${esc(reason)}<`);
    expect(attr(start, "aria-describedby")).toContain(attr(tag(html, "sh-start-off"), "id"));
    const join = radio(html, "sh-join");
    expect(join).toContain("checked");
    expect(join).not.toContain("disabled");
    expect(html, "the session sheet's Join is off here, so Join says so").toContain(`data-testid="sh-join-off">${esc(t(`${P}.landing.joinOff.${off}`, { network: "Testnet" }))}<`);
    expect(attr(join, "aria-describedby")).toContain(attr(tag(html, "sh-join-off"), "id"));
    expect(tag(html, "sh-start-continue")).not.toContain("disabled");
  });

  it("on testnet with v24 seen, neither choice carries an off line", () => {
    const html = landing(TESTNET);
    expect(html).not.toContain('data-testid="sh-start-off"');
    expect(html).not.toContain('data-testid="sh-join-off"');
    expect(html).not.toContain('data-testid="sh-watch-only"');
  });

  it.each([TESTNET, MAINNET])("a watch-only wallet can neither start nor join (%o), and step 1 says so once", (network) => {
    const html = landing(network, { watchOnly: true });
    for (const choice of ["sh-start-one", "sh-join"]) {
      expect(radio(html, choice)).toContain("disabled");
      expect(radio(html, choice)).not.toContain("checked");
      expect(attr(radio(html, choice), "aria-describedby")).toContain(attr(html.match(/<div id="([^"]+)"><div [^>]*data-testid="sh-watch-only"/)?.[0] ?? "", "id"));
    }
    expect(html).toContain(esc(t(`${P}.landing.watchOnly`)));
    expect(html.split(esc(t(`${P}.landing.watchOnly`))).length - 1).toBe(1);
    expect(html).not.toContain('data-testid="sh-start-off"');
    expect(tag(html, "sh-start-continue"), "nothing leads on to a step where everything is off").toContain("disabled");
  });

  it("while the capability read is pending, Start one is the choice but Continue waits for it", () => {
    const html = landing(TESTNET, { capability: null });
    expect(radio(html, "sh-start-one")).toContain("checked");
    expect(radio(html, "sh-start-one")).not.toContain("disabled");
    expect(html).not.toContain('data-testid="sh-start-off"');
    expect(tag(html, "sh-start-continue")).toContain("disabled");
  });
});

describe("the last step: the message", () => {
  const message = (watchOnly: boolean, props: { text?: string; error?: string | null } = {}) =>
    renderToStaticMarkup(
      createElement(LandingMessage, {
        id: "m",
        wallet: { walletId: W, watchOnly } as WalletSummary,
        text: props.text ?? "",
        onText: () => {},
        busy: false,
        error: props.error ?? null,
        notes: [],
        onOpenFile: () => {},
      }),
    );

  it("says any shared-masternode message is pasted here", () => {
    const html = message(false);
    const text = t(`${P}.landing.messageText`);
    expect(html).toContain(esc(text));
    for (const kind of ["invitation", "reply", "signing request", "dissolve-together", "key-change"]) expect(text).toContain(kind);
    expect(html, "the paste box's label names the standby file's line").toContain(esc(t(`${P}.pasteLabel`)));
    expect(t(`${P}.pasteLabel`)).toContain("standby file");
    expect(t(`${P}.landing.headings.invitation`)).not.toMatch(/invitation/i);
    expect(tag(html, "sh-paste")).not.toContain("disabled");
    expect(tag(html, "sh-open-file")).not.toContain("disabled");
  });

  it("on a watch-only wallet: the paste box and Open file are off, and it says why", () => {
    const html = message(true);
    expect(tag(html, "sh-paste")).toContain("disabled");
    expect(tag(html, "sh-open-file")).toContain("disabled");
    expect(html).toContain('data-testid="sh-watch-only"');
    expect(html).toContain(esc(t(`${P}.landing.watchOnly`)));
  });

  it("an import error shows under the paste box, which keeps the pasted text", () => {
    const pasted = '{"v":1,"kind":"not a message"}';
    const html = message(false, { text: pasted, error: "That isn't a shared masternode message." });
    expect(html).toMatch(new RegExp(`data-testid="sh-paste"[^>]*>${esc(pasted).replace(/[{}]/g, "\\$&")}</textarea>`));
    expect(html).toContain(`role="alert" data-testid="sh-import-error">${esc("That isn't a shared masternode message.")}<`);
  });
});

describe("Continue moves one step per click", () => {
  const STEPS = ["choose", "terms", "invitation"] as const;
  let root: Root;
  let now: number;
  let seen: { step: string; click: (detail: number) => void; back: (detail: number) => void } | null;
  let closed: boolean;

  /** A wizard: a click that isn't prevented submits, and the submit moves one step on. */
  function Wizard() {
    const [step, setStep] = useState<(typeof STEPS)[number]>("choose");
    const onClick = useOneStepPerClick(step);
    seen = {
      step,
      click: (detail) => {
        let prevented = false;
        onClick({ detail, preventDefault: () => (prevented = true) });
        if (!prevented) setStep((s) => STEPS[Math.min(STEPS.indexOf(s) + 1, STEPS.length - 1)]);
      },
      // Back, or step 1's Cancel, which acts in its handler unless the click is dropped.
      back: (detail) => {
        if (onClick({ detail, preventDefault: () => {} })) return;
        if (step === "choose") closed = true;
        else setStep(STEPS[STEPS.indexOf(step) - 1]);
      },
    };
    return null;
  }
  /** A click `ms` after the last one, with the browser's click count `detail`. */
  const click = (detail: number, ms = 150) =>
    act(async () => {
      now += ms;
      seen!.click(detail);
    });

  beforeEach(async () => {
    const noop = () => {};
    seen = null;
    closed = false;
    now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal("window", { HTMLIFrameElement: class {} });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const doc = { addEventListener: noop, removeEventListener: noop };
    root = createRoot({ nodeType: 1, tagName: "DIV", textContent: "", ownerDocument: doc, addEventListener: noop, removeEventListener: noop } as unknown as Element);
    await act(async () => root.render(createElement(Wizard)));
    now += 5_000;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a double click on step 1's Continue opens Terms, not the step after it", async () => {
    await click(1);
    await click(2);
    expect(seen!.step).toBe("terms");
  });

  it("a triple click moves one step too", async () => {
    await click(1);
    await click(2);
    await click(3);
    expect(seen!.step).toBe("terms");
  });

  it("two clicks the browser counts separately move two steps", async () => {
    await click(1);
    await click(1);
    expect(seen!.step).toBe("invitation");
  });

  it("Enter (no click count) moves each time", async () => {
    await click(0);
    await click(0);
    expect(seen!.step).toBe("invitation");
  });

  it("a repeat click on a step that was already showing counts: its first click hit a disabled Continue, which sends no click", async () => {
    await click(2);
    expect(seen!.step).toBe("terms");
  });

  it("a double click on Back moves one step back and never reaches step 1's Cancel (issue 1592)", async () => {
    await click(1);
    await click(1, 1_500);
    expect(seen!.step).toBe("invitation");
    await act(async () => {
      now += 1_500;
      seen!.back(1);
    });
    await act(async () => {
      now += 150;
      seen!.back(2);
    });
    expect(seen!.step).toBe("terms");
    await act(async () => {
      now += 1_500;
      seen!.back(1);
    });
    await act(async () => {
      now += 150;
      seen!.back(2);
    });
    expect(seen!.step).toBe("choose");
    expect(closed).toBe(false);
  });

  it("every footer button of both shared wizards goes through the guard (issue 1592)", () => {
    const src = (f: string) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    /** The source line that opens the button with this test id. */
    const button = (s: string, id: string) => s.split("\n").find((l) => l.includes(`data-testid="${id}"`)) ?? "";
    const landing = src("Shared.tsx");
    const setup = src("SharedSetup.tsx");
    for (const id of ["sh-start-back", "sh-start-cancel"]) expect(button(landing, id), id).toContain("oneStepPerClick(e)");
    for (const id of ["sh-setup-back", "sh-setup-cancel"]) expect(button(setup, id), id).toContain("oneStepPerClick(e)");
    expect(button(setup, "sh-setup-continue")).toContain("onClick={oneStepPerClick}");
    expect(landing).toMatch(/"sh-start-continue"\}[\s\S]{0,200}onClick=\{oneStepPerClick\}/);
  });

  it("a repeat click right after the wizard opens is the tail of the click that opened it", async () => {
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Wizard)));
    await click(2, 100);
    expect(seen!.step).toBe("choose");
  });
});
