// Module-level App Connect session registry: enforces MAX_BACKGROUND_CONNECTS, preserves live
// ConnectFlow instances and pinned wallets across root retries / wallet switches, and releases
// native inbox slots via `appConnectDismiss` on lock, network switch, and wallet removal.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import { ui } from "../app/ui";
import {
  canHideConnect,
  ensureConnectFlowLoaded,
  finishConnectEntry,
  getBackgroundConnects,
  getOrCreateConnectFlow,
  hideConnectEntry,
  MAX_BACKGROUND_CONNECTS,
  pinnedConnectWallet,
  releaseAllBackgroundConnects,
  releaseConnectEntry,
  resetConnectSession,
  unhideConnectEntry,
} from "./connectSession";

const initialUi = ui.get();

function mockBackend() {
  const sheet = vi.fn(() => new Promise(() => undefined));
  const dismiss = vi.fn(() => Promise.resolve(null));
  const deny = vi.fn(() => Promise.resolve(null));
  const backend = {
    appConnectSheet: sheet,
    appConnectDismiss: dismiss,
    appConnectDeny: deny,
  } as unknown as Backend;
  return { backend, sheet, dismiss, deny };
}

afterEach(() => {
  resetConnectSession();
  ui.set(initialUi);
  vi.restoreAllMocks();
});

describe("connectSession", () => {
  it("preserves a live ConnectFlow and wallet pin across remounts without creating a second flow", () => {
    const { backend, sheet } = mockBackend();
    const close1 = vi.fn();
    const close2 = vi.fn();

    const flow1 = getOrCreateConnectFlow(backend, "wallet-a", "link-1", "yappr.example", close1);
    expect(sheet).not.toHaveBeenCalled();
    ensureConnectFlowLoaded("link-1");
    expect(sheet).toHaveBeenCalledTimes(1);
    expect(pinnedConnectWallet("link-1")).toBe("wallet-a");

    // Simulating Shell unmount + remount (root crash + Try again): reuses exact ConnectFlow and wallet pin without reloading.
    const flow2 = getOrCreateConnectFlow(backend, "wallet-a", "link-1", "yappr.example", close2);
    ensureConnectFlowLoaded("link-1");
    expect(flow2).toBe(flow1);
    expect(sheet).toHaveBeenCalledTimes(1);

    finishConnectEntry("link-1");
    expect(pinnedConnectWallet("link-1")).toBeUndefined();
  });

  it("enforces MAX_BACKGROUND_CONNECTS bound on hidden hung requests", () => {
    for (let i = 0; i < MAX_BACKGROUND_CONNECTS; i += 1) {
      const linkId = `link-${i}`;
      expect(canHideConnect(linkId)).toBe(true);
      expect(hideConnectEntry({ linkId, returnsTo: null }, "wallet-a")).toBe(true);
    }
    expect(getBackgroundConnects()).toHaveLength(MAX_BACKGROUND_CONNECTS);
    expect(canHideConnect("link-overflow")).toBe(false);
    expect(hideConnectEntry({ linkId: "link-overflow", returnsTo: null }, "wallet-a")).toBe(false);
    expect(getBackgroundConnects()).toHaveLength(MAX_BACKGROUND_CONNECTS);

    // Unhiding one frees a slot cleanly.
    unhideConnectEntry("link-0");
    expect(canHideConnect("link-overflow")).toBe(true);
    expect(hideConnectEntry({ linkId: "link-overflow", returnsTo: null }, "wallet-a")).toBe(true);
  });

  it("releases hidden entries via appConnectDismiss (never appConnectDeny) on wallet removal, lock, and reboot", async () => {
    const { backend, dismiss, deny } = mockBackend();
    getOrCreateConnectFlow(backend, "wallet-a", "link-a", null, () => undefined);
    getOrCreateConnectFlow(backend, "wallet-b", "link-b", null, () => undefined);
    expect(hideConnectEntry({ linkId: "link-a", returnsTo: null }, "wallet-a")).toBe(true);
    expect(hideConnectEntry({ linkId: "link-b", returnsTo: null }, "wallet-b")).toBe(true);
    ui.set({ appConnectQueue: [{ linkId: "link-a", returnsTo: null, walletId: "wallet-a" }] });

    // Single-entry release (e.g. wallet removal) drops queue entry, pin and calls appConnectDismiss.
    await releaseConnectEntry(backend, "link-a");
    expect(dismiss).toHaveBeenCalledWith("link-a");
    expect(deny).not.toHaveBeenCalled();
    expect(pinnedConnectWallet("link-a")).toBeUndefined();
    expect(ui.get().appConnectQueue).toEqual([]);
    expect(getBackgroundConnects().map((b) => b.request.linkId)).toEqual(["link-b"]);

    // Bulk release (vault lock / network switch reboot) forgets remaining hidden entries too.
    await releaseAllBackgroundConnects(backend);
    expect(dismiss).toHaveBeenCalledWith("link-b");
    expect(getBackgroundConnects()).toEqual([]);
    expect(pinnedConnectWallet("link-b")).toBeUndefined();
  });
});
