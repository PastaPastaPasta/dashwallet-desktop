import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearWalletTxNotes, readTxNote, writeTxNote } from "./notes";

describe("transaction notes", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stores and clears a note per wallet and transaction", () => {
    writeTxNote("wallet-a", "tx-1", "  Lunch  ");
    writeTxNote("wallet-b", "tx-1", "Other");
    expect(readTxNote("wallet-a", "tx-1")).toBe("Lunch");
    expect(readTxNote("wallet-b", "tx-1")).toBe("Other");
    writeTxNote("wallet-a", "tx-1", " ");
    expect(readTxNote("wallet-a", "tx-1")).toBe("");
  });

  it("clears every note for a removed wallet without touching other wallets", () => {
    writeTxNote("wallet-a", "tx-1", "Coffee");
    writeTxNote("wallet-a", "tx-2", "Rent");
    writeTxNote("wallet-b", "tx-1", "Keep me");
    clearWalletTxNotes("wallet-a");
    expect(readTxNote("wallet-a", "tx-1")).toBe("");
    expect(readTxNote("wallet-a", "tx-2")).toBe("");
    expect(readTxNote("wallet-b", "tx-1")).toBe("Keep me");
  });
});
