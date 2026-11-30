// The shared masternode's Start or join sheet (`sh-start`) opens on one question: two choices, with
// sessions in progress beneath. The terms and the paste box wait for their own steps, and where
// starting is off the reason stands under Start one and Join is the choice.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../api/backend";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { BackendContext } from "../../api/queries";
import { participantSession } from "../../fixture/shared";
import { t } from "../../i18n";
import { mnKeys } from "../../masternodes/queries";
import { SharedStartSheet } from "./Shared";

vi.mock("../../app/ui", async (original) => ({
  ...(await original<typeof import("../../app/ui")>()),
  useUi: (select: (state: unknown) => unknown) => select({ discreet: false, prefs: { unit: "dash", decimalDigits: 8, language: null } }),
}));

const TESTNET: NetworkInfo = { kind: "testnet", dirName: "testnet", unitName: "tDASH" };
const MAINNET: NetworkInfo = { kind: "mainnet", dirName: "mainnet", unitName: "DASH" };
const W = "fixture";
const P = "masternodes.shared";

function landing(network: NetworkInfo, { watchOnly = false, sessions = [] as ReturnType<typeof participantSession>[] } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(mnKeys.sharedCapability(W), { v24: "active" });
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

describe("shared masternode Start or join", () => {
  it("asks one question first: Start one or Join with an invitation, Step 1 of 3", () => {
    const html = landing(TESTNET);
    expect(html).toContain('data-testid="sh-start-step-choose"');
    expect(html).toContain(t(`${P}.landing.start`));
    expect(html).toContain(t(`${P}.landing.join`));
    expect(html).toContain(t(`${P}.setup.stepOf`, { step: "1", total: "3" }));
    expect(radio(html, "sh-start-one")).toContain("checked");
    expect(radio(html, "sh-start-one"), "the sheet opens on the chosen radio").toContain("data-autofocus");
    expect(radio(html, "sh-start-one")).not.toContain("disabled");
    expect(radio(html, "sh-join")).not.toContain("checked");
    expect(html).toMatch(/data-testid="sh-start-continue"(?![^>]*disabled)/);
    for (const later of ["sh-paste", "sh-open-file", "sh-read", "sh-facts"]) expect(html).not.toContain(`data-testid="${later}"`);
  });

  it("keeps sessions in progress on the first step", () => {
    const s = participantSession("signing");
    const html = landing(TESTNET, { sessions: [s] });
    expect(html).toContain('data-testid="sh-in-progress"');
    expect(html).toContain(`data-testid="sh-session-${s.code}"`);
  });

  it.each([
    ["mainnet", MAINNET, false, t(`${P}.mainnetOff`)],
    ["a watch-only wallet", TESTNET, true, t(`${P}.watchOnly`)],
  ] as const)("on %s, Start one is off with its reason and Join is the choice", (_, network, watchOnly, reason) => {
    const html = landing(network, { watchOnly });
    const start = radio(html, "sh-start-one");
    expect(start).toContain("disabled");
    expect(start).not.toContain("checked");
    expect(start).toMatch(/aria-describedby="[^"]+"/);
    expect(html).toContain(`data-testid="sh-start-off">${esc(reason)}<`);
    expect(radio(html, "sh-join")).toContain("checked");
  });
});
