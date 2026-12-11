// Static Inter faces, one per weight the type scale uses (UX-SPEC §2.2). Not the variable font:
// WebKitGTK synthesised bold on top of its weight axis, widening bold text by ~1 px per glyph.
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "./styles/tokens.generated.css";
import "./styles/app.css";
import "./styles/compact.css";
import "./styles/compact-core.css";
import "./styles/compact-datalist.css";
import "./styles/compact-more.css";
import "./styles/compact-dashpay.css";
import "./styles/compact-money.css";
import "./styles/compact-explore.css";
import "./styles/compact-history.css";
import "./styles/compact-polish.css";
import "./styles/compact-advanced.css";
import "./styles/compact-design.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { bridgeEvents } from "./api/events";
import { guardWhileLocked } from "./api/lockGate";
import { readPlatformOffFrom } from "./api/platformHold";
import { BackendContext, cachedPlatformOff } from "./api/queries";
import { inTauri, IpcBackend } from "./api/tauri";
import { App, LaunchContext } from "./app/App";
import { installContextMenuGuard } from "./app/contextMenuGuard";
import { installNativeDevice } from "./app/device";
import { installShellTexts } from "./app/shellTexts";
import { installDropGuard } from "./app/dropGuard";
import { installInputModality, installKeyboardInset, installLayoutClass } from "./app/layout";
import { installSystemBack } from "./app/navigation";
import { resetRootQueries } from "./app/retryQueries";
import { exposeSelftest, runTauriSelftest } from "./app/selftest";
import { milestones } from "./app/startup";
import { startVaultLockGuard, VaultLockContext, type VaultLockGuard } from "./app/vaultLockGuard";
import { device } from "./app/device";
import { ErrorBoundary, handleCaughtError, handleRecoverableError, reportRenderError, RootErrorFallback } from "./components/ErrorBoundary";
import { bootAgain } from "./network/switch";
import { loadPrefs } from "./settings/prefs";

function GuardedRootFallback({
  client,
  lockGuard,
  error,
  componentStack,
  reset,
}: {
  client: QueryClient;
  lockGuard: VaultLockGuard;
  error: unknown;
  componentStack: string | null;
  reset: () => void;
}) {
  const lockError = useSyncExternalStore(lockGuard.subscribe, () => lockGuard.lockError, () => null);
  const busy = useRef(false);
  return (
    <RootErrorFallback
      scope="app"
      error={error}
      componentStack={componentStack}
      lockError={lockError}
      onRetry={() => {
        if (busy.current) return;
        busy.current = true;
        void lockGuard
          .beforeRecover()
          .then((ok) => {
            if (!ok) return;
            resetRootQueries(client);
            lockGuard.onRecover();
            reset();
          })
          .finally(() => {
            busy.current = false;
          });
      }}
      onReloadWindow={() => {
        if (busy.current) return;
        busy.current = true;
        void lockGuard
          .beforeReload()
          .then(async (ok) => {
            if (!ok) return;
            await bootAgain().catch(() => location.reload());
          })
          .finally(() => {
            busy.current = false;
          });
      }}
    />
  );
}

/** Inside Tauri: dw-app and the engine. In a fixture build (`vite dev`, `pnpm build:fixture`)
 * outside Tauri: the fixture backend, chosen with `?scenario=&theme=&fail=&delay=`. A
 * production build has no fixture code at all (`__DW_FIXTURES__` is false, so Vite drops the
 * import), and outside Tauri it only says where it runs. */
async function connect(): Promise<{ backend: IpcBackend; fixturePassphrase: string | null }> {
  if (inTauri()) return { backend: guardWhileLocked(new IpcBackend("tauri")), fixturePassphrase: null };
  if (__DW_FIXTURES__) {
    const { installFixture, fixtureOptionsFromUrl } = await import("./fixture");
    const fixture = installFixture(fixtureOptionsFromUrl(location.search));
    window.__dwFixture = fixture;
    const backend = new IpcBackend("fixture", () => fixture.now, fixture.locale);
    // The fixture's phone has its biometric unlock on (`?biometrics=1`), through the vault's own
    // commands as on a phone, before the lock gate (closed at start) wraps the backend; a scenario
    // without an encrypted vault has none.
    if (device.info.capabilities.biometrics) {
      try {
        const grant = await backend.authorize({ kind: "changeCredential" }, null, { kind: "passphrase", passphrase: fixture.world.passphrase });
        await backend.enrollBiometricUnlock(grant.id);
      } catch {
        // Nothing to enrol in this scenario.
      }
    }
    return { backend: guardWhileLocked(backend), fixturePassphrase: fixture.world.passphrase };
  }
  throw new Error("this page runs only inside the DashPay Desktop app");
}

async function boot() {
  const { backend, fixturePassphrase } = await connect();
  // The device's facts before anything reads them (layout, back, copy).
  await installNativeDevice(inTauri());
  const launch = await backend.launchInfo();
  milestones.launchInfo = performance.now();
  await loadPrefs(backend, launch);

  const client = new QueryClient({
    // Engine data changes only when a signal says so: no polling, no refetch on focus.
    defaultOptions: { queries: { staleTime: Infinity, refetchOnWindowFocus: false, retry: false } },
  });
  await bridgeEvents(backend, client, launch.network.dirName);
  // Keep Auto-Lock and native Lock Wallet handling outside the replaceable React view so a root
  // crash cannot disarm the idle deadline or drop the Lock Wallet menu/shortcut handler.
  const lockGuard = startVaultLockGuard(backend, client);
  readPlatformOffFrom(() => cachedPlatformOff(client));
  if (fixturePassphrase !== null) exposeSelftest(backend, client, fixturePassphrase);

  installDropGuard();
  // The compact (phone) layout and its system back (app/layout.ts, app/navigation.ts).
  installLayoutClass();
  installKeyboardInset();
  installInputModality();
  installSystemBack();
  installShellTexts();
  // A release build (not `vite dev`) has no default context menu outside text fields (DEC-1058 #8).
  installContextMenuGuard(import.meta.env.PROD);
  createRoot(document.getElementById("root")!, {
    onCaughtError: handleCaughtError,
    onUncaughtError: (error, info) => reportRenderError("uncaught", error, info),
    onRecoverableError: handleRecoverableError,
  }).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <BackendContext.Provider value={backend}>
          <LaunchContext.Provider value={launch}>
            <VaultLockContext.Provider value={lockGuard}>
              <ErrorBoundary
                scope="app"
                onError={(error, info) => {
                  reportRenderError("app", error, info);
                  lockGuard.onRootCrash();
                }}
                fallback={({ error, componentStack, reset }) => (
                  <GuardedRootFallback client={client} lockGuard={lockGuard} error={error} componentStack={componentStack} reset={reset} />
                )}
              >
                <App />
              </ErrorBoundary>
            </VaultLockContext.Provider>
          </LaunchContext.Provider>
        </BackendContext.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
  if (launch.selftest) void runTauriSelftest(backend, client, launch.selftestPauseMs, launch.selftestUnlock);
}

boot().catch((e) => {
  reportRenderError("boot", e);
  const root = document.getElementById("root")!;
  root.textContent = "DashPay Desktop could not start. Please restart the app.";
  root.className = "boot-error";
});
