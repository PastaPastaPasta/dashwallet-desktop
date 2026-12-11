import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyNote } from "../history/notes";
import { noteFunded } from "./backupReminder";
import { noteBip39Restore, restoredWithBip39 } from "./bip39Restore";
import { forgetWalletLocalState } from "./walletLocalState";

describe("forgetWalletLocalState", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("purges every per-wallet localStorage key while preserving other wallets and UI prefs", () => {
    localStorage.setItem(`dashpay.tx-note.w-1.tx-a`, "Private memo");
    localStorage.setItem(`dashpay.tx-note.w-1.tx-b`, "Another memo");
    localStorage.setItem(`dashpay.tx-note.w-2.tx-a`, "Second wallet memo");
    noteFunded("w-1", 1000);
    noteFunded("w-2", 2000);
    noteBip39Restore("w-1");
    noteBip39Restore("w-2");
    localStorage.setItem("dashpay.coinjoin.explainer.seen:w-1", "1");
    localStorage.setItem("dashpay.coinjoin.explainer.seen:w-2", "1");
    localStorage.setItem("dashpay.home.joinRow.dismissed:w-1", "1");
    localStorage.setItem("dashpay.home.joinRow.dismissed:w-2", "1");
    localStorage.setItem("dashpay.last-wallet:mainnet", "w-1");
    localStorage.setItem("dashpay.last-wallet:testnet", "w-2");
    localStorage.setItem("dashpay.sidebar.collapsed", "1");

    forgetWalletLocalState("w-1");

    expect(legacyNote("w-1", "tx-a")).toBeNull();
    expect(legacyNote("w-1", "tx-b")).toBeNull();
    expect(legacyNote("w-2", "tx-a")).toBe("Second wallet memo");
    expect(JSON.parse(store.get("dashwallet.backup-reminders") ?? "{}")).toEqual({ "w-2": { fundedAt: 2000 } });
    expect(restoredWithBip39("w-1")).toBe(false);
    expect(restoredWithBip39("w-2")).toBe(true);
    expect(store.get("dashpay.coinjoin.explainer.seen:w-1")).toBeUndefined();
    expect(store.get("dashpay.coinjoin.explainer.seen:w-2")).toBe("1");
    expect(store.get("dashpay.home.joinRow.dismissed:w-1")).toBeUndefined();
    expect(store.get("dashpay.home.joinRow.dismissed:w-2")).toBe("1");
    expect(store.get("dashpay.last-wallet:mainnet")).toBeUndefined();
    expect(store.get("dashpay.last-wallet:testnet")).toBe("w-2");
    expect(store.get("dashpay.sidebar.collapsed")).toBe("1");

    forgetWalletLocalState("w-2");
    expect(store.has("dashwallet.backup-reminders")).toBe(false);
    expect(store.has("dashwallet.bip39-restores")).toBe(false);
    expect(store.get("dashpay.sidebar.collapsed")).toBe("1");
  });
});
