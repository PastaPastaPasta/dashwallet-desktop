//! Experimental WalletConnect v2 wallet commands and relay host (testnet only).
//!
//! Raw dapp payloads are decoded and validated in `dw-walletconnect` before
//! anything crosses IPC. No command signs dapp data. `dashevo_getIdentities`
//! returns public identity ids and DPNS usernames only; `dashevo_appConnect`
//! enters the existing `ConnectLinks` inbox and `AppConnectSheet` with its
//! return channel bound to the WalletConnect JSON-RPC request.

use std::collections::HashSet;
use std::io::{ErrorKind, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use dw_engine::{DashNetwork, NetworkSession, WalletId};
use dw_vault::LockState;
use dw_walletconnect::{
    AppConnectParams, AppConnectResult, ClientConfig, GetIdentitiesResult, IdentityInfo,
    METHOD_APP_CONNECT, METHOD_GET_IDENTITIES, PersistedState, SessionProposal, SessionSummary,
    VerifyStatus, WC_ERR_UNSUPPORTED_METHODS, WC_ERR_USER_REJECTED, WalletConnectClient,
    WalletEvent, validate_proposal,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;
use ts_rs::TS;
use zeroize::Zeroizing;

use crate::bridge::AppEvent;
use crate::dto::platform::LockProgress;
use crate::dto::{LockStateName, cap_text};
use crate::error::AppError;
use crate::ipc::commands;
use crate::settings;
use crate::shell::links::ConnectOutcome;
use crate::shell::{Shell, ShellEvent};
use crate::state::{AppState, parse_wallet_id};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

const STATE_DIR: &str = "walletconnect";
const STATE_FILE: &str = "state.sealed";
const SEAL_PURPOSE: &str = "walletconnect.v1";
const MAX_STATE_BYTES: u64 = 2 * 1024 * 1024;
const APP_CONNECT_TIMEOUT: Duration = Duration::from_secs(300);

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
    wallet_id: String,
    sealed: String,
}

struct LiveWalletConnect {
    client: WalletConnectClient,
    pump_abort: tokio::task::AbortHandle,
    session_dir: PathBuf,
}

/// Process-wide WalletConnect host owned by [`AppState`].
pub(crate) struct WalletConnectHost {
    live: AsyncMutex<Option<LiveWalletConnect>>,
    emit_shell: Arc<dyn Fn(ShellEvent) + Send + Sync>,
    reveal: Arc<dyn Fn() + Send + Sync>,
}

impl WalletConnectHost {
    pub(crate) fn new(
        emit_shell: Arc<dyn Fn(ShellEvent) + Send + Sync>,
        reveal: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            live: AsyncMutex::new(None),
            emit_shell,
            reveal,
        }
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
                host.stop_and_clear().await;
            });
        }
    }

    pub(crate) async fn sync_settings(&self, state: &AppState) {
        let on = state.window_network() == DashNetwork::Testnet
            && settings::read(&state.data_root)
                .wallet_connect_networks
                .iter()
                .any(|n| n == "testnet");
        if !on {
            self.stop_and_clear().await;
        }
    }

    async fn stop_and_clear(&self) {
        let prev = self.live.lock().await.take();
        if let Some(live) = prev {
            live.pump_abort.abort();
            live.client.clear_memory().await;
        }
    }

    async fn ensure_client(
        &self,
        state: &AppState,
        session: &Arc<NetworkSession>,
    ) -> Result<WalletConnectClient, AppError> {
        let config = ClientConfig::from_env(true);
        if !config.is_configured() {
            return Err(AppError::invalid_argument(
                "WalletConnect is not configured",
            ));
        }

        let mut guard = self.live.lock().await;
        let session_dir = session.data_dir().to_path_buf();
        if let Some(live) = guard.as_ref() {
            if live.session_dir == session_dir && live.client.is_enabled().await {
                return Ok(live.client.clone());
            }
            live.pump_abort.abort();
            live.client.clear_memory().await;
            *guard = None;
        }

        let persisted = load_sealed_state(session);
        let (client, mut events) = WalletConnectClient::new(config, persisted)
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;

        let client_for_pump = client.clone();
        let session_for_pump = Arc::clone(session);
        let shell_for_pump = Arc::clone(&state.shell);
        let data_root = state.data_root.clone();
        let emit_shell = Arc::clone(&self.emit_shell);
        let reveal = Arc::clone(&self.reveal);

        let pump = tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    WalletEvent::ProposalReceived(_)
                    | WalletEvent::ProposalAutoRejected { .. }
                    | WalletEvent::TamperedEnvelope { .. }
                    | WalletEvent::RelayDisconnected => {
                        emit_shell(ShellEvent::WalletConnectChanged);
                    }
                    WalletEvent::SessionSettled(_)
                    | WalletEvent::SessionDeleted { .. }
                    | WalletEvent::StateChanged => {
                        let snap = client_for_pump.snapshot_state().await;
                        let _ = save_sealed_state(&session_for_pump, &snap);
                        emit_shell(ShellEvent::WalletConnectChanged);
                    }
                    WalletEvent::SessionRequest(req) => {
                        handle_session_request(
                            &client_for_pump,
                            &session_for_pump,
                            &shell_for_pump,
                            &data_root,
                            &emit_shell,
                            &reveal,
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
            session_dir,
        });
        Ok(client)
    }

    async fn persist(&self, session: &Arc<NetworkSession>) {
        let client = self.live.lock().await.as_ref().map(|l| l.client.clone());
        if let Some(client) = client {
            let snap = client.snapshot_state().await;
            let _ = save_sealed_state(session, &snap);
        }
    }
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

fn clean_text(raw: &str, max_bytes: usize) -> String {
    let filtered: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cap_text(filtered.trim().to_owned(), max_bytes)
}

fn proposal_dto(p: &SessionProposal) -> Option<WalletConnectProposal> {
    let plan = validate_proposal(p, dw_walletconnect::unix_seconds()).ok()?;
    Some(WalletConnectProposal {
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

fn state_path(session: &NetworkSession) -> PathBuf {
    session.data_dir().join(STATE_DIR).join(STATE_FILE)
}

fn sealing_wallet(session: &NetworkSession) -> Option<WalletId> {
    let infos = session.wallet_infos().ok()?;
    infos
        .into_iter()
        .map(|w| w.wallet_id)
        .find(|id| session.vault().has_wallet_secret(&id.0))
}

fn save_sealed_state(session: &NetworkSession, state: &PersistedState) -> Result<(), AppError> {
    let Some(wallet_id) = sealing_wallet(session) else {
        return Ok(());
    };
    let plain: Zeroizing<Vec<u8>> = state
        .to_zeroizing_json()
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    let sealed = session
        .vault()
        .seal_wallet_data(&wallet_id.0, SEAL_PURPOSE, &plain)
        .map_err(|_| AppError::invalid_argument("could not seal WalletConnect state"))?;
    let envelope = SealedEnvelope {
        version: 1,
        wallet_id: hex::encode(wallet_id.0),
        sealed: BASE64.encode(sealed),
    };
    let dir = session.data_dir().join(STATE_DIR);
    dw_fs::create_private_dir(&dir)
        .map_err(|e| AppError::invalid_argument(format!("walletconnect dir: {e}")))?;
    let encoded = serde_json::to_vec(&envelope)
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    let mut temp = tempfile::NamedTempFile::new_in(&dir)
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    temp.write_all(&encoded)
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    temp.persist(state_path(session))
        .map_err(|e| AppError::invalid_argument(e.to_string()))?;
    Ok(())
}

fn load_sealed_state(session: &NetworkSession) -> Option<PersistedState> {
    let path = state_path(session);
    let file = match dw_fs::open_owner_only(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        Err(_) => return None,
    };
    let mut raw = Vec::new();
    file.take(MAX_STATE_BYTES + 1).read_to_end(&mut raw).ok()?;
    if raw.len() as u64 > MAX_STATE_BYTES {
        return None;
    }
    let envelope: SealedEnvelope = serde_json::from_slice(&raw).ok()?;
    if envelope.version != 1 {
        return None;
    }
    let wallet_bytes = hex::decode(&envelope.wallet_id).ok()?;
    let wallet_arr: [u8; 32] = wallet_bytes.try_into().ok()?;
    let sealed = BASE64.decode(&envelope.sealed).ok()?;
    let plain = session
        .vault()
        .open_wallet_data(&wallet_arr, SEAL_PURPOSE, &sealed)
        .ok()?;
    PersistedState::from_json_slice(&plain).ok()
}

fn collect_public_identities(session: &Arc<NetworkSession>) -> Vec<IdentityInfo> {
    let Ok(wallets) = session.wallet_infos() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for wallet in wallets {
        let dashpay = session.dashpay(wallet.wallet_id);
        let Ok(identities) = dashpay.identities() else {
            continue;
        };
        for id in identities {
            if seen.insert(id.identity.clone()) {
                out.push(IdentityInfo {
                    identity_id: id.identity,
                    username: id.main_name.or_else(|| id.names.into_iter().next()),
                });
            }
        }
    }
    out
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

async fn handle_session_request(
    client: &WalletConnectClient,
    session: &Arc<NetworkSession>,
    shell: &Arc<Shell>,
    data_root: &Path,
    emit_shell: &Arc<dyn Fn(ShellEvent) + Send + Sync>,
    reveal: &Arc<dyn Fn() + Send + Sync>,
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
            let identities = collect_public_identities(session);
            let result = serde_json::to_value(GetIdentitiesResult { identities })
                .unwrap_or_else(|_| serde_json::json!({ "identities": [] }));
            let _ = client.respond_request_ok(&req.topic, req.id, result).await;
        }
        METHOD_APP_CONNECT => {
            let Some(uri) = parse_app_connect_uri(&req.params) else {
                let _ = client
                    .respond_request_err(&req.topic, req.id, -32602, "Missing uri parameter")
                    .await;
                return;
            };
            let (link_id, rx) = match shell.inbox.deliver_walletconnect_app_connect(
                &uri,
                &req.peer.url,
                &req.peer.name,
                req.topic.clone(),
                req.id,
            ) {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = client
                        .respond_request_err(&req.topic, req.id, e.code(), e.message())
                        .await;
                    return;
                }
            };
            reveal();
            emit_shell(ShellEvent::LinksPending);

            let client_reply = client.clone();
            let shell_reply = Arc::clone(shell);
            let topic = req.topic;
            let request_id = req.id;
            tokio::spawn(async move {
                match tokio::time::timeout(APP_CONNECT_TIMEOUT, rx).await {
                    Ok(Ok(ConnectOutcome::Approved {
                        identity,
                        keys_added,
                    })) => {
                        let res = serde_json::to_value(AppConnectResult {
                            status: "ok".into(),
                            identity,
                            keys_added,
                        })
                        .unwrap_or(Value::Null);
                        let _ = client_reply.respond_request_ok(&topic, request_id, res).await;
                    }
                    Ok(Ok(ConnectOutcome::Rejected { code, message })) => {
                        let _ = client_reply
                            .respond_request_err(&topic, request_id, code, &message)
                            .await;
                    }
                    Ok(Err(_)) => {
                        let _ = client_reply
                            .respond_request_err(
                                &topic,
                                request_id,
                                WC_ERR_USER_REJECTED,
                                "User rejected",
                            )
                            .await;
                    }
                    Err(_) => {
                        shell_reply.inbox.connect.forget(&link_id);
                        let _ = client_reply
                            .respond_request_err(
                                &topic,
                                request_id,
                                WC_ERR_USER_REJECTED,
                                "User rejected",
                            )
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

fn parse_proposal_id(id: &str) -> Result<u64, AppError> {
    id.trim()
        .parse::<u64>()
        .map_err(|_| AppError::invalid_argument("invalid proposal id"))
}

commands! {
    /// Reports whether WalletConnect is supported on the window's network,
    /// enabled in Settings, and configured with `DW_WALLETCONNECT_PROJECT_ID`.
    /// Never opens a relay connection.
    #[facade()]
    fn walletconnect_status(state) -> WalletConnectStatus {
        let network_supported = state.window_network() == DashNetwork::Testnet;
        let enabled = network_supported && is_flag_enabled(&state.data_root);
        let configured = ClientConfig::from_env(true).is_configured();
        let active = enabled
            && configured
            && state
                .session_now()
                .is_some_and(|s| matches!(s.network(), DashNetwork::Testnet) && is_vault_open(&s));
        Ok(WalletConnectStatus {
            enabled,
            configured,
            network_supported,
            active,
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
        state.walletconnect.persist(&session).await;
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

    /// Approves a pending proposal from the Rust inbox using the wallet's
    /// public testnet identity ids (no keys, no signatures).
    #[facade("NetworkSession::vault", "Vault::status", "DashPay::identities")]
    fn walletconnect_approve_proposal(
        state,
        proposal_id: String,
        wallet_id: String,
    ) -> WalletConnectSession {
        let session = active(&state).await?;
        let id = parse_proposal_id(&proposal_id)?;
        let wid = parse_wallet_id(&wallet_id)?;
        let identity_ids: Vec<String> = session
            .dashpay(wid)
            .identities()
            .map(|list| list.into_iter().map(|i| i.identity).collect())
            .unwrap_or_default();
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        let settled = client
            .approve_proposal(id, &identity_ids, &[])
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        state.walletconnect.persist(&session).await;
        Ok(session_dto(&settled))
    }

    /// Rejects a pending proposal from the Rust inbox with error 5000.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn walletconnect_reject_proposal(state, proposal_id: String) -> () {
        let session = active(&state).await?;
        let id = parse_proposal_id(&proposal_id)?;
        let client = state.walletconnect.ensure_client(&state, &session).await?;
        client
            .reject_proposal(id)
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
        client
            .disconnect_session(&topic)
            .await
            .map_err(|e| AppError::invalid_argument(e.to_string()))?;
        state.walletconnect.persist(&session).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            .call(
                "walletconnect_pair",
                serde_json::json!({ "uri": "wc:ab" }),
            )
            .unwrap_err();
        assert_eq!(err["code"], "invalid_argument");
    }

    #[test]
    fn auto_lock_engine_event_clears_walletconnect_host() {
        use dw_engine::{EngineEvent, EventSink};

        let app = tauri::test::mock_app();
        let host = Arc::new(WalletConnectHost::new(Arc::new(|_| {}), Arc::new(|| {})));

        let mut persisted = PersistedState::empty(Zeroizing::new([0x22; 32]));
        persisted.pairings.push(dw_walletconnect::PersistedPairing {
            topic: "ab".repeat(32),
            sym_key: Zeroizing::new([0x33; 32]),
            expiry: dw_walletconnect::unix_seconds() + 3600,
            peer_metadata: None,
        });
        let cfg = ClientConfig {
            enabled: true,
            project_id: Some("unit-test".into()),
            relay_url: dw_walletconnect::DEFAULT_RELAY_URL.into(),
            metadata: dw_walletconnect::wallet_metadata(),
        };
        let (client, _events) = WalletConnectClient::new(cfg, Some(persisted)).unwrap();
        let client_check = client.clone();

        tauri::async_runtime::block_on(async {
            let pump = tokio::spawn(std::future::pending::<()>());
            *host.live.lock().await = Some(LiveWalletConnect {
                client,
                pump_abort: pump.abort_handle(),
                session_dir: PathBuf::from("/tmp/wc-lock-test"),
            });
            assert_eq!(client_check.snapshot_state().await.pairings.len(), 1);
        });

        let host_obs = Arc::clone(&host);
        let sink = crate::bridge::TauriSink::new_with_observer(
            app.handle().clone(),
            Arc::default(),
            Some(Arc::new(move |ev| host_obs.observe_engine_event(ev))),
        )
        .unwrap();

        // Unlocked event must keep live WalletConnect state intact.
        sink.emit(EngineEvent::VaultLockState {
            network: DashNetwork::Testnet,
            state: LockState::Unlocked,
        });
        tauri::async_runtime::block_on(async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            assert!(host.live.lock().await.is_some());
        });

        // Auto-lock (`lock_vault_sync`) emits VaultLockState(Locked): must drop
        // the live client and erase in-memory keys/pairings.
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
            assert!(client_check.snapshot_state().await.pairings.is_empty());
        });
    }
}
