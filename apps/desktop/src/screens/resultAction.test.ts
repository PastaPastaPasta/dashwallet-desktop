// Enter on a finished sheet (issue 1585): focus starts on a result's only action, so Enter (a focused
// button's own key) dismisses it; a confirm step marks nothing, so focus never starts on Confirm.
// The node test environment has no DOM: the real sheets render to markup, and `focusTarget` reads it.

import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { Backend } from "../api/backend";
import type { NetworkInfo } from "../api/generated/NetworkInfo";
import type { TopUpQuote } from "../api/generated/TopUpQuote";
import type { WithdrawQuote } from "../api/generated/WithdrawQuote";
import { BackendContext } from "../api/queries";
import { AUTOFOCUS, FOCUSABLE, focusTarget, RESULT_ACTION } from "../components/sheet";
import { profileKeys } from "../dashpay/profileQueries";
import { TopUpFlow, type TopUpApi } from "../dashpay/topup";
import { WithdrawFlow, type WithdrawApi } from "../dashpay/withdraw";
import { withdrawKeys } from "../dashpay/withdrawQueries";
import { MoveMixedFlow, type MoveMixedApi } from "../coinjoin/move";
import { PlatformFundFlow, type PlatformFundApi } from "../platform/fund";
import { PlatformMoveFlow, type PlatformMoveApi } from "../platform/move";
import { MoveMixedSheet } from "./coinjoin/MoveMixedSheet";
import { TopUpSheet } from "./dashpay/TopUpSheet";
import { WithdrawSheet } from "./dashpay/WithdrawSheet";
import { FundBody } from "./PlatformFundSheet";
import { MoveBody } from "./PlatformMoveSheet";

const WALLET = "w";
const IDENTITY = "4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF";
const TO = "yTsGq4wV8WF5GKLaYV2C43zrkr2sfTtysT";
const network = { kind: "testnet", dirName: "testnet", unitName: "tDASH" } as NetworkInfo;
const grant = { kind: "spend", maxDuffs: 5_001_000 } as unknown as TopUpQuote["grant"];
const never = () => new Promise<never>(() => undefined);
const backend = new Proxy({}, { get: () => never }) as Backend;

type Tag = { name: string; attrs: Map<string, string> };

function tags(html: string): Tag[] {
  return [...html.matchAll(/<([a-z]+)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*\/?>/g)].map(([, name, attrs]) => ({
    name,
    attrs: new Map([...attrs.matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? ""])),
  }));
}

const enabled = (t: Tag) => !t.attrs.has("disabled");
const focusable = (t: Tag) =>
  (["button", "input"].includes(t.name) && enabled(t)) || ["select", "textarea", "summary"].includes(t.name) || t.attrs.has("href") || (t.attrs.has("tabindex") && t.attrs.get("tabindex") !== "-1");

/** What the sheet focuses first in `html`: `focusTarget` over the markup's tags, by data-testid
 * (the header's close button has none, and reads "close"). */
function startsOn(html: string): string {
  const all = tags(html);
  const found = (t: Tag | undefined) => (t ? ({ id: t.attrs.get("data-testid") ?? (t.attrs.get("class") === "sheet-close" ? "close" : t.name) }) : null);
  const panel = {
    id: "dialog",
    querySelector(selector: string) {
      if (selector === RESULT_ACTION) return found(all.find((t) => t.attrs.has("data-result-action") && enabled(t)));
      if (selector === AUTOFOCUS) return found(all.find((t) => t.attrs.has("data-autofocus") && enabled(t)));
      if (selector === FOCUSABLE) return found(all.find(focusable));
      throw new Error(`unexpected selector ${selector}`);
    },
  };
  return (focusTarget(panel as unknown as HTMLElement) as unknown as { id: string }).id;
}

const marked = (html: string) => tags(html).filter((t) => t.attrs.has("data-result-action")).map((t) => t.attrs.get("data-testid"));
const button = (html: string, testId: string) => tags(html).find((t) => t.attrs.get("data-testid") === testId);

function render(sheet: ReactElement, seed: (client: QueryClient) => void = () => undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(client);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BackendContext.Provider, { value: backend }, sheet)));
}

function topUp(state: (flow: TopUpFlow) => void) {
  const flow = new TopUpFlow(backend as unknown as TopUpApi, WALLET);
  flow.begin(IDENTITY);
  state(flow);
  const quote: TopUpQuote = { feeDuffs: 1_000, totalDuffs: 5_001_000, credits: "5000000000", grant };
  return render(createElement(TopUpSheet, { flow, walletId: WALLET, network, costs: undefined, name: "@alice" }), (c) => c.setQueryData(profileKeys.topUpQuote(WALLET, IDENTITY, 5_000_000), quote));
}

function withdraw(state: (flow: WithdrawFlow) => void) {
  const flow = new WithdrawFlow(backend as unknown as WithdrawApi, WALLET);
  flow.begin(IDENTITY);
  state(flow);
  const quote: WithdrawQuote = { credits: "100000000000", feeCredits: "4000000", expectedDuffs: 99_960_000, grant };
  return render(createElement(WithdrawSheet, { flow, walletId: WALLET, network, costs: undefined }), (c) => c.setQueryData(withdrawKeys.quote(WALLET, IDENTITY, { kind: "all" }), quote));
}

describe("Enter on a top-up", () => {
  it("does not press Confirm & pay on the confirm step: nothing is marked, focus starts on the close button", () => {
    const html = topUp((f) => {
      f.step = "confirm";
      f.duffs = 5_000_000;
    });
    expect(button(html, "topup-pay")).toBeDefined();
    expect(button(html, "topup-pay")!.attrs.has("disabled")).toBe(false);
    expect(marked(html)).toEqual([]);
    expect(startsOn(html)).toBe("close");
  });

  it("closes the finished result: Done is its only marked action and takes focus", () => {
    const html = topUp((f) => {
      f.step = "done";
      f.duffs = 5_000_000;
      f.outcome = { txid: "ab".repeat(32), state: { kind: "applied", creditsAdded: "9991765000", balance: "11753382000" } } as TopUpFlow["outcome"];
    });
    expect(marked(html)).toEqual(["topup-done"]);
    expect(startsOn(html)).toBe("topup-done");
  });
});

describe("Enter on a withdrawal", () => {
  it("does not press Confirm & withdraw on the confirm step: nothing is marked, focus starts on the close button", () => {
    const html = withdraw((f) => {
      f.step = "confirm";
      f.amount = { kind: "all" };
      f.destination = TO;
    });
    expect(button(html, "withdraw-go")).toBeDefined();
    expect(button(html, "withdraw-go")!.attrs.has("disabled")).toBe(false);
    expect(marked(html)).toEqual([]);
    expect(startsOn(html)).toBe("close");
  });

  it("closes the finished result: OK is its only marked action and takes focus", () => {
    const html = withdraw((f) => {
      f.step = "done";
      f.amount = { kind: "all" };
      f.destination = TO;
      f.outcome = { credits: "100000000000", expectedDuffs: 99_960_000, remainingCredits: "0", withdrawal: "Fhz4yzJbYXHSZ7XxGFfHm2XpKMk5Wnq9sZcG2VbE3Lbf" };
    });
    expect(marked(html)).toEqual(["withdraw-done"]);
    expect(startsOn(html)).toBe("withdraw-done");
  });

  it("marks nothing on a refusal, which offers Back as well as Close", () => {
    const html = withdraw((f) => {
      f.step = "refused";
      f.error = { code: "credits.withdraw_failed", message: "refused" };
    });
    expect(marked(html)).toEqual([]);
  });
});

describe("focusTarget", () => {
  const panel = (found: Record<string, string>) => ({ id: "dialog", querySelector: (s: string) => (s in found ? { id: found[s] } : null) }) as unknown as HTMLElement;
  const id = (el: HTMLElement) => (el as unknown as { id: string }).id;

  it("puts a marked result action ahead of data-autofocus and the first control", () => {
    expect(id(focusTarget(panel({ [RESULT_ACTION]: "done", [AUTOFOCUS]: "field", [FOCUSABLE]: "close" })))).toBe("done");
    expect(id(focusTarget(panel({ [AUTOFOCUS]: "field", [FOCUSABLE]: "close" })))).toBe("field");
    expect(id(focusTarget(panel({ [FOCUSABLE]: "close" })))).toBe("close");
    expect(id(focusTarget(panel({})))).toBe("dialog");
  });
});

describe("a result with another action beside its Close marks nothing", () => {
  const TXID = "cd".repeat(32);

  it("Dash wallet to Platform: Close is marked alone, not beside Finish once the approval ended", () => {
    const fund = (state: object) => {
      const flow = new PlatformFundFlow(backend as unknown as PlatformFundApi, WALLET);
      flow.open = true;
      flow.step = "done";
      flow.outcome = { txid: TXID, state } as PlatformFundFlow["outcome"];
      return render(createElement(FundBody, { flow, walletId: WALLET, network }));
    };
    expect(marked(fund({ kind: "applied", credits: "50000000000" }))).toEqual(["platform-fund-done"]);
    const ended = fund({ kind: "notApplied", error: "platform.cancelled" });
    expect(button(ended, "platform-fund-outcome-finish")).toBeDefined();
    expect(marked(ended)).toEqual([]);
  });

  it("Platform to Dash wallet: Close is marked, except where Transfer's Continue is beside it", () => {
    const move = (soleClose?: boolean) => {
      const flow = new PlatformMoveFlow(backend as unknown as PlatformMoveApi, WALLET);
      flow.open = true;
      flow.step = "done";
      flow.outcome = { id: "pm-1", state: "done", credits: "40000000000", expectedDuffs: 39_990_000, feeCredits: "10000000", winnerKnown: true } as unknown as PlatformMoveFlow["outcome"];
      return render(createElement(MoveBody, { flow, walletId: WALLET, network, block: null, soleClose }));
    };
    expect(marked(move())).toEqual(["platform-move-done"]);
    expect(marked(move(false))).toEqual([]);
  });

  it("Move mixed coins: Close is marked on a move done, not beside Resend after an unknown outcome", () => {
    const mixed = (failureCode: string | null, unknownTxid: string | null) => {
      const flow = new MoveMixedFlow(backend as unknown as MoveMixedApi, WALLET);
      flow.open = true;
      flow.step = "done";
      flow.result = { txids: [TXID], moved: 30_000_300, received: 29_999_812, fee: 488, remaining: 0, failureCode, unknownTxid };
      return render(createElement(MoveMixedSheet, { flow, network }));
    };
    expect(marked(mixed(null, null))).toEqual(["move-mixed-close"]);
    const unknown = mixed("coinjoin.broadcast_unknown", TXID);
    expect(button(unknown, "move-mixed-resend")).toBeDefined();
    expect(marked(unknown)).toEqual([]);
  });
});
