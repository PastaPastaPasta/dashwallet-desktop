import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { errorMessage, hasCode, type Backend } from "../api/backend";
import type { LaunchInfo, TxRow, WalletSummary } from "../api/generated/types";
import { closeWalletGate, forgetWalletContent, lockGeneration, useWalletGateClosed } from "../api/lockGate";
import { isFirstRun, networkOpenAllowed, useBackend, useDashPayShell, useHistoryGapReads, useLockStatus, useNetworkChoice, useOpenNetwork, useRestoreStatus, useSyncStatus, useWalletDashPayInfoMap, useWallets } from "../api/queries";
import { useSyncItems } from "../api/syncItems";
import { DashButton, DashLogo } from "../components/basics";
import { ErrorBoundary, PopoverErrorFallback, RootErrorFallback, ScreenErrorFallback, SheetErrorBoundary } from "../components/ErrorBoundary";
import { EMPTY, walletListGate, walletReadyToOpen } from "../components/emptyStates";
import { EmptyState, LoadingState } from "../components/history";
import { SwitchingCard } from "../components/networkPicker";
import { SheetLayer, useLayeredSheet } from "../components/sheet";
import { chipState, Sidebar, sidebarJoins, StatusBar, Toolbar } from "../components/shell";
import { showShellToast, ToastHost } from "../components/toast";
import { bootAgain, takeSwitchNote } from "../network/switch";
import { ForgotPassphraseSheet } from "../screens/ForgotPassphrase";
import { LockScreen, UnlockSheet } from "../screens/LockScreen";
import { Onboarding } from "../screens/Onboarding";
import { Overview } from "../screens/Overview";
import { PreReleaseNotice } from "../screens/PreReleaseNotice";
import { StorageInUseScreen, StoreNotPrivateScreen, StoreRefusalScreen, StoreRestoreScreen, StoreRetryScreen } from "../screens/StoreRefusal";
import { ReceivePage } from "../screens/Receive";
import { RecoveryPhraseSheet } from "../screens/RecoveryPhrase";
import { MasternodeKeysSheet } from "../screens/masternodes/KeysSheet";
import { CoinJoinPage } from "../screens/coinjoin/CoinJoinPage";
import { MarketplacePage } from "../screens/marketplace/MarketplacePage";
import { MasternodesPage } from "../screens/masternodes/MasternodesPage";
import { GovernanceStatusItem } from "../screens/masternodes/StatusItem";
import { PayPage } from "../screens/Routes";
import { ContactsPage } from "../screens/contacts/ContactsPage";
import { DexPage } from "../screens/dex/DexPage";
import { GiftCardsPage } from "../screens/giftCards/GiftCards";
import { WalletConnectPage } from "../walletconnect/WalletConnectPage";
import { walletConnectPlatformSupported } from "../walletconnect/model";
import { AppConnectSheet } from "../screens/dashpay/AppConnectSheet";
import { JoinDashPayPage } from "../screens/dashpay/JoinDashPay";
import { MyProfilePage } from "../screens/dashpay/MyProfile";
import { NotificationsPage, NotificationsPopover } from "../screens/notifications/Notifications";
import { ReceivedToaster } from "../screens/notifications/Received";
import { unreadReceived, useReceived } from "../payments/received";
import { ToolsPage } from "../screens/tools/ToolsPage";
import { SettingsPage } from "../screens/settings/SettingsPage";
import { AboutSheet, OpenUriSheet } from "../screens/ShellDialogs";
import { SyncSheet } from "../screens/SyncSheet";
import { SavedLinksSheet } from "../screens/SavedLinks";
import { Transactions } from "../screens/Transactions";
import { TxDetailSheet } from "../screens/TxDetailSheet";
import { SourceDetailSheet } from "../screens/SourceDetailSheet";
import { rowSource } from "../history/sourceRows";
import { useDisplay } from "../format/display";
import { useStatusRegistration } from "../dashpay/queries";
import { PictureScope, usePictureScopeValue } from "../dashpay/profileQueries";
import {
  finishConnectEntry,
  getBackgroundConnects,
  hideConnectEntry,
  pinConnectWallet,
  pinnedConnectWallet,
  registerConnectBackend,
  releaseAllBackgroundConnects,
  releaseConnectEntry,
  subscribeConnectSession,
  unhideConnectEntry,
  type ConnectRequest,
} from "../dashpay/connectSession";
import { useMasternodesItem } from "../governance/queries";
import { resetMasternodeKeysQueries, resetNotificationsPopoverQueries, resetScreenQueries, resetSyncSheetQueries, resetTxDetailQueries } from "./retryQueries";
import { useSavedLinksOffer } from "./savedLinksOffer";
import { focusPage, useShellBridge } from "./shellBridge";
import { useVaultLockGuard, type VaultLockGuard } from "./vaultLockGuard";
import { openFailure, type OpenFailure } from "./openFailure";
import { mark } from "./startup";
import { useThemeAttribute } from "./theme";
import { t, useLanguageAttributes, useT } from "../i18n";
import { savePrefs } from "../settings/prefs";
import { updatesModel, useAutomaticUpdateCheck } from "../settings/updates";
import { UpdateRestartNotice } from "../screens/settings/Updates";
import { useModel } from "../onboarding/model";
import { navigate, ui, useUi } from "./ui";

const noopSubscribe = () => () => undefined;

function BootOverdueLockFallback({ lockGuard, lockError }: { lockGuard: VaultLockGuard; lockError: string }) {
  const busy = useRef(false);
  return (
    <RootErrorFallback
      scope="app:lock"
      error={new Error("overdue lock")}
      componentStack={null}
      lockError={lockError}
      onRetry={() => {
        if (busy.current) return;
        busy.current = true;
        void lockGuard.beforeRecover("retry").finally(() => {
          busy.current = false;
        });
      }}
      onReloadWindow={() => {
        if (busy.current) return;
        busy.current = true;
        void lockGuard
          .beforeRecover("reload")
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

const closeDialog = () => ui.set({ dialog: null, recoveryWallet: null, mnKeysRole: null });
const closeOnboarding = () => ui.set({ onboarding: false });
const closeForgot = () => ui.set({ forgotPassphrase: false });
const closeConnect = () => {
  const [next = null, ...rest] = ui.get().appConnectQueue;
  ui.set({ appConnect: next, appConnectQueue: rest });
};

export const LaunchContext = createContext<LaunchInfo | null>(null);
export const useLaunch = () => useContext(LaunchContext)!;

/** Splash (UX-SPEC §4.2) while the engine opens the network, or its error, with a retry unless the file is from a newer
 * build (DP3-04b D35). A refused store, a restore that stopped the open, an upgrade that stopped on the machine, a
 * data folder others can change and a store still held have their own screens instead. */
function Splash({ error, retrying, onRetry }: { error: OpenFailure | null; retrying: boolean; onRetry: () => void }) {
  const tr = useT();
  if (error?.kind === "notPrivate") return <StoreNotPrivateScreen notPrivate={error.notPrivate} onReopen={onRetry} retrying={retrying} />;
  if (error?.kind === "refused") return <StoreRefusalScreen refusal={error.refusal} onReopen={onRetry} retrying={retrying} />;
  if (error?.kind === "restore") return <StoreRestoreScreen restore={error.restore} onReopen={onRetry} retrying={retrying} />;
  if (error?.kind === "retry") return <StoreRetryScreen retrying={retrying} />;
  if (error?.kind === "inUse") return <StorageInUseScreen retryable={error.retryable} retrying={retrying} onRetry={onRetry} />;
  return (
    <div className="splash" data-testid="splash">
      <DashLogo className="splash-logo" />
      {error ? (
        <>
          <p className="splash-error" role="alert">
            {error.text}
          </p>
          {error.retry && (
            <DashButton variant="tintedBlue" onClick={onRetry}>
              {tr("app.tryAgain")}
            </DashButton>
          )}
        </>
      ) : (
        <>
          <span className="splash-bar" aria-hidden="true" />
          <p className="splash-text" role="status">
            {tr("app.loadingWallet")}
          </p>
        </>
      )}
    </div>
  );
}

type WalletList = ReturnType<typeof useWallets>;

/** The window's wallet as the shell shows it: its pages, toolbar, sidebar, status bar and the
 * transaction sheet. Mounted only while the vault is not locked: the lock screen stands in
 * its place, and what it read goes with it (`forgetWalletContent`). */
function WalletChrome({
  wallets,
  wallet,
  walletsLoading,
  walletsError,
  sheet,
  inert,
  layerInert,
  canLock,
  onLock,
}: {
  wallets: WalletList;
  wallet: WalletSummary | undefined;
  walletsLoading: ReactNode;
  walletsError: ReactNode;
  sheet: boolean;
  inert: boolean;
  layerInert: boolean;
  canLock: boolean;
  onLock: () => void;
}) {
  const tr = useT();
  const launch = useLaunch();
  const client = useQueryClient();
  const { network } = launch;
  const unitName = useDisplay(network).name;
  const route = useUi((s) => s.route);
  const explore = useUi((s) =>
    s.prefs.giftCardsNetworks.includes(network.dirName)
    || s.prefs.ctxGiftCardsNetworks.includes(network.dirName)
    || s.prefs.bitrefillGiftCardsNetworks.includes(network.dirName),
  );
  const walletConnect = useUi((s) => walletConnectPlatformSupported() && network.kind === "testnet" && s.prefs.walletConnectNetworks.includes("testnet"));
  const detail = useUi((s) => s.detail);
  const lock = useLockStatus();
  const sync = useSyncStatus();
  useHistoryGapReads(sync.raw?.running === true, (wallets.data ?? []).map((w) => `${w.walletId}:${w.birthHeight}`).join(","));
  const dashpay = useDashPayShell(wallet?.walletId);
  const walletDashPay = useWalletDashPayInfoMap((wallets.data ?? []).map((w) => w.walletId));
  const registration = useStatusRegistration(wallet?.walletId, dashpay.status);
  const open = (row: TxRow) => ui.set({ detail: row.txid });

  const masternodesItem = useMasternodesItem(wallet?.walletId ?? null);
  const syncItems = useSyncItems(wallet?.walletId ?? null);
  useEffect(() => {
    if (route === "masternodes" && masternodesItem.settled && !masternodesItem.shown) navigate("home");
  }, [route, masternodesItem.settled, masternodesItem.shown]);
  useEffect(() => {
    if (route === "explore" && !explore) navigate("home");
  }, [route, explore]);
  useEffect(() => {
    if (route === "walletConnect" && !walletConnect) navigate("home");
  }, [route, walletConnect]);

  const walletsBlocked =
    walletsLoading ??
    (walletsError && (
      <main className="page" data-testid="page-wallets-error">
        <div className="page-column">{walletsError}</div>
      </main>
    ));
  let content;
  if (route === "home" || route === "activity" || route === "pay" || route === "receive" || route === "swap" || route === "contacts" || route === "notifications" || route === "joinDashPay" || route === "profile" || route === "coinJoin" || route === "masternodes" || route === "explore" || route === "marketplace" || route === "walletConnect") {
    if (walletsBlocked) content = walletsBlocked;
    else if (!wallet)
      content = (
        <main className="page" data-testid="page-no-wallet">
          <div className="page-column">
            <EmptyState testId="no-wallet" art={EMPTY.wallet.art} title={EMPTY.wallet.title} message={EMPTY.wallet.message} />
          </div>
        </main>
      );
    // Wallet pages start over for another wallet: no address, filter or form state of the last one
    // survives a switch (U-03 D24). Pay keys its form inside (Routes.tsx).
    else if (route === "home") content = <Overview key={wallet.walletId} walletId={wallet.walletId} network={network} onOpen={open} />;
    else if (route === "pay") content = <PayPage walletId={wallet.walletId} network={network} />;
    else if (route === "receive") content = <ReceivePage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "swap") content = <DexPage key={`${network.dirName}:${wallet.walletId}`} wallet={wallet} network={network} />;
    else if (route === "contacts") content = <ContactsPage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "notifications") content = <NotificationsPage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "joinDashPay") content = <JoinDashPayPage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "profile") content = <MyProfilePage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "explore") content = explore ? <GiftCardsPage key={`${network.dirName}:${wallet.walletId}`} wallet={wallet} network={network} /> : null;
    else if (route === "marketplace") content = <MarketplacePage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    else if (route === "walletConnect") content = walletConnect ? <WalletConnectPage key={`${network.dirName}:${wallet.walletId}`} wallet={wallet} network={network} /> : null;
    else if (route === "coinJoin") content = <CoinJoinPage key={wallet.walletId} walletId={wallet.walletId} network={network} />;
    // Hidden while Show Masternodes is Off, or Auto finds nothing (MG-00 D1, D2): the effect above
    // sends a link or a menu that opened it home. The page stays while Auto has no answer yet.
    else if (route === "masternodes" && (masternodesItem.shown || !masternodesItem.settled)) content = <MasternodesPage key={wallet.walletId} wallet={wallet} network={network} />;
    else if (route === "masternodes") content = <Overview key={wallet.walletId} walletId={wallet.walletId} network={network} onOpen={open} />;
    else content = <Transactions key={wallet.walletId} walletId={wallet.walletId} network={network} onOpen={open} />;
  } else if (route === "tools") content = <ToolsPage wallet={wallet ?? null} wallets={wallets.data ?? []} network={network} noWallet={walletsLoading ?? walletsError} />;
  else if (route === "settings") content = <SettingsPage network={network} activeWalletId={wallet?.walletId ?? null} />;


  // The bell's popover once the main identity is known; before that the bell opens its page.
  const main = dashpay.main?.identity;
  // The bell's badge: DashPay events not seen, and payments that arrived and were not.
  const receivedUnread = unreadReceived(useReceived(wallet?.walletId));
  const unread = receivedUnread > 0 ? (dashpay.unread ?? 0) + receivedUnread : dashpay.unread;
  const bellOwner = wallet && main ? `${wallet.walletId}:${main}` : undefined;
  const bellPanel =
    wallet && main
      ? (id: string, close: (o?: { refocus?: boolean }) => void) => (
          <ErrorBoundary
            scope="popover:notifications"
            resetKeys={[bellOwner]}
            fallback={({ error, componentStack, reset }) => (
              <PopoverErrorFallback
                id={id}
                title={tr("notifications.title")}
                scope="popover:notifications"
                error={error}
                componentStack={componentStack}
                onReload={() => {
                  resetNotificationsPopoverQueries(client, wallet.walletId, main);
                  reset();
                }}
                onClose={close}
              />
            )}
          >
            <NotificationsPopover key={bellOwner} walletId={wallet.walletId} identity={main} network={network} id={id} close={close} />
          </ErrorBoundary>
        )
      : undefined;
  const joined = !sidebarJoins(dashpay.status);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      {/* Behind a sheet the shell takes no focus and is hidden from assistive tech. */}
      <div className="app-chrome" inert={inert}>
        <SheetLayer.Provider value={layer}>
          <Toolbar
            wallets={wallets.data ?? []}
            wallet={wallet}
            chip={chipState(dashpay.status, dashpay.main, registration)}
            walletDashPay={walletDashPay}
            unread={unread}
            canLock={canLock}
            onLock={onLock}
            bellPanel={bellPanel}
            bellOwner={bellOwner}
          />
          <div className="app-body">
            <Sidebar joined={joined} requests={dashpay.requests} masternodes={masternodesItem} explore={explore} walletConnect={walletConnect} />
            <ErrorBoundary
              scope={`screen:${route}`}
              resetKeys={[route, wallet?.walletId ?? null]}
              fallback={({ error, componentStack, reset }) => (
                <ScreenErrorFallback
                  scope={`screen:${route}`}
                  error={error}
                  componentStack={componentStack}
                  onReload={() => {
                    resetScreenQueries(client, route, wallet?.walletId);
                    reset();
                  }}
                  onGoHome={
                    route === "home"
                      ? undefined
                      : () => {
                          reset();
                          navigate("home");
                        }
                  }
                />
              )}
            >
              {content}
            </ErrorBoundary>
            <StatusBar
              sync={sync.data}
              items={syncItems}
              lock={lock.data}
              unitName={unitName}
              hd={wallet?.hd ?? false}
              onUnlock={() => ui.set({ dialog: "unlock" })}
              onSync={() => ui.set({ dialog: "sync" })}
              governance={
                wallet && masternodesItem.shown ? (
                  <ErrorBoundary scope="status:governance" resetKeys={[wallet.walletId]} fallback={() => null}>
                    <GovernanceStatusItem key={wallet.walletId} walletId={wallet.walletId} />
                  </ErrorBoundary>
                ) : null
              }
            />
          </div>
        </SheetLayer.Provider>
      </div>
      {/* Sheets opened inside the shell (Pay, Receive): above it, below onboarding, which covers it (U-02 D31). */}
      <div className="sheet-layer" ref={setLayer} inert={layerInert} />
      {sheet && (
        <SheetErrorBoundary
          scope={rowSource({ txid: detail! }) ? "sheet:sourceDetail" : "sheet:txDetail"}
          resetKeys={[wallet!.walletId, detail]}
          onReload={() => resetTxDetailQueries(client, wallet!.walletId, detail!)}
          onClose={() => ui.set({ detail: null })}
        >
          {rowSource({ txid: detail! }) ? (
            <SourceDetailSheet key={`${wallet!.walletId}:${detail}`} walletId={wallet!.walletId} txid={detail!} network={network} />
          ) : (
            <TxDetailSheet key={`${wallet!.walletId}:${detail}`} walletId={wallet!.walletId} txid={detail!} network={network} />
          )}
        </SheetErrorBoundary>
      )}
    </>
  );
}

function Shell() {
  const tr = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const launch = useLaunch();
  const { network } = launch;
  const detail = useUi((s) => s.detail);
  const dialog = useUi((s) => s.dialog);
  const recoveryWallet = useUi((s) => s.recoveryWallet);
  const mnKeysRole = useUi((s) => s.mnKeysRole);
  const walletId = useUi((s) => s.walletId);
  const [lastWalletId, setLastWalletId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(`dashpay.last-wallet:${network.dirName}`);
    } catch {
      return null;
    }
  });
  const discreet = useUi((s) => s.discreet);
  const addWallet = useUi((s) => s.onboarding);
  const wiping = useUi((s) => s.wiping);
  const forgot = useUi((s) => s.forgotPassphrase);
  const secretShown = useUi((s) => s.secrets > 0);
  // The first-run notice stays up until it is dismissed; the save that keeps it dismissed may
  // fail (the notice then shows again next start), so it does not wait for it.
  const noticeSaved = useUi((s) => s.prefs.preReleaseNoticeDismissed);
  const [noticeClosed, setNoticeClosed] = useState(false);
  const notice = !noticeSaved && !noticeClosed;
  const lock = useLockStatus();
  // Closed until a status says the vault is not locked, and from the lock's event until a status
  // read says so again (api/lockGate.ts). Before the first status there is nothing to show.
  const locked = useWalletGateClosed();
  const lockShown = lock.data?.state === "locked";
  // The gate dropped the wallet's queries as it closed; anything a view still mounted then asked
  // for goes too, now that the views are gone.
  useLayoutEffect(() => {
    if (locked) forgetWalletContent(client);
  }, [client, locked]);
  // Read once the vault is not locked; the shell holds no wallet until then.
  const wallets = useWallets(!locked);
  // Platform's refusals read the session's platformOff from it, on whatever page (api/platformHold.ts).
  useRestoreStatus(!locked);
  const wallet = locked ? undefined : (wallets.data?.find((w) => w.walletId === walletId) ?? wallets.data?.[0]);
  useEffect(() => {
    if (!wallet?.walletId) return;
    setLastWalletId(wallet.walletId);
    try {
    localStorage.setItem(`dashpay.last-wallet:${network.dirName}`, wallet.walletId);
    } catch {
      // Some webviews disable storage. The in-memory value still covers this session.
    }
  }, [network.dirName, wallet?.walletId]);
  // Back from the lock screen, once the page is there again, focus lands on its title, as a link
  // or a menu leaves it.
  const backFromLock = useRef(false);
  useEffect(() => {
    if (locked && lockShown) backFromLock.current = true;
    else if (!locked && backFromLock.current && wallet) {
      backFromLock.current = false;
      if (document.activeElement === null || document.activeElement === document.body) focusPage();
    }
  }, [locked, lockShown, wallet]);

  const lockGuard = useVaultLockGuard();
  const canLock = lock.data?.encrypted === true && !locked;
  const lockNow = () => {
    if (!canLock) return;
    if (lockGuard) {
      void lockGuard.lockNow("manual");
      return;
    }
    // Fallback when Shell renders without the root guard (for example in isolated tests).
    const since = lockGeneration();
    backend.lock().then(
      () => closeWalletGate(client, since),
      (e) => showShellToast(t("app.lockFailed", { error: errorMessage(e) })),
    );
  };
  useShellBridge(backend, network.dirName, launch.selftestLinkTrace, lockGuard ? null : lockNow);
  useShellProtection(backend, discreet, canLock, secretShown);

  // Onboarding (U-02 D1): a network without a wallet opens it, and it stays open until its
  // Done. The lock screen replaces it, and drops what it held: Add Wallet… closes, the first
  // wallet's flow starts again at Welcome once unlocked.
  const gate = locked ? "loading" : walletListGate(wallets);
  const noWallet = gate === "empty";
  const walletsError = gate === "error" ? <EmptyState testId="wallets-error" title={tr("app.walletsFailed")} message={errorMessage(wallets.error)} /> : null;
  const walletsLoading = gate === "loading" ? <LoadingState testId="wallets-loading" text={tr("app.loadingWallet")} /> : null;
  // A wipe in progress holds it back until the vault is gone or its failure was seen (U-04 D33).
  const onboarding = !locked && !wiping && (addWallet || noWallet);
  useEffect(() => {
    if (noWallet) ui.set({ onboarding: true });
    else if (locked && addWallet) ui.set({ onboarding: false });
  }, [noWallet, locked, addWallet]);
  // The new wallet is listed before onboarding closes: a list still empty would open it again
  // (review r1 #5). A failed read that only still has the empty list from before the save stays
  // on the ready step; the screen reports it and tries the read again.
  const finishOnboarding = async (id: string | null) => {
    const result = await wallets.refetch();
    if (!walletReadyToOpen(id, result.data)) return;
    ui.set({ onboarding: false, ...(id ? { walletId: id } : {}) });
    navigate("home");
    savedLinks.trigger();
  };

  const sheet = !!(detail && wallet);
  const layered = useLayeredSheet();
  // A sign-in request waits while locked, during onboarding and behind the notice; it opens once
  // a wallet is open. Live flows, wallet pins, and hidden hung requests live in `connectSession`
  // (outside React) so wallet switches, subsequent requests, and root ErrorBoundary retries never
  // drop a wallet pin or replace an active ConnectFlow, and teardown (lock, switch, wallet removal)
  // releases native inbox entries via `appConnectDismiss`.
  const connect = useUi((s) => s.appConnect);
  const backgroundConnects = useSyncExternalStore(subscribeConnectSession, getBackgroundConnects, getBackgroundConnects);
  registerConnectBackend(backend);
  const connectScope = connect?.walletConnect?.walletId;
  const connectPinnedId = connect ? (connect.walletId ?? pinnedConnectWallet(connect.linkId)) : undefined;
  const connectRequiredWalletId = connectScope ?? connectPinnedId;
  const connectTarget = connectRequiredWalletId ? wallets.data?.find((w) => w.walletId === connectRequiredWalletId) : wallet;
  const activeConnectWallet = connect && connectTarget && !locked && !onboarding && !notice ? connectTarget : null;
  if (connect && activeConnectWallet && !connectScope) {
    pinConnectWallet(connect.linkId, activeConnectWallet.walletId);
  }
  const hideConnect = (request: ConnectRequest, walletId: string) => {
    if (!hideConnectEntry(request, walletId)) return;
    if (ui.get().appConnect?.linkId === request.linkId) closeConnect();
  };
  const surfaceBackgroundConnect = (request: ConnectRequest, walletId: string) => {
    const pinnedRequest: ConnectRequest = request.walletId ? request : { ...request, walletId };
    const { appConnect, appConnectQueue } = ui.get();
    if (appConnect?.linkId === pinnedRequest.linkId) return;
    if (appConnect === null) {
      ui.set({ appConnect: pinnedRequest, detail: null });
      return;
    }
    if (!appConnectQueue.some((q) => q.linkId === pinnedRequest.linkId)) {
      ui.set({ appConnectQueue: [pinnedRequest, ...appConnectQueue] });
    }
  };
  const finishConnect = (linkId: string) => {
    finishConnectEntry(linkId);
    const { appConnect, appConnectQueue } = ui.get();
    if (appConnect?.linkId === linkId) {
      closeConnect();
    } else if (appConnectQueue.some((q) => q.linkId === linkId)) {
      ui.set({ appConnectQueue: appConnectQueue.filter((q) => q.linkId !== linkId) });
    }
  };
  useEffect(() => {
    if (!locked) return;
    void releaseAllBackgroundConnects(backend);
  }, [backend, locked]);
  useEffect(() => {
    if (!connect || onboarding || notice) return;
    if (backgroundConnects.some((b) => b.request.linkId === connect.linkId)) {
      unhideConnectEntry(connect.linkId);
    }
  }, [connect, onboarding, notice, backgroundConnects]);
  useEffect(() => {
    if (locked || !wallets.data) return;
    const orphaned = backgroundConnects.filter((b) => !wallets.data!.some((w) => w.walletId === b.walletId));
    if (orphaned.length === 0) return;
    for (const b of orphaned) {
      void releaseConnectEntry(backend, b.request.linkId);
    }
  }, [backend, locked, wallets.data, backgroundConnects]);
  const liveConnects: { request: ConnectRequest; walletId: string; hidden: boolean }[] = [];
  const seenConnectLinks = new Set<string>();
  if (!locked) {
    for (const bg of backgroundConnects) {
      if (!wallets.data?.some((w) => w.walletId === bg.walletId)) continue;
      seenConnectLinks.add(bg.request.linkId);
      const isActive = connect?.linkId === bg.request.linkId && !onboarding && !notice;
      liveConnects.push({ request: bg.request, walletId: bg.walletId, hidden: !isActive });
    }
    if (connect && activeConnectWallet && !seenConnectLinks.has(connect.linkId)) {
      seenConnectLinks.add(connect.linkId);
      liveConnects.push({ request: connect, walletId: activeConnectWallet.walletId, hidden: false });
    }
  }
  const connectCovering = liveConnects.some((entry) => !entry.hidden);
  const connectOrphaned = !!connect && !!connectRequiredWalletId && !locked && !!wallets.data && !connectTarget;
  useEffect(() => {
    if (!connect || !connectOrphaned) return;
    void releaseConnectEntry(backend, connect.linkId).finally(closeConnect);
  }, [backend, connect, connectOrphaned]);
  const savedLinks = useSavedLinksOffer(backend, {
    hasWallet: !!wallet,
    locked,
    covered: onboarding || wiping || forgot || sheet || layered || dialog !== null || connectCovering,
  });
  const pictures = usePictureScopeValue(wallet?.walletId);
  // A dialog asked for while locked, onboarding, or behind a sheet is dropped, not kept for later.
  // About reads nothing of a wallet: it opens over onboarding and the lock screen too.
  const overScreens = dialog === "about" && !(forgot && !onboarding);
  const shown = notice || ((locked || onboarding) && !overScreens) || sheet || layered || connectCovering ? null : dialog;
  useEffect(() => {
    if (dialog !== shown) closeDialog();
  }, [dialog, shown]);
  return (
    // Whose avatars every list may show (DP4-03 D12): the window's wallet, others' only with
    // "Load contact pictures" on.
    <PictureScope.Provider value={pictures}>
      <ErrorBoundary scope="toaster:received" resetKeys={[wallet?.walletId ?? null]} fallback={() => null}>
        <ReceivedToaster network={network} walletId={wallet?.walletId} wallets={wallets.data} />
      </ErrorBoundary>
      {!locked && (
        <WalletChrome
          wallets={wallets}
          wallet={wallet}
          walletsLoading={walletsLoading}
          walletsError={walletsError}
          sheet={sheet}
          inert={notice || onboarding || forgot || sheet || layered || shown !== null || connectCovering}
          layerInert={notice || onboarding}
          canLock={canLock}
          onLock={lockNow}
        />
      )}
      {liveConnects.map((entry) => (
        <AppConnectSheet
          key={entry.request.linkId}
          walletId={entry.walletId}
          linkId={entry.request.linkId}
          returnsTo={entry.request.returnsTo}
          network={network}
          walletConnect={entry.request.walletConnect}
          hidden={entry.hidden}
          onHide={() => hideConnect(entry.request, entry.walletId)}
          onSettled={() => surfaceBackgroundConnect(entry.request, entry.walletId)}
          onClose={() => finishConnect(entry.request.linkId)}
        />
      ))}
      {shown === "openUri" && (
        <SheetErrorBoundary scope="sheet:openUri" onClose={closeDialog}>
          <OpenUriSheet network={network.dirName} />
        </SheetErrorBoundary>
      )}
      {shown === "recoveryPhrase" && (
        <SheetErrorBoundary scope="sheet:recoveryPhrase" resetKeys={[recoveryWallet ?? wallet?.walletId ?? null]} onClose={closeDialog}>
          <RecoveryPhraseSheet walletId={recoveryWallet ?? wallet?.walletId ?? null} onClose={closeDialog} />
        </SheetErrorBoundary>
      )}
      {shown === "mnKeys" && wallet && (
        <SheetErrorBoundary
          scope="sheet:mnKeys"
          resetKeys={[wallet.walletId, mnKeysRole]}
          onReload={() => resetMasternodeKeysQueries(client, wallet.walletId)}
          onClose={closeDialog}
        >
          <MasternodeKeysSheet key={wallet.walletId} walletId={wallet.walletId} watchOnly={wallet.watchOnly} role={mnKeysRole} onClose={closeDialog} />
        </SheetErrorBoundary>
      )}
      {shown === "unlock" && (
        <SheetErrorBoundary scope="sheet:unlock" onClose={closeDialog}>
          <UnlockSheet onClose={closeDialog} />
        </SheetErrorBoundary>
      )}
      {shown === "sync" && (
        <SheetErrorBoundary scope="sheet:sync" resetKeys={[wallet?.walletId ?? null]} onReload={() => resetSyncSheetQueries(client)} onClose={closeDialog}>
          <SyncSheet walletId={wallet?.walletId ?? null} onClose={closeDialog} />
        </SheetErrorBoundary>
      )}
      {shown === "savedLinks" && (
        <SheetErrorBoundary scope="sheet:savedLinks" onClose={closeDialog}>
          <SavedLinksSheet onClose={closeDialog} />
        </SheetErrorBoundary>
      )}
      {onboarding && (
        <SheetErrorBoundary scope="sheet:onboarding" inert={notice || shown === "about"} onClose={noWallet ? null : closeOnboarding}>
          <Onboarding network={network} inert={notice || shown === "about"} onCancel={noWallet ? null : closeOnboarding} onDone={finishOnboarding} />
        </SheetErrorBoundary>
      )}
      {/* In place of the wallet's views, not over them: a locked window holds nothing of the wallet. */}
      {locked && lockShown && <LockScreen network={network} walletId={lastWalletId} covered={forgot || notice || shown === "about"} onForgot={() => ui.set({ forgotPassphrase: true })} />}
      {shown === "about" && (
        <SheetErrorBoundary scope="sheet:about" onClose={closeDialog}>
          <AboutSheet launch={launch} />
        </SheetErrorBoundary>
      )}
      {/* Over the lock screen, and still open once the recovery unlocked the vault (U-02 D11). */}
      {forgot && !onboarding && !notice && (
        <SheetErrorBoundary scope="sheet:forgotPassphrase" onClose={closeForgot}>
          <ForgotPassphraseSheet onClose={closeForgot} />
        </SheetErrorBoundary>
      )}
      {/* Over everything, the lock screen too: the first thing a new install shows. */}
      {notice && (
        <SheetErrorBoundary scope="sheet:preReleaseNotice" onClose={() => setNoticeClosed(true)}>
          <PreReleaseNotice
            onDismiss={() => {
              setNoticeClosed(true);
              void savePrefs(backend, launch, { preReleaseNoticeDismissed: true }).catch(() => undefined);
            }}
          />
        </SheetErrorBoundary>
      )}
    </PictureScope.Provider>
  );
}

/** The native menus' Discreet Mode check and Lock Wallet follow the window, and so does its
 * content protection while a flow that shows or takes a recovery phrase is open (U-02 D15).
 * One call at a time, in order: a stale `secretShown` never lands last (review r1 #2). The
 * shell answers once the protection is in effect, and only then do those flows show their
 * secret part (`protection: "on"`, D27); only the latest call's answer counts. */
function useShellProtection(backend: Backend, discreet: boolean, canLock: boolean, secretShown: boolean) {
  const protectionTries = useUi((s) => s.protectionTries);
  const shellSynced = useRef(Promise.resolve());
  const syncs = useRef(0);
  useEffect(() => {
    const sync = { discreet, canLock, secretShown };
    const call = ++syncs.current;
    if (!secretShown) ui.set({ protection: "off" });
    else if (ui.get().protection !== "on" && ui.get().protection !== "unavailable") ui.set({ protection: "pending" });
    const settle = (protection: "on" | "failed" | "unavailable") => {
      if (secretShown && call === syncs.current) ui.set({ protection });
    };
    shellSynced.current = shellSynced.current.then(() =>
      backend.shellSync(sync).then(
        () => settle("on"),
        (e) => settle(hasCode(e, "app.screen_capture_unavailable") ? "unavailable" : "failed"),
      ),
    );
  }, [backend, discreet, canLock, secretShown, protectionTries]);
}

/** A first run before its network is chosen (#1867): Welcome and the first-run notice, with no
 * network open, so nothing syncs and no network's folder is made until the choice opens one. */
function FirstRun() {
  const backend = useBackend();
  const launch = useLaunch();
  const discreet = useUi((s) => s.discreet);
  const secretShown = useUi((s) => s.secrets > 0);
  useShellProtection(backend, discreet, false, secretShown);
  const [noticeClosed, setNoticeClosed] = useState(false);
  const noticeSaved = useUi((s) => s.prefs.preReleaseNoticeDismissed);
  const notice = !noticeSaved && !noticeClosed;
  return (
    <>
      <SheetErrorBoundary scope="sheet:onboarding" inert={notice} onClose={null}>
        <Onboarding network={launch.network} inert={notice} onCancel={null} onDone={() => undefined} />
      </SheetErrorBoundary>
      {notice && (
        <SheetErrorBoundary scope="sheet:preReleaseNotice" onClose={() => setNoticeClosed(true)}>
          <PreReleaseNotice
            onDismiss={() => {
              setNoticeClosed(true);
              void savePrefs(backend, launch, { preReleaseNoticeDismissed: true }).catch(() => undefined);
            }}
          />
        </SheetErrorBoundary>
      )}
    </>
  );
}

export function App() {
  useThemeAttribute();
  // The whole tree renders again in a new language: the screens' text and the formats that read
  // the locale (`Backend.locale`).
  useLanguageAttributes();
  const choice = useNetworkChoice();
  // Opening the network loads the wallet database; the splash is up meanwhile. A first run opens
  // none until Welcome's Mainnet/Testnet choice (#1867).
  const firstRun = isFirstRun(choice);
  const network = useOpenNetwork(networkOpenAllowed(choice));
  useEffect(() => mark("shell"), []);
  const backend = useBackend();
  useAutomaticUpdateCheck(backend);
  const restartRequired = useModel(updatesModel(backend)).view.kind === "restartRequired";
  // A network switch that failed booted this page again; it says what happened (row 74).
  useEffect(() => {
    const note = takeSwitchNote();
    if (note !== null) showShellToast(note, 8);
  }, []);
  // A network switch covers every page, onboarding and the lock screen until the page boots again
  // or the switch is refused; what is under its card takes no input (row 74).
  const switching = useUi((s) => s.switching) !== null;
  const switchRefusal = useUi((s) => s.switchRefusal);
  const lockGuard = useVaultLockGuard();
  const overdueBlocked = useSyncExternalStore(
    lockGuard ? lockGuard.subscribe : noopSubscribe,
    () => lockGuard?.overdueBlocked ?? false,
    () => false,
  );
  const overdueLockError = useSyncExternalStore(
    lockGuard ? lockGuard.subscribe : noopSubscribe,
    () => lockGuard?.lockError ?? null,
    () => null,
  );
  return (
    <div className="app" data-testid="app-shell">
      <div className="app-under-switch" inert={switching || restartRequired}>
        {overdueBlocked && lockGuard ? (
          overdueLockError ? (
            <BootOverdueLockFallback lockGuard={lockGuard} lockError={overdueLockError} />
          ) : (
            <Splash error={null} retrying={false} onRetry={() => undefined} />
          )
        ) : switchRefusal ? (
          <StoreRefusalScreen refusal={switchRefusal.refusal} recoveryNetwork={switchRefusal.network} retrying={false}
            onReopen={() => void bootAgain()} onBack={() => void bootAgain()} />
        ) : firstRun ? (
          <FirstRun />
        ) : network.isSuccess ? (
          <Shell />
        ) : (
          <Splash error={network.isError ? openFailure(network.error) : null} retrying={network.isFetching} onRetry={() => void network.refetch()} />
        )}
      </div>
      <SwitchingCard />
      <UpdateRestartNotice />
      <ToastHost />
    </div>
  );
}
