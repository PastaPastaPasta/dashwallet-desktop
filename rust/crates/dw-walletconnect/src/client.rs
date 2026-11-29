//! Async WalletConnect v2 Sign wallet client managing pairings, proposals,
//! sessions, request inboxes, and relay transport.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::sync::{Mutex, mpsc};
use zeroize::Zeroizing;

use crate::crypto::{
    RelayAuthKey, decode_hex_32, decrypt_envelope, derive_sym_key, encrypt_type0,
    generate_x25519_keypair, topic_from_sym_key,
};
use crate::persistence::{PersistedPairing, PersistedSession, PersistedState};
use crate::protocol::{
    DEFAULT_PAIRING_EXPIRY_SECS, DEFAULT_PROPOSAL_EXPIRY_SECS, DEFAULT_SESSION_EXPIRY_SECS,
    JsonRpcFailure, JsonRpcMessage, JsonRpcRequest, JsonRpcResult, Metadata, Proposer,
    RelayProtocol, SessionDeleteParams, SessionProposal, SessionProposeParams,
    SessionProposeResult, SessionRequest, SessionRequestParams, SessionSettleParams,
    SessionSummary, TAG_PAIRING_DELETE_RESP, TAG_PAIRING_PING_RESP, TAG_SESSION_DELETE,
    TAG_SESSION_DELETE_RESP, TAG_SESSION_PING_RESP, TAG_SESSION_PROPOSE_AUTO_REJECT,
    TAG_SESSION_PROPOSE_REJECT, TAG_SESSION_PROPOSE_RESP, TAG_SESSION_REQUEST_RESP,
    TAG_SESSION_SETTLE, TTL_PAIRING_DELETE, TTL_PAIRING_PING, TTL_PROPOSE, TTL_REQUEST,
    TTL_SESSION_DELETE, TTL_SESSION_PING, TTL_SETTLE, VerifyStatus, WC_ERR_EXPIRED,
    WC_ERR_USER_DISCONNECTED, WC_ERR_USER_REJECTED, build_approved_namespaces, validate_proposal,
    validate_session_request,
};
use crate::relay::{RelayClient, RelaySubscriptionData};
use crate::uri::PairingUri;
use crate::{DEFAULT_RELAY_URL, Error, PROJECT_ID_ENV, wallet_metadata};

const MAX_PAIRINGS: usize = 32;
const MAX_SESSIONS: usize = 32;
const MAX_PROPOSALS: usize = 16;
const MAX_REQUESTS: usize = 32;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    pub enabled: bool,
    pub project_id: Option<String>,
    pub relay_url: String,
    pub metadata: Metadata,
}

impl ClientConfig {
    pub fn from_env(enabled: bool) -> Self {
        Self {
            enabled,
            project_id: std::env::var(PROJECT_ID_ENV)
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            relay_url: DEFAULT_RELAY_URL.into(),
            metadata: wallet_metadata(),
        }
    }

    pub fn is_configured(&self) -> bool {
        self.project_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    }
}

#[derive(Debug, Clone)]
pub enum WalletEvent {
    ProposalReceived(SessionProposal),
    ProposalAutoRejected { id: u64, reason: Error },
    SessionSettled(SessionSummary),
    SessionRequest(SessionRequest),
    SessionDeleted { topic: String },
    TamperedEnvelope { topic: String },
    StateChanged,
    RelayDisconnected,
}

struct Inner {
    config: ClientConfig,
    auth_key: RelayAuthKey,
    pairings: BTreeMap<String, PersistedPairing>,
    sessions: BTreeMap<String, PersistedSession>,
    proposals: BTreeMap<u64, SessionProposal>,
    requests: BTreeMap<(String, u64), SessionRequest>,
    subscriptions: HashMap<String, String>,
    relay: Option<RelayClient>,
    pump_abort: Option<tokio::task::AbortHandle>,
}

impl Inner {
    fn ensure_ready(&self) -> Result<(), Error> {
        if !self.config.enabled {
            return Err(Error::Disabled);
        }
        if !self.config.is_configured() {
            return Err(Error::MissingProjectId);
        }
        Ok(())
    }

    fn snapshot(&self) -> PersistedState {
        PersistedState {
            version: 1,
            relay_auth_seed: Zeroizing::new(*self.auth_key.seed()),
            pairings: self.pairings.values().cloned().collect(),
            sessions: self.sessions.values().cloned().collect(),
        }
    }
}

/// Cloneable handle to the WalletConnect v2 wallet client.
#[derive(Clone)]
pub struct WalletConnectClient {
    inner: Arc<Mutex<Inner>>,
    events_tx: mpsc::UnboundedSender<WalletEvent>,
    next_rpc_id: Arc<AtomicU64>,
}

impl WalletConnectClient {
    pub fn new(
        config: ClientConfig,
        persisted: Option<PersistedState>,
    ) -> Result<(Self, mpsc::UnboundedReceiver<WalletEvent>), Error> {
        let (auth_key, pairings, sessions) = match persisted {
            Some(state) => {
                let auth_key = RelayAuthKey::from_seed(*state.relay_auth_seed);
                let now = unix_seconds();
                let pairings = state
                    .pairings
                    .into_iter()
                    .filter(|p| p.expiry > now)
                    .map(|p| (p.topic.clone(), p))
                    .collect();
                let sessions = state
                    .sessions
                    .into_iter()
                    .filter(|s| s.expiry > now)
                    .map(|s| (s.topic.clone(), s))
                    .collect();
                (auth_key, pairings, sessions)
            }
            None => (RelayAuthKey::generate()?, BTreeMap::new(), BTreeMap::new()),
        };

        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let inner = Inner {
            config,
            auth_key,
            pairings,
            sessions,
            proposals: BTreeMap::new(),
            requests: BTreeMap::new(),
            subscriptions: HashMap::new(),
            relay: None,
            pump_abort: None,
        };
        Ok((
            Self {
                inner: Arc::new(Mutex::new(inner)),
                events_tx,
                next_rpc_id: Arc::new(AtomicU64::new(100)),
            },
            events_rx,
        ))
    }

    pub async fn is_configured(&self) -> bool {
        self.inner.lock().await.config.is_configured()
    }

    pub async fn is_enabled(&self) -> bool {
        self.inner.lock().await.config.enabled
    }

    pub async fn set_enabled(&self, enabled: bool) {
        let mut inner = self.inner.lock().await;
        inner.config.enabled = enabled;
        if !enabled {
            Self::stop_relay_locked(&mut inner).await;
            inner.proposals.clear();
            inner.requests.clear();
        }
    }

    /// Replaces in-memory state with a restored `PersistedState` (e.g. after
    /// unlocking the vault).
    pub async fn load_state(&self, state: PersistedState) {
        let now = unix_seconds();
        let mut inner = self.inner.lock().await;
        inner.auth_key = RelayAuthKey::from_seed(*state.relay_auth_seed);
        inner.pairings = state
            .pairings
            .into_iter()
            .filter(|p| p.expiry > now)
            .map(|p| (p.topic.clone(), p))
            .collect();
        inner.sessions = state
            .sessions
            .into_iter()
            .filter(|s| s.expiry > now)
            .map(|s| (s.topic.clone(), s))
            .collect();
    }

    /// Erases all in-memory keys, sessions, pairings, and closes the relay
    /// connection (e.g. on vault lock).
    pub async fn clear_memory(&self) {
        let mut inner = self.inner.lock().await;
        Self::stop_relay_locked(&mut inner).await;
        inner.pairings.clear();
        inner.sessions.clear();
        inner.proposals.clear();
        inner.requests.clear();
    }

    pub async fn snapshot_state(&self) -> PersistedState {
        self.inner.lock().await.snapshot()
    }

    async fn stop_relay_locked(inner: &mut Inner) {
        if let Some(abort) = inner.pump_abort.take() {
            abort.abort();
        }
        if let Some(relay) = inner.relay.take() {
            relay.close().await;
        }
        inner.subscriptions.clear();
    }

    /// Connects to the configured WalletConnect relay and subscribes to all
    /// active pairing and session topics. Refuses when disabled or missing
    /// project id without opening any socket.
    pub async fn connect(&self) -> Result<(), Error> {
        let (relay_url, project_id, auth_key, topics) = {
            let inner = self.inner.lock().await;
            inner.ensure_ready()?;
            if inner.relay.is_some() {
                return Ok(());
            }
            let topics: Vec<String> = inner
                .pairings
                .keys()
                .chain(inner.sessions.keys())
                .cloned()
                .collect();
            (
                inner.config.relay_url.clone(),
                inner.config.project_id.clone().unwrap_or_default(),
                inner.auth_key.clone(),
                topics,
            )
        };

        let (relay, mut rx) =
            RelayClient::connect(&relay_url, &project_id, &auth_key, unix_seconds()).await?;

        let mut subs = HashMap::new();
        for topic in topics {
            if let Ok(sub_id) = relay.subscribe(&topic).await {
                subs.insert(topic, sub_id);
            }
        }

        let this = self.clone();
        let pump = tokio::spawn(async move {
            while let Some(data) = rx.recv().await {
                this.handle_relay_data(data).await;
            }
            let _ = this.events_tx.send(WalletEvent::RelayDisconnected);
            let mut inner = this.inner.lock().await;
            inner.relay = None;
            inner.subscriptions.clear();
        });

        let mut inner = self.inner.lock().await;
        if !inner.config.enabled {
            pump.abort();
            relay.close().await;
            return Err(Error::Disabled);
        }
        inner.relay = Some(relay);
        inner.subscriptions = subs;
        inner.pump_abort = Some(pump.abort_handle());
        Ok(())
    }

    pub async fn disconnect_relay(&self) {
        let mut inner = self.inner.lock().await;
        Self::stop_relay_locked(&mut inner).await;
    }

    /// Pairs from a `wc:` v2 URI, connecting to the relay if needed and
    /// subscribing to the pairing topic.
    pub async fn pair(&self, uri: &str) -> Result<PairingUri, Error> {
        let now = unix_seconds();
        {
            let inner = self.inner.lock().await;
            inner.ensure_ready()?;
        }
        let parsed = PairingUri::parse(uri, now)?;
        self.connect().await?;

        let relay = {
            let mut inner = self.inner.lock().await;
            inner.ensure_ready()?;
            if inner.pairings.len() >= MAX_PAIRINGS
                && !inner.pairings.contains_key(&parsed.topic)
                && let Some(oldest_key) = inner
                    .pairings
                    .iter()
                    .min_by_key(|(_, p)| p.expiry)
                    .map(|(k, _)| k.clone())
            {
                inner.pairings.remove(&oldest_key);
            }
            let expiry = parsed
                .expiry_timestamp
                .unwrap_or_else(|| now.saturating_add(DEFAULT_PAIRING_EXPIRY_SECS));
            inner.pairings.insert(
                parsed.topic.clone(),
                PersistedPairing {
                    topic: parsed.topic.clone(),
                    sym_key: parsed.sym_key.clone(),
                    expiry,
                    peer_metadata: None,
                },
            );
            inner.relay.clone()
        };

        if let Some(relay) = relay {
            let sub_id = relay.subscribe(&parsed.topic).await?;
            self.inner
                .lock()
                .await
                .subscriptions
                .insert(parsed.topic.clone(), sub_id);
        }
        let _ = self.events_tx.send(WalletEvent::StateChanged);
        Ok(parsed)
    }

    pub async fn pending_proposals(&self) -> Result<Vec<SessionProposal>, Error> {
        let now = unix_seconds();
        let mut inner = self.inner.lock().await;
        inner.ensure_ready()?;
        inner.proposals.retain(|_, p| p.expiry_timestamp > now);
        Ok(inner.proposals.values().cloned().collect())
    }

    pub async fn proposal(&self, id: u64) -> Result<Option<SessionProposal>, Error> {
        let now = unix_seconds();
        let mut inner = self.inner.lock().await;
        inner.ensure_ready()?;
        inner.proposals.retain(|_, p| p.expiry_timestamp > now);
        Ok(inner.proposals.get(&id).cloned())
    }

    pub async fn sessions(&self) -> Result<Vec<SessionSummary>, Error> {
        let now = unix_seconds();
        let mut inner = self.inner.lock().await;
        inner.ensure_ready()?;
        inner.sessions.retain(|_, s| s.expiry > now);
        Ok(inner
            .sessions
            .values()
            .map(|s| SessionSummary {
                topic: s.topic.clone(),
                peer: s.peer.clone(),
                namespaces: s.namespaces.clone(),
                expiry: s.expiry,
            })
            .collect())
    }

    /// Approves a pending proposal by id: derives the X25519 session key &
    /// topic, subscribes to the session topic, replies to `wc_sessionPropose`,
    /// and sends `wc_sessionSettle`.
    pub async fn approve_proposal(
        &self,
        proposal_id: u64,
        identity_ids: &[String],
        core_addresses: &[String],
    ) -> Result<SessionSummary, Error> {
        let now = unix_seconds();
        let (proposal, pairing_sym_key, metadata, relay) = {
            let mut inner = self.inner.lock().await;
            inner.ensure_ready()?;
            let proposal = inner
                .proposals
                .remove(&proposal_id)
                .ok_or_else(|| Error::Protocol("unknown proposal".into()))?;
            let pairing_sym_key = inner
                .pairings
                .get(&proposal.pairing_topic)
                .map(|p| p.sym_key.clone())
                .ok_or_else(|| Error::Protocol("unknown pairing topic".into()))?;
            (
                proposal,
                pairing_sym_key,
                inner.config.metadata.clone(),
                inner.relay.clone(),
            )
        };

        let plan = match validate_proposal(&proposal, now) {
            Ok(plan) => plan,
            Err(err) => {
                if let Some(relay) = &relay {
                    let _ = Self::publish_error(
                        relay,
                        &proposal.pairing_topic,
                        &pairing_sym_key,
                        proposal.id,
                        err.wc_code(),
                        &err.to_string(),
                        TAG_SESSION_PROPOSE_AUTO_REJECT,
                        TTL_PROPOSE,
                    )
                    .await;
                }
                return Err(err);
            }
        };

        let peer_pub = decode_hex_32(&proposal.proposer.public_key)?;
        let (self_secret, self_pub) = generate_x25519_keypair()?;
        let session_sym_key = derive_sym_key(&self_secret, &peer_pub)?;
        let session_topic = topic_from_sym_key(&session_sym_key);
        let namespaces = build_approved_namespaces(&plan, identity_ids, core_addresses);
        let expiry = now.saturating_add(DEFAULT_SESSION_EXPIRY_SECS);
        let self_pub_hex = hex::encode(self_pub);

        let session = PersistedSession {
            topic: session_topic.clone(),
            pairing_topic: proposal.pairing_topic.clone(),
            sym_key: session_sym_key.clone(),
            self_secret,
            peer_public_key: proposal.proposer.public_key.clone(),
            peer: proposal.proposer.metadata.clone(),
            namespaces: namespaces.clone(),
            expiry,
        };

        let summary = SessionSummary {
            topic: session.topic.clone(),
            peer: session.peer.clone(),
            namespaces: session.namespaces.clone(),
            expiry: session.expiry,
        };

        {
            let mut inner = self.inner.lock().await;
            if inner.sessions.len() >= MAX_SESSIONS
                && let Some(oldest) = inner
                    .sessions
                    .iter()
                    .min_by_key(|(_, s)| s.expiry)
                    .map(|(k, _)| k.clone())
            {
                inner.sessions.remove(&oldest);
            }
            if let Some(pairing) = inner.pairings.get_mut(&proposal.pairing_topic) {
                pairing.peer_metadata = Some(proposal.proposer.metadata.clone());
            }
            inner.sessions.insert(session_topic.clone(), session);
        }

        if let Some(relay) = relay {
            // Subscribe to the derived session topic BEFORE answering propose.
            let sub_id = relay.subscribe(&session_topic).await?;
            self.inner
                .lock()
                .await
                .subscriptions
                .insert(session_topic.clone(), sub_id);

            let propose_resp = JsonRpcResult::new(
                proposal.id,
                SessionProposeResult {
                    relay: RelayProtocol::irn(),
                    responder_public_key: self_pub_hex.clone(),
                },
            );
            let propose_env = encrypt_type0(
                &pairing_sym_key,
                &serde_json::to_vec(&propose_resp).map_err(|e| Error::Protocol(e.to_string()))?,
            )?;
            relay
                .publish(
                    &proposal.pairing_topic,
                    &propose_env,
                    TTL_PROPOSE,
                    TAG_SESSION_PROPOSE_RESP,
                    false,
                )
                .await?;

            let settle_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
            let settle_req = JsonRpcRequest::new(
                settle_id,
                "wc_sessionSettle",
                SessionSettleParams {
                    relay: RelayProtocol::irn(),
                    controller: Proposer {
                        public_key: self_pub_hex,
                        metadata,
                    },
                    namespaces,
                    expiry,
                },
            );
            let settle_env = encrypt_type0(
                &session_sym_key,
                &serde_json::to_vec(&settle_req).map_err(|e| Error::Protocol(e.to_string()))?,
            )?;
            relay
                .publish(
                    &session_topic,
                    &settle_env,
                    TTL_SETTLE,
                    TAG_SESSION_SETTLE,
                    false,
                )
                .await?;
        }

        let _ = self
            .events_tx
            .send(WalletEvent::SessionSettled(summary.clone()));
        let _ = self.events_tx.send(WalletEvent::StateChanged);
        Ok(summary)
    }

    /// Rejects a pending proposal with WalletConnect error 5000 (`User rejected`).
    pub async fn reject_proposal(&self, proposal_id: u64) -> Result<(), Error> {
        let (proposal, pairing_sym_key, relay) = {
            let mut inner = self.inner.lock().await;
            inner.ensure_ready()?;
            let proposal = inner
                .proposals
                .remove(&proposal_id)
                .ok_or_else(|| Error::Protocol("unknown proposal".into()))?;
            let sym_key = inner
                .pairings
                .get(&proposal.pairing_topic)
                .map(|p| p.sym_key.clone());
            (proposal, sym_key, inner.relay.clone())
        };
        if let (Some(relay), Some(sym_key)) = (relay, pairing_sym_key) {
            Self::publish_error(
                &relay,
                &proposal.pairing_topic,
                &sym_key,
                proposal.id,
                WC_ERR_USER_REJECTED,
                "User rejected",
                TAG_SESSION_PROPOSE_REJECT,
                TTL_PROPOSE,
            )
            .await?;
        }
        Ok(())
    }

    /// Sends a JSON-RPC result for a pending `wc_sessionRequest`.
    pub async fn respond_request_ok(
        &self,
        topic: &str,
        request_id: u64,
        result: Value,
    ) -> Result<(), Error> {
        let (sym_key, relay) = {
            let mut inner = self.inner.lock().await;
            inner.ensure_ready()?;
            inner.requests.remove(&(topic.to_owned(), request_id));
            let sym_key = inner
                .sessions
                .get(topic)
                .map(|s| s.sym_key.clone())
                .ok_or_else(|| Error::Protocol("unknown session".into()))?;
            (sym_key, inner.relay.clone())
        };
        if let Some(relay) = relay {
            let resp = JsonRpcResult::new(request_id, result);
            let env = encrypt_type0(
                &sym_key,
                &serde_json::to_vec(&resp).map_err(|e| Error::Protocol(e.to_string()))?,
            )?;
            relay
                .publish(topic, &env, TTL_REQUEST, TAG_SESSION_REQUEST_RESP, false)
                .await?;
        }
        Ok(())
    }

    /// Sends a JSON-RPC error for a pending `wc_sessionRequest`.
    pub async fn respond_request_err(
        &self,
        topic: &str,
        request_id: u64,
        code: i64,
        message: &str,
    ) -> Result<(), Error> {
        let (sym_key, relay) = {
            let mut inner = self.inner.lock().await;
            inner.requests.remove(&(topic.to_owned(), request_id));
            let Some(sym_key) = inner.sessions.get(topic).map(|s| s.sym_key.clone()) else {
                return Ok(());
            };
            (sym_key, inner.relay.clone())
        };
        if let Some(relay) = relay {
            Self::publish_error(
                &relay,
                topic,
                &sym_key,
                request_id,
                code,
                message,
                TAG_SESSION_REQUEST_RESP,
                TTL_REQUEST,
            )
            .await?;
        }
        Ok(())
    }

    /// Disconnects an active session by sending `wc_sessionDelete` (6000),
    /// unsubscribing from its topic, and dropping its pending requests.
    pub async fn disconnect_session(&self, topic: &str) -> Result<(), Error> {
        let (session, sub_id, relay) = {
            let mut inner = self.inner.lock().await;
            inner.ensure_ready()?;
            let session = inner
                .sessions
                .remove(topic)
                .ok_or_else(|| Error::Protocol("unknown session".into()))?;
            inner.requests.retain(|(t, _), _| t != topic);
            let sub_id = inner.subscriptions.remove(topic);
            (session, sub_id, inner.relay.clone())
        };
        if let Some(relay) = relay {
            let delete_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
            let req = JsonRpcRequest::new(
                delete_id,
                "wc_sessionDelete",
                SessionDeleteParams {
                    code: WC_ERR_USER_DISCONNECTED,
                    message: "User disconnected.".into(),
                },
            );
            if let Ok(plain) = serde_json::to_vec(&req)
                && let Ok(env) = encrypt_type0(&session.sym_key, &plain)
            {
                let _ = relay
                    .publish(topic, &env, TTL_SESSION_DELETE, TAG_SESSION_DELETE, false)
                    .await;
            }
            if let Some(sub_id) = sub_id {
                let _ = relay.unsubscribe(topic, &sub_id).await;
            }
        }
        let _ = self.events_tx.send(WalletEvent::SessionDeleted {
            topic: topic.to_owned(),
        });
        let _ = self.events_tx.send(WalletEvent::StateChanged);
        Ok(())
    }

    /// Expires stale proposals, requests, and sessions.
    pub async fn prune_expired(&self) {
        let now = unix_seconds();
        let (expired_proposals, expired_requests, relay) = {
            let mut inner = self.inner.lock().await;
            let Inner {
                proposals,
                pairings,
                requests,
                sessions,
                relay,
                ..
            } = &mut *inner;
            let mut expired_proposals = Vec::new();
            proposals.retain(|_, p| {
                if p.expiry_timestamp <= now {
                    if let Some(pairing) = pairings.get(&p.pairing_topic) {
                        expired_proposals.push((
                            p.pairing_topic.clone(),
                            pairing.sym_key.clone(),
                            p.id,
                        ));
                    }
                    false
                } else {
                    true
                }
            });
            let mut expired_requests = Vec::new();
            requests.retain(|_, r| {
                if r.expires_at <= now {
                    if let Some(session) = sessions.get(&r.topic) {
                        expired_requests.push((r.topic.clone(), session.sym_key.clone(), r.id));
                    }
                    false
                } else {
                    true
                }
            });
            sessions.retain(|_, s| s.expiry > now);
            pairings.retain(|_, p| p.expiry > now);
            (expired_proposals, expired_requests, relay.clone())
        };
        if let Some(relay) = relay {
            for (topic, sym_key, id) in expired_proposals {
                let _ = Self::publish_error(
                    &relay,
                    &topic,
                    &sym_key,
                    id,
                    WC_ERR_EXPIRED,
                    "Proposal expired",
                    TAG_SESSION_PROPOSE_AUTO_REJECT,
                    TTL_PROPOSE,
                )
                .await;
            }
            for (topic, sym_key, id) in expired_requests {
                let _ = Self::publish_error(
                    &relay,
                    &topic,
                    &sym_key,
                    id,
                    WC_ERR_USER_REJECTED,
                    "User rejected",
                    TAG_SESSION_REQUEST_RESP,
                    TTL_REQUEST,
                )
                .await;
            }
        }
    }

    async fn handle_relay_data(&self, data: RelaySubscriptionData) {
        let now = unix_seconds();
        enum TopicKind {
            Pairing {
                sym_key: Zeroizing<[u8; 32]>,
                expiry: u64,
            },
            Session {
                sym_key: Zeroizing<[u8; 32]>,
                self_secret: Zeroizing<[u8; 32]>,
                peer: Metadata,
                namespaces: BTreeMap<String, crate::protocol::ApprovedNamespace>,
                expiry: u64,
            },
        }

        let (kind, relay) = {
            let inner = self.inner.lock().await;
            if !inner.config.enabled {
                return;
            }
            let kind = if let Some(s) = inner.sessions.get(&data.topic) {
                Some(TopicKind::Session {
                    sym_key: s.sym_key.clone(),
                    self_secret: s.self_secret.clone(),
                    peer: s.peer.clone(),
                    namespaces: s.namespaces.clone(),
                    expiry: s.expiry,
                })
            } else {
                inner.pairings.get(&data.topic).map(|p| TopicKind::Pairing {
                    sym_key: p.sym_key.clone(),
                    expiry: p.expiry,
                })
            };
            (kind, inner.relay.clone())
        };

        let Some(kind) = kind else {
            return;
        };

        let (sym_key, self_secret) = match &kind {
            TopicKind::Pairing { sym_key, .. } => (sym_key, None),
            TopicKind::Session {
                sym_key,
                self_secret,
                ..
            } => (sym_key, Some(&**self_secret)),
        };

        let plain = match decrypt_envelope(sym_key, self_secret, &data.message) {
            Ok(p) => p,
            Err(_) => {
                tracing::warn!(topic = %data.topic, "dropping tampered WalletConnect envelope");
                let _ = self
                    .events_tx
                    .send(WalletEvent::TamperedEnvelope { topic: data.topic });
                return;
            }
        };

        let msg = match JsonRpcMessage::parse(&plain) {
            Ok(m) => m,
            Err(e) => {
                tracing::debug!(error = %e, "ignoring malformed WalletConnect JSON-RPC");
                return;
            }
        };

        match (kind, msg) {
            (
                TopicKind::Pairing { sym_key, expiry },
                JsonRpcMessage::Request { id, method, params },
            ) => {
                if expiry <= now {
                    self.inner.lock().await.pairings.remove(&data.topic);
                    return;
                }
                match method.as_str() {
                    "wc_sessionPropose" => {
                        let parsed: SessionProposeParams = match serde_json::from_value(params) {
                            Ok(p) => p,
                            Err(e) => {
                                if let Some(relay) = &relay {
                                    let _ = Self::publish_error(
                                        relay,
                                        &data.topic,
                                        &sym_key,
                                        id,
                                        WC_ERR_USER_REJECTED,
                                        &format!("Invalid session proposal: {e}"),
                                        TAG_SESSION_PROPOSE_AUTO_REJECT,
                                        TTL_PROPOSE,
                                    )
                                    .await;
                                }
                                return;
                            }
                        };
                        let proposal = SessionProposal {
                            id,
                            pairing_topic: data.topic.clone(),
                            required_namespaces: parsed.required_namespaces,
                            optional_namespaces: parsed.optional_namespaces,
                            relays: parsed.relays,
                            proposer: parsed.proposer,
                            expiry_timestamp: parsed.expiry_timestamp.unwrap_or_else(|| {
                                now.saturating_add(DEFAULT_PROPOSAL_EXPIRY_SECS)
                            }),
                            verify_status: VerifyStatus::Unverified,
                        };
                        if let Err(err) = validate_proposal(&proposal, now) {
                            if let Some(relay) = &relay {
                                let _ = Self::publish_error(
                                    relay,
                                    &data.topic,
                                    &sym_key,
                                    id,
                                    err.wc_code(),
                                    &err.to_string(),
                                    TAG_SESSION_PROPOSE_AUTO_REJECT,
                                    TTL_PROPOSE,
                                )
                                .await;
                            }
                            let _ = self
                                .events_tx
                                .send(WalletEvent::ProposalAutoRejected { id, reason: err });
                            return;
                        }
                        {
                            let mut inner = self.inner.lock().await;
                            if inner.proposals.len() >= MAX_PROPOSALS
                                && let Some(oldest) = inner
                                    .proposals
                                    .iter()
                                    .min_by_key(|(_, p)| p.expiry_timestamp)
                                    .map(|(k, _)| *k)
                            {
                                inner.proposals.remove(&oldest);
                            }
                            inner.proposals.insert(id, proposal.clone());
                        }
                        let _ = self.events_tx.send(WalletEvent::ProposalReceived(proposal));
                    }
                    "wc_pairingPing" => {
                        if let Some(relay) = &relay {
                            let _ = Self::publish_true(
                                relay,
                                &data.topic,
                                &sym_key,
                                id,
                                TAG_PAIRING_PING_RESP,
                                TTL_PAIRING_PING,
                            )
                            .await;
                        }
                    }
                    "wc_pairingDelete" => {
                        if let Some(relay) = &relay {
                            let _ = Self::publish_true(
                                relay,
                                &data.topic,
                                &sym_key,
                                id,
                                TAG_PAIRING_DELETE_RESP,
                                TTL_PAIRING_DELETE,
                            )
                            .await;
                        }
                        let sub_id = {
                            let mut inner = self.inner.lock().await;
                            inner.pairings.remove(&data.topic);
                            inner.subscriptions.remove(&data.topic)
                        };
                        if let (Some(relay), Some(sub_id)) = (&relay, sub_id) {
                            let _ = relay.unsubscribe(&data.topic, &sub_id).await;
                        }
                        let _ = self.events_tx.send(WalletEvent::StateChanged);
                    }
                    _ => {}
                }
            }
            (
                TopicKind::Session {
                    sym_key,
                    peer,
                    namespaces,
                    expiry,
                    ..
                },
                JsonRpcMessage::Request { id, method, params },
            ) => {
                if expiry <= now {
                    self.inner.lock().await.sessions.remove(&data.topic);
                    if let Some(relay) = &relay {
                        let _ = Self::publish_error(
                            relay,
                            &data.topic,
                            &sym_key,
                            id,
                            WC_ERR_EXPIRED,
                            "Session expired",
                            TAG_SESSION_REQUEST_RESP,
                            TTL_REQUEST,
                        )
                        .await;
                    }
                    return;
                }
                match method.as_str() {
                    "wc_sessionRequest" => {
                        let req_params: SessionRequestParams = match serde_json::from_value(params)
                        {
                            Ok(p) => p,
                            Err(e) => {
                                if let Some(relay) = &relay {
                                    let _ = Self::publish_error(
                                        relay,
                                        &data.topic,
                                        &sym_key,
                                        id,
                                        WC_ERR_USER_REJECTED,
                                        &format!("Invalid session request: {e}"),
                                        TAG_SESSION_REQUEST_RESP,
                                        TTL_REQUEST,
                                    )
                                    .await;
                                }
                                return;
                            }
                        };
                        if let Err(err) = validate_session_request(
                            &namespaces,
                            &req_params.chain_id,
                            &req_params.request.method,
                        ) {
                            if let Some(relay) = &relay {
                                let _ = Self::publish_error(
                                    relay,
                                    &data.topic,
                                    &sym_key,
                                    id,
                                    err.wc_code(),
                                    &err.to_string(),
                                    TAG_SESSION_REQUEST_RESP,
                                    TTL_REQUEST,
                                )
                                .await;
                            }
                            return;
                        }
                        let req = SessionRequest {
                            id,
                            topic: data.topic.clone(),
                            chain_id: req_params.chain_id,
                            method: req_params.request.method,
                            params: req_params.request.params,
                            peer,
                            expires_at: now.saturating_add(TTL_REQUEST),
                        };
                        {
                            let mut inner = self.inner.lock().await;
                            if inner.requests.len() >= MAX_REQUESTS
                                && let Some(oldest) = inner
                                    .requests
                                    .iter()
                                    .min_by_key(|(_, r)| r.expires_at)
                                    .map(|(k, _)| k.clone())
                            {
                                inner.requests.remove(&oldest);
                            }
                            inner.requests.insert((data.topic.clone(), id), req.clone());
                        }
                        let _ = self.events_tx.send(WalletEvent::SessionRequest(req));
                    }
                    "wc_sessionPing" => {
                        if let Some(relay) = &relay {
                            let _ = Self::publish_true(
                                relay,
                                &data.topic,
                                &sym_key,
                                id,
                                TAG_SESSION_PING_RESP,
                                TTL_SESSION_PING,
                            )
                            .await;
                        }
                    }
                    "wc_sessionDelete" => {
                        if let Some(relay) = &relay {
                            let _ = Self::publish_true(
                                relay,
                                &data.topic,
                                &sym_key,
                                id,
                                TAG_SESSION_DELETE_RESP,
                                TTL_SESSION_DELETE,
                            )
                            .await;
                        }
                        let sub_id = {
                            let mut inner = self.inner.lock().await;
                            inner.sessions.remove(&data.topic);
                            inner.requests.retain(|(t, _), _| t != &data.topic);
                            inner.subscriptions.remove(&data.topic)
                        };
                        if let (Some(relay), Some(sub_id)) = (&relay, sub_id) {
                            let _ = relay.unsubscribe(&data.topic, &sub_id).await;
                        }
                        let _ = self
                            .events_tx
                            .send(WalletEvent::SessionDeleted { topic: data.topic });
                        let _ = self.events_tx.send(WalletEvent::StateChanged);
                    }
                    _ => {}
                }
            }
            (_, JsonRpcMessage::Result { .. } | JsonRpcMessage::Error { .. }) => {
                // Acknowledgements for wc_sessionSettle / wc_sessionDelete.
            }
        }
    }

    async fn publish_true(
        relay: &RelayClient,
        topic: &str,
        sym_key: &[u8; 32],
        id: u64,
        tag: u32,
        ttl: u64,
    ) -> Result<(), Error> {
        let resp = JsonRpcResult::new(id, true);
        let plain = serde_json::to_vec(&resp).map_err(|e| Error::Protocol(e.to_string()))?;
        let env = encrypt_type0(sym_key, &plain)?;
        relay.publish(topic, &env, ttl, tag, false).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn publish_error(
        relay: &RelayClient,
        topic: &str,
        sym_key: &[u8; 32],
        id: u64,
        code: i64,
        message: &str,
        tag: u32,
        ttl: u64,
    ) -> Result<(), Error> {
        let resp = JsonRpcFailure::new(id, code, message);
        let plain = serde_json::to_vec(&resp).map_err(|e| Error::Protocol(e.to_string()))?;
        let env = encrypt_type0(sym_key, &plain)?;
        relay.publish(topic, &env, ttl, tag, false).await
    }
}

pub fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
