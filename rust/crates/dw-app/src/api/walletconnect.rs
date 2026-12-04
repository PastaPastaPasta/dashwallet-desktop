//! Experimental WalletConnect v2 wallet commands and relay host (testnet only).
//!
//! Raw dapp payloads are decoded and validated in `dw-walletconnect` before
//! anything crosses IPC. No command signs dapp data. `dashevo_getIdentities`
//! returns public identity ids and DPNS usernames only; `dashevo_appConnect`
//! enters the existing `ConnectLinks` inbox and `AppConnectSheet` with its
//! return channel bound to the WalletConnect JSON-RPC request.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
#[cfg(not(unix))]
use std::io::{Read as _, Write as _};
use std::path::Path;
#[cfg(any(test, not(unix)))]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use dw_engine::{DashNetwork, NetworkSession, WalletId};
use dw_vault::LockState;
use dw_walletconnect::{
    AppConnectParams, AppConnectResult, ClientConfig, GetIdentitiesResult, IdentityInfo,
    METHOD_APP_CONNECT, METHOD_GET_IDENTITIES, PersistedState, SessionProposal, SessionSummary,
    VerifyStatus, WC_ERR_EXPIRED, WC_ERR_UNSUPPORTED_METHODS, WC_ERR_USER_REJECTED, WalletConnectClient,
    WalletEvent, validate_proposal,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use ts_rs::TS;

use crate::bridge::AppEvent;
use crate::dto::platform::LockProgress;
use crate::dto::{LockStateName, cap_text};
use crate::error::AppError;
use crate::ipc::commands;
use crate::settings;
use crate::shell::links::{ConnectOutcome, Inbox};
use crate::shell::{Shell, ShellEvent};
use crate::state::{AppState, parse_wallet_id};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

const STATE_DIR: &str = "walletconnect";
const LEGACY_STATE_FILE: &str = "state.sealed";
const SEAL_PURPOSE: &str = "walletconnect.v1";
const MAX_STATE_BYTES: u64 = 2 * 1024 * 1024;
const APP_CONNECT_TIMEOUT: Duration = Duration::from_secs(300);
const APP_CONNECT_DEADLINE_MARGIN_SECS: u64 = 30;
const CHANGED_COALESCE_WINDOW: Duration = Duration::from_millis(100);
const SESSION_REQUEST_RATE_WINDOW: Duration = Duration::from_secs(60);
const SESSION_REQUEST_RATE_MAX: usize = 4;
const WC_ERR_RATE_LIMITED: i64 = -32000;
const REVEAL_MIN_INTERVAL: Duration = Duration::from_secs(3);
const RECONNECT_BASE_DELAY: Duration = Duration::from_secs(1);
const RECONNECT_MAX_DELAY: Duration = Duration::from_secs(30);
const RECONNECT_MAX_ATTEMPTS: u32 = 8;
const DENIAL_GRACE: Duration = Duration::from_secs(2);
/// How long a disconnect waits to reach the relay, so the dapp can be told,
/// before it removes the session anyway.
const DISCONNECT_CONNECT_WAIT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WalletConnectVerifyStatus {
    Unverified,
    Verified,
    DomainMismatch,
    Scam,
}

impl From<VerifyStatus> for WalletConnectVerifyStatus {
    fn from(v: VerifyStatus) -> Self {
        match v {
            VerifyStatus::Unverified => Self::Unverified,
            VerifyStatus::Verified => Self::Verified,
            VerifyStatus::DomainMismatch => Self::DomainMismatch,
            VerifyStatus::Scam => Self::Scam,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WalletConnectStatus {
    pub enabled: bool,
    pub configured: bool,
    pub network_supported: bool,
    pub active: bool,
    pub persistence_blocked: bool,
    /// The last change could not be saved: a disconnected dapp may come back
    /// after a restart until a save succeeds.
    pub save_failed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WalletConnectPairing {
    pub topic: String,
    pub relay_protocol: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WalletConnectProposal {
    pub handle: String,
    pub id: String,
    pub pairing_topic: String,
    pub name: String,
    pub description: String,
    pub url: String,
    pub icon: Option<String>,
    pub verify_status: WalletConnectVerifyStatus,
    pub chains: Vec<String>,
    pub methods: Vec<String>,
    #[ts(type = "number")]
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WalletConnectSession {
    pub topic: String,
    pub name: String,
    pub description: String,
    pub url: String,
    pub icon: Option<String>,
    #[ts(type = "number")]
    pub expiry: u64,
    pub chains: Vec<String>,
    pub methods: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct SealedEnvelope {
    version: u32,
    sealed: String,
}

/// Coalesces bursts of [`ShellEvent::WalletConnectChanged`] notifications so
/// relay/dapp floods cannot spam the webview IPC event bus.
struct ChangedCoalescer {
    dirty: Arc<AtomicBool>,
    notify: Arc<Notify>,
    abort: tokio::task::AbortHandle,
}

impl ChangedCoalescer {
    fn new(emit_shell: Arc<dyn Fn(ShellEvent) + Send + Sync>, window: Duration) -> Self {
        let dirty = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        let dirty_task = Arc::clone(&dirty);
        let notify_task = Arc::clone(&notify);
        let task = tokio::spawn(async move {
            loop {
                notify_task.notified().await;
                if !dirty_task.swap(false, Ordering::AcqRel) {
                    continue;
                }
                emit_shell(ShellEvent::WalletConnectChanged);
                tokio::time::sleep(window).await;
                if dirty_task.load(Ordering::Acquire) {
                    notify_task.notify_one();
                }
            }
        });
        Self {
            dirty,
            notify,
            abort: task.abort_handle(),
        }
    }

    fn mark_changed(&self) {
        if !self.dirty.swap(true, Ordering::AcqRel) {
            self.notify.notify_one();
        }
    }

    fn abort(&self) {
        self.abort.abort();
    }
}

impl Drop for ChangedCoalescer {
    fn drop(&mut self) {
        self.abort.abort();
    }
}

/// Per-session, per-method sliding-window rate limiter for WalletConnect
/// session requests (`dashevo_getIdentities`, `dashevo_appConnect`).
struct SessionRequestRateLimiter {
    window: Duration,
    max_per_window: usize,
    hits: StdMutex<HashMap<(String, &'static str), VecDeque<Instant>>>,
}

impl SessionRequestRateLimiter {
    fn new(window: Duration, max_per_window: usize) -> Self {
        Self {
            window,
            max_per_window,
            hits: StdMutex::new(HashMap::new()),
        }
    }

    fn allow(&self, session_topic: &str, method: &'static str, now: Instant) -> bool {
        let mut map = self.hits.lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry((session_topic.to_owned(), method)).or_default();
        while let Some(&oldest) = entry.front() {
            if now.saturating_duration_since(oldest) >= self.window {
                entry.pop_front();
            } else {
                break;
            }
        }
        if entry.len() >= self.max_per_window {
            return false;
        }
        entry.push_back(now);
        true
    }

    fn clear_session(&self, session_topic: &str) {
        self.hits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(topic, _), _| topic != session_topic);
    }

    fn clear_all(&self) {
        self.hits.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// Throttles window `reveal()` calls so repeated dapp prompts cannot steal focus
/// continuously.
struct RevealThrottle {
    min_interval: Duration,
    last: StdMutex<Option<Instant>>,
}

impl RevealThrottle {
    fn new(min_interval: Duration) -> Self {
        Self {
            min_interval,
            last: StdMutex::new(None),
        }
    }

    fn try_reveal(&self, now: Instant, reveal: &dyn Fn()) -> bool {
        let mut guard = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = *guard
            && now.saturating_duration_since(prev) < self.min_interval
        {
            return false;
        }
        *guard = Some(now);
        drop(guard);
        reveal();
        true
    }
}

struct LiveWalletConnect {
    client: WalletConnectClient,
    pump_abort: tokio::task::AbortHandle,
    changed: Arc<ChangedCoalescer>,
    /// Wallets whose saved file could not be opened; saves leave it alone.
    persistence_blocked: Arc<StdMutex<HashSet<WalletId>>>,
    /// The network session this client was restored for; a session closed
    /// and reopened over the same directory is a different one.
    session: Weak<NetworkSession>,
    reconnect: Arc<StdMutex<Option<tokio::task::AbortHandle>>>,
}

impl LiveWalletConnect {
    fn serves(&self, session: &NetworkSession) -> bool {
        std::ptr::eq(self.session.as_ptr(), session)
    }

    fn abort_tasks(&self) {
        self.pump_abort.abort();
        self.changed.abort();
        if let Some(task) = self.reconnect.lock().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
    }
}

/// Process-wide WalletConnect host owned by [`AppState`].
pub(crate) struct WalletConnectHost {
    live: AsyncMutex<Option<LiveWalletConnect>>,
    shell: Arc<Shell>,
    emit_shell: Arc<dyn Fn(ShellEvent) + Send + Sync>,
    reveal: Arc<dyn Fn() + Send + Sync>,
    request_limiter: Arc<SessionRequestRateLimiter>,
    reveal_throttle: Arc<RevealThrottle>,
    save_lock: Arc<AsyncMutex<()>>,
    save_failed: Arc<AtomicBool>,
    resume_hook: std::sync::OnceLock<Arc<dyn Fn() + Send + Sync>>,
    denial_grace: Duration,
}

impl WalletConnectHost {
    pub(crate) fn new(
        shell: Arc<Shell>,
        emit_shell: Arc<dyn Fn(ShellEvent) + Send + Sync>,
        reveal: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            live: AsyncMutex::new(None),
            shell,
            emit_shell,
            reveal,
            request_limiter: Arc::new(SessionRequestRateLimiter::new(
                SESSION_REQUEST_RATE_WINDOW,
                SESSION_REQUEST_RATE_MAX,
            )),
            reveal_throttle: Arc::new(RevealThrottle::new(REVEAL_MIN_INTERVAL)),
            save_lock: Arc::default(),
            save_failed: Arc::new(AtomicBool::new(false)),
            resume_hook: std::sync::OnceLock::new(),
            denial_grace: DENIAL_GRACE,
        }
    }

    /// Installs the callback the engine observer runs after the vault unlocks,
    /// so saved sessions come back without the WalletConnect page.
    pub(crate) fn set_resume_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.resume_hook.set(hook);
    }

    /// Restores saved sessions and connects the relay when WalletConnect is
    /// eligible (flag on, testnet, vault open, configured). Silent otherwise.
    pub(crate) async fn resume(&self, state: &AppState) {
        let Ok(session) = state.session().await else {
            return;
        };
        let Ok(client) = self.ensure_client(state, &session).await else {
            return;
        };
        if client.has_topics().await
            && client.connect().await.is_err()
            && let Some(slot) = self.reconnect_slot(&client).await
        {
            spawn_reconnect(&slot, &client);
        }
    }

    async fn reconnect_slot(
        &self,
        client: &WalletConnectClient,
    ) -> Option<Arc<StdMutex<Option<tokio::task::AbortHandle>>>> {
        self.live
            .lock()
            .await
            .as_ref()
            .filter(|l| l.client.same_client(client))
            .map(|l| Arc::clone(&l.reconnect))
    }

    pub(crate) async fn on_vault_locked(&self) {
        self.stop_and_clear().await;
    }

    pub(crate) async fn on_network_closed(&self) {
        self.stop_and_clear().await;
    }

    /// Non-blocking engine-event hook wired into [`crate::bridge::TauriSink`]:
    /// clears the live WalletConnect relay and in-memory keys on any vault lock
    /// (including auto-lock via `lock_vault_sync`, console `walletlock`, and
    /// revoking vault ops) or session close without blocking the engine thread.
    pub(crate) fn observe_engine_event(self: &Arc<Self>, event: &AppEvent) {
        if matches!(
            event,
            AppEvent::VaultLockState {
                state: LockStateName::Unlocked | LockStateName::Unencrypted,
                ..
            } | AppEvent::SessionOpened { .. }
        ) && let Some(hook) = self.resume_hook.get()
        {
            hook();
        }
        let should_clear = match event {
            AppEvent::VaultLockState { state, .. } => {
                !matches!(state, LockStateName::Unlocked | LockStateName::Unencrypted)
            }
            AppEvent::LockProgress {
                progress: LockProgress::Done { .. },
                ..
            }
            | AppEvent::SessionClosed { .. } => true,
            _ => false,
        };
        if should_clear {
            let host = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                host.clear_unless_reopened().await;
            });
        }
    }

    pub(crate) async fn sync_settings(&self, state: &AppState) {
        let on = PLATFORM_SUPPORTED
            && state.window_network() == DashNetwork::Testnet
            && settings::read(&state.data_root)
                .wallet_connect_networks
                .iter()
                .any(|n| n == "testnet");
        if on {
            if let Some(hook) = self.resume_hook.get() {
                hook();
            }
        } else {
            self.stop_and_clear().await;
        }
    }

    async fn stop_and_clear(&self) {
        let mut guard = self.live.lock().await;
        self.retire(guard.take()).await;
    }

    /// Like [`Self::stop_and_clear`], but keeps a client whose session is open
    /// with its encrypted vault unlocked again by the time this runs, so a
    /// late clear queued by a lock never retires the client an unlock resumed.
    async fn clear_unless_reopened(&self) {
        let mut guard = self.live.lock().await;
        if guard
            .as_ref()
            .and_then(|live| live.session.upgrade())
            .is_some_and(|session| {
                session.is_open() && session.vault().status().state == LockState::Unlocked
            })
        {
            return;
        }
        self.retire(guard.take()).await;
    }

    /// Tears down `prev` while the caller holds `live`, so no replacement
    /// client can be installed until its requests are declined and cleared.
    async fn retire(&self, prev: Option<LiveWalletConnect>) {
        if let Some(live) = &prev {
            live.abort_tasks();
            let links = &self.shell.inbox.connect;
            live.client
                .decline_pending_requests(
                    WC_ERR_USER_REJECTED,
                    "User rejected",
                    self.denial_grace,
                    |topic, id| links.walletconnect_started(topic, id),
                )
                .await;
            live.client.clear_memory().await;
        }
        self.request_limiter.clear_all();
        self.shell.inbox.decline_walletconnect(None);
    }

    /// Runs `reserve` while a WalletConnect App Connect request can still be
    /// approved (it waits for a reply with more than the margin left before its
    /// deadline), ordered against the client's removal of that request.
    /// `None` when it can no longer be approved.
    pub(crate) async fn reserve_live_request<R>(
        &self,
        topic: &str,
        request_id: u64,
        reserve: impl FnOnce() -> R,
    ) -> Option<R> {
        let client = self.live.lock().await.as_ref().map(|l| l.client.clone())?;
        client
            .reserve_live_request(topic, request_id, APP_CONNECT_DEADLINE_MARGIN_SECS, reserve)
            .await
    }

    async fn is_persistence_blocked(&self, session: &NetworkSession) -> bool {
        let guard = self.live.lock().await;
        if let Some(live) = guard.as_ref()
            && live.serves(session)
        {
            return !blocked_wallets(&live.persistence_blocked).is_empty();
        }
        drop(guard);
        load_sealed_state(session).map_or(true, |loaded| !loaded.blocked.is_empty())
    }

    async fn reset_saved_sessions(&self, session: &Arc<NetworkSession>) -> Result<(), AppError> {
        let _saving = self.save_lock.lock().await;
        remove_state_files(session, &wallet_ids(session)?).map_err(|e| {
            AppError::invalid_argument(format!("could not remove saved WalletConnect state: {e}"))
        })?;
        let guard = self.live.lock().await;
        if let Some(live) = guard.as_ref()
            && live.serves(session)
        {
            live.persistence_blocked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            save_snapshot_locked(&HashSet::new(), &self.save_failed, &live.client, session).await?;
            live.changed.mark_changed();
        } else {
            (self.emit_shell)(ShellEvent::WalletConnectChanged);
        }
        Ok(())
    }

    async fn ensure_client(
        &self,
        state: &AppState,
        session: &Arc<NetworkSession>,
    ) -> Result<WalletConnectClient, AppError> {
        let mut guard = self.live.lock().await;
        if !PLATFORM_SUPPORTED
            || state.window_network() != DashNetwork::Testnet
            || !session.is_open()
            || !matches!(session.network(), DashNetwork::Testnet)
            || !is_flag_enabled(&state.data_root)
            || !is_vault_open(session)
        {
            return Err(AppError::invalid_argument(
                "WalletConnect is not available right now.",
            ));
        }
        let config = ClientConfig::from_env(true);
        if !config.is_configured() {
            return Err(AppError::invalid_argument(
                "WalletConnect is not configured",
            ));
        }
        if let Some(live) = guard.as_ref() {
            if live.serves(session) && live.client.is_enabled().await {
                return Ok(live.client.clone());
            }
            self.retire(guard.take()).await;
        }

        let loaded = load_sealed_state(session)?;
        let is_blocked = !loaded.blocked.is_empty();
        if is_blocked {
            tracing::warn!(
                "saved WalletConnect state could not be loaded; refusing to overwrite it"
            );
        }
        let persistence_blocked = Arc::new(StdMutex::new(loaded.blocked));
        let (client, mut events) = WalletConnectClient::new(config, Some(loaded.state))
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;

        let changed = Arc::new(ChangedCoalescer::new(
            Arc::clone(&self.emit_shell),
            CHANGED_COALESCE_WINDOW,
        ));
        if is_blocked {
            changed.mark_changed();
        }
        let client_for_pump = client.clone();
        let session_for_pump = Arc::clone(session);
        let shell_for_pump = Arc::clone(&state.shell);
        let data_root = state.data_root.clone();
        let emit_shell = Arc::clone(&self.emit_shell);
        let reveal = Arc::clone(&self.reveal);
        let changed_for_pump = Arc::clone(&changed);
        let blocked_for_pump = Arc::clone(&persistence_blocked);
        let limiter_for_pump = Arc::clone(&self.request_limiter);
        let reveal_throttle_for_pump = Arc::clone(&self.reveal_throttle);
        let save_lock_for_pump = Arc::clone(&self.save_lock);
        let save_failed_for_pump = Arc::clone(&self.save_failed);
        let reconnect: Arc<StdMutex<Option<tokio::task::AbortHandle>>> = Arc::default();
        let reconnect_for_pump = Arc::clone(&reconnect);

        let pump = tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    WalletEvent::ProposalReceived(_)
                    | WalletEvent::ProposalAutoRejected { .. }
                    | WalletEvent::TamperedEnvelope { .. } => {
                        changed_for_pump.mark_changed();
                    }
                    WalletEvent::RelayDisconnected => {
                        spawn_reconnect(&reconnect_for_pump, &client_for_pump);
                        changed_for_pump.mark_changed();
                    }
                    WalletEvent::SessionDeleted { topic } => {
                        shell_for_pump.inbox.decline_walletconnect(Some(&topic));
                        limiter_for_pump.clear_session(&topic);
                        let _ = save_snapshot(
                            &save_lock_for_pump,
                            &save_failed_for_pump,
                            &client_for_pump,
                            &session_for_pump,
                            &blocked_for_pump,
                        )
                        .await;
                        changed_for_pump.mark_changed();
                    }
                    WalletEvent::SessionSettled(_) | WalletEvent::StateChanged => {
                        let _ = save_snapshot(
                            &save_lock_for_pump,
                            &save_failed_for_pump,
                            &client_for_pump,
                            &session_for_pump,
                            &blocked_for_pump,
                        )
                        .await;
                        changed_for_pump.mark_changed();
                    }
                    WalletEvent::SessionRequest(req) => {
                        handle_session_request(
                            &client_for_pump,
                            &session_for_pump,
                            &shell_for_pump,
                            &data_root,
                            &emit_shell,
                            &reveal,
                            &limiter_for_pump,
                            &reveal_throttle_for_pump,
                            req,
                        )
                        .await;
                    }
                }
            }
        });

        *guard = Some(LiveWalletConnect {
            client: client.clone(),
            pump_abort: pump.abort_handle(),
            changed,
            persistence_blocked,
            session: Arc::downgrade(session),
            reconnect,
        });
        Ok(client)
    }

    async fn persist(&self, session: &Arc<NetworkSession>) -> Result<(), AppError> {
        let target = self
            .live
            .lock()
            .await
            .as_ref()
            .map(|l| (l.client.clone(), Arc::clone(&l.persistence_blocked)));
        match target {
            Some((client, blocked)) => {
                save_snapshot(&self.save_lock, &self.save_failed, &client, session, &blocked).await
            }
            None => Ok(()),
        }
    }

    /// Saves the state without `topic` to its wallet's file before the client
    /// forgets it, so the disconnect is on disk before any relay wait a lock
    /// could interrupt and no other wallet's save can refuse it. A
    /// save that was published but not synced still forgets the session and
    /// marks the save failed, so a retry syncs the state without it.
    async fn disconnect(
        &self,
        session: &Arc<NetworkSession>,
        client: &WalletConnectClient,
        topic: &str,
    ) -> Result<(), AppError> {
        let _ = tokio::time::timeout(DISCONNECT_CONNECT_WAIT, client.connect()).await;
        let _saving = self.save_lock.lock().await;
        let blocked = self
            .live
            .lock()
            .await
            .as_ref()
            .map(|l| blocked_wallets(&l.persistence_blocked))
            .unwrap_or_default();
        let owner = client.session_wallet_id(topic).await;
        client
            .disconnect_session_saved(topic, |after| {
                let saved = wallet_ids(session).and_then(|wallets| {
                    match wallets.iter().find(|w| owner == Some(hex::encode(w.0))) {
                        Some(wallet) => save_wallet_state(session, &blocked, wallet, after),
                        None => Ok(dw_fs::Replaced::Durable),
                    }
                });
                if let Ok(dw_fs::Replaced::Unsynced(e)) = &saved {
                    tracing::warn!(error = %e, "a WalletConnect disconnect was saved but not synced");
                }
                if !matches!(saved, Ok(dw_fs::Replaced::Durable)) {
                    self.save_failed.store(true, Ordering::Release);
                }
                saved.map(drop).map_err(|e| e.message)
            })
            .await
            .map_err(|e| match e {
                dw_walletconnect::Error::Storage(message) => AppError::invalid_argument(format!(
                    "the app was not disconnected, because the change could not be saved: {message}"
                )),
                e => AppError::invalid_argument(e.to_string()),
            })
    }

    fn save_failed(&self) -> bool {
        self.save_failed.load(Ordering::Acquire)
    }

    /// Deletes the saved sessions of `wallet` once it is removed, and
    /// disconnects its live ones without waiting for the relay.
    pub(crate) async fn wallet_removed(&self, session: &NetworkSession, wallet: WalletId) {
        if !PLATFORM_SUPPORTED {
            return;
        }
        let _saving = self.save_lock.lock().await;
        if let Err(e) = remove_state_file(session, &state_file(&wallet)) {
            tracing::warn!(error = %e, "could not delete a removed wallet's WalletConnect sessions");
        }
        let Some(client) = self.live.lock().await.as_ref().map(|live| {
            live.persistence_blocked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&wallet);
            live.client.clone()
        }) else {
            return;
        };
        let owner = hex::encode(wallet.0);
        for s in client.sessions().await.unwrap_or_default() {
            if s.wallet_id.as_deref() == Some(owner.as_str()) {
                let client = client.clone();
                tokio::spawn(async move {
                    let _ = client.disconnect_session(&s.topic).await;
                });
            }
        }
    }
}

fn blocked_wallets(blocked: &StdMutex<HashSet<WalletId>>) -> HashSet<WalletId> {
    blocked.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn reconnect_delay(attempt: u32) -> Option<Duration> {
    (attempt < RECONNECT_MAX_ATTEMPTS).then(|| {
        RECONNECT_BASE_DELAY
            .saturating_mul(1 << attempt.min(16))
            .min(RECONNECT_MAX_DELAY)
    })
}

/// Starts one bounded reconnect loop unless one is already running. It stops
/// once connected, when the client is cleared or disabled, or when no topic
/// needs the relay.
fn spawn_reconnect(
    slot: &StdMutex<Option<tokio::task::AbortHandle>>,
    client: &WalletConnectClient,
) {
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_some_and(|task| !task.is_finished()) {
        return;
    }
    let client = client.clone();
    let task = tokio::spawn(async move {
        let mut attempt = 0;
        while let Some(delay) = reconnect_delay(attempt) {
            tokio::time::sleep(delay).await;
            if !client.is_enabled().await || !client.has_topics().await {
                return;
            }
            match client.connect().await {
                Ok(()) | Err(dw_walletconnect::Error::Disabled)
                | Err(dw_walletconnect::Error::MissingProjectId) => return,
                Err(e) => tracing::debug!("WalletConnect reconnect attempt failed: {e}"),
            }
            attempt += 1;
        }
        tracing::warn!("WalletConnect relay reconnect gave up after {RECONNECT_MAX_ATTEMPTS} attempts");
    });
    *slot = Some(task.abort_handle());
}

async fn save_snapshot(
    save_lock: &AsyncMutex<()>,
    save_failed: &AtomicBool,
    client: &WalletConnectClient,
    session: &NetworkSession,
    blocked: &StdMutex<HashSet<WalletId>>,
) -> Result<(), AppError> {
    let _saving = save_lock.lock().await;
    save_snapshot_locked(&blocked_wallets(blocked), save_failed, client, session).await
}

async fn save_snapshot_locked(
    blocked: &HashSet<WalletId>,
    save_failed: &AtomicBool,
    client: &WalletConnectClient,
    session: &NetworkSession,
) -> Result<(), AppError> {
    let Some(snap) = client.snapshot_if_enabled().await else {
        return Ok(());
    };
    let saved = save_sealed_state(session, blocked, &snap).and_then(|replaced| {
        replaced
            .durable()
            .map_err(|e| AppError::invalid_argument(format!("walletconnect state: {e}")))
    });
    if let Err(e) = &saved {
        tracing::warn!(error = %e.message, "could not save WalletConnect state");
    }
    save_failed.store(saved.is_err(), Ordering::Release);
    saved
}

fn sanitize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return String::new();
    }
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        return String::new();
    };
    let safe_scheme = match parsed.scheme() {
        "https" => true,
        "http" => matches!(parsed.host_str(), Some("localhost" | "127.0.0.1")),
        _ => false,
    };
    if !safe_scheme || !parsed.username().is_empty() || parsed.password().is_some() {
        return String::new();
    }
    cap_text(parsed.as_str().to_owned(), 256)
}

fn sanitize_icon(icons: &[String]) -> Option<String> {
    icons.iter().find_map(|icon| {
        let s = sanitize_url(icon);
        (!s.is_empty()).then_some(s)
    })
}

fn is_unicode_format(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061C}'
            | '\u{06DD}'
            | '\u{070F}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08E2}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{110BD}'
            | '\u{110CD}'
            | '\u{13430}'..='\u{1343F}'
            | '\u{1BCA0}'..='\u{1BCA3}'
            | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0001}'
            | '\u{E0020}'..='\u{E007F}'
    )
}

fn clean_text(raw: &str, max_bytes: usize) -> String {
    let filtered: String = raw
        .chars()
        .filter(|&c| !is_unicode_format(c))
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cap_text(filtered.trim().to_owned(), max_bytes)
}

fn proposal_dto(p: &SessionProposal) -> Option<WalletConnectProposal> {
    let plan = validate_proposal(p, dw_walletconnect::unix_seconds()).ok()?;
    Some(WalletConnectProposal {
        handle: p.handle.to_string(),
        id: p.id.to_string(),
        pairing_topic: p.pairing_topic.clone(),
        name: clean_text(&p.proposer.metadata.name, 128),
        description: clean_text(&p.proposer.metadata.description, 512),
        url: sanitize_url(&p.proposer.metadata.url),
        icon: sanitize_icon(&p.proposer.metadata.icons),
        verify_status: p.verify_status.into(),
        chains: plan.chains(),
        methods: plan.methods(),
        expires_at: p.expiry_timestamp,
    })
}

fn session_dto(s: &SessionSummary) -> WalletConnectSession {
    let mut chains = Vec::new();
    let mut methods = Vec::new();
    for ns in s.namespaces.values() {
        for c in &ns.chains {
            if !chains.contains(c) {
                chains.push(c.clone());
            }
        }
        for m in &ns.methods {
            if !methods.contains(m) {
                methods.push(m.clone());
            }
        }
    }
    WalletConnectSession {
        topic: s.topic.clone(),
        name: clean_text(&s.peer.name, 128),
        description: clean_text(&s.peer.description, 512),
        url: sanitize_url(&s.peer.url),
        icon: sanitize_icon(&s.peer.icons),
        expiry: s.expiry,
        chains,
        methods,
    }
}

/// Off on Windows, where the state folder is checked by path and its ACLs are
/// not, so another account could redirect the saved-session files.
const PLATFORM_SUPPORTED: bool = cfg!(not(windows));

fn is_flag_enabled(data_root: &Path) -> bool {
    settings::read(data_root)
        .wallet_connect_networks
        .iter()
        .any(|n| n == "testnet")
}

fn is_vault_open(session: &NetworkSession) -> bool {
    matches!(
        session.vault().status().state,
        LockState::Unlocked | LockState::Unencrypted
    )
}

async fn active(state: &AppState) -> Result<Arc<NetworkSession>, AppError> {
    if !PLATFORM_SUPPORTED {
        return Err(AppError::invalid_argument(
            "WalletConnect is not available right now.",
        ));
    }
    if state.window_network() != DashNetwork::Testnet {
        return Err(AppError::invalid_argument(
            "WalletConnect is available on testnet only.",
        ));
    }
    if !is_flag_enabled(&state.data_root) {
        return Err(AppError::invalid_argument(
            "Enable experimental WalletConnect in Settings first.",
        ));
    }
    if !ClientConfig::from_env(true).is_configured() {
        return Err(AppError::invalid_argument(
            "WalletConnect is not configured",
        ));
    }
    let session = state.session().await?;
    if !matches!(session.network(), DashNetwork::Testnet) {
        return Err(AppError::invalid_argument(
            "WalletConnect is available on testnet only.",
        ));
    }
    if !is_vault_open(&session) {
        return Err(AppError::invalid_argument(
            "Unlock the wallet to use WalletConnect.",
        ));
    }
    Ok(session)
}

fn state_file(wallet: &WalletId) -> String {
    format!("state-{}.sealed", hex::encode(wallet.0))
}

#[cfg(test)]
fn state_path(session: &NetworkSession, wallet: &WalletId) -> PathBuf {
    session.data_dir().join(STATE_DIR).join(state_file(wallet))
}

/// The app-owned WalletConnect directory, opened once without following a
/// symlink at its name and refused unless it is an owner-only directory; every
/// read, write and removal then goes through that open directory, so swapping
/// the folder for a link afterwards cannot move them outside the network's
/// data folder. `create` makes it 0700 when missing; otherwise a missing one
/// is `NotFound`.
#[cfg(unix)]
fn open_state_dir(session: &NetworkSession, create: bool) -> std::io::Result<dw_fs::PrivateCacheDir> {
    dw_fs::PrivateCacheDir::open(&session.data_dir().join(STATE_DIR), create)
}

#[cfg(test)]
thread_local! {
    /// Makes this thread's state writes report a failed directory sync.
    static FAIL_DIR_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn write_state_file(
    session: &NetworkSession,
    name: &str,
    bytes: &[u8],
) -> std::io::Result<dw_fs::Replaced> {
    use std::sync::atomic::AtomicU64;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let tmp = format!(
        "{name}.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    #[cfg(unix)]
    {
        let replaced = open_state_dir(session, true)?.replace_file(&tmp, name, bytes)?;
        #[cfg(test)]
        if FAIL_DIR_SYNC.get() {
            return Ok(dw_fs::Replaced::Unsynced(std::io::Error::other(
                "injected directory sync failure",
            )));
        }
        Ok(replaced)
    }
    #[cfg(not(unix))]
    {
        let dir = state_dir(session, true)?;
        let tmp = dir.join(tmp);
        let written = (|| {
            let mut file = dw_fs::create_new_owner_only(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            dw_fs::rename_write_through(&tmp, &dir.join(name), true)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written.map(|()| dw_fs::Replaced::Durable)
    }
}

/// A saved state file's bytes; `NotFound` when the folder or file is
/// missing, `InvalidData` when it is empty or larger than the loader takes.
fn read_state_file(session: &NetworkSession, name: &str) -> std::io::Result<Vec<u8>> {
    #[cfg(unix)]
    {
        match open_state_dir(session, false)?.read_file_checked(name, MAX_STATE_BYTES)? {
            dw_fs::CacheRead::Hit(bytes, _) => Ok(bytes),
            dw_fs::CacheRead::InvalidSize(_) => Err(std::io::Error::new(
                ErrorKind::InvalidData,
                "WalletConnect state has an invalid size",
            )),
        }
    }
    #[cfg(not(unix))]
    {
        let file = dw_fs::open_owner_only(&state_dir(session, false)?.join(name))?;
        let mut raw = Vec::new();
        file.take(MAX_STATE_BYTES + 1).read_to_end(&mut raw)?;
        if raw.is_empty() || raw.len() as u64 > MAX_STATE_BYTES {
            return Err(std::io::Error::new(
                ErrorKind::InvalidData,
                "WalletConnect state has an invalid size",
            ));
        }
        Ok(raw)
    }
}

/// Removes a saved state file and syncs the folder; a missing one is not an
/// error. [`dw_fs::Replaced::Unsynced`] when only the folder sync failed.
fn remove_state_file(session: &NetworkSession, name: &str) -> std::io::Result<dw_fs::Replaced> {
    #[cfg(unix)]
    let removed = open_state_dir(session, false).and_then(|dir| dir.remove_file(name));
    #[cfg(not(unix))]
    let removed = state_dir(session, false)
        .and_then(|dir| std::fs::remove_file(dir.join(name)))
        .map(|()| dw_fs::Replaced::Durable);
    match removed {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(dw_fs::Replaced::Durable),
        #[cfg(test)]
        Ok(_) if FAIL_DIR_SYNC.get() => Ok(dw_fs::Replaced::Unsynced(std::io::Error::other(
            "injected directory sync failure",
        ))),
        removed => removed,
    }
}

/// Removes every file in the WalletConnect folder, and whatever sits at the
/// state file name of one of `wallets`, without following a link there.
fn remove_state_files(session: &NetworkSession, wallets: &[WalletId]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let dir = match open_state_dir(session, false) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            dir => dir?,
        };
        let listed = dir.list_regular_files()?.into_iter().map(|(name, _)| name);
        let expected = wallets.iter().map(state_file);
        for name in listed.chain(expected) {
            match dir.remove_entry(&name) {
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                removed => removed?,
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = wallets;
        let names = state_dir(session, false).and_then(|dir| {
            let mut names = Vec::new();
            for entry in std::fs::read_dir(dir)? {
                let entry = entry?;
                if entry.file_type()?.is_file()
                    && let Some(name) = entry.file_name().to_str()
                {
                    names.push(name.to_owned());
                }
            }
            Ok(names)
        });
        let names = match names {
            Ok(names) => names,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        names
            .iter()
            .try_for_each(|name| remove_state_file(session, name).map(drop))
    }
}

/// The WalletConnect directory by path, refused when something other than a
/// real directory sits at its name. Platforms without directory descriptors
/// only.
#[cfg(not(unix))]
fn state_dir(session: &NetworkSession, create: bool) -> std::io::Result<PathBuf> {
    let dir = session.data_dir().join(STATE_DIR);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                "the WalletConnect folder is not a plain directory",
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == ErrorKind::NotFound && create => {}
        Err(e) => return Err(e),
    }
    if create {
        dw_fs::create_owned_dir(session.data_dir(), Path::new(STATE_DIR))?;
    }
    Ok(dir)
}

fn wallet_ids(session: &NetworkSession) -> Result<Vec<WalletId>, AppError> {
    session
        .wallet_infos()
        .map(|infos| infos.into_iter().map(|w| w.wallet_id).collect())
        .map_err(|e| AppError::invalid_argument(format!("could not list the wallets: {e}")))
}

/// Saves each wallet's sessions to its own file, sealed with that wallet's
/// seed, and removes the file of a wallet left with none. Wallets in
/// `blocked` keep their unreadable file untouched, and sessions of a wallet
/// without a seed in the open vault are not saved. [`dw_fs::Replaced::Unsynced`]
/// when every file was published but a directory sync failed.
fn save_sealed_state(
    session: &NetworkSession,
    blocked: &HashSet<WalletId>,
    state: &PersistedState,
) -> Result<dw_fs::Replaced, AppError> {
    let mut saved = Ok(dw_fs::Replaced::Durable);
    for wallet in wallet_ids(session)? {
        let written = save_wallet_state(session, blocked, &wallet, state);
        if matches!(
            (&saved, &written),
            (Ok(dw_fs::Replaced::Durable), _) | (Ok(_), Err(_))
        ) {
            saved = written;
        }
    }
    saved
}

/// Saves the sessions of `wallet` in `state` to its own file, as
/// [`save_sealed_state`] does for each wallet.
fn save_wallet_state(
    session: &NetworkSession,
    blocked: &HashSet<WalletId>,
    wallet: &WalletId,
    state: &PersistedState,
) -> Result<dw_fs::Replaced, AppError> {
    if blocked.contains(wallet)
        || (is_vault_open(session) && !session.vault().has_wallet_secret(&wallet.0))
    {
        return Ok(dw_fs::Replaced::Durable);
    }
    let owner = hex::encode(wallet.0);
    let own = PersistedState {
        sessions: state
            .sessions
            .iter()
            .filter(|s| s.wallet_id.as_deref() == Some(owner.as_str()))
            .cloned()
            .collect(),
        ..PersistedState::empty()
    };
    if own.sessions.is_empty() {
        remove_state_file(session, &state_file(wallet))
            .map_err(|e| AppError::invalid_argument(format!("walletconnect state: {e}")))
    } else {
        own.to_zeroizing_json()
            .map_err(|e| AppError::invalid_argument(e.to_string()))
            .and_then(|plain| write_sealed(session, wallet, &plain))
    }
}

fn write_sealed(
    session: &NetworkSession,
    wallet: &WalletId,
    plain: &[u8],
) -> Result<dw_fs::Replaced, AppError> {
    let sealed = session
        .vault()
        .seal_wallet_data(&wallet.0, SEAL_PURPOSE, plain)
        .map_err(|_| AppError::invalid_argument("could not seal WalletConnect state"))?;
    let envelope = SealedEnvelope {
        version: 1,
        sealed: BASE64.encode(sealed),
    };
    let encoded =
        serde_json::to_vec(&envelope).map_err(|e| AppError::invalid_argument(e.to_string()))?;
    if encoded.len() as u64 > MAX_STATE_BYTES {
        return Err(AppError::invalid_argument(
            "WalletConnect state is too large to save",
        ));
    }
    write_state_file(session, &state_file(wallet), &encoded)
        .map_err(|e| AppError::invalid_argument(format!("walletconnect state: {e}")))
}

fn open_sealed(session: &NetworkSession, wallet: &WalletId, raw: &[u8]) -> Option<PersistedState> {
    let envelope = serde_json::from_slice::<SealedEnvelope>(raw).ok()?;
    if envelope.version != 1 {
        return None;
    }
    let sealed = BASE64.decode(&envelope.sealed).ok()?;
    let plain = session
        .vault()
        .open_wallet_data(&wallet.0, SEAL_PURPOSE, &sealed)
        .ok()?;
    PersistedState::from_json_slice(&plain).ok()
}

struct LoadedState {
    state: PersistedState,
    /// Wallets whose saved file could not be read or opened.
    blocked: HashSet<WalletId>,
}

/// The sessions in every wallet's saved file its seed opens. A file that
/// cannot be read or opened stays in place and blocks saves for its wallet.
/// The unreleased single `state.sealed` file is deleted.
fn load_sealed_state(session: &NetworkSession) -> Result<LoadedState, AppError> {
    if let Err(e) = remove_state_file(session, LEGACY_STATE_FILE) {
        tracing::warn!(error = %e, "could not delete the old WalletConnect state file");
    }
    let mut loaded = LoadedState {
        state: PersistedState::empty(),
        blocked: HashSet::new(),
    };
    for wallet in wallet_ids(session)? {
        let opened = match read_state_file(session, &state_file(&wallet)) {
            Ok(raw) => open_sealed(session, &wallet, &raw),
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                tracing::warn!(error = %e, "could not read WalletConnect sealed state");
                None
            }
        };
        let Some(state) = opened else {
            loaded.blocked.insert(wallet);
            continue;
        };
        let owner = hex::encode(wallet.0);
        loaded.state.sessions.extend(
            state
                .sessions
                .into_iter()
                .filter(|s| s.wallet_id.as_deref() == Some(owner.as_str())),
        );
    }
    Ok(loaded)
}

fn approved_wallet_id(
    session: &NetworkSession,
    approved_wallet_id_hex: Option<&str>,
) -> Option<WalletId> {
    let raw = approved_wallet_id_hex?;
    let wid = parse_wallet_id(raw).ok()?;
    let known = session
        .wallet_infos()
        .ok()?
        .into_iter()
        .any(|w| w.wallet_id == wid);
    known.then_some(wid)
}

fn collect_public_identities(
    session: &Arc<NetworkSession>,
    approved_wallet_id_hex: Option<&str>,
) -> Vec<IdentityInfo> {
    let Some(wid) = approved_wallet_id(session, approved_wallet_id_hex) else {
        return Vec::new();
    };
    let dashpay = session.dashpay(wid);
    let Ok(identities) = dashpay.identities() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in identities {
        if seen.insert(id.identity.clone()) {
            out.push(IdentityInfo {
                identity_id: id.identity,
                username: id.main_name.or_else(|| id.names.into_iter().next()),
            });
        }
    }
    out
}

async fn await_app_connect_outcome(
    inbox: &Inbox,
    link_id: &str,
    mut rx: tokio::sync::oneshot::Receiver<ConnectOutcome>,
    timeout: Duration,
) -> ConnectOutcome {
    match tokio::time::timeout(timeout, &mut rx).await {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(_)) => ConnectOutcome::Rejected {
            code: WC_ERR_USER_REJECTED,
            message: "User rejected".into(),
        },
        Err(_) => {
            // Decline only unstarted, unanswered entries so a running approval
            // or "Retry sending" keeps its inbox entry intact.
            if inbox.connect.decline(link_id) {
                inbox.drop_pre_routed(link_id);
                ConnectOutcome::Rejected {
                    code: WC_ERR_USER_REJECTED,
                    message: "User rejected".into(),
                }
            } else {
                rx.await.unwrap_or_else(|_| ConnectOutcome::Rejected {
                    code: WC_ERR_USER_REJECTED,
                    message: "User rejected".into(),
                })
            }
        }
    }
}

/// How long an App Connect request may wait for the user: the usual timeout,
/// cut short so an approval cannot start within the margin of the dapp's
/// deadline. `None` when that time is already up.
fn app_connect_wait(expires_at: u64, now: u64) -> Option<Duration> {
    let left = expires_at
        .checked_sub(now)?
        .checked_sub(APP_CONNECT_DEADLINE_MARGIN_SECS)?;
    (left > 0).then(|| APP_CONNECT_TIMEOUT.min(Duration::from_secs(left)))
}

fn parse_app_connect_uri(params: &Value) -> Option<String> {
    if let Ok(p) = serde_json::from_value::<AppConnectParams>(params.clone()) {
        return Some(p.uri);
    }
    if let Some(first) = params.as_array().and_then(|a| a.first())
        && let Ok(p) = serde_json::from_value::<AppConnectParams>(first.clone())
    {
        return Some(p.uri);
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn handle_session_request(
    client: &WalletConnectClient,
    session: &Arc<NetworkSession>,
    shell: &Arc<Shell>,
    data_root: &Path,
    emit_shell: &Arc<dyn Fn(ShellEvent) + Send + Sync>,
    reveal: &Arc<dyn Fn() + Send + Sync>,
    request_limiter: &SessionRequestRateLimiter,
    reveal_throttle: &RevealThrottle,
    req: dw_walletconnect::SessionRequest,
) {
    if !matches!(session.network(), DashNetwork::Testnet)
        || !is_flag_enabled(data_root)
        || !is_vault_open(session)
    {
        let _ = client
            .respond_request_err(&req.topic, req.id, WC_ERR_USER_REJECTED, "User rejected")
            .await;
        return;
    }

    match req.method.as_str() {
        METHOD_GET_IDENTITIES => {
            if !request_limiter.allow(&req.topic, METHOD_GET_IDENTITIES, Instant::now()) {
                let _ = client
                    .respond_request_err(&req.topic, req.id, WC_ERR_RATE_LIMITED, "rate limited")
                    .await;
                return;
            }
            let approved_wid = client.session_wallet_id(&req.topic).await;
            let identities = collect_public_identities(session, approved_wid.as_deref());
            let result = serde_json::to_value(GetIdentitiesResult { identities })
                .unwrap_or_else(|_| serde_json::json!({ "identities": [] }));
            let _ = client.respond_request_ok(&req.topic, req.id, result).await;
        }
        METHOD_APP_CONNECT => {
            let now = Instant::now();
            if !request_limiter.allow(&req.topic, METHOD_APP_CONNECT, now) {
                let _ = client
                    .respond_request_err(&req.topic, req.id, WC_ERR_RATE_LIMITED, "rate limited")
                    .await;
                return;
            }
            let Some(wait) = app_connect_wait(req.expires_at, dw_walletconnect::unix_seconds())
            else {
                let _ = client
                    .respond_request_err(&req.topic, req.id, WC_ERR_EXPIRED, "Request expired")
                    .await;
                return;
            };
            let Some(uri) = parse_app_connect_uri(&req.params) else {
                let _ = client
                    .respond_request_err(&req.topic, req.id, -32602, "Missing uri parameter")
                    .await;
                return;
            };
            if !client.request_is_live(&req.topic, req.id, 0).await {
                return;
            }
            let approved_wid = client.session_wallet_id(&req.topic).await;
            let Some(wallet_id) = approved_wallet_id(session, approved_wid.as_deref()) else {
                let _ = client
                    .respond_request_err(
                        &req.topic,
                        req.id,
                        -32000,
                        "Session has no approved wallet; reconnect",
                    )
                    .await;
                return;
            };
            let (link_id, rx) = match shell.inbox.deliver_walletconnect_app_connect(
                &uri,
                &req.peer.url,
                &req.peer.name,
                req.topic.clone(),
                req.id,
                hex::encode(wallet_id.0),
            ) {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = client
                        .respond_request_err(&req.topic, req.id, e.code(), e.message())
                        .await;
                    return;
                }
            };
            if !client.is_enabled().await
                || !is_flag_enabled(data_root)
                || !is_vault_open(session)
            {
                if shell.inbox.connect.decline(&link_id) {
                    shell.inbox.drop_pre_routed(&link_id);
                }
                let _ = client
                    .respond_request_err(&req.topic, req.id, WC_ERR_USER_REJECTED, "User rejected")
                    .await;
                return;
            }
            reveal_throttle.try_reveal(now, reveal.as_ref());
            emit_shell(ShellEvent::LinksPending);

            let client_reply = client.clone();
            let shell_reply = Arc::clone(shell);
            let topic = req.topic;
            let request_id = req.id;
            tokio::spawn(async move {
                match await_app_connect_outcome(
                    &shell_reply.inbox,
                    &link_id,
                    rx,
                    wait,
                )
                .await
                {
                    ConnectOutcome::Approved {
                        identity,
                        keys_added,
                    } => {
                        let res = serde_json::to_value(AppConnectResult {
                            status: "ok".into(),
                            identity,
                            keys_added,
                        })
                        .unwrap_or(Value::Null);
                        let _ = client_reply
                            .respond_request_ok(&topic, request_id, res)
                            .await;
                    }
                    ConnectOutcome::Rejected { code, message } => {
                        let _ = client_reply
                            .respond_request_err(&topic, request_id, code, &message)
                            .await;
                    }
                }
            });
        }
        _ => {
            let _ = client
                .respond_request_err(
                    &req.topic,
                    req.id,
                    WC_ERR_UNSUPPORTED_METHODS,
                    "Method not supported",
                )
                .await;
        }
    }
}

/// Refuses a wallet that is unknown, or watch-only so its sessions could not
/// be saved.
fn check_approving_wallet(session: &NetworkSession, wid: &WalletId) -> Result<(), AppError> {
    let known = session
        .wallet_infos()
        .map_err(|e| AppError::invalid_argument(e.to_string()))?
        .into_iter()
        .any(|w| w.wallet_id == *wid);
    if !known {
        return Err(AppError::invalid_argument("unknown wallet"));
    }
    if !session.vault().has_wallet_secret(&wid.0) {
        return Err(AppError::invalid_argument(
            "A watch-only wallet cannot connect to apps. Choose a wallet with a recovery phrase.",
        ));
    }
    Ok(())
}

fn parse_proposal_handle(handle: &str) -> Result<u64, AppError> {
    handle
        .trim()
        .parse::<u64>()
        .map_err(|_| AppError::invalid_argument("invalid proposal handle"))
}

commands! {
    /// Reports whether WalletConnect is supported on the window's network,
    /// enabled in Settings, and configured with `DW_WALLETCONNECT_PROJECT_ID`.
    /// Never opens a relay connection.
    #[facade()]
    fn walletconnect_status(state) -> WalletConnectStatus {
        let network_supported =
            PLATFORM_SUPPORTED && state.window_network() == DashNetwork::Testnet;
        let enabled = network_supported && is_flag_enabled(&state.data_root);
        let configured = ClientConfig::from_env(true).is_configured();
        let session_now = state.session_now();
        let active = enabled
            && configured
            && session_now
                .as_ref()
                .is_some_and(|s| matches!(s.network(), DashNetwork::Testnet) && is_vault_open(s));
        let persistence_blocked = if active {
            match session_now.as_ref() {
                Some(s) => state.walletconnect.is_persistence_blocked(s).await,
                None => false,
            }
        } else {
            false
        };
        let save_failed = active && state.walletconnect.save_failed();
        Ok(WalletConnectStatus {
            enabled,
            configured,
            network_supported,
            active,
            save_failed,
            persistence_blocked,
        })
    }

    /// Pairs the wallet with a WalletConnect v2 `wc:` URI on testnet.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_pair(state, uri: String) -> WalletConnectPairing {
        let session = active(&state).await?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        let pairing = client
            .pair(&uri)
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        let _ = state.walletconnect.persist(&session).await;
        Ok(WalletConnectPairing {
            topic: pairing.topic,
            relay_protocol: pairing.relay_protocol,
        })
    }

    /// Lists validated pending session proposals held in the Rust inbox.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_proposals(state) -> Vec<WalletConnectProposal> {
        let session = active(&state).await?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        let proposals = client
            .pending_proposals()
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        Ok(proposals.iter().filter_map(proposal_dto).collect())
    }

    /// Approves the pending proposal with the wallet-issued `proposal_handle`, using the wallet's
    /// public testnet identity ids (no keys, no signatures).
    #[facade(
        "NetworkSession::vault",
        "Vault::status",
        "NetworkSession::wallet_infos",
        "DashPay::identities"
    )]
    fn walletconnect_approve_proposal(
        state,
        proposal_handle: String,
        wallet_id: String,
    ) -> WalletConnectSession {
        let session = active(&state).await?;
        let handle = parse_proposal_handle(&proposal_handle)?;
        let wid = parse_wallet_id(&wallet_id)?;
        check_approving_wallet(&session, &wid)?;
        let identity_ids: Vec<String> = session
            .dashpay(wid)
            .identities()
            .map(|list| list.into_iter().map(|i| i.identity).collect())
            .unwrap_or_default();
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        let settled = client
            .approve_proposal(
                handle,
                Some(hex::encode(wid.0)),
                &identity_ids,
                &[],
            )
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        let _ = state.walletconnect.persist(&session).await;
        Ok(session_dto(&settled))
    }

    /// Rejects the pending proposal with the wallet-issued `proposal_handle` (error 5000).
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_reject_proposal(state, proposal_handle: String) -> () {
        let session = active(&state).await?;
        let handle = parse_proposal_handle(&proposal_handle)?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        client
            .reject_proposal(handle)
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        Ok(())
    }

    /// Lists active WalletConnect sessions for the testnet window and ensures
    /// the relay connection is running while the flag is enabled.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_sessions(state) -> Vec<WalletConnectSession> {
        let session = active(&state).await?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        let sessions = client
            .sessions()
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        if !sessions.is_empty() {
            let _ = client.connect().await;
        }
        Ok(sessions.iter().map(session_dto).collect())
    }

    /// Disconnects a WalletConnect session and removes its pending requests.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_disconnect(state, topic: String) -> () {
        let session = active(&state).await?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        state.walletconnect.disconnect(&session, &client, &topic).await?;
        state.shell.inbox.decline_walletconnect(Some(&topic));
        state.walletconnect.request_limiter.clear_session(&topic);
        Ok(())
    }

    /// Saves the current WalletConnect sessions again after a failed save,
    /// so a disconnected app cannot come back after a restart.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_retry_save(state) -> () {
        let session = active(&state).await?;
        state.walletconnect.ensure_client(&state, &session).await?;
        state.walletconnect.persist(&session).await
    }

    /// Deletes the saved WalletConnect state files, including unreadable ones,
    /// and clears the persistence block so new sessions can be saved again.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_reset_saved_sessions(state) -> () {
        let session = active(&state).await?;
        state.walletconnect.reset_saved_sessions(&session).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use zeroize::Zeroizing;

    #[cfg(unix)]
    const STATE_FILE: &str = "state-test.sealed";
    use super::*;

    const TEST_WC_WALLET: &str =
        "1111111111111111111111111111111111111111111111111111111111111111";

    #[test]
    fn sanitize_url_allows_only_https_and_localhost() {
        assert_eq!(
            sanitize_url("https://dapp.example/app"),
            "https://dapp.example/app"
        );
        assert_eq!(
            sanitize_url("http://localhost:5173/"),
            "http://localhost:5173/"
        );
        assert_eq!(sanitize_url("javascript:alert(1)"), "");
        assert_eq!(sanitize_url("data:text/html,hi"), "");
        assert_eq!(sanitize_url("http://evil.example/"), "");
        assert_eq!(sanitize_url("https://user:pass@dapp.example/"), "");
    }

    #[test]
    fn parse_app_connect_uri_supports_object_and_array() {
        let obj = serde_json::json!({ "uri": "dashpay://connect?v=2&n=t&r=abc" });
        assert_eq!(
            parse_app_connect_uri(&obj).as_deref(),
            Some("dashpay://connect?v=2&n=t&r=abc")
        );
        let arr = serde_json::json!([{ "uri": "dashpay://connect?v=2&n=t&r=xyz" }]);
        assert_eq!(
            parse_app_connect_uri(&arr).as_deref(),
            Some("dashpay://connect?v=2&n=t&r=xyz")
        );
        assert_eq!(parse_app_connect_uri(&serde_json::json!({})), None);
    }

    #[test]
    fn walletconnect_refuses_when_flag_off_or_non_testnet() {
        let demo = crate::ipc_tests::Demo::new();
        let status: WalletConnectStatus = serde_json::from_value(
            demo.call("walletconnect_status", serde_json::json!({}))
                .unwrap(),
        )
        .unwrap();
        assert!(!status.enabled);
        assert!(!status.active);

        let err = demo
            .call("walletconnect_pair", serde_json::json!({ "uri": "wc:ab" }))
            .unwrap_err();
        assert_eq!(err["code"], "invalid_argument");
    }

    fn sample_testnet_connect_uri() -> String {
        use dw_uri::connect::{AppConnectRequest, AuthBinding, Bounds, Level, base64url_encode};

        let mut eph = [0u8; 33];
        eph[0] = 0x02;
        eph[1..].copy_from_slice(&[
            0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87,
            0x0b, 0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b,
            0x16, 0xf8, 0x17, 0x98,
        ]);
        let body = AppConnectRequest {
            app_eph_pub: eph,
            app_id: [4; 32],
            label: "Dash Test Dapp".into(),
            identity_hint: None,
            auth_bindings: vec![AuthBinding {
                bounds: Bounds::Group([5; 32]),
                level: Level::High,
                budget: Some(1_000),
                expires_at_ms: Some(2_000_000_000_000),
            }],
            connection_id: None,
            enc_bindings: Vec::new(),
            renew: false,
            created_at_ms: 1_800_000_000_000,
        }
        .encode();
        format!("dashpay://connect?v=2&n=t&r={}", base64url_encode(&body))
    }

    #[test]
    fn clean_text_strips_unicode_bidi_and_format_characters() {
        let spoofed = "Dash\u{202E}evil\u{2066}App\u{200B}\u{FEFF}\u{00AD}\tOK";
        assert_eq!(clean_text(spoofed, 128), "DashevilApp OK");
    }

    #[test]
    fn changed_coalescer_collapses_burst_of_ui_events() {
        use std::sync::atomic::AtomicUsize;

        let count = Arc::new(AtomicUsize::new(0));
        let count_emit = Arc::clone(&count);
        tauri::async_runtime::block_on(async move {
            let coalescer = ChangedCoalescer::new(
                Arc::new(move |_| {
                    count_emit.fetch_add(1, Ordering::SeqCst);
                }),
                Duration::from_millis(80),
            );
            for _ in 0..50 {
                coalescer.mark_changed();
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
            assert_eq!(count.load(Ordering::SeqCst), 1);
            for _ in 0..50 {
                coalescer.mark_changed();
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
            let total = count.load(Ordering::SeqCst);
            assert!(
                (1..=2).contains(&total),
                "expected 1-2 coalesced events, got {total}"
            );
            coalescer.abort();
        });
    }

    #[test]
    fn session_request_rate_limiter_and_reveal_throttle_bound_bursts() {
        use std::sync::atomic::AtomicUsize;

        let t0 = Instant::now();
        let limiter = SessionRequestRateLimiter::new(Duration::from_secs(60), 2);
        // App Connect rate limit per session:
        assert!(limiter.allow("sess-1", METHOD_APP_CONNECT, t0));
        assert!(limiter.allow(
            "sess-1",
            METHOD_APP_CONNECT,
            t0 + Duration::from_secs(1)
        ));
        assert!(!limiter.allow(
            "sess-1",
            METHOD_APP_CONNECT,
            t0 + Duration::from_secs(2)
        ));
        // dashevo_getIdentities has its own identical per-session limit:
        assert!(limiter.allow(
            "sess-1",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(2)
        ));
        assert!(limiter.allow(
            "sess-1",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(3)
        ));
        assert!(!limiter.allow(
            "sess-1",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(4)
        ));
        // Another session is unaffected:
        assert!(limiter.allow(
            "sess-2",
            METHOD_APP_CONNECT,
            t0 + Duration::from_secs(2)
        ));
        assert!(limiter.allow(
            "sess-2",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(2)
        ));
        // Window rolls over after 60s:
        assert!(limiter.allow(
            "sess-1",
            METHOD_APP_CONNECT,
            t0 + Duration::from_secs(61)
        ));
        assert!(limiter.allow(
            "sess-1",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(63)
        ));
        // clear_session clears both method buckets for sess-1:
        limiter.clear_session("sess-1");
        assert!(limiter.allow(
            "sess-1",
            METHOD_APP_CONNECT,
            t0 + Duration::from_secs(61)
        ));
        assert!(limiter.allow(
            "sess-1",
            METHOD_GET_IDENTITIES,
            t0 + Duration::from_secs(63)
        ));

        let reveals = Arc::new(AtomicUsize::new(0));
        let throttle = RevealThrottle::new(Duration::from_secs(3));
        let inc = || {
            reveals.fetch_add(1, Ordering::SeqCst);
        };
        assert!(throttle.try_reveal(t0, &inc));
        assert!(!throttle.try_reveal(t0 + Duration::from_secs(1), &inc));
        assert!(throttle.try_reveal(t0 + Duration::from_secs(3), &inc));
        assert_eq!(reveals.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn app_connect_wait_keeps_a_margin_before_the_dapp_deadline() {
        let now = 1_000_000;
        assert_eq!(app_connect_wait(now + 900, now), Some(APP_CONNECT_TIMEOUT));
        assert_eq!(
            app_connect_wait(now + 100, now),
            Some(Duration::from_secs(100 - APP_CONNECT_DEADLINE_MARGIN_SECS))
        );
        assert_eq!(app_connect_wait(now + APP_CONNECT_DEADLINE_MARGIN_SECS, now), None);
        assert_eq!(app_connect_wait(now + 10, now), None);
        assert_eq!(app_connect_wait(now.saturating_sub(5), now), None);
    }

    #[test]
    fn await_app_connect_outcome_declines_unstarted_and_preserves_started() {
        let inbox = Inbox::default();
        let uri = sample_testnet_connect_uri();

        tauri::async_runtime::block_on(async {
            // 1. Unstarted entry times out -> declined (not forgotten) and returns 5000.
            let (id_unstarted, rx_unstarted) = inbox
                .deliver_walletconnect_app_connect(
                    &uri,
                    "https://dapp.example",
                    "Dapp",
                    "sess-timeout-1".into(),
                    1,
                    TEST_WC_WALLET.into(),
                )
                .unwrap();
            let outcome = await_app_connect_outcome(
                &inbox,
                &id_unstarted,
                rx_unstarted,
                Duration::from_millis(25),
            )
            .await;
            assert_eq!(
                outcome,
                ConnectOutcome::Rejected {
                    code: WC_ERR_USER_REJECTED,
                    message: "User rejected".into(),
                }
            );
            assert_eq!(
                inbox.connect.get(&id_unstarted).unwrap().answer,
                Some(dw_uri::connect::Status::Declined)
            );
            // Un-taken pre-routed entry was cleaned up too.
            assert!(inbox.take(None, "testnet").await.unwrap().is_empty());

            // 2. Started entry times out -> left intact for retry_send, and
            // delivers the real Approved outcome once completion finishes.
            let (id_started, rx_started) = inbox
                .deliver_walletconnect_app_connect(
                    &uri,
                    "https://dapp.example",
                    "Dapp",
                    "sess-timeout-2".into(),
                    2,
                    TEST_WC_WALLET.into(),
                )
                .unwrap();
            assert!(inbox.connect.start(&id_started).is_some());

            let inbox_arc = Arc::new(inbox);
            let waiter_inbox = Arc::clone(&inbox_arc);
            let id_wait = id_started.clone();
            let waiter = tokio::spawn(async move {
                await_app_connect_outcome(
                    &waiter_inbox,
                    &id_wait,
                    rx_started,
                    Duration::from_millis(25),
                )
                .await
            });

            // Wait past timeout: entry must still be present and started.
            tokio::time::sleep(Duration::from_millis(60)).await;
            assert!(inbox_arc.connect.started(&id_started).is_some());
            assert_eq!(inbox_arc.connect.get(&id_started).unwrap().answer, None);

            // Completing the in-flight approval delivers Approved to the waiter.
            inbox_arc
                .connect
                .complete(&id_started, "identity-b58".into(), vec![2, 3]);
            assert_eq!(
                waiter.await.unwrap(),
                ConnectOutcome::Approved {
                    identity: "identity-b58".into(),
                    keys_added: vec![2, 3],
                }
            );
        });
    }

    #[test]
    fn load_sealed_state_preserves_corrupt_file_and_identities_fail_closed() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w1 = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        let w2 = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(w1, w2);

        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let wallet = parse_wallet_id(&w1).unwrap();

        let empty = load_sealed_state(&session).unwrap();
        assert!(empty.state.sessions.is_empty() && empty.blocked.is_empty());

        let initial = app_connect_session_state(&hex::encode([7u8; 32]), [9u8; 32], &w1);
        save_sealed_state(&session, &HashSet::new(), &initial).unwrap().durable().unwrap();
        let loaded = load_sealed_state(&session).unwrap();
        assert_eq!(loaded.state.sessions.len(), 1);
        assert!(loaded.blocked.is_empty());

        // A corrupt file blocks its wallet, and persist() leaves it alone.
        let path = state_path(&session, &wallet);
        let corrupt = b"corrupt-sealed-state-must-not-be-clobbered";
        std::fs::write(&path, corrupt).unwrap();
        assert_eq!(load_sealed_state(&session).unwrap().blocked, HashSet::from([wallet]));

        let host = Arc::new(WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));
        tauri::async_runtime::block_on(async {
            let cfg = ClientConfig {
                enabled: true,
                project_id: Some("unit-test".into()),
                relay_url: dw_walletconnect::DEFAULT_RELAY_URL.into(),
                metadata: dw_walletconnect::wallet_metadata(),
            };
            let (client, _) = WalletConnectClient::new(cfg, None).unwrap();
            let pump = tokio::spawn(std::future::pending::<()>());
            let changed = Arc::new(ChangedCoalescer::new(
                Arc::new(|_| {}),
                CHANGED_COALESCE_WINDOW,
            ));
            *host.live.lock().await = Some(LiveWalletConnect {
                client,
                pump_abort: pump.abort_handle(),
                changed,
                persistence_blocked: Arc::new(StdMutex::new(HashSet::from([wallet]))),
                session: Arc::downgrade(&session),
                reconnect: Arc::default(),
            });
            assert!(host.is_persistence_blocked(&session).await);
            host.persist(&session).await.unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), corrupt);

            // Resetting saved sessions deletes the corrupt file and clears the block.
            host.reset_saved_sessions(&session).await.unwrap();
            assert!(!host.is_persistence_blocked(&session).await);
            assert!(!path.exists());
            assert!(load_sealed_state(&session).unwrap().blocked.is_empty());
            host.stop_and_clear().await;
        });

        // M2: known approving wallets resolve individually; missing/invalid/unknown fail closed.
        assert_eq!(
            approved_wallet_id(&session, Some(&w1)),
            Some(parse_wallet_id(&w1).unwrap())
        );
        assert_eq!(
            approved_wallet_id(&session, Some(&w2)),
            Some(parse_wallet_id(&w2).unwrap())
        );
        assert!(approved_wallet_id(&session, None).is_none());
        assert!(approved_wallet_id(&session, Some("not-hex")).is_none());
        assert!(approved_wallet_id(&session, Some(&hex::encode([0x99u8; 32]))).is_none());
        assert!(collect_public_identities(&session, None).is_empty());
        assert!(collect_public_identities(&session, Some(&hex::encode([0x99u8; 32]))).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_redirected_walletconnect_folder_is_refused_and_a_failed_save_is_reported() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        let wallet = parse_wallet_id(&w).unwrap();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");

        let elsewhere = tempfile::tempdir().unwrap();
        let outside = elsewhere.path().join(state_file(&wallet));
        std::fs::write(&outside, b"not ours").unwrap();
        let dir = session.data_dir().join(STATE_DIR);
        let _ = std::fs::remove_dir_all(&dir);
        std::os::unix::fs::symlink(elsewhere.path(), &dir).unwrap();

        let initial = app_connect_session_state(&hex::encode([7u8; 32]), [9u8; 32], &w);
        assert!(save_sealed_state(&session, &HashSet::new(), &initial).is_err());
        assert_eq!(load_sealed_state(&session).unwrap().blocked, HashSet::from([wallet]));
        assert_eq!(std::fs::read(&outside).unwrap(), b"not ours");

        let host = Arc::new(WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));
        tauri::async_runtime::block_on(async {
            assert!(host.reset_saved_sessions(&session).await.is_err());
            assert_eq!(std::fs::read(&outside).unwrap(), b"not ours");

            let cfg = ClientConfig {
                enabled: true,
                project_id: Some("unit-test".into()),
                relay_url: dw_walletconnect::DEFAULT_RELAY_URL.into(),
                metadata: dw_walletconnect::wallet_metadata(),
            };
            let (client, _) = WalletConnectClient::new(cfg, None).unwrap();
            let pump = tokio::spawn(std::future::pending::<()>());
            *host.live.lock().await = Some(LiveWalletConnect {
                client,
                pump_abort: pump.abort_handle(),
                changed: Arc::new(ChangedCoalescer::new(
                    Arc::new(|_| {}),
                    CHANGED_COALESCE_WINDOW,
                )),
                persistence_blocked: Arc::default(),
                session: Arc::downgrade(&session),
                reconnect: Arc::default(),
            });
            assert!(host.persist(&session).await.is_err());
            assert!(host.save_failed());

            std::fs::remove_file(&dir).unwrap();
            host.persist(&session).await.unwrap();
            assert!(!host.save_failed());
            assert!(load_sealed_state(&session).unwrap().blocked.is_empty());
            host.stop_and_clear().await;
        });
    }

    #[test]
    fn relay_reconnect_backs_off_and_gives_up() {
        let delays: Vec<_> = (0..)
            .map_while(reconnect_delay)
            .map(|d| d.as_secs())
            .collect();
        assert_eq!(delays, [1, 2, 4, 8, 16, 30, 30, 30]);
    }

    #[test]
    fn one_reconnect_loop_runs_per_client_and_teardown_stops_it() {
        let persisted =
            app_connect_session_state(&"ab".repeat(32), [0x33; 32], &hex::encode([0x22u8; 32]));
        let cfg = ClientConfig {
            enabled: true,
            project_id: Some("unit-test".into()),
            relay_url: "ws://127.0.0.1:1".into(),
            metadata: dw_walletconnect::wallet_metadata(),
        };
        let (client, _events) = WalletConnectClient::new(cfg, Some(persisted)).unwrap();
        tauri::async_runtime::block_on(async {
            let pump = tokio::spawn(std::future::pending::<()>());
            let live = LiveWalletConnect {
                client: client.clone(),
                pump_abort: pump.abort_handle(),
                changed: Arc::new(ChangedCoalescer::new(
                    Arc::new(|_| {}),
                    CHANGED_COALESCE_WINDOW,
                )),
                persistence_blocked: Arc::default(),
                session: Weak::new(),
                reconnect: Arc::default(),
            };
            spawn_reconnect(&live.reconnect, &client);
            let first = live.reconnect.lock().unwrap().as_ref().unwrap().id();
            spawn_reconnect(&live.reconnect, &client);
            let task = live.reconnect.lock().unwrap().clone().unwrap();
            assert_eq!(task.id(), first);
            assert!(!task.is_finished());

            live.abort_tasks();
            for _ in 0..40 {
                if task.is_finished() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert!(task.is_finished());
            assert!(live.reconnect.lock().unwrap().is_none());
        });
    }

    #[test]
    fn ensure_client_rechecks_the_flag_and_save_refuses_unloadable_state() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        let err = tauri::async_runtime::block_on(host.ensure_client(&state, &session))
            .err()
            .expect("flag is off");
        assert_eq!(err.message, "WalletConnect is not available right now.");
        assert!(tauri::async_runtime::block_on(host.live.lock()).is_none());

        let saved = app_connect_session_state(&hex::encode([7u8; 32]), [9u8; 32], &w);
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();
        let path = state_path(&session, &parse_wallet_id(&w).unwrap());
        let before = std::fs::read(&path).unwrap();

        let mut huge = PersistedState::empty();
        let big_text = "x".repeat(60 * 1024);
        for i in 0..40u8 {
            huge.sessions.push(dw_walletconnect::PersistedSession {
                topic: hex::encode([i; 32]),
                pairing_topic: hex::encode([i.wrapping_add(100); 32]),
                sym_key: Zeroizing::new([i; 32]),
                peer_public_key: hex::encode([i; 32]),
                peer: dw_walletconnect::Metadata {
                    name: "Dapp".into(),
                    description: big_text.clone(),
                    url: "https://dapp.example".into(),
                    icons: vec![],
                },
                namespaces: std::collections::BTreeMap::new(),
                expiry: dw_walletconnect::unix_seconds() + 3600,
                wallet_id: Some(w.clone()),
            });
        }
        assert!(save_sealed_state(&session, &HashSet::new(), &huge).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(load_sealed_state(&session).unwrap().state.sessions.len(), 1);
    }

    #[test]
    fn a_reopened_session_over_the_same_folder_is_not_the_live_clients_session() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let state = demo.handle().state::<AppState>();
        let first = state.session_now().expect("session open");
        let (client, _) = WalletConnectClient::new(ClientConfig::from_env(true), None).unwrap();
        let live = tauri::async_runtime::block_on(async {
            LiveWalletConnect {
                client,
                pump_abort: tokio::spawn(std::future::pending::<()>()).abort_handle(),
                changed: Arc::new(ChangedCoalescer::new(
                    Arc::new(|_| {}),
                    CHANGED_COALESCE_WINDOW,
                )),
                persistence_blocked: Arc::default(),
                session: Arc::downgrade(&first),
                reconnect: Arc::default(),
            }
        });
        assert!(live.serves(&first));

        assert_eq!(demo.ok("close_network", serde_json::json!({})), true);
        demo.open();
        let reopened = state.session_now().expect("session reopened");
        assert_eq!(reopened.data_dir(), first.data_dir());
        assert!(!live.serves(&reopened));
        live.abort_tasks();
    }

    #[cfg(not(windows))]
    #[test]
    fn turning_the_flag_on_restores_saved_sessions() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        let state = demo.handle().state::<AppState>();
        state.set_window_network(DashNetwork::Testnet);
        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        let resumes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let resumes_hook = Arc::clone(&resumes);
        host.set_resume_hook(Arc::new(move || {
            resumes_hook.fetch_add(1, Ordering::SeqCst);
        }));

        let mut ui = settings::read(&state.data_root);
        ui.wallet_connect_networks = vec!["testnet".into()];
        settings::write(&state.data_root, &ui).unwrap();
        tauri::async_runtime::block_on(host.sync_settings(&state));
        assert_eq!(resumes.load(Ordering::SeqCst), 1);

        ui.wallet_connect_networks.clear();
        settings::write(&state.data_root, &ui).unwrap();
        tauri::async_runtime::block_on(host.sync_settings(&state));
        assert_eq!(resumes.load(Ordering::SeqCst), 1);
    }

    async fn poll_once<F: std::future::Future>(fut: std::pin::Pin<&mut F>) -> std::task::Poll<F::Output> {
        let mut fut = Some(fut);
        std::future::poll_fn(|cx| {
            std::task::Poll::Ready(fut.take().expect("polled once").poll(cx))
        })
        .await
    }

    #[test]
    fn ensure_client_refuses_a_session_closed_after_its_command_started() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::launched(|launch, _| {
            launch.network = DashNetwork::Testnet;
            launch.sync = Some(false);
            launch.no_platform = true;
            launch.spv_peers = vec!["127.0.0.1:1".into()];
            launch.dapi_addresses = vec!["https://127.0.0.1:1".into()];
        });
        demo.ok("open_network", serde_json::json!({}));
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }));
        let state = demo.handle().state::<AppState>();
        state.set_window_network(DashNetwork::Testnet);
        let session = state.session_now().expect("session open");
        let mut ui = settings::read(&state.data_root);
        ui.wallet_connect_networks = vec!["testnet".into()];
        settings::write(&state.data_root, &ui).unwrap();
        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        assert!(is_vault_open(&session));
        assert!(matches!(session.network(), DashNetwork::Testnet));

        assert_eq!(demo.ok("close_network", serde_json::json!({})), true);
        assert!(is_vault_open(&session));
        let err = tauri::async_runtime::block_on(host.ensure_client(&state, &session))
            .err()
            .expect("closed session");
        assert_eq!(err.message, "WalletConnect is not available right now.");
        assert!(tauri::async_runtime::block_on(host.live.lock()).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn walletconnect_is_unavailable_on_windows() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::launched(|launch, _| {
            launch.network = DashNetwork::Testnet;
            launch.sync = Some(false);
            launch.no_platform = true;
            launch.spv_peers = vec!["127.0.0.1:1".into()];
            launch.dapi_addresses = vec!["https://127.0.0.1:1".into()];
        });
        demo.ok("open_network", serde_json::json!({}));
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let state = demo.handle().state::<AppState>();
        state.set_window_network(DashNetwork::Testnet);
        let session = state.session_now().expect("session open");
        let mut ui = settings::read(&state.data_root);
        ui.wallet_connect_networks = vec!["testnet".into()];
        settings::write(&state.data_root, &ui).unwrap();

        let status: WalletConnectStatus =
            serde_json::from_value(demo.ok("walletconnect_status", serde_json::json!({}))).unwrap();
        assert!(!status.network_supported && !status.enabled && !status.active);
        let err = demo
            .call("walletconnect_sessions", serde_json::json!({}))
            .unwrap_err();
        assert_eq!(err["message"], "WalletConnect is not available right now.");

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        let resumes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let resumes_hook = Arc::clone(&resumes);
        host.set_resume_hook(Arc::new(move || {
            resumes_hook.fetch_add(1, Ordering::SeqCst);
        }));
        tauri::async_runtime::block_on(host.sync_settings(&state));
        assert_eq!(resumes.load(Ordering::SeqCst), 0);
        let err = tauri::async_runtime::block_on(host.ensure_client(&state, &session))
            .err()
            .expect("unavailable on Windows");
        assert_eq!(err.message, "WalletConnect is not available right now.");
        assert!(tauri::async_runtime::block_on(host.live.lock()).is_none());

        let wallet = parse_wallet_id(&new_wallet(&demo)).unwrap();
        write_state_file(&session, &state_file(&wallet), b"saved").unwrap().durable().unwrap();
        tauri::async_runtime::block_on(host.wallet_removed(&session, wallet));
        assert!(state_path(&session, &wallet).exists());
    }

    #[cfg(unix)]
    #[test]
    fn state_file_operations_stay_in_the_folder_that_was_opened() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        write_state_file(&session, STATE_FILE, b"first").unwrap().durable().unwrap();

        let opened = open_state_dir(&session, false).unwrap();
        let dir = session.data_dir().join(STATE_DIR);
        let moved = session.data_dir().join("walletconnect-moved");
        std::fs::rename(&dir, &moved).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::fs::write(elsewhere.path().join(STATE_FILE), b"not ours").unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), &dir).unwrap();

        opened.replace_file("tmp", STATE_FILE, b"second").unwrap().durable().unwrap();
        assert_eq!(std::fs::read(moved.join(STATE_FILE)).unwrap(), b"second");
        opened.unlink_regular(STATE_FILE).unwrap();
        assert!(!moved.join(STATE_FILE).exists());
        assert_eq!(
            std::fs::read(elsewhere.path().join(STATE_FILE)).unwrap(),
            b"not ours"
        );

        assert!(write_state_file(&session, STATE_FILE, b"third").is_err());
        assert!(read_state_file(&session, STATE_FILE).is_err_and(|e| e.kind() != ErrorKind::NotFound));
        assert!(remove_state_file(&session, STATE_FILE).is_err_and(|e| e.kind() != ErrorKind::NotFound));
        assert_eq!(
            std::fs::read(elsewhere.path().join(STATE_FILE)).unwrap(),
            b"not ours"
        );
    }

    #[test]
    fn a_save_queued_before_teardown_keeps_the_saved_sessions() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");

        let mut saved = PersistedState::empty();
        saved.sessions.push(dw_walletconnect::PersistedSession {
            topic: hex::encode([7u8; 32]),
            pairing_topic: hex::encode([8u8; 32]),
            sym_key: Zeroizing::new([9u8; 32]),
            peer_public_key: hex::encode([7u8; 32]),
            peer: dw_walletconnect::Metadata {
                name: "Dapp".into(),
                description: String::new(),
                url: "https://dapp.example".into(),
                icons: vec![],
            },
            namespaces: std::collections::BTreeMap::new(),
            expiry: dw_walletconnect::unix_seconds() + 3600,
            wallet_id: Some(w.clone()),
        });
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();

        let host = Arc::new(WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));
        tauri::async_runtime::block_on(async {
            let cfg = ClientConfig {
                enabled: true,
                project_id: Some("unit-test".into()),
                relay_url: dw_walletconnect::DEFAULT_RELAY_URL.into(),
                metadata: dw_walletconnect::wallet_metadata(),
            };
            let restored = load_sealed_state(&session).unwrap().state;
            let (client, _) = WalletConnectClient::new(cfg, Some(restored)).unwrap();
            let pump = tokio::spawn(std::future::pending::<()>());
            let changed = Arc::new(ChangedCoalescer::new(
                Arc::new(|_| {}),
                CHANGED_COALESCE_WINDOW,
            ));
            *host.live.lock().await = Some(LiveWalletConnect {
                client,
                pump_abort: pump.abort_handle(),
                changed,
                persistence_blocked: Arc::default(),
                session: Arc::downgrade(&session),
                reconnect: Arc::default(),
            });

            let holding = host.save_lock.lock().await;
            let mut queued = std::pin::pin!(host.persist(&session));
            assert!(poll_once(queued.as_mut()).await.is_pending());
            host.stop_and_clear().await;
            drop(holding);
            queued.await.unwrap();
        });

        let after = load_sealed_state(&session).unwrap().state;
        assert_eq!(after.sessions.len(), 1);
        assert_eq!(after.sessions[0].topic, hex::encode([7u8; 32]));
    }

    #[test]
    fn a_disconnect_is_saved_before_the_session_is_forgotten() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let topic = hex::encode([7u8; 32]);

        let mut saved = PersistedState::empty();
        saved.sessions.push(dw_walletconnect::PersistedSession {
            topic: topic.clone(),
            pairing_topic: hex::encode([8u8; 32]),
            sym_key: Zeroizing::new([9u8; 32]),
            peer_public_key: hex::encode([7u8; 32]),
            peer: dw_walletconnect::Metadata {
                name: "Dapp".into(),
                description: String::new(),
                url: "https://dapp.example".into(),
                icons: vec![],
            },
            namespaces: std::collections::BTreeMap::new(),
            expiry: dw_walletconnect::unix_seconds() + 3600,
            wallet_id: Some(w.clone()),
        });
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();

        let host = Arc::new(WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));
        tauri::async_runtime::block_on(async {
            let cfg = ClientConfig {
                enabled: true,
                project_id: Some("unit-test".into()),
                relay_url: "ws://127.0.0.1:1".into(),
                metadata: dw_walletconnect::wallet_metadata(),
            };
            let restored = load_sealed_state(&session).unwrap().state;
            let (client, _) = WalletConnectClient::new(cfg, Some(restored)).unwrap();
            let pump = tokio::spawn(std::future::pending::<()>());
            *host.live.lock().await = Some(LiveWalletConnect {
                client: client.clone(),
                pump_abort: pump.abort_handle(),
                changed: Arc::new(ChangedCoalescer::new(
                    Arc::new(|_| {}),
                    CHANGED_COALESCE_WINDOW,
                )),
                persistence_blocked: Arc::default(),
                session: Arc::downgrade(&session),
                reconnect: Arc::default(),
            });

            let refused = client
                .disconnect_session_saved(&topic, |_| Err("disk full".into()))
                .await;
            assert!(matches!(refused, Err(dw_walletconnect::Error::Storage(_))));
            assert_eq!(client.snapshot_state().await.sessions.len(), 1);

            let holding = host.save_lock.lock().await;
            let mut disconnecting = std::pin::pin!(host.disconnect(&session, &client, &topic));
            assert!(poll_once(disconnecting.as_mut()).await.is_pending());
            let mut resetting = std::pin::pin!(host.reset_saved_sessions(&session));
            assert!(poll_once(resetting.as_mut()).await.is_pending());
            drop(holding);
            let (disconnected, reset) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(disconnecting, resetting)
            })
            .await
            .expect("disconnect and reset take the locks in one order");
            disconnected.unwrap();
            reset.unwrap();
            let on_disk = load_sealed_state(&session).unwrap().state;
            assert!(on_disk.sessions.is_empty());
            host.stop_and_clear().await;
            assert!(!host.save_failed());
        });

        let after = load_sealed_state(&session).unwrap().state;
        assert!(after.sessions.is_empty());
    }

    #[test]
    fn auto_lock_engine_event_clears_walletconnect_host() {
        use dw_engine::{EngineEvent, EventSink};

        let app = tauri::test::mock_app();
        let shell = Arc::new(Shell::new(None));
        let host = Arc::new(WalletConnectHost::new(
            Arc::clone(&shell),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));

        let persisted =
            app_connect_session_state(&"ab".repeat(32), [0x33; 32], &hex::encode([0x22u8; 32]));
        let cfg = ClientConfig {
            enabled: true,
            project_id: Some("unit-test".into()),
            relay_url: dw_walletconnect::DEFAULT_RELAY_URL.into(),
            metadata: dw_walletconnect::wallet_metadata(),
        };
        let (client, _events) = WalletConnectClient::new(cfg, Some(persisted)).unwrap();
        let client_check = client.clone();

        // Queue a pending WalletConnect App Connect entry to verify L1 cleanup on auto-lock.
        let uri = sample_testnet_connect_uri();
        let (pending_link_id, mut pending_rx) = shell
            .inbox
            .deliver_walletconnect_app_connect(
                &uri,
                "https://dapp.example",
                "Dapp",
                "sess-lock".into(),
                77,
                TEST_WC_WALLET.into(),
            )
            .unwrap();

        tauri::async_runtime::block_on(async {
            let pump = tokio::spawn(std::future::pending::<()>());
            let changed = Arc::new(ChangedCoalescer::new(
                Arc::new(|_| {}),
                CHANGED_COALESCE_WINDOW,
            ));
            *host.live.lock().await = Some(LiveWalletConnect {
                client,
                pump_abort: pump.abort_handle(),
                changed,
                persistence_blocked: Arc::default(),
                session: Weak::new(),
                reconnect: Arc::default(),
            });
            assert_eq!(client_check.snapshot_state().await.sessions.len(), 1);
        });

        let resumes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let resumes_hook = Arc::clone(&resumes);
        host.set_resume_hook(Arc::new(move || {
            resumes_hook.fetch_add(1, Ordering::SeqCst);
        }));
        let host_obs = Arc::clone(&host);
        let sink = crate::bridge::TauriSink::new_with_observer(
            app.handle().clone(),
            Arc::default(),
            Some(Arc::new(move |ev| host_obs.observe_engine_event(ev))),
        )
        .unwrap();

        // Unlocked event must keep live WalletConnect state and pending request intact.
        sink.emit(EngineEvent::VaultLockState {
            network: DashNetwork::Testnet,
            state: LockState::Unlocked,
        });
        assert_eq!(resumes.load(Ordering::SeqCst), 1);
        sink.emit(EngineEvent::SessionOpened {
            network: DashNetwork::Testnet,
        });
        assert_eq!(resumes.load(Ordering::SeqCst), 2);
        tauri::async_runtime::block_on(async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            assert!(host.live.lock().await.is_some());
            assert_eq!(
                shell.inbox.connect.get(&pending_link_id).unwrap().answer,
                None
            );
        });

        // Auto-lock (`lock_vault_sync`) emits VaultLockState(Locked): must drop
        // the live client, erase in-memory keys/pairings, disable the client,
        // and decline pending WalletConnect App Connect entries (L1 + L6).
        sink.emit(EngineEvent::VaultLockState {
            network: DashNetwork::Testnet,
            state: LockState::Locked,
        });
        tauri::async_runtime::block_on(async {
            for _ in 0..40 {
                if host.live.lock().await.is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(host.live.lock().await.is_none());
            assert!(client_check.snapshot_state().await.sessions.is_empty());
            assert!(!client_check.is_enabled().await);
            assert_eq!(
                pending_rx.try_recv().unwrap(),
                ConnectOutcome::Rejected {
                    code: WC_ERR_USER_REJECTED,
                    message: "User rejected".into(),
                }
            );
            assert!(shell.inbox.take(None, "testnet").await.unwrap().is_empty());
        });
    }

    fn test_live(client: WalletConnectClient, session: Weak<NetworkSession>) -> LiveWalletConnect {
        LiveWalletConnect {
            client,
            pump_abort: tokio::spawn(std::future::pending::<()>()).abort_handle(),
            changed: Arc::new(ChangedCoalescer::new(
                Arc::new(|_| {}),
                CHANGED_COALESCE_WINDOW,
            )),
            persistence_blocked: Arc::default(),
            session,
            reconnect: Arc::default(),
        }
    }

    fn test_config(relay_url: String) -> ClientConfig {
        ClientConfig {
            enabled: true,
            project_id: Some("unit-test".into()),
            relay_url,
            metadata: dw_walletconnect::wallet_metadata(),
        }
    }

    fn app_connect_session_state(topic: &str, sym_key: [u8; 32], wallet: &str) -> PersistedState {
        let mut namespaces = std::collections::BTreeMap::new();
        namespaces.insert(
            dw_walletconnect::DASHEVO_NAMESPACE.to_owned(),
            dw_walletconnect::ApprovedNamespace {
                chains: vec![dw_walletconnect::DASHEVO_TESTNET_CHAIN.into()],
                accounts: vec![],
                methods: vec![METHOD_APP_CONNECT.into()],
                events: vec![],
            },
        );
        let mut state = PersistedState::empty();
        state.sessions.push(dw_walletconnect::PersistedSession {
            topic: topic.to_owned(),
            pairing_topic: hex::encode([8u8; 32]),
            sym_key: Zeroizing::new(sym_key),
            peer_public_key: hex::encode([7u8; 32]),
            peer: dw_walletconnect::Metadata {
                name: "Dapp".into(),
                description: String::new(),
                url: "https://dapp.example".into(),
                icons: vec![],
            },
            namespaces,
            expiry: dw_walletconnect::unix_seconds() + 3600,
            wallet_id: Some(wallet.to_owned()),
        });
        state
    }

    /// A relay that delivers App Connect request 5 on `topic` once it is
    /// subscribed, and holds every publish until `release` is sent.
    fn spawn_holding_relay(
        topic: String,
        sym_key: [u8; 32],
    ) -> (
        String,
        std::sync::mpsc::Receiver<Value>,
        std::sync::mpsc::Sender<()>,
    ) {
        use tokio_tungstenite::tungstenite::{Message, accept};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (published_tx, published_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut ws = accept(stream).unwrap();
            while let Ok(msg) = ws.read() {
                let Message::Text(text) = msg else {
                    continue;
                };
                let v: Value = serde_json::from_str(&text).unwrap();
                let Some(method) = v["method"].as_str() else {
                    continue;
                };
                if method == "irn_publish" {
                    let _ = published_tx.send(v["params"].clone());
                    if release_rx.recv().is_err() {
                        return;
                    }
                }
                let result = if method == "irn_subscribe" {
                    serde_json::json!("sub-1")
                } else {
                    serde_json::json!(true)
                };
                let reply = serde_json::json!({ "id": v["id"], "jsonrpc": "2.0", "result": result });
                if ws.send(Message::Text(reply.to_string().into())).is_err() {
                    return;
                }
                if method == "irn_subscribe" {
                    let request = dw_walletconnect::JsonRpcRequest::new(
                        5,
                        "wc_sessionRequest",
                        dw_walletconnect::SessionRequestParams {
                            request: dw_walletconnect::SessionRequestPayload {
                                method: METHOD_APP_CONNECT.into(),
                                params: serde_json::json!({ "uri": "dashpay://connect" }),
                                expiry_timestamp: None,
                            },
                            chain_id: dw_walletconnect::DASHEVO_TESTNET_CHAIN.into(),
                        },
                    );
                    let message = dw_walletconnect::encrypt_type0(
                        &sym_key,
                        &serde_json::to_vec(&request).unwrap(),
                    )
                    .unwrap();
                    let push = serde_json::json!({
                        "id": 9000,
                        "jsonrpc": "2.0",
                        "method": "irn_subscription",
                        "params": {
                            "id": "sub-1",
                            "data": { "topic": topic, "message": message, "publishedAt": 0, "tag": 1108 }
                        }
                    });
                    if ws.send(Message::Text(push.to_string().into())).is_err() {
                        return;
                    }
                }
            }
        });
        (url, published_rx, release_tx)
    }

    #[test]
    fn teardown_declines_pending_requests_before_a_replacement_can_start() {
        let topic = hex::encode([7u8; 32]);
        let sym_key = [9u8; 32];
        let (url, published, release) = spawn_holding_relay(topic.clone(), sym_key);
        let mut host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        host.denial_grace = Duration::from_secs(600);
        let host = Arc::new(host);
        tauri::async_runtime::block_on(async {
            let (client, _events) = WalletConnectClient::new(
                test_config(url),
                Some(app_connect_session_state(&topic, sym_key, TEST_WC_WALLET)),
            )
            .unwrap();
            client.connect().await.unwrap();
            tokio::time::timeout(Duration::from_secs(10), async {
                while !client.request_is_live(&topic, 5, 0).await {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the relay delivers the request");
            *host.live.lock().await = Some(test_live(client.clone(), Weak::new()));

            let tearing = Arc::clone(&host);
            let teardown = tokio::spawn(async move { tearing.stop_and_clear().await });
            let denial = tokio::task::spawn_blocking(move || {
                published.recv_timeout(Duration::from_secs(10))
            })
            .await
            .unwrap()
            .expect("the pending request is declined over the relay");
            assert!(host.live.try_lock().is_err());
            let plain =
                dw_walletconnect::decrypt_type0(&sym_key, denial["message"].as_str().unwrap())
                    .unwrap();
            assert!(matches!(
                dw_walletconnect::JsonRpcMessage::parse(&plain).unwrap(),
                dw_walletconnect::JsonRpcMessage::Error { id: 5, error } if error.code == WC_ERR_USER_REJECTED
            ));

            release.send(()).unwrap();
            teardown.await.unwrap();
            assert!(host.live.lock().await.is_none());
            assert!(!client.request_is_live(&topic, 5, 0).await);
        });
    }

    #[test]
    fn teardown_never_declines_an_app_connect_whose_approval_started() {
        let topic = hex::encode([7u8; 32]);
        let sym_key = [9u8; 32];
        let (url, published, _release) = spawn_holding_relay(topic.clone(), sym_key);
        let shell = Arc::new(Shell::new(None));
        let host = WalletConnectHost::new(Arc::clone(&shell), Arc::new(|_| {}), Arc::new(|| {}));
        tauri::async_runtime::block_on(async {
            let (client, _events) = WalletConnectClient::new(
                test_config(url),
                Some(app_connect_session_state(&topic, sym_key, TEST_WC_WALLET)),
            )
            .unwrap();
            client.connect().await.unwrap();
            tokio::time::timeout(Duration::from_secs(10), async {
                while !client.request_is_live(&topic, 5, 0).await {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the relay delivers the request");
            let (link_id, _rx) = shell
                .inbox
                .deliver_walletconnect_app_connect(
                    &sample_testnet_connect_uri(),
                    "https://dapp.example",
                    "Dapp",
                    topic.clone(),
                    5,
                    TEST_WC_WALLET.into(),
                )
                .unwrap();
            assert!(
                client
                    .reserve_live_request(&topic, 5, 0, || shell.inbox.connect.start(&link_id))
                    .await
                    .flatten()
                    .is_some()
            );
            *host.live.lock().await = Some(test_live(client.clone(), Weak::new()));

            host.stop_and_clear().await;

            assert!(published.try_recv().is_err());
            assert!(shell.inbox.connect.started(&link_id).is_some());
        });
    }

    #[test]
    fn a_replaced_clients_retry_never_takes_the_replacements_slot() {
        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        tauri::async_runtime::block_on(async {
            let cfg = test_config("ws://127.0.0.1:1".into());
            let (replaced, _replaced_events) = WalletConnectClient::new(cfg.clone(), None).unwrap();
            let (current, _current_events) = WalletConnectClient::new(cfg, None).unwrap();
            *host.live.lock().await = Some(test_live(current.clone(), Weak::new()));
            assert!(host.reconnect_slot(&replaced).await.is_none());
            assert!(host.reconnect_slot(&current).await.is_some());
            host.stop_and_clear().await;
        });
    }

    fn new_wallet(demo: &crate::ipc_tests::Demo) -> String {
        demo.ok("create_wallet", serde_json::json!({ "wordCount": 12 }))["walletId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn wallet_session(n: u8, wallet: &str) -> dw_walletconnect::PersistedSession {
        app_connect_session_state(&hex::encode([n; 32]), [n; 32], wallet)
            .sessions
            .remove(0)
    }

    fn topics(state: &PersistedState) -> Vec<String> {
        let mut topics: Vec<String> = state.sessions.iter().map(|s| s.topic.clone()).collect();
        topics.sort();
        topics
    }

    #[test]
    fn each_wallet_seals_only_its_own_sessions_and_all_of_them_restore() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let (a, b) = (new_wallet(&demo), new_wallet(&demo));
        let (wa, wb) = (parse_wallet_id(&a).unwrap(), parse_wallet_id(&b).unwrap());
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut both = PersistedState::empty();
        both.sessions = vec![wallet_session(1, &a), wallet_session(2, &b)];
        save_sealed_state(&session, &HashSet::new(), &both).unwrap().durable().unwrap();

        let file_a = read_state_file(&session, &state_file(&wa)).unwrap();
        let file_b = read_state_file(&session, &state_file(&wb)).unwrap();
        assert_eq!(topics(&open_sealed(&session, &wa, &file_a).unwrap()), [hex::encode([1u8; 32])]);
        assert_eq!(topics(&open_sealed(&session, &wb, &file_b).unwrap()), [hex::encode([2u8; 32])]);
        assert!(open_sealed(&session, &wb, &file_a).is_none());
        assert!(open_sealed(&session, &wa, &file_b).is_none());

        let restored = load_sealed_state(&session).unwrap();
        assert!(restored.blocked.is_empty());
        assert_eq!(topics(&restored.state), [hex::encode([1u8; 32]), hex::encode([2u8; 32])]);

        both.sessions.retain(|s| s.wallet_id.as_deref() == Some(b.as_str()));
        save_sealed_state(&session, &HashSet::new(), &both).unwrap().durable().unwrap();
        assert!(!state_path(&session, &wa).exists());
        assert_eq!(topics(&load_sealed_state(&session).unwrap().state), [hex::encode([2u8; 32])]);
    }

    #[test]
    fn removing_a_wallet_deletes_only_its_saved_sessions() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let (a, b) = (new_wallet(&demo), new_wallet(&demo));
        let (wa, wb) = (parse_wallet_id(&a).unwrap(), parse_wallet_id(&b).unwrap());
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut both = PersistedState::empty();
        both.sessions = vec![wallet_session(1, &a), wallet_session(2, &b)];
        save_sealed_state(&session, &HashSet::new(), &both).unwrap().durable().unwrap();

        let wipe = demo.ok(
            "authorize",
            serde_json::json!({
                "purpose": { "kind": "wipe" },
                "walletId": a,
                "credential": { "kind": "unencrypted" },
            }),
        );
        demo.ok(
            "remove_wallet",
            serde_json::json!({ "walletId": a, "grantId": wipe["id"] }),
        );

        assert!(!state_path(&session, &wa).exists());
        assert!(state_path(&session, &wb).exists());
        let restored = load_sealed_state(&session).unwrap();
        assert!(restored.blocked.is_empty());
        assert_eq!(topics(&restored.state), [hex::encode([2u8; 32])]);
    }

    #[test]
    fn a_disconnect_that_cannot_list_the_wallets_is_refused_and_keeps_the_saved_session() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::launched(|launch, _| {
            launch.network = DashNetwork::Testnet;
            launch.sync = Some(false);
            launch.no_platform = true;
            launch.spv_peers = vec!["127.0.0.1:1".into()];
            launch.dapi_addresses = vec!["https://127.0.0.1:1".into()];
        });
        demo.ok("open_network", serde_json::json!({}));
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = new_wallet(&demo);
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let topic = hex::encode([1u8; 32]);
        let saved = app_connect_session_state(&topic, [1u8; 32], &w);
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();
        let path = state_path(&session, &parse_wallet_id(&w).unwrap());
        let before = std::fs::read(&path).unwrap();

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        tauri::async_runtime::block_on(async {
            let (client, _events) =
                WalletConnectClient::new(test_config("ws://127.0.0.1:1".into()), Some(saved))
                    .unwrap();
            *host.live.lock().await = Some(test_live(client.clone(), Arc::downgrade(&session)));

            assert_eq!(demo.ok("close_network", serde_json::json!({})), true);
            assert!(session.wallet_infos().is_err());
            assert!(host.disconnect(&session, &client, &topic).await.is_err());
            assert!(host.save_failed());
            assert_eq!(client.snapshot_state().await.sessions.len(), 1);
            host.stop_and_clear().await;
        });
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn a_watch_only_wallets_session_never_blocks_saving_the_others() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let seeded = new_wallet(&demo);
        let xpub = demo.ok(
            "account_xpub",
            serde_json::json!({ "walletId": seeded, "account": 0 }),
        )["xpub"]
            .clone();
        let watched = demo
            .ok(
                "import_watch_only",
                serde_json::json!({ "xpub": xpub, "options": { "name": "Watched" } }),
            )
            .as_str()
            .unwrap()
            .to_owned();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut both = PersistedState::empty();
        both.sessions = vec![wallet_session(1, &seeded), wallet_session(2, &watched)];

        save_sealed_state(&session, &HashSet::new(), &both).unwrap().durable().unwrap();
        assert!(!state_path(&session, &parse_wallet_id(&watched).unwrap()).exists());
        assert_eq!(topics(&load_sealed_state(&session).unwrap().state), [hex::encode([1u8; 32])]);
    }

    #[cfg(unix)]
    #[test]
    fn a_disconnect_published_but_not_synced_forgets_the_session_and_reports_the_save() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = new_wallet(&demo);
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut saved = PersistedState::empty();
        saved.sessions = vec![wallet_session(1, &w), wallet_session(2, &w)];
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        tauri::async_runtime::block_on(async {
            let (client, _events) =
                WalletConnectClient::new(test_config("ws://127.0.0.1:1".into()), Some(saved))
                    .unwrap();
            *host.live.lock().await = Some(test_live(client.clone(), Arc::downgrade(&session)));

            FAIL_DIR_SYNC.set(true);
            let disconnected = host.disconnect(&session, &client, &hex::encode([1u8; 32])).await;
            FAIL_DIR_SYNC.set(false);
            disconnected.unwrap();
            assert!(host.save_failed());
            assert_eq!(topics(&client.snapshot_state().await), [hex::encode([2u8; 32])]);
            assert_eq!(topics(&load_sealed_state(&session).unwrap().state), [hex::encode([2u8; 32])]);

            host.persist(&session).await.unwrap();
            assert!(!host.save_failed());
            assert_eq!(topics(&load_sealed_state(&session).unwrap().state), [hex::encode([2u8; 32])]);
            host.stop_and_clear().await;
        });
    }

    #[test]
    fn removing_a_wallet_disconnects_its_live_sessions_without_waiting_for_the_relay() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let (a, b) = (new_wallet(&demo), new_wallet(&demo));
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let (topic_a, key_a) = (hex::encode([1u8; 32]), [1u8; 32]);
        let mut both = app_connect_session_state(&topic_a, key_a, &a);
        both.sessions.push(wallet_session(2, &b));
        let (url, published, release) = spawn_holding_relay(topic_a.clone(), key_a);

        let (client, _events) = tauri::async_runtime::block_on(async {
            let (client, events) = WalletConnectClient::new(test_config(url), Some(both)).unwrap();
            client.connect().await.unwrap();
            *state.walletconnect.live.lock().await =
                Some(test_live(client.clone(), Arc::downgrade(&session)));
            (client, events)
        });

        let wipe = demo.ok(
            "authorize",
            serde_json::json!({
                "purpose": { "kind": "wipe" },
                "walletId": a,
                "credential": { "kind": "unencrypted" },
            }),
        );
        let started = Instant::now();
        demo.ok(
            "remove_wallet",
            serde_json::json!({ "walletId": a, "grantId": wipe["id"] }),
        );
        assert!(started.elapsed() < Duration::from_secs(2));

        let params = published.recv_timeout(Duration::from_secs(5)).expect("wc_sessionDelete");
        assert_eq!(params["topic"], topic_a);
        assert_eq!(params["tag"], 1112);
        let plain = dw_walletconnect::decrypt_type0(&key_a, params["message"].as_str().unwrap()).unwrap();
        let delete: Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(delete["method"], "wc_sessionDelete");
        assert_eq!(delete["params"]["code"], 6000);
        assert_eq!(
            tauri::async_runtime::block_on(client.sessions())
                .unwrap()
                .into_iter()
                .map(|s| s.topic)
                .collect::<Vec<_>>(),
            [hex::encode([2u8; 32])]
        );
        drop(release);
        tauri::async_runtime::block_on(state.walletconnect.stop_and_clear());
    }

    #[test]
    fn a_lock_clear_that_runs_after_an_unlock_keeps_the_resumed_client() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": "correct horse" }));
        new_wallet(&demo);
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let host = Arc::new(WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        ));
        tauri::async_runtime::block_on(async {
            let (client, _events) =
                WalletConnectClient::new(test_config("ws://127.0.0.1:1".into()), None).unwrap();
            *host.live.lock().await = Some(test_live(client.clone(), Arc::downgrade(&session)));

            host.observe_engine_event(&AppEvent::VaultLockState {
                network: "testnet".into(),
                state: LockStateName::Locked,
            });
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(host.live.lock().await.is_some());
            assert!(client.is_enabled().await);
            host.clear_unless_reopened().await;
            assert!(host.live.lock().await.is_some());
            assert!(client.is_enabled().await);

            assert_eq!(demo.ok("close_network", serde_json::json!({})), true);
            host.observe_engine_event(&AppEvent::SessionClosed {
                network: "testnet".into(),
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                while host.live.lock().await.is_some() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("a closed session's client is retired");
            assert!(!client.is_enabled().await);
        });
    }

    #[test]
    fn a_disconnect_saves_only_its_own_wallets_file() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let (a, b) = (new_wallet(&demo), new_wallet(&demo));
        let (wa, wb) = (parse_wallet_id(&a).unwrap(), parse_wallet_id(&b).unwrap());
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut both = PersistedState::empty();
        both.sessions = vec![wallet_session(1, &a), wallet_session(2, &b)];
        save_sealed_state(&session, &HashSet::new(), &both).unwrap().durable().unwrap();
        let path_b = state_path(&session, &wb);
        std::fs::remove_file(&path_b).unwrap();
        std::fs::create_dir(&path_b).unwrap();
        std::fs::write(path_b.join("keep"), b"x").unwrap();
        assert!(save_sealed_state(&session, &HashSet::new(), &both).is_err());

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        tauri::async_runtime::block_on(async {
            let (client, _events) =
                WalletConnectClient::new(test_config("ws://127.0.0.1:1".into()), Some(both))
                    .unwrap();
            *host.live.lock().await = Some(test_live(client.clone(), Arc::downgrade(&session)));

            host.disconnect(&session, &client, &hex::encode([1u8; 32])).await.unwrap();
            assert!(!host.save_failed());
            assert_eq!(topics(&client.snapshot_state().await), [hex::encode([2u8; 32])]);
            assert!(!state_path(&session, &wa).exists());
            host.stop_and_clear().await;
        });
    }

    #[cfg(unix)]
    #[test]
    fn deleting_a_wallets_last_saved_session_reports_an_unsynced_folder() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = new_wallet(&demo);
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut saved = PersistedState::empty();
        saved.sessions = vec![wallet_session(1, &w)];
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();

        FAIL_DIR_SYNC.set(true);
        let removed = save_sealed_state(&session, &HashSet::new(), &PersistedState::empty());
        FAIL_DIR_SYNC.set(false);
        assert!(matches!(removed, Ok(dw_fs::Replaced::Unsynced(_))), "{removed:?}");
        assert!(!state_path(&session, &parse_wallet_id(&w).unwrap()).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_reset_removes_a_link_at_a_wallets_state_file_without_following_it() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = parse_wallet_id(&new_wallet(&demo)).unwrap();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let _ = open_state_dir(&session, true).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("target");
        std::fs::write(&target, b"not ours").unwrap();
        std::os::unix::fs::symlink(&target, state_path(&session, &w)).unwrap();
        assert!(load_sealed_state(&session).unwrap().blocked.contains(&w));

        let host = WalletConnectHost::new(
            Arc::new(Shell::new(None)),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        tauri::async_runtime::block_on(host.reset_saved_sessions(&session)).unwrap();
        assert!(std::fs::symlink_metadata(state_path(&session, &w)).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"not ours");
        assert!(load_sealed_state(&session).unwrap().blocked.is_empty());
    }

    #[test]
    fn a_watch_only_wallet_cannot_approve_a_session() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let seeded = new_wallet(&demo);
        let xpub = demo.ok(
            "account_xpub",
            serde_json::json!({ "walletId": seeded, "account": 0 }),
        )["xpub"]
            .clone();
        let watched = demo
            .ok(
                "import_watch_only",
                serde_json::json!({ "xpub": xpub, "options": { "name": "Watched" } }),
            )
            .as_str()
            .unwrap()
            .to_owned();
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");

        check_approving_wallet(&session, &parse_wallet_id(&seeded).unwrap()).unwrap();
        let err =
            check_approving_wallet(&session, &parse_wallet_id(&watched).unwrap()).unwrap_err();
        assert!(err.message.contains("watch-only"), "{}", err.message);
    }

    #[test]
    fn the_unreleased_single_state_file_is_deleted_on_load() {
        use tauri::Manager as _;

        let demo = crate::ipc_tests::Demo::new();
        demo.open();
        demo.ok("create_vault", serde_json::json!({ "passphrase": null }));
        let w = new_wallet(&demo);
        let state = demo.handle().state::<AppState>();
        let session = state.session_now().expect("session open");
        let mut saved = PersistedState::empty();
        saved.sessions = vec![wallet_session(1, &w)];
        save_sealed_state(&session, &HashSet::new(), &saved).unwrap().durable().unwrap();
        write_state_file(&session, LEGACY_STATE_FILE, b"old").unwrap().durable().unwrap();
        let legacy = session.data_dir().join(STATE_DIR).join(LEGACY_STATE_FILE);
        assert!(legacy.exists());

        let loaded = load_sealed_state(&session).unwrap();
        assert!(!legacy.exists());
        assert!(loaded.blocked.is_empty());
        assert_eq!(topics(&loaded.state), [hex::encode([1u8; 32])]);
    }
}
