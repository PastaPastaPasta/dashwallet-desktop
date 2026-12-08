// Root-level Auto-Lock and native Lock Wallet controller. Started outside the React tree
// (above the root ErrorBoundary, alongside bridgeEvents) so a render crash in App or Shell never
// disarms the idle deadline or removes the native Lock Wallet menu/shortcut handler.
//
// Also keeps `keys.lockStatus` observed and cached with `gcTime: Infinity` (plus a local shadow)
// so TanStack Query cannot evict it after 5 minutes while the root fallback is mounted, requires a
// confirmed lock after expiry before restoring access, surfaces lock failures in the fallback, and
// preserves any armed deadline across `Reload window` (or locks fail-safe if storage is unavailable).

import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { errorMessage, type Backend } from "../api/backend";
import type { LockStatus } from "../api/generated/types";
import { closeWalletGate, lockGeneration, subscribeWalletGate, walletGateClosed } from "../api/lockGate";
import { keys } from "../api/queries";
import { inTauri } from "../api/tauri";
import { showShellToast } from "../components/toast";
import { t } from "../i18n";
import { ACTIVITY_EVENTS, armedFor, AutoLockTimer, type AutoLockClock } from "../settings/autoLock";
import { SecurityText } from "../settings/security";
import { shortcutFor } from "./shellBridge";
import { ui } from "./ui";

export const AUTO_LOCK_DEADLINE_KEY = "dw-autolock-deadline";

export type DeadlineStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface VaultLockGuard {
  /** Locks the vault if encrypted and unlocked; returns whether the vault is confirmed locked (or no lock was needed). */
  lockNow: (source?: "manual" | "auto") => Promise<boolean>;
  /** Called when the root ErrorBoundary catches a crash: pauses idle extension and locks immediately if the idle deadline has already passed. */
  onRootCrash: () => void;
  /** Called before Try again (`"retry"`) or Reload window (`"reload"`): requires a confirmed lock if expired (or when reload cannot persist an armed deadline), returning `false` if locking failed so recovery does not proceed. */
  beforeRecover: (mode?: "retry" | "reload") => Promise<boolean>;
  /** Called once the root fallback resets back to App. */
  onRecover: () => void;
  /** Subscribes to `lockError` updates so the root fallback can surface lock failures without `ToastHost`. */
  subscribe: (listener: () => void) => () => void;
  /** Latest lock failure message while recovering/crashed, or `null`. */
  readonly lockError: string | null;
  /** Whether the auto-lock timer is currently armed. */
  readonly armed: boolean;
  /** Current armed idle deadline in epoch ms, or `null` when disarmed. */
  readonly deadline: number | null;
  /** Tears down observers, subscriptions, listeners and timers. */
  dispose: () => void;
}

export const VaultLockContext = createContext<VaultLockGuard | null>(null);
export const useVaultLockGuard = () => useContext(VaultLockContext);

export interface VaultLockGuardOptions {
  clock?: AutoLockClock;
  /** Event target for activity & browser shortcut listeners (defaults to `window` when present; `null` disables DOM listeners). */
  target?: EventTarget | null;
  /** Whether to bind the browser `Ctrl/Cmd+L` shortcut (defaults to `!inTauri()`). */
  bindBrowserShortcut?: boolean;
  /** Storage for preserving an armed deadline across `Reload window` (defaults to `sessionStorage`; `null` simulates unavailable storage). */
  storage?: DeadlineStorage | null;
}

function defaultStorage(): DeadlineStorage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function takeSavedDeadline(storage: DeadlineStorage | null): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(AUTO_LOCK_DEADLINE_KEY);
    if (raw === null) return null;
    storage.removeItem(AUTO_LOCK_DEADLINE_KEY);
    const parsed = JSON.parse(raw) as { deadlineAt?: unknown };
    return typeof parsed?.deadlineAt === "number" && Number.isFinite(parsed.deadlineAt) ? parsed.deadlineAt : null;
  } catch {
    return null;
  }
}

function persistDeadline(storage: DeadlineStorage | null, deadlineAt: number): boolean {
  if (!storage) return false;
  try {
    storage.setItem(AUTO_LOCK_DEADLINE_KEY, JSON.stringify({ deadlineAt }));
    return true;
  } catch {
    return false;
  }
}

/** Starts Auto-Lock and native Lock Wallet handling outside the replaceable React view tree. */
export function startVaultLockGuard(
  backend: Pick<Backend, "lock" | "onShellEvent" | "shellSync">,
  client: QueryClient,
  options: VaultLockGuardOptions = {},
): VaultLockGuard {
  const timer = new AutoLockTimer(options.clock);
  const target = options.target === undefined ? (typeof window !== "undefined" ? window : null) : options.target;
  const bindBrowserShortcut = options.bindBrowserShortcut ?? !inTauri();
  const storage = options.storage === undefined ? defaultStorage() : options.storage;

  // Keep `keys.lockStatus` alive indefinitely even when App/Shell unmount on a root crash so
  // TanStack Query's 5-minute default `gcTime` cannot evict it and disarm longer Auto-Lock timers.
  client.setQueryDefaults(keys.lockStatus, { gcTime: Infinity });
  const lockObserver = new QueryObserver<LockStatus>(client, {
    queryKey: keys.lockStatus,
    enabled: false,
    gcTime: Infinity,
  });
  let knownStatus: LockStatus | undefined = client.getQueryData<LockStatus>(keys.lockStatus);

  let armedSecs: number | null = null;
  let crashed = false;
  let lockExpired = false;
  let lockError: string | null = null;
  let disposed = false;
  let pendingLock: Promise<boolean> | null = null;
  let pendingSavedDeadline: number | null = takeSavedDeadline(storage);

  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const setLockError = (next: string | null) => {
    if (lockError === next) return;
    lockError = next;
    notify();
  };

  const currentStatus = (): LockStatus | undefined => {
    const cached = client.getQueryData<LockStatus>(keys.lockStatus);
    if (cached !== undefined) knownStatus = cached;
    return cached ?? knownStatus;
  };

  const canLock = (): boolean => {
    const status = currentStatus();
    return status?.encrypted === true && !walletGateClosed();
  };

  const canAutoLock = (): boolean => {
    const status = currentStatus();
    return armedFor(status?.state, status?.encrypted) && !walletGateClosed();
  };

  const syncAutoLock = () => {
    if (disposed) return;
    const status = currentStatus();
    if (!canAutoLock()) {
      lockExpired = false;
      // Clear a persisted reload deadline only once a status is known and the vault does not hold keys.
      if (status !== undefined) pendingSavedDeadline = null;
    }
    const nextSecs = canAutoLock() ? ui.get().prefs.autoLockSecs : null;
    if (nextSecs === null && status !== undefined) pendingSavedDeadline = null;
    if (nextSecs === armedSecs) return;
    armedSecs = nextSecs;
    if (nextSecs === null) {
      timer.disarm();
    } else {
      const cap = pendingSavedDeadline ?? undefined;
      pendingSavedDeadline = null;
      timer.arm(
        nextSecs,
        () => {
          armedSecs = null;
          lockExpired = true;
          void lockNow("auto");
        },
        cap,
      );
    }
  };

  const lockNow = (source: "manual" | "auto" = "manual"): Promise<boolean> => {
    if (disposed) return Promise.resolve(true);
    if (source === "manual" && !canLock()) return Promise.resolve(true);
    if (pendingLock !== null) return pendingLock;
    setLockError(null);
    const since = lockGeneration();
    const run = backend
      .lock()
      .then(
        () => {
          lockExpired = false;
          setLockError(null);
          if (knownStatus && knownStatus.state !== "locked") {
            knownStatus = { ...knownStatus, state: "locked" };
          }
          closeWalletGate(client, since);
          if (source === "auto") showShellToast(SecurityText.lockedAutomatically);
          if (crashed) {
            void backend.shellSync({ discreet: ui.get().discreet, canLock: false, secretShown: false }).catch(() => undefined);
          }
          return true;
        },
        (e) => {
          const msg = t("app.lockFailed", { error: errorMessage(e) });
          setLockError(msg);
          showShellToast(msg);
          return false;
        },
      )
      .finally(() => {
        if (pendingLock === run) pendingLock = null;
        // If auto-lock failed after expiry, do not re-arm a fresh countdown on top of an already-expired deadline.
        if (!lockExpired) syncAutoLock();
      });
    pendingLock = run;
    return run;
  };

  const onActivity = () => {
    if (disposed || !timer.armed) return;
    if (timer.expireIfDue()) return;
    // While the root fallback is shown, moving the pointer or clicking Copy details must not
    // extend the idle deadline recorded before the crash.
    if (!crashed) timer.activity();
  };

  const onKey = (e: Event) => {
    if (disposed) return;
    const ke = e as KeyboardEvent;
    const command = shortcutFor(ke);
    if (command?.kind !== "lock") return;
    ke.preventDefault();
    if (!ui.get().switching) void lockNow("manual");
  };

  const unsubObserver = lockObserver.subscribe(() => syncAutoLock());
  const unsubCache = client.getQueryCache().subscribe((e) => {
    if (e.query.queryKey[0] === keys.lockStatus[0]) {
      const cached = client.getQueryData<LockStatus>(keys.lockStatus);
      if (cached !== undefined) knownStatus = cached;
      syncAutoLock();
    }
  });
  const unsubUi = ui.subscribe(syncAutoLock);
  const unsubGate = subscribeWalletGate(syncAutoLock);

  const unlistenShell = backend.onShellEvent((event) => {
    if (disposed) return;
    if (event.kind === "command" && event.command.kind === "lock" && !ui.get().switching) {
      void lockNow("manual");
    }
  });

  if (target) {
    for (const ev of ACTIVITY_EVENTS) target.addEventListener(ev, onActivity, { capture: true, passive: true });
    if (bindBrowserShortcut) target.addEventListener("keydown", onKey);
  }

  syncAutoLock();

  return {
    lockNow,
    onRootCrash: () => {
      crashed = true;
      timer.expireIfDue();
    },
    beforeRecover: async (mode: "retry" | "reload" = "retry"): Promise<boolean> => {
      timer.expireIfDue();
      if (pendingLock !== null) {
        const ok = await pendingLock;
        if (!ok) return false;
      }
      if (lockExpired && canLock()) {
        const ok = await lockNow("auto");
        if (!ok) return false;
      }
      if (mode === "reload") {
        const deadline = timer.deadline;
        if (deadline !== null) {
          // Preserve the remaining idle deadline across the reload; if storage is unavailable,
          // lock fail-safe before reloading so reloading can never reset an armed deadline.
          if (!persistDeadline(storage, deadline)) {
            const ok = await lockNow("auto");
            if (!ok) return false;
          }
        }
      }
      return true;
    },
    onRecover: () => {
      crashed = false;
      setLockError(null);
      syncAutoLock();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get lockError() {
      return lockError;
    },
    get armed() {
      return timer.armed;
    },
    get deadline() {
      return timer.deadline;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      timer.disarm();
      armedSecs = null;
      lockExpired = false;
      pendingSavedDeadline = null;
      listeners.clear();
      unsubObserver();
      unsubCache();
      unsubUi();
      unsubGate();
      void unlistenShell.then((f) => f(), () => undefined);
      if (target) {
        for (const ev of ACTIVITY_EVENTS) target.removeEventListener(ev, onActivity, { capture: true });
        if (bindBrowserShortcut) target.removeEventListener("keydown", onKey);
      }
    },
  };
}
