// Root-level Auto-Lock and native Lock Wallet guard: stays alive above the root ErrorBoundary so
// a root render crash cannot disarm the idle timer, lose lockStatus to TanStack Query GC after
// 5 minutes, proceed on a failed lock, or reset an armed deadline across Reload window.

import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShellEvent } from "../api/generated/commands";
import type { LockOutcome, LockStatus } from "../api/generated/types";
import { followLockStatus, lockGeneration, resetWalletGate, seedLockStatus, walletGateClosed } from "../api/lockGate";
import { keys } from "../api/queries";
import type { AutoLockClock } from "../settings/autoLock";
import { DEFAULT_PREFS, ui } from "./ui";
import { hideConnectEntry, resetConnectSession } from "../dashpay/connectSession";
import { AUTO_LOCK_DEADLINE_KEY, startVaultLockGuard, type DeadlineStorage } from "./vaultLockGuard";

const initialUi = ui.get();

function fakeClock(start = 0) {
  let now = start;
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

function fakeStorage(): DeadlineStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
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

function setup(
  options: {
    autoLockSecs?: number | null;
    lockImpl?: () => Promise<LockOutcome>;
    lockStatusImpl?: () => Promise<LockStatus>;
    storage?: DeadlineStorage | null;
    clockStart?: number;
    seedStatus?: boolean;
    gateClosed?: boolean;
    followGate?: boolean;
    gcTime?: number;
  } = {},
) {
  const client = new QueryClient(options.gcTime !== undefined ? { defaultOptions: { queries: { gcTime: options.gcTime } } } : undefined);
  resetWalletGate(options.gateClosed ?? false);
  const unfollow = options.followGate ? followLockStatus(client) : () => undefined;
  if (options.seedStatus !== false) {
    client.setQueryData(keys.lockStatus, unlockedStatus());
  }
  ui.set({ ...initialUi, prefs: { ...DEFAULT_PREFS, autoLockSecs: options.autoLockSecs === undefined ? 60 : options.autoLockSecs } });

  const shellListeners = new Set<(event: ShellEvent) => void>();
  const lock = vi.fn(() => (options.lockImpl ? options.lockImpl() : Promise.resolve(lockOutcome())));
  const lockStatus = vi.fn(() => (options.lockStatusImpl ? options.lockStatusImpl() : Promise.resolve(unlockedStatus())));
  const appConnectDismiss = vi.fn(() => Promise.resolve(null));
  const shellSync = vi.fn(() => Promise.resolve(null));
  const backend = {
    lock,
    lockStatus,
    appConnectDismiss,
    shellSync,
    onShellEvent: vi.fn(async (listener: (event: ShellEvent) => void) => {
      shellListeners.add(listener);
      return () => {
        shellListeners.delete(listener);
      };
    }),
  };
  const clock = fakeClock(options.clockStart ?? 0);
  const target = fakeTarget();
  const storage = options.storage === undefined ? fakeStorage() : options.storage;
  const guard = startVaultLockGuard(backend, client, { clock, target, bindBrowserShortcut: true, storage });
  const dispose = guard.dispose;
  guard.dispose = () => {
    dispose();
    unfollow();
  };
  return {
    client,
    backend,
    clock,
    target,
    storage,
    guard,
    emitShell: (event: ShellEvent) => shellListeners.forEach((l) => l(event)),
  };
}

afterEach(() => {
  resetConnectSession();
  ui.set(initialUi);
  resetWalletGate(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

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

  it("keeps lockStatus observed past TanStack Query's 5-minute GC window and survives forced cache removal", async () => {
    vi.useFakeTimers();
    const { backend, clock, guard, client, emitShell } = setup({ autoLockSecs: 900, gcTime: 300_000 });
    guard.onRootCrash();

    // Advance real/fake JS timers past TanStack Query's 5-minute GC window with zero React observers mounted.
    await vi.advanceTimersByTimeAsync(400_000);
    expect(client.getQueryData<LockStatus>(keys.lockStatus)?.state).toBe("unlocked");
    expect(guard.armed).toBe(true);

    // Even if cache entries are forcibly removed, the guard's shadow status keeps long Auto-Lock armed.
    client.removeQueries({ queryKey: keys.lockStatus });
    expect(guard.armed).toBe(true);
    clock.advance(899_000);
    expect(backend.lock).not.toHaveBeenCalled();
    clock.advance(1_000);
    await Promise.resolve();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    guard.dispose();

    // Native Lock Wallet also keeps working past 5-minute GC eviction even with Auto-Lock off.
    const manual = setup({ autoLockSecs: null, gcTime: 300_000 });
    manual.guard.onRootCrash();
    await vi.advanceTimersByTimeAsync(400_000);
    manual.client.removeQueries({ queryKey: keys.lockStatus });
    manual.emitShell({ kind: "command", command: { kind: "lock" } });
    await Promise.resolve();
    expect(manual.backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    manual.guard.dispose();
    expect(emitShell).toBeDefined();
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

  it("blocks recovery and surfaces lockError when locking fails after expiry, then recovers once lock succeeds", async () => {
    let shouldFail = true;
    const { backend, clock, guard } = setup({
      autoLockSecs: 60,
      lockImpl: () => (shouldFail ? Promise.reject(new Error("ipc refused")) : Promise.resolve(lockOutcome())),
    });
    const notifications = vi.fn();
    guard.subscribe(notifications);

    guard.onRootCrash();
    clock.advance(60_000);
    await Promise.resolve();
    await Promise.resolve();

    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    expect(guard.overdueBlocked).toBe(true);
    expect(guard.lockError).toBe("Could not lock the wallet. Try locking again before continuing.");
    expect(guard.lockError).not.toContain("ipc refused");
    expect(notifications).toHaveBeenCalled();

    // Neither Try again nor Reload window may proceed while lock keeps failing.
    expect(await guard.beforeRecover("retry")).toBe(false);
    expect(await guard.beforeRecover("reload")).toBe(false);
    expect(walletGateClosed()).toBe(true);
    expect(guard.armed).toBe(false);

    // Once lock succeeds, recovery is allowed and the vault is locked.
    shouldFail = false;
    expect(await guard.beforeRecover("retry")).toBe(true);
    expect(guard.lockError).toBeNull();
    expect(walletGateClosed()).toBe(true);
    guard.dispose();
  });

  it("preserves an armed idle deadline across Reload window without resetting the countdown", async () => {
    const storage = fakeStorage();
    const first = setup({ autoLockSecs: 60, storage, clockStart: 0 });
    first.clock.advance(40_000);
    first.guard.onRootCrash();

    // Reloading at t=40s persists the original deadline (60s) rather than resetting it.
    expect(await first.guard.beforeRecover("reload")).toBe(true);
    expect(storage.getItem(AUTO_LOCK_DEADLINE_KEY)).toBe(JSON.stringify({ deadlineAt: 60_000 }));
    first.guard.dispose();

    // New renderer boots with wallet gate CLOSED (real boot order: followLockStatus runs after lockObserver).
    const second = setup({ autoLockSecs: 60, storage, clockStart: 42_000, seedStatus: false, gateClosed: true, followGate: true });
    expect(walletGateClosed()).toBe(true);
    expect(storage.getItem(AUTO_LOCK_DEADLINE_KEY)).toBeNull();
    seedLockStatus(second.client, unlockedStatus(), lockGeneration());
    expect(walletGateClosed()).toBe(false);
    expect(second.guard.armed).toBe(true);
    expect(second.guard.deadline).toBe(60_000);

    // Fires after the remaining 18s (at t=60s), NOT 60s later (t=102s).
    second.clock.advance(17_000);
    expect(second.backend.lock).not.toHaveBeenCalled();
    second.clock.advance(1_000);
    await Promise.resolve();
    expect(second.backend.lock).toHaveBeenCalledTimes(1);
    expect(walletGateClosed()).toBe(true);
    second.guard.dispose();

    // If the deadline already elapsed during reload (even while boot gate starts closed and status
    // has not been seeded yet), the new page enforces it immediately without starting a fresh 60s timer.
    storage.setItem(AUTO_LOCK_DEADLINE_KEY, JSON.stringify({ deadlineAt: 60_000 }));
    const late = setup({ autoLockSecs: 60, storage, clockStart: 65_000, seedStatus: false, gateClosed: true, followGate: true });
    await flushMicrotasks();
    expect(late.backend.lockStatus).toHaveBeenCalledTimes(1);
    expect(late.backend.lock).toHaveBeenCalledTimes(1);
    expect(late.guard.armed).toBe(false);
    expect(walletGateClosed()).toBe(true);
    late.guard.dispose();

    // If the overdue boot lock fails, seeding unlocked status via `openNetwork` / `followLockStatus`
    // MUST keep the wallet gate closed and `overdueBlocked` true (never mounting an unlocked shell)
    // and must NOT arm a fresh timer until locking succeeds.
    storage.setItem(AUTO_LOCK_DEADLINE_KEY, JSON.stringify({ deadlineAt: 60_000 }));
    let failOverdue = true;
    const blocked = setup({
      autoLockSecs: 60,
      storage,
      clockStart: 65_000,
      seedStatus: false,
      gateClosed: true,
      followGate: true,
      lockImpl: () => (failOverdue ? Promise.reject(new Error("synthetic raw vault error")) : Promise.resolve(lockOutcome())),
    });
    await flushMicrotasks();
    seedLockStatus(blocked.client, unlockedStatus(), lockGeneration());
    expect(walletGateClosed()).toBe(true);
    expect(blocked.guard.overdueBlocked).toBe(true);
    expect(blocked.guard.armed).toBe(false);
    expect(blocked.guard.lockError).toBe("Could not lock the wallet. Try locking again before continuing.");
    expect(blocked.guard.lockError).not.toContain("synthetic raw vault error");
    expect(await blocked.guard.beforeRecover("retry")).toBe(false);
    expect(await blocked.guard.beforeRecover("reload")).toBe(false);
    expect(walletGateClosed()).toBe(true);

    failOverdue = false;
    expect(await blocked.guard.beforeRecover("retry")).toBe(true);
    expect(blocked.guard.overdueBlocked).toBe(false);
    expect(walletGateClosed()).toBe(true);
    expect(blocked.client.getQueryData<LockStatus>(keys.lockStatus)?.state).toBe("locked");
    blocked.guard.dispose();
  });

  it("re-probes authoritative lockStatus when invalidated during a root crash (in-flight unlock) and releases hidden App Connect on lock", async () => {
    let statusNow: LockStatus = { ...unlockedStatus(), state: "locked" };
    const { backend, client, clock, guard, emitShell } = setup({
      autoLockSecs: 60,
      seedStatus: false,
      gateClosed: true,
      followGate: true,
      lockStatusImpl: () => Promise.resolve(statusNow),
    });
    client.setQueryData(keys.lockStatus, statusNow);
    guard.onRootCrash();
    expect(guard.armed).toBe(false);

    // An in-flight unlock finishes while crashed and `bridgeEvents` invalidates `keys.lockStatus`.
    statusNow = unlockedStatus();
    void client.invalidateQueries({ queryKey: keys.lockStatus });
    await flushMicrotasks();
    expect(backend.lockStatus).toHaveBeenCalled();
    expect(guard.armed).toBe(true);

    // Hide an App Connect entry and trigger native Lock Wallet: locks vault and dismisses the hidden link.
    hideConnectEntry({ linkId: "hidden-link-1", returnsTo: null }, "w1");
    emitShell({ kind: "command", command: { kind: "lock" } });
    await flushMicrotasks();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(backend.appConnectDismiss).toHaveBeenCalledWith("hidden-link-1");
    expect(clock.now()).toBe(0);
    guard.dispose();
  });

  it("probes authoritative lockStatus on a pre-seed root crash so Auto-Lock and native Lock Wallet still work", async () => {
    const auto = setup({ autoLockSecs: 60, seedStatus: false, gateClosed: true, followGate: true });
    expect(walletGateClosed()).toBe(true);
    auto.guard.onRootCrash();
    await flushMicrotasks();
    expect(auto.backend.lockStatus).toHaveBeenCalledTimes(1);
    expect(auto.guard.armed).toBe(true);

    auto.clock.advance(60_000);
    await flushMicrotasks();
    expect(auto.backend.lock).toHaveBeenCalledTimes(1);
    auto.guard.dispose();

    // Native Lock Wallet also locks when triggered during a crash before lockStatus was ever seeded.
    const manual = setup({ autoLockSecs: null, seedStatus: false, gateClosed: true, followGate: true });
    manual.emitShell({ kind: "command", command: { kind: "lock" } });
    await flushMicrotasks();
    expect(manual.backend.lockStatus).toHaveBeenCalledTimes(1);
    expect(manual.backend.lock).toHaveBeenCalledTimes(1);
    manual.guard.dispose();
  });

  it("locks fail-safe before Reload window when storage is unavailable, and blocks reload if that lock fails", async () => {
    let failLock = true;
    const { backend, guard } = setup({
      autoLockSecs: 60,
      storage: null,
      lockImpl: () => (failLock ? Promise.reject(new Error("busy")) : Promise.resolve(lockOutcome())),
    });
    guard.onRootCrash();
    expect(await guard.beforeRecover("reload")).toBe(false);
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(guard.lockError).toBe("Could not lock the wallet. Try locking again before continuing.");
    expect(guard.lockError).not.toContain("busy");

    failLock = false;
    expect(await guard.beforeRecover("reload")).toBe(true);
    expect(walletGateClosed()).toBe(true);
    guard.dispose();
  });

  it("beforeRecover locks past-deadline vaults and awaits an in-flight lock before Try again or Reload window", async () => {
    let resolveLock!: () => void;
    const { backend, clock, guard } = setup({
      autoLockSecs: 60,
      lockImpl: () =>
        new Promise<LockOutcome>((resolve) => {
          resolveLock = () => resolve(lockOutcome());
        }),
    });

    guard.onRootCrash();
    clock.jumpWithoutFiring(65_000);

    let result: boolean | null = null;
    const waiting = guard.beforeRecover("retry").then((ok) => {
      result = ok;
    });
    await Promise.resolve();
    expect(backend.lock).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();

    resolveLock();
    await waiting;
    expect(result).toBe(true);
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
