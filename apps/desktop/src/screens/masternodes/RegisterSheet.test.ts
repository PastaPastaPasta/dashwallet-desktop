import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../api/backend";
import type { NetworkInfo } from "../../api/generated/NetworkInfo";
import type { ProTxOperation } from "../../api/generated/ProTxOperation";
import type { WalletSummary } from "../../api/generated/WalletSummary";
import { BackendContext } from "../../api/queries";
import { HELD_CALLS, SENDING_CALLS } from "../../masternodes/registration";
import { button, marked } from "../testMarkup";
import { DoneActions, RegisterSheet } from "./RegisterSheet";

vi.mock("../../masternodes/queries", () => ({
  useMasternodes: () => ({ data: { collateralCoins: [] } }),
  useMasternodesRefresh: () => () => undefined,
  useRegistrationKeys: () => ({ isSuccess: false, isError: false, isPending: false, data: undefined }),
}));
vi.mock("./credential", () => ({
  useCredential: () => ({ ready: false, error: null, authorize: async () => null, setError: () => undefined }),
  CredentialField: () => createElement("i", { "data-testid": "reg-passphrase" }),
}));
vi.mock("../../components/sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => createElement("section", null, children),
}));

const resume = {
  id: "op1",
  kind: "registration",
  state: { kind: "needs_signature" },
  debit: 1000,
  terms: { masternodeType: "regular", collateralOutpoint: "ab".repeat(32) + "-0" },
  signRequest: { address: "yCollateralAddressMn7qR2vWx9Kf", message: "sign-me" },
} as unknown as ProTxOperation;

const render = (kind: NetworkInfo["kind"]) => {
  const sheet = createElement(RegisterSheet, {
    wallet: { walletId: "w" } as WalletSummary,
    network: { kind, dirName: kind, unitName: kind === "mainnet" ? "DASH" : "tDASH" } as NetworkInfo,
    resume,
    onClose: () => undefined,
  });
  const client = new QueryClient();
  const backend = Object.fromEntries([...HELD_CALLS, ...SENDING_CALLS].map((k) => [k, () => Promise.resolve(null)])) as unknown as Backend;
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BackendContext.Provider, { value: backend }, sheet)));
};

describe("Register on Prove follows the network", () => {
  it("hides Register on mainnet and shows the send-off line", () => {
    const html = render("mainnet");
    expect(html).toContain('data-testid="reg-send-off"');
    expect(html).not.toContain("reg-submit");
    expect(html).not.toContain("reg-register");
    expect(html).not.toContain('data-testid="reg-passphrase"');
  });

  it("shows Register on testnet", () => {
    const html = render("testnet");
    expect(html).toContain('data-testid="reg-submit"');
    expect(html).toContain('data-testid="reg-passphrase"');
    expect(html).not.toContain("reg-send-off");
  });
});

describe("Enter on Register (issue 1585)", () => {
  const done = (proTxHash: string | null, notSent: boolean) =>
    renderToStaticMarkup(createElement(DoneActions, { proTxHash, notSent, retryOff: false, describedBy: "reg-title reg-done-text", onClose: () => undefined }));

  it("does not press Register on Prove: nothing is marked and Register takes no focus", () => {
    const html = render("testnet");
    expect(button(html, "reg-submit")).toBeDefined();
    expect(marked(html)).toEqual([]);
    expect(button(html, "reg-submit")!.attrs.has("data-autofocus")).toBe(false);
  });

  it("marks Done when it is the done step's only action, and links it to the outcome", () => {
    const html = done(null, false);
    expect(marked(html)).toEqual(["reg-done"]);
    expect(button(html, "reg-done")!.attrs.get("aria-describedby")).toBe("reg-title reg-done-text");
  });

  it("does not mark Done beside Copy hash", () => {
    const html = done("ab".repeat(32), false);
    expect(button(html, "reg-copy-hash")).toBeDefined();
    expect(marked(html)).toEqual([]);
  });

  it("does not mark Done beside Try again", () => {
    const html = done(null, true);
    expect(button(html, "reg-try-again")).toBeDefined();
    expect(marked(html)).toEqual([]);
  });
});
