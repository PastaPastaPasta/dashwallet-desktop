// Module-level registry for live and hidden App Connect flows so:
// 1. Hiding a hung busy fallback moves the request out of the active queue head (`ui.appConnect`)
//    into a bounded background list (`MAX_BACKGROUND_CONNECTS`) pinned to its original `walletId`.
// 2. Switching wallets or hitting a root ErrorBoundary crash + Try again never loses the wallet
//    pin or replaces the live `ConnectFlow` with a fresh one on another wallet.
// 3. Vault lock, network switch reboot, and wallet removal release hidden native inbox entries
//    via `appConnectDismiss` (`forget`) instead of stranding started entries in the inbox.

import type { Backend } from "../api/backend";
import { ui, type UiState } from "../app/ui";
import { ConnectFlow } from "./connect";

/** Maximum number of hung App Connect requests kept hidden in the background (matches native inbox capacity). */
export const MAX_BACKGROUND_CONNECTS = 8;

export type ConnectRequest = NonNullable<UiState["appConnect"]>;

export interface BackgroundConnectEntry {
  request: ConnectRequest;
  walletId: string;
}

interface LiveFlowEntry {
  backend: Backend;
  flow: ConnectFlow;
  walletId: string;
  onCloseRef: { current: () => void };
  started: boolean;
}

const flows = new Map<string, LiveFlowEntry>();
const pinnedWallets = new Map<string, string>();
let background: BackgroundConnectEntry[] = [];
let activeBackend: Pick<Backend, "appConnectDismiss"> | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

export function subscribeConnectSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBackgroundConnects(): readonly BackgroundConnectEntry[] {
  return background;
}

export function registerConnectBackend(backend: Pick<Backend, "appConnectDismiss">) {
  activeBackend = backend;
}

export function pinConnectWallet(linkId: string, walletId: string) {
  if (!pinnedWallets.has(linkId)) pinnedWallets.set(linkId, walletId);
}

export function pinnedConnectWallet(linkId: string): string | undefined {
  return pinnedWallets.get(linkId);
}

/** Whether `linkId` may be moved into `background` without exceeding `MAX_BACKGROUND_CONNECTS`. */
export function canHideConnect(linkId: string): boolean {
  return background.some((b) => b.request.linkId === linkId) || background.length < MAX_BACKGROUND_CONNECTS;
}

/** Returns the existing live `ConnectFlow` for `linkId` on the same backend (updating its
 * `onClose` callback), or creates a new one without starting network work during render. Call
 * `ensureConnectFlowLoaded(linkId)` from `useEffect` to load the sheet once. */
export function getOrCreateConnectFlow(
  backend: Backend,
  walletId: string,
  linkId: string,
  returnsTo: string | null,
  onClose: () => void,
): ConnectFlow {
  activeBackend = backend;
  pinConnectWallet(linkId, walletId);
  const existing = flows.get(linkId);
  if (existing && existing.backend === backend) {
    existing.onCloseRef.current = onClose;
    return existing.flow;
  }
  const onCloseRef = { current: onClose };
  const flow = new ConnectFlow(backend, walletId, linkId, returnsTo, () => onCloseRef.current());
  flows.set(linkId, { backend, flow, walletId, onCloseRef, started: false });
  return flow;
}

/** Starts `flow.load()` at most once per live flow (idempotent across StrictMode and root retries). */
export function ensureConnectFlowLoaded(linkId: string) {
  const entry = flows.get(linkId);
  if (!entry || entry.started) return;
  entry.started = true;
  void entry.flow.load();
}

/** Moves a hung busy request into the bounded background list, pinned to its original wallet. */
export function hideConnectEntry(request: ConnectRequest, walletId: string): boolean {
  pinConnectWallet(request.linkId, walletId);
  if (background.some((b) => b.request.linkId === request.linkId)) return true;
  if (background.length >= MAX_BACKGROUND_CONNECTS) return false;
  const pinnedRequest: ConnectRequest = request.walletId ? request : { ...request, walletId };
  background = [...background, { request: pinnedRequest, walletId }];
  notify();
  return true;
}

/** Removes `linkId` from the background list once it has been promoted back to the active sheet
 * (keeping its live `ConnectFlow` and wallet pin intact until closed). */
export function unhideConnectEntry(linkId: string) {
  if (!background.some((b) => b.request.linkId === linkId)) return;
  background = background.filter((b) => b.request.linkId !== linkId);
  notify();
}

/** Cleans up all renderer state for `linkId` once its sheet closes normally. */
export function finishConnectEntry(linkId: string) {
  flows.delete(linkId);
  pinnedWallets.delete(linkId);
  if (background.some((b) => b.request.linkId === linkId)) {
    background = background.filter((b) => b.request.linkId !== linkId);
    notify();
  }
}

/** Drops a hidden or orphaned entry and releases its native inbox slot via `appConnectDismiss`
 * (`forget`), which removes started entries cleanly rather than failing with `connect.answered`. */
export async function releaseConnectEntry(
  backend: Pick<Backend, "appConnectDismiss"> | null | undefined,
  linkId: string,
): Promise<void> {
  const live = flows.get(linkId);
  if (live) {
    live.flow.grants.cancel();
    flows.delete(linkId);
  }
  pinnedWallets.delete(linkId);
  if (background.some((b) => b.request.linkId === linkId)) {
    background = background.filter((b) => b.request.linkId !== linkId);
    notify();
  }
  const { appConnectQueue } = ui.get();
  if (appConnectQueue.some((q) => q.linkId === linkId)) {
    ui.set({ appConnectQueue: appConnectQueue.filter((q) => q.linkId !== linkId) });
  }
  const api = backend ?? activeBackend;
  if (api && typeof api.appConnectDismiss === "function") {
    await api.appConnectDismiss(linkId).catch(() => undefined);
  }
}

/** Releases every hidden background App Connect entry (called on vault lock and before a network
 * switch / window reload so started entries are never stranded in the native inbox). */
export async function releaseAllBackgroundConnects(
  backend?: Pick<Backend, "appConnectDismiss"> | null,
): Promise<void> {
  const api = backend ?? activeBackend;
  const ids = [...new Set(background.map((b) => b.request.linkId))];
  if (ids.length === 0) return;
  await Promise.allSettled(ids.map((id) => releaseConnectEntry(api, id)));
}

/** Tests: clears every live flow, wallet pin and background entry. */
export function resetConnectSession() {
  for (const entry of flows.values()) entry.flow.grants.cancel();
  flows.clear();
  pinnedWallets.clear();
  activeBackend = null;
  if (background.length > 0) {
    background = [];
    notify();
  }
}
