import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissPhraseBackupRow, notePhraseBackedUp, notePhraseNotBackedUp, phraseNotBackedUp, resetPhraseBackupCache } from "./phraseBackup";
import { forgetWalletLocalState } from "./walletLocalState";

const A = "a1".repeat(32);
const B = "b2".repeat(32);

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    clear: () => data.clear(),
  };
}

describe("a wallet's phrase not yet backed up", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    resetPhraseBackupCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetPhraseBackupCache();
  });

  it("is kept per wallet across a restart of the app, and goes only when backed up", () => {
    notePhraseNotBackedUp(A);
    notePhraseNotBackedUp(B);
    resetPhraseBackupCache();
    expect(phraseNotBackedUp(A)).toBe(true);
    expect(phraseNotBackedUp(B)).toBe(true);
    notePhraseBackedUp(A);
    resetPhraseBackupCache();
    expect(phraseNotBackedUp(A)).toBe(false);
    expect(phraseNotBackedUp(B)).toBe(true);
  });

  it("a dismissed Home row keeps the wallet not backed up (Security's entry), across a restart", () => {
    notePhraseNotBackedUp(A);
    dismissPhraseBackupRow(A);
    resetPhraseBackupCache();
    expect(phraseNotBackedUp(A)).toBe(true);
    expect(JSON.parse(localStorage.getItem("dashwallet.phrase-backup-row-dismissed")!)).toEqual([A]);
    notePhraseBackedUp(A);
    expect(localStorage.length).toBe(0);
  });

  it("goes with the wallet when it is removed", () => {
    notePhraseNotBackedUp(A);
    dismissPhraseBackupRow(A);
    forgetWalletLocalState(A);
    resetPhraseBackupCache();
    expect(phraseNotBackedUp(A)).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it("a store that refuses writes still reminds for this run", () => {
    vi.stubGlobal("localStorage", { ...memoryStorage(), getItem: () => null, setItem: () => { throw new Error("quota"); } });
    resetPhraseBackupCache();
    notePhraseNotBackedUp(A);
    expect(phraseNotBackedUp(A)).toBe(true);
  });

  it("a damaged entry reads as none, never as a crash", () => {
    localStorage.setItem("dashwallet.phrase-not-backed-up", "{not json");
    expect(phraseNotBackedUp(A)).toBe(false);
  });
});
