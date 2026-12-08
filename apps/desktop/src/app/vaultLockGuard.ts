// Root-level Auto-Lock and native Lock Wallet controller. Started outside the React tree
// (above the root ErrorBoundary, alongside bridgeEvents) so a render crash in App or Shell never
// disarms the idle deadline or removes the native Lock Wallet menu/shortcut handler.
//
// Also keeps `keys.lockStatus` observed and cached with `gcTime: Infinity` (plus a local shadow)
// so TanStack Query cannot evict it after 5 minutes while the root fallback is mounted, enforces
// persisted reload deadlines even before the wallet gate opens or status is seeded, requires a
// confirmed lock after expiry before restoring access, surfaces localized lock failures in the
// fallback without raw backend payloads, and preserves any armed deadline across `Reload window`
// (or locks fail-safe if storage is unavailable).

import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import type { Backend } from "../api/backend";
import type { LockStatus } from "../api/generated/types";
import { closeWalletGate, lockGeneration, setOverdueLockBlocked, subscribeWalletGate, walletGateClosed } from "../api/lockGate";
import { keys } from "../api/queries";
import { inTauri } from "../api/tauri";
import { showShellToast } from "../components/toast";
import { releaseAllBackgroundConnects } from "../dashpay/connectSession";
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
  /** Called when the root ErrorBoundary catches a crash: pauses idle extension, probes authoritative status if unseeded, and locks immediately if the idle deadline has already passed. */
  onRootCrash: () => void;
  /** Called before Try again (`"retry"`) or Reload window (`"reload"`): requires a confirmed lock if expired (or when reload cannot persist an armed deadline), returning `false` if locking failed so recovery does not proceed. */
  beforeRecover: (mode?: "retry" | "reload") => Promise<boolean>;
  /** Called once the root fallback resets back to App. */
  onRecover: () => void;
  /** Subscribes to `lockError` updates so the root fallback can surface lock failures without `ToastHost`. */
  subscribe: (listener: () => void) => () => void;
  /** Latest localized lock failure message while recovering/crashed, or `null`. */
  readonly lockError: string | null;
  /** Whether an overdue Auto-Lock is pending or failed and must keep the wallet shell closed. */
  readonly overdueBlocked: boolean;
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

const DEFAULT_CLOCK: AutoLockClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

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
  backend: Pick<Backend, "lock" | "onShellEvent" | "shellSync"> & Partial<Pick<Backend, "lockStatus" | "appConnectDismiss">>,
  client: QueryClient,
  options: VaultLockGuardOptions = {},
): VaultLockGuard {
  const clock = options.clock ?? DEFAULT_CLOCK;
  const timer = new AutoLockTimer(clock);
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
  /** Authoritative unlocked status obtained directly via `backend.lockStatus()` while the wallet
   * gate was still closed (e.g. root crash before `openNetwork` seeded `keys.lockStatus`). */
  let probedWhileClosed = false;
  let prevGateClosed = walletGateClosed();

  let armedSecs: number | null = null;
  let crashed = false;
  let lockExpired = false;
  let lockError: string | null = null;
  let disposed = false;
  let pendingLock: Promise<boolean> | null = null;
  let pendingProbe: Promise<LockStatus | null> | null = null;
  let pendingSavedDeadline: number | null = takeSavedDeadline(storage);
  let preDeadlineHandle: unknown = null;

  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const setLockError = (next: string | null) => {
    if (lockError === next) return;
    lockError = next;
    notify();
  };
  const setLockExpired = (next: boolean) => {
    if (lockExpired === next) return;
    lockExpired = next;
    setOverdueLockBlocked(next, client);
    notify();
  };
  const reportLockFailure = () => {
    const msg = t("app.errorBoundary.lockFailed");
    setLockError(msg);
    showShellToast(msg);
  };

  const clearPreDeadlineTimer = () => {
    if (preDeadlineHandle !== null) {
      clock.clearTimeout(preDeadlineHandle);
      preDeadlineHandle = null;
    }
  };

  const currentStatus = (): LockStatus | undefined => {
    const cached = client.getQueryData<LockStatus>(keys.lockStatus);
    if (cached !== undefined) knownStatus = cached;
    return cached ?? knownStatus;
  };

  const gateOpenOrAuthoritative = (): boolean => !walletGateClosed() || (crashed && probedWhileClosed);

  const canLock = (): boolean => {
    const status = currentStatus();
    return status?.encrypted === true && status.state !== "locked" && gateOpenOrAuthoritative();
  };

  const canAutoLock = (): boolean => {
    const status = currentStatus();
    return armedFor(status?.state, status?.encrypted) && gateOpenOrAuthoritative();
  };

  const probeLockStatus = (): Promise<LockStatus | null> => {
    if (disposed || typeof backend.lockStatus !== "function") return Promise.resolve(null);
    if (pendingProbe !== null) return pendingProbe;
    const since = lockGeneration();
    const run = backend.lockStatus().then(
      (status) => {
        if (pendingProbe === run) pendingProbe = null;
        if (disposed) return null;
        if (since === lockGeneration()) {
          knownStatus = status;
          probedWhileClosed = walletGateClosed() && armedFor(status.state, status.encrypted);
          client.setQueryData(keys.lockStatus, status);
          syncAutoLock();
          return status;
        }
        syncAutoLock();
        return currentStatus() ?? null;
      },
      () => {
        if (pendingProbe === run) pendingProbe = null;
        return null;
      },
    );
    pendingProbe = run;
    return run;
  };

  const executeLock = (source: "manual" | "auto"): Promise<boolean> => {
    if (disposed) return Promise.resolve(true);
    if (pendingLock !== null) return pendingLock;
    setLockError(null);
    const since = lockGeneration();
    const run = backend
      .lock()
      .then(
        () => {
          pendingSavedDeadline = null;
          clearPreDeadlineTimer();
          probedWhileClosed = false;
          setLockError(null);
          if (knownStatus && knownStatus.state !== "locked") {
            knownStatus = { ...knownStatus, state: "locked" };
          }
          closeWalletGate(client, since);
          setLockExpired(false);
          if (typeof backend.appConnectDismiss === "function") {
            void releaseAllBackgroundConnects(backend as Pick<Backend, "appConnectDismiss">);
          }
          if (source === "auto") showShellToast(SecurityText.lockedAutomatically);
          if (crashed) {
            void backend.shellSync({ discreet: ui.get().discreet, canLock: false, secretShown: false }).catch(() => undefined);
          }
          return true;
        },
        () => {
          reportLockFailure();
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

  const enforceOverdueDeadline = async (): Promise<boolean> => {
    if (disposed) return true;
    let status = currentStatus();
    if (status === undefined && typeof backend.lockStatus === "function") {
      const probed = await probeLockStatus();
      if (probed === null) {
        reportLockFailure();
        return false;
      }
      status = probed;
    }
    if (status !== undefined && !armedFor(status.state, status.encrypted)) {
      pendingSavedDeadline = null;
      clearPreDeadlineTimer();
      setLockError(null);
      setLockExpired(false);
      return true;
    }
    return executeLock("auto");
  };

  const schedulePreDeadlineTimer = () => {
    clearPreDeadlineTimer();
    if (disposed || pendingSavedDeadline === null || timer.armed || lockExpired) return;
    const remaining = pendingSavedDeadline - clock.now();
    if (remaining <= 0) {
      setLockExpired(true);
      void enforceOverdueDeadline();
      return;
    }
    preDeadlineHandle = clock.setTimeout(() => {
      preDeadlineHandle = null;
      if (disposed || pendingSavedDeadline === null || timer.armed) return;
      setLockExpired(true);
      void enforceOverdueDeadline();
    }, remaining);
  };

  const syncAutoLock = () => {
    if (disposed) return;
    const status = currentStatus();
    // Clear a persisted reload deadline or overdue lock only when an authoritative status confirms
    // the vault holds no keys (locked or unencrypted) — never merely because the boot wallet gate
    // has not opened yet when `openNetwork` seeds an unlocked status.
    if (status !== undefined && !armedFor(status.state, status.encrypted)) {
      pendingSavedDeadline = null;
      clearPreDeadlineTimer();
      setLockExpired(false);
    }
    if (!canAutoLock()) {
      if (armedSecs !== null) {
        armedSecs = null;
        timer.disarm();
      }
      schedulePreDeadlineTimer();
      return;
    }
    // Never arm a fresh countdown while an overdue lock is still required.
    if (lockExpired) {
      if (armedSecs !== null) {
        armedSecs = null;
        timer.disarm();
      }
      clearPreDeadlineTimer();
      return;
    }
    const nextSecs = ui.get().prefs.autoLockSecs;
    if (nextSecs === null) {
      pendingSavedDeadline = null;
      clearPreDeadlineTimer();
    }
    if (nextSecs === armedSecs) return;
    armedSecs = nextSecs;
    if (nextSecs === null) {
      timer.disarm();
    } else {
      const cap = pendingSavedDeadline ?? undefined;
      pendingSavedDeadline = null;
      clearPreDeadlineTimer();
      timer.arm(
        nextSecs,
        () => {
          armedSecs = null;
          setLockExpired(true);
          void executeLock("auto");
        },
        cap,
      );
    }
  };

  const lockNow = async (source: "manual" | "auto" = "manual"): Promise<boolean> => {
    if (disposed) return true;
    if (source === "manual") {
      if (currentStatus() === undefined && typeof backend.lockStatus === "function") {
        const probed = await probeLockStatus();
        if (probed === null) {
          reportLockFailure();
          return false;
        }
        if (!probed.encrypted || probed.state === "locked") return true;
        return executeLock("manual");
      }
      if (!canLock()) return true;
    }
    return executeLock(source);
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
    if (e.query.queryKey[0] !== keys.lockStatus[0]) return;
    if (crashed && e.type === "updated" && e.action.type === "invalidate" && typeof backend.lockStatus === "function") {
      // A crash during an in-flight unlock leaves only our disabled observer mounted, so an unlock
      // event's invalidation would not refetch on its own; probe authoritative status immediately.
      void probeLockStatus();
      return;
    }
    const cached = client.getQueryData<LockStatus>(keys.lockStatus);
    if (cached !== undefined) knownStatus = cached;
    syncAutoLock();
  });
  const unsubUi = ui.subscribe(syncAutoLock);
  const unsubGate = subscribeWalletGate(() => {
    const nowClosed = walletGateClosed();
    if (!prevGateClosed && nowClosed) {
      probedWhileClosed = false;
      if (client.getQueryData<LockStatus>(keys.lockStatus) === undefined && knownStatus && knownStatus.state !== "locked") {
        knownStatus = { ...knownStatus, state: "locked" };
      }
    } else if (prevGateClosed && !nowClosed) {
      probedWhileClosed = false;
    }
    prevGateClosed = nowClosed;
    syncAutoLock();
  });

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
      if (pendingSavedDeadline !== null && clock.now() >= pendingSavedDeadline) {
        setLockExpired(true);
        clearPreDeadlineTimer();
        void enforceOverdueDeadline();
      } else if (currentStatus() === undefined && typeof backend.lockStatus === "function") {
        void probeLockStatus();
      }
    },
    beforeRecover: async (mode: "retry" | "reload" = "retry"): Promise<boolean> => {
      timer.expireIfDue();
      if (pendingSavedDeadline !== null && clock.now() >= pendingSavedDeadline) {
        setLockExpired(true);
        clearPreDeadlineTimer();
      }
      if (pendingLock !== null) {
        const ok = await pendingLock;
        if (!ok) return false;
      }
      if (lockExpired) {
        const ok = await enforceOverdueDeadline();
        if (!ok) return false;
      }
      if (mode === "reload") {
        const deadline = timer.deadline ?? pendingSavedDeadline;
        if (deadline !== null) {
          // Preserve the remaining idle deadline across the reload; if storage is unavailable,
          // lock fail-safe before reloading so reloading can never reset an armed deadline.
          if (!persistDeadline(storage, deadline)) {
            setLockExpired(true);
            const ok = await enforceOverdueDeadline();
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
    get overdueBlocked() {
      return lockExpired;
    },
    get armed() {
      return timer.armed;
    },
    get deadline() {
      return timer.deadline ?? pendingSavedDeadline;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      timer.disarm();
      clearPreDeadlineTimer();
      armedSecs = null;
      lockExpired = false;
      setOverdueLockBlocked(false);
      probedWhileClosed = false;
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
