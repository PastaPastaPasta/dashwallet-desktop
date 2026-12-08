// Root-level Auto-Lock and native Lock Wallet controller. Started outside the React tree
// (above the root ErrorBoundary, alongside bridgeEvents) so a render crash in App or Shell never
// disarms the idle deadline or removes the native Lock Wallet menu/shortcut handler.

import type { QueryClient } from "@tanstack/react-query";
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

export interface VaultLockGuard {
  /** Locks the vault if encrypted and unlocked; deduplicates concurrent lock calls. */
  lockNow: (source?: "manual" | "auto") => Promise<void>;
  /** Called when the root ErrorBoundary catches a crash: pauses idle extension and locks immediately if the idle deadline has already passed. */
  onRootCrash: () => void;
  /** Called before Try again or Reload window from the root fallback: locks immediately if the idle deadline passed and waits for any in-flight lock. */
  beforeRecover: () => Promise<void>;
  /** Called once the root fallback resets back to App. */
  onRecover: () => void;
  /** Whether the auto-lock timer is currently armed. */
  readonly armed: boolean;
  /** Tears down subscriptions, listeners and timers. */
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

  let armedSecs: number | null = null;
  let crashed = false;
  let lockExpired = false;
  let disposed = false;
  let pendingLock: Promise<void> | null = null;

  const canLock = (): boolean => {
    const status = client.getQueryData<LockStatus>(keys.lockStatus);
    return status?.encrypted === true && !walletGateClosed();
  };

  const canAutoLock = (): boolean => {
    const status = client.getQueryData<LockStatus>(keys.lockStatus);
    return armedFor(status?.state, status?.encrypted) && !walletGateClosed();
  };

  const syncAutoLock = () => {
    if (disposed) return;
    if (!canAutoLock()) {
      lockExpired = false;
    }
    const nextSecs = canAutoLock() ? ui.get().prefs.autoLockSecs : null;
    if (nextSecs === armedSecs) return;
    armedSecs = nextSecs;
    if (nextSecs === null) {
      timer.disarm();
    } else {
      timer.arm(nextSecs, () => {
        armedSecs = null;
        lockExpired = true;
        void lockNow("auto");
      });
    }
  };

  const lockNow = (source: "manual" | "auto" = "manual"): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (source === "manual" && !canLock()) return Promise.resolve();
    if (pendingLock !== null) return pendingLock;
    const since = lockGeneration();
    const run = backend
      .lock()
      .then(
        () => {
          lockExpired = false;
          closeWalletGate(client, since);
          if (source === "auto") showShellToast(SecurityText.lockedAutomatically);
          if (crashed) {
            void backend.shellSync({ discreet: ui.get().discreet, canLock: false, secretShown: false }).catch(() => undefined);
          }
        },
        (e) => {
          showShellToast(t("app.lockFailed", { error: errorMessage(e) }));
        },
      )
      .finally(() => {
        if (pendingLock === run) pendingLock = null;
        syncAutoLock();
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

  const unsubCache = client.getQueryCache().subscribe((e) => {
    if (e.query.queryKey[0] === keys.lockStatus[0]) syncAutoLock();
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
    beforeRecover: async () => {
      timer.expireIfDue();
      if (lockExpired && canLock() && pendingLock === null) void lockNow("auto");
      if (pendingLock !== null) await pendingLock;
    },
    onRecover: () => {
      crashed = false;
      syncAutoLock();
    },
    get armed() {
      return timer.armed;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      timer.disarm();
      armedSecs = null;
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
