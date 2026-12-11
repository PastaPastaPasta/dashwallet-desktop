// The screens and sheets that are not on the launch path, each in its own chunk, so the entry
// chunk holds only what draws the first frame: the shell, the lock screen and onboarding. Home is
// the first to load, while the lock screen is up.
// Each is loaded after the first frame (`preloadScreens`), so a later navigation finds it loaded and
// draws it in the same frame; one opened before its chunk arrives renders nothing for that moment,
// in its own place only (every screen here has its own Suspense boundary).

import { createElement, lazy, Suspense, useState, type ComponentType } from "react";

const loaders: (() => Promise<unknown>)[] = [];

/** `module[key]`, loaded on first render (or by `preloadScreens`), behind its own boundary. */
function screen<M, K extends keyof M>(load: () => Promise<M>, key: K): M[K] {
  let loaded: ComponentType<object> | null = null;
  const loadScreen = () =>
    load().then((m) => {
      loaded = m[key] as unknown as ComponentType<object>;
      return { default: loaded };
    });
  loaders.push(loadScreen);
  const Lazy = lazy(loadScreen);
  // A lazy component suspends on its first render even when its module is in: one blank frame. A
  // screen whose module is in renders it directly; each mount keeps the way it started, so a
  // screen never remounts when its chunk arrives.
  const Wrapped = (props: object) => {
    const [Direct] = useState(() => loaded);
    return Direct ? createElement(Direct, props) : createElement(Suspense, { fallback: null }, createElement(Lazy, props));
  };
  Wrapped.displayName = `Lazy(${String(key)})`;
  return Wrapped as unknown as M[K];
}

// Home, then the pages it reaches in one tap: they load first.
export const Overview = screen(() => import("../screens/Overview"), "Overview");
/** The wallet's own finish of its transfers (it draws nothing): loads with Home. */
export const PendingTransfersDriver = screen(() => import("../screens/UnfinishedTransfersCard"), "PendingTransfersDriver");
export const Transactions = screen(() => import("../screens/Transactions"), "Transactions");
export const PayPage = screen(() => import("../screens/Routes"), "PayPage");
export const ReceivePage = screen(() => import("../screens/Receive"), "ReceivePage");
export const TxDetailSheet = screen(() => import("../screens/TxDetailSheet"), "TxDetailSheet");
export const SourceDetailSheet = screen(() => import("../screens/SourceDetailSheet"), "SourceDetailSheet");
export const MorePage = screen(() => import("../screens/More"), "MorePage");
export const ContactsPage = screen(() => import("../screens/contacts/ContactsPage"), "ContactsPage");
export const JoinDashPayPage = screen(() => import("../screens/dashpay/JoinDashPay"), "JoinDashPayPage");
export const NotificationsPage = screen(() => import("../screens/notifications/Notifications"), "NotificationsPage");
export const NotificationsPopover = screen(() => import("../screens/notifications/Notifications"), "NotificationsPopover");
export const ScanScreen = screen(() => import("../components/ScanScreen"), "ScanScreen");
export const SyncSheet = screen(() => import("../screens/SyncSheet"), "SyncSheet");
export const MyProfilePage = screen(() => import("../screens/dashpay/MyProfile"), "MyProfilePage");
export const SettingsPage = screen(() => import("../screens/settings/SettingsPage"), "SettingsPage");
export const ToolsPage = screen(() => import("../screens/tools/ToolsPage"), "ToolsPage");
export const CoinJoinPage = screen(() => import("../screens/coinjoin/CoinJoinPage"), "CoinJoinPage");
export const DexPage = screen(() => import("../screens/dex/DexPage"), "DexPage");
export const ExplorePage = screen(() => import("../screens/explore/ExplorePage"), "ExplorePage");
export const MarketplacePage = screen(() => import("../screens/marketplace/MarketplacePage"), "MarketplacePage");
export const WalletConnectPage = screen(() => import("../walletconnect/WalletConnectPage"), "WalletConnectPage");
export const MasternodesPage = screen(() => import("../screens/masternodes/MasternodesPage"), "MasternodesPage");
export const MasternodeKeysSheet = screen(() => import("../screens/masternodes/KeysSheet"), "MasternodeKeysSheet");
export const GovernanceStatusItem = screen(() => import("../screens/masternodes/StatusItem"), "GovernanceStatusItem");
export const AppConnectSheet = screen(() => import("../screens/dashpay/AppConnectSheet"), "AppConnectSheet");
export const RecoveryPhraseSheet = screen(() => import("../screens/RecoveryPhrase"), "RecoveryPhraseSheet");
export const SavedLinksSheet = screen(() => import("../screens/SavedLinks"), "SavedLinksSheet");
export const ForgotPassphraseSheet = screen(() => import("../screens/ForgotPassphrase"), "ForgotPassphraseSheet");
// Rendered from the start and shown only once an update waits for a restart: its chunk loads at the
// first render, beside the entry chunk rather than in it.
export const UpdateRestartNotice = screen(() => import("../screens/settings/Updates"), "UpdateRestartNotice");

let preloading = false;

/** Loads every screen above, one after another in this order, off the launch path. A failed load
 * is retried by the screen's own render. */
export function preloadScreens(delayMs = 300) {
  if (preloading) return;
  preloading = true;
  setTimeout(() => {
    void loaders.reduce<Promise<unknown>>((done, load) => done.then(() => load().catch(() => undefined)), Promise.resolve());
  }, delayMs);
}
