import { beforeEach, describe, expect, it, vi } from "vitest";
import { readTxNote, writeTxNote } from "./notes";

describe("transaction notes", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });

  it("stores and clears a note per wallet and transaction", () => {
    writeTxNote("wallet-a", "tx-1", "  Lunch  ");
    writeTxNote("wallet-b", "tx-1", "Other");
    expect(readTxNote("wallet-a", "tx-1")).toBe("Lunch");
    expect(readTxNote("wallet-b", "tx-1")).toBe("Other");
    writeTxNote("wallet-a", "tx-1", " ");
    expect(readTxNote("wallet-a", "tx-1")).toBe("");
  });
});
