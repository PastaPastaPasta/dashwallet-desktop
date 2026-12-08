// Root-level Auto-Lock and native Lock Wallet guard: stays alive above the root ErrorBoundary so
// a root render crash cannot disarm the idle timer, extend an elapsed deadline or drop the native
// Lock Wallet command handler.

import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShellEvent } from "../api/generated/commands";
import type { LockOutcome, LockStatus } from "../api/generated/types";
import { resetWalletGate, walletGateClosed } from "../api/lockGate";
import { keys } from "../api/queries";
import type { AutoLockClock } from "../settings/autoLock";
import { DEFAULT_PREFS, ui } from "./ui";
import { startVaultLockGuard } from "./vaultLockGuard";

const initialUi = ui.get();

function fakeClock() {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(next, { at: now + ms, fn });
      return next++;
    },
    clearTimeout: (id: unknown) => {
      timers.delete(id as number);
    },
    /** Advances virtual clock and fires due timers in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    /** Jumps clock forward without firing timers (simulates OS sleep or throttled timer callback). */
    jumpWithoutFiring(ms: number) {
      now += ms;
    },
  } satisfies AutoLockClock & { advance(ms: number): void; jumpWithoutFiring(ms: number): void };
}

function fakeTarget() {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  return {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      const cb = typeof fn === "function" ? fn : (e: Event) => fn.handleEvent(e);
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(cb);
    },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
      if (typeof fn === "function") listeners.get(type)?.delete(fn);
    },
    dispatchEvent(e: Event) {
      for (const cb of listeners.get(e.type) ?? []) cb(e);
      return true;
    },
    emit(type: string, extra: Record<string, unknown> = {}) {
      const ev = { type, preventDefault: vi.fn(), ...extra } as unknown as Event;
      this.dispatchEvent(ev);
      return ev;
    },
  };
}

function unlockedStatus(): LockStatus {
  return { state: "unlocked", encrypted: true, quickUnlockEnrolled: false, failedAttempts: 0, retryAfterSecs: null, walletsWithSecrets: [] };
}

function lockOutcome(): LockOutcome {
  return {
    status: { ...unlockedStatus(), state: "locked" },
    flows: [],
    flowsOmitted: 0,
    walletsWithSecretsOmitted: 0,
  };
}

function setup(options: { autoLockSecs?: number | null; lockDelay?: () => Promise<LockOutcome> } = {}) {
  const client = new QueryClient();
  resetWalletGate(false);
  client.setQueryData(keys.lockStatus, unlockedStatus());
  ui.set({ ...initialUi, prefs: { ...DEFAULT_PREFS, autoLockSecs: options.autoLockSecs ?? 60 } });

  const shellListeners = new Set<(event: ShellEvent) => void>();
  const lock = vi.fn(() => (options.lockDelay ? options.lockDelay() : Promise.resolve(lockOutcome())));
  const shellSync = vi.fn(() => Promise.resolve(null));
  const backend = {
    lock,
    shellSync,
    onShellEvent: vi.fn(async (listener: (event: ShellEvent) => void) => {
      shellListeners.add(listener);
      return () => {
        shellListeners.delete(listener);
      };
    }),
  };
  const clock = fakeClock();
  const target = fakeTarget();
  const guard = startVaultLockGuard(backend, client, { clock, target, bindBrowserShortcut: true });
  return {
    client,
    backend,
    clock,
    target,
    guard,
    emitShell: (event: ShellEvent) => shellListeners.forEach((l) => l(event)),
  };
}

afterEach(() => {
  ui.set(initialUi);
  resetWalletGate(false);
  vi.restoreAllMocks();
});

describe("VaultLockGuard", () => {
  it("keeps Auto-Lock armed across a root crash and locks when idle time expires", async () => {
    const { backend, clock, target, guard, client } = setup({ autoLockSecs: 60 });
    expect(guard.armed).toBe(true);

    // User interacts at 10s; deadline moves to 70s.
    clock.advance(10_000);
    target.emit("pointerdown");

    // Root crash at 20s: timer stays armed and pointer/key activity on the fallback must NOT extend the 70s deadline.
    clock.advance(10_000);
    guard.onRootCrash();
    expect(guard.armed).toBe(true);
    clock.advance(30_000); // t = 50s
    target.emit("pointerdown");
    target.emit("keydown", { key: "Tab" });

    // At 69s still unlocked; at 70s (original deadline) Auto-Lock fires and closes the gate.
    clock.advance(19_000);
    expect(backend.lock).not.toHaveBeenCalled();
    clock.advance(1_000);
    await Promise.resolve();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    expect(client.getQueryData<LockStatus>(keys.lockStatus)?.state).toBe("locked");
    expect(backend.shellSync).toHaveBeenCalledWith({ discreet: false, canLock: false, secretShown: false });
    guard.dispose();
  });

  it("locks immediately on root crash if the idle deadline has already passed", async () => {
    const { backend, clock, guard } = setup({ autoLockSecs: 60 });

    // Clock jumps past 60s without timer callback firing (sleep/throttling), then root crashes.
    clock.jumpWithoutFiring(75_000);
    guard.onRootCrash();
    await Promise.resolve();

    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    guard.dispose();
  });

  it("keeps the native Lock Wallet menu event and Ctrl/Cmd+L shortcut working during a root crash", async () => {
    const { backend, emitShell, guard, client } = setup({ autoLockSecs: null });
    guard.onRootCrash();

    emitShell({ kind: "command", command: { kind: "lock" } });
    await Promise.resolve();

    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    expect(client.getQueryData<LockStatus>(keys.lockStatus)?.state).toBe("locked");
    guard.dispose();
  });

  it("beforeRecover locks past-deadline vaults and awaits an in-flight lock before Try again or Reload window", async () => {
    let resolveLock!: () => void;
    const { backend, clock, guard } = setup({
      autoLockSecs: 60,
      lockDelay: () =>
        new Promise<LockOutcome>((resolve) => {
          resolveLock = () => resolve(lockOutcome());
        }),
    });

    guard.onRootCrash();
    clock.jumpWithoutFiring(65_000);

    let recovered = false;
    const waiting = guard.beforeRecover().then(() => {
      recovered = true;
    });
    await Promise.resolve();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(recovered).toBe(false);

    resolveLock();
    await waiting;
    expect(recovered).toBe(true);
    expect(walletGateClosed()).toBe(true);
    guard.dispose();
  });

  it("does not reset the idle countdown when unrelated UI state changes", async () => {
    const { backend, clock, guard } = setup({ autoLockSecs: 60 });
    clock.advance(40_000);
    ui.set({ route: "activity" });
    clock.advance(20_000);
    await Promise.resolve();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    guard.dispose();
  });
});
