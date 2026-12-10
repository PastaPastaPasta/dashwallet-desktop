import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupReminder, dismissBackupReminder, forgetBackupReminder, noteFunded, snoozeBackupReminder } from "./backupReminder";

let values: Map<string, string>;
beforeEach(() => {
  values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("backup reminder", () => {
  it("waits 24 hours after the first funded read", () => {
    expect(backupReminder("wallet", 100, true)).toBeNull();
    expect(backupReminder("wallet", 100 + 86_399, true)).toBeNull();
    expect(backupReminder("wallet", 100 + 86_400, true)).toMatchObject({ fundedAt: 100 });
  });

  it("persists snooze and dismissal", () => {
    noteFunded("wallet", 100);
    snoozeBackupReminder("wallet", 100 + 86_400);
    expect(backupReminder("wallet", 100 + 86_401, true)).toBeNull();
    dismissBackupReminder("wallet", 100 + 2 * 86_400);
    expect(backupReminder("wallet", 100 + 3 * 86_400, true)).toBeNull();
  });

  it("tolerates corrupt stored values without throwing on forget", () => {
    for (const raw of ["null", "42", '"bad"', "[]", "{bad"]) {
      values.set("dashwallet.backup-reminders", raw);
      expect(() => forgetBackupReminder("wallet")).not.toThrow();
    }
  });
});
