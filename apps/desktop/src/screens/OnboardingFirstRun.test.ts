// #1867: a first run opens no network until Welcome's Mainnet/Testnet choice. Until then no segment
// is pressed and neither way to add a wallet goes on; once a choice is saved, Welcome is as before.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { NetworkChoiceView } from "../api/generated/NetworkChoiceView";
import { BackendContext, keys } from "../api/queries";
import { OnboardingModel } from "../onboarding/onboarding";
import { Welcome } from "./Onboarding";

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const useSyncExternalStore: typeof real.useSyncExternalStore = (subscribe, get, server) => real.useSyncExternalStore(subscribe, get, server ?? get);
  return { ...real, default: { ...real, useSyncExternalStore }, useSyncExternalStore };
});

const choice = (saved: boolean): NetworkChoiceView => ({ chosen: "mainnet", saved, active: { kind: "mainnet", dirName: "mainnet", unitName: "DASH" }, forcedByFlag: false, firstRun: !saved });

function renderWelcome(saved: boolean): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(keys.restored, false);
  client.setQueryData(keys.networkChoice, choice(saved));
  client.setQueryData(keys.wallets, []);
  const backend = { kind: "fixture" } as unknown as Backend;
  const model = new OnboardingModel(backend, "mainnet", { files: { api: backend, network: "mainnet" } });
  const welcome = createElement(Welcome, { model, onCancel: null });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(BackendContext.Provider, { value: backend }, welcome)));
}

const button = (html: string, id: string) => new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`).exec(html)?.[0] ?? "";

describe("Welcome on a first run (#1867)", () => {
  it("presses no network and holds Create and Restore until the choice", () => {
    const html = renderWelcome(false);
    for (const id of ["onboarding-network-mainnet", "onboarding-network-testnet"]) {
      expect(button(html, id), id).toContain('aria-pressed="false"');
      expect(button(html, id), id).not.toContain("disabled");
    }
    for (const id of ["onboarding-create", "onboarding-restore"]) expect(button(html, id), id).toContain("disabled");
  });

  it("is as before once a choice is saved: its network pressed, Create and Restore go on", () => {
    const html = renderWelcome(true);
    expect(button(html, "onboarding-network-mainnet")).toContain('aria-pressed="true"');
    for (const id of ["onboarding-create", "onboarding-restore"]) expect(button(html, id), id).not.toContain("disabled");
  });
});
