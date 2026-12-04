//! End-to-end tests of `dw-walletconnect` against an in-process mock `irn_*`
//! WebSocket relay and a scripted WalletConnect v2 dapp peer.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use dw_uri::connect::{AppConnectRequest, AuthBinding, Bounds, Level, base64url_encode};
use dw_walletconnect::crypto::{
    RelayAuthKey, decode_hex_32, decrypt_type0, derive_sym_key, encrypt_type0, encrypt_type1,
    generate_x25519_keypair, random_bytes, topic_from_sym_key, verify_relay_jwt,
};
use dw_walletconnect::protocol::{
    AppConnectParams, AppConnectResult, GetIdentitiesResult, IdentityInfo, JsonRpcMessage,
    JsonRpcRequest, JsonRpcResult, Metadata, NamespaceProposal, Proposer, RelayProtocol,
    SessionDeleteParams, SessionProposeParams, SessionProposeResult, SessionRequestParams,
    SessionRequestPayload, SessionSettleParams, TAG_SESSION_DELETE, TAG_SESSION_PING,
    TAG_SESSION_PROPOSE, TAG_SESSION_REQUEST, TAG_SESSION_SETTLE_RESP, TTL_PING, TTL_PROPOSE,
    TTL_REQUEST, TTL_SESSION_DELETE, TTL_SETTLE, WC_ERR_EXPIRED, WC_ERR_UNSUPPORTED_CHAINS,
    WC_ERR_UNSUPPORTED_METHODS, WC_ERR_USER_DISCONNECTED, WC_ERR_USER_REJECTED,
};
use dw_walletconnect::{
    BIP122_MAINNET_CHAIN, BIP122_NAMESPACE, BIP122_TESTNET_CHAIN, ClientConfig,
    DASHEVO_MAINNET_CHAIN, DASHEVO_NAMESPACE, DASHEVO_TESTNET_CHAIN, Error, METHOD_APP_CONNECT,
    METHOD_GET_IDENTITIES, PairingUri, PersistedState, RelayClient, RelayEventReceiver,
    WalletConnectClient, WalletEvent, WalletEventReceiver, unix_seconds,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};

struct StoredMessage {
    topic: String,
    message: String,
    published_at: u64,
    tag: u32,
}

#[derive(Default)]
struct RelayState {
    next_sub: u64,
    next_push_id: u64,
    /// topic -> list of (sub_id, sender)
    subscribers: HashMap<String, Vec<(String, mpsc::UnboundedSender<String>)>>,
    /// Queued messages for topics that don't yet have a subscriber.
    mailbox: HashMap<String, Vec<StoredMessage>>,
}

struct MockRelay {
    url: String,
    connections: Arc<AtomicUsize>,
    abort: tokio::task::AbortHandle,
}

impl Drop for MockRelay {
    fn drop(&mut self) {
        self.abort.abort();
    }
}

impl MockRelay {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("ws://{addr}");
        let state = Arc::new(Mutex::new(RelayState::default()));
        let connections = Arc::new(AtomicUsize::new(0));
        let expected_url = url.clone();
        let conns_clone = Arc::clone(&connections);

        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                conns_clone.fetch_add(1, Ordering::SeqCst);
                let state = Arc::clone(&state);
                let expected_aud = expected_url.clone();
                tokio::spawn(async move {
                    #[allow(clippy::result_large_err)]
                    let callback =
                        |req: &Request, response: Response| -> Result<Response, ErrorResponse> {
                            let query = req.uri().query().unwrap_or("");
                            let mut auth = None;
                            let mut project_id = None;
                            for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
                                match k.as_ref() {
                                    "auth" => auth = Some(v.into_owned()),
                                    "projectId" => project_id = Some(v.into_owned()),
                                    _ => {}
                                }
                            }
                            let ok = auth.as_deref().is_some_and(|jwt| {
                                verify_relay_jwt(jwt, Some(&expected_aud), unix_seconds()).is_ok()
                            }) && project_id.as_deref().is_some_and(|p| !p.is_empty());
                            if !ok {
                                return Err(ErrorResponse::new(Some("unauthorized".into())));
                            }
                            Ok(response)
                        };
                    let Ok(ws) = accept_hdr_async(stream, callback).await else {
                        return;
                    };
                    let (mut sink, mut rx) = ws.split();
                    let (tx, mut out_rx) = mpsc::unbounded_channel::<String>();
                    let writer = tokio::spawn(async move {
                        while let Some(text) = out_rx.recv().await {
                            if sink.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    });
                    let mut conn_subs: Vec<(String, String)> = Vec::new();
                    while let Some(Ok(msg)) = rx.next().await {
                        let Message::Text(text) = msg else { continue };
                        let Ok(parsed) = JsonRpcMessage::parse(text.as_bytes()) else {
                            continue;
                        };
                        let JsonRpcMessage::Request { id, method, params } = parsed else {
                            continue;
                        };
                        if id < dw_walletconnect::protocol::MIN_RPC_ID {
                            let reply = serde_json::json!({
                                "id": id,
                                "jsonrpc": "2.0",
                                "error": { "code": -32600, "message": "Invalid request id" },
                            })
                            .to_string();
                            let _ = tx.send(reply);
                            continue;
                        }
                        match method.as_str() {
                            "irn_subscribe" => {
                                let topic = params["topic"].as_str().unwrap_or("").to_owned();
                                let (sub_id, queued) = {
                                    let mut st = state.lock().await;
                                    st.next_sub += 1;
                                    let sub_id = format!("sub-{}", st.next_sub);
                                    st.subscribers
                                        .entry(topic.clone())
                                        .or_default()
                                        .push((sub_id.clone(), tx.clone()));
                                    let queued = st.mailbox.remove(&topic).unwrap_or_default();
                                    (sub_id, queued)
                                };
                                conn_subs.push((topic.clone(), sub_id.clone()));
                                let reply = serde_json::to_string(&JsonRpcResult::new(id, &sub_id))
                                    .unwrap();
                                let _ = tx.send(reply);

                                for m in queued {
                                    let push_id = {
                                        let mut st = state.lock().await;
                                        st.next_push_id += 1;
                                        st.next_push_id
                                    };
                                    let push = json!({
                                        "id": push_id,
                                        "jsonrpc": "2.0",
                                        "method": "irn_subscription",
                                        "params": {
                                            "id": sub_id,
                                            "data": {
                                                "topic": m.topic,
                                                "message": m.message,
                                                "publishedAt": m.published_at,
                                                "tag": m.tag
                                            }
                                        }
                                    });
                                    let _ = tx.send(push.to_string());
                                }
                            }
                            "irn_unsubscribe" => {
                                let topic = params["topic"].as_str().unwrap_or("");
                                let sub_id = params["id"].as_str().unwrap_or("");
                                let mut st = state.lock().await;
                                if let Some(list) = st.subscribers.get_mut(topic) {
                                    list.retain(|(s, _)| s != sub_id);
                                }
                                let reply =
                                    serde_json::to_string(&JsonRpcResult::new(id, true)).unwrap();
                                let _ = tx.send(reply);
                            }
                            "irn_publish" => {
                                let topic = params["topic"].as_str().unwrap_or("").to_owned();
                                let message = params["message"].as_str().unwrap_or("").to_owned();
                                let tag = params["tag"].as_u64().unwrap_or(0) as u32;
                                let published_at = unix_seconds() * 1000;
                                let targets: Vec<(String, mpsc::UnboundedSender<String>, u64)> = {
                                    let mut st = state.lock().await;
                                    let mut targets = Vec::new();
                                    let existing =
                                        st.subscribers.get(&topic).cloned().unwrap_or_default();
                                    let other_targets: Vec<_> = existing
                                        .into_iter()
                                        .filter(|(_, s)| !s.same_channel(&tx))
                                        .collect();
                                    if other_targets.is_empty() {
                                        st.mailbox.entry(topic.clone()).or_default().push(
                                            StoredMessage {
                                                topic: topic.clone(),
                                                message: message.clone(),
                                                published_at,
                                                tag,
                                            },
                                        );
                                    } else {
                                        for (sub_id, sender) in other_targets {
                                            st.next_push_id += 1;
                                            targets.push((sub_id, sender, st.next_push_id));
                                        }
                                    }
                                    targets
                                };
                                let reply =
                                    serde_json::to_string(&JsonRpcResult::new(id, true)).unwrap();
                                let _ = tx.send(reply);
                                for (sub_id, sender, push_id) in targets {
                                    let push = json!({
                                        "id": push_id,
                                        "jsonrpc": "2.0",
                                        "method": "irn_subscription",
                                        "params": {
                                            "id": sub_id,
                                            "data": {
                                                "topic": topic,
                                                "message": message,
                                                "publishedAt": published_at,
                                                "tag": tag
                                            }
                                        }
                                    });
                                    let _ = sender.send(push.to_string());
                                }
                            }
                            _ => {}
                        }
                    }
                    let mut st = state.lock().await;
                    for (topic, sub_id) in conn_subs {
                        if let Some(list) = st.subscribers.get_mut(&topic) {
                            list.retain(|(s, _)| s != &sub_id);
                        }
                    }
                    writer.abort();
                });
            }
        });

        Self {
            url,
            connections,
            abort: task.abort_handle(),
        }
    }
}

struct ScriptedDapp {
    relay: RelayClient,
    rx: RelayEventReceiver,
    next_id: AtomicU64,
}

impl ScriptedDapp {
    async fn connect(relay_url: &str) -> Self {
        let auth = RelayAuthKey::generate().unwrap();
        let (relay, rx) = RelayClient::connect(relay_url, "dapp-project-id", &auth, unix_seconds())
            .await
            .unwrap();
        Self {
            relay,
            rx,
            next_id: AtomicU64::new(1000),
        }
    }

    fn next_rpc_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    async fn create_pairing(&self) -> PairingUri {
        let sym_key = random_bytes::<32>().unwrap();
        let topic = topic_from_sym_key(&sym_key);
        self.relay.subscribe(&topic).await.unwrap();
        PairingUri {
            topic,
            version: 2,
            relay_protocol: "irn".into(),
            sym_key,
            expiry_timestamp: Some(unix_seconds() + 300),
            methods: vec!["wc_sessionPropose".into()],
        }
    }

    async fn recv_decrypted(&mut self, expected_topic: &str, sym_key: &[u8; 32]) -> JsonRpcMessage {
        let data = tokio::time::timeout(Duration::from_secs(5), self.rx.recv())
            .await
            .expect("timed out waiting for relay message")
            .expect("relay stream ended");
        assert_eq!(data.topic, expected_topic);
        let plain = decrypt_type0(sym_key, &data.message).unwrap();
        JsonRpcMessage::parse(&plain).unwrap()
    }
}

fn dapp_metadata() -> Metadata {
    Metadata {
        name: "Dash Test Dapp".into(),
        description: "Scripted testnet dapp".into(),
        url: "https://testnet-dapp.example".into(),
        icons: vec!["https://testnet-dapp.example/icon.png".into()],
    }
}

fn valid_app_connect_uri() -> String {
    let mut eph = [2u8; 33];
    eph[1..].copy_from_slice(&[
        0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87, 0x0b,
        0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16, 0xf8,
        0x17, 0x98,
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

async fn next_wallet_event(rx: &mut WalletEventReceiver) -> WalletEvent {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for wallet event")
        .expect("wallet event channel closed")
}

#[tokio::test]
async fn full_sign_v2_lifecycle_and_refusals() {
    let relay = MockRelay::start().await;

    // 1. Flag off and missing project id must NEVER touch the relay.
    let (disabled_wc, _) = WalletConnectClient::new(
        ClientConfig {
            enabled: false,
            project_id: Some("proj".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();
    assert_eq!(disabled_wc.connect().await, Err(Error::Disabled));
    assert_eq!(relay.connections.load(Ordering::SeqCst), 0);

    let (unconfigured_wc, _) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: None,
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();
    assert_eq!(
        unconfigured_wc.connect().await,
        Err(Error::MissingProjectId)
    );
    assert_eq!(relay.connections.load(Ordering::SeqCst), 0);

    // 2. Start wallet + scripted dapp on the mock relay.
    let (wallet, mut wallet_events) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();

    let mut dapp = ScriptedDapp::connect(&relay.url).await;
    let pairing = dapp.create_pairing().await;
    let uri = pairing.to_uri_string();

    // Pair wallet from wc: URI.
    let paired = wallet.pair(&uri).await.unwrap();
    assert_eq!(paired.topic, pairing.topic);

    // 3. Dapp proposes required mainnet -> auto-rejected with 5100.
    let (dapp_sk, dapp_pk) = generate_x25519_keypair().unwrap();
    let dapp_pk_hex = hex::encode(dapp_pk);
    let mainnet_propose_id = dapp.next_rpc_id();
    let mainnet_propose = JsonRpcRequest::new(
        mainnet_propose_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_MAINNET_CHAIN.into()],
                    methods: vec![METHOD_GET_IDENTITIES.into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: dapp_pk_hex.clone(),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 300),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(
                &pairing.sym_key,
                &serde_json::to_vec(&mainnet_propose).unwrap(),
            )
            .unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();
    match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, mainnet_propose_id);
            assert_eq!(error.code, WC_ERR_UNSUPPORTED_CHAINS);
        }
        other => panic!("expected mainnet rejection, got {other:?}"),
    }

    // 4. Dapp proposes expired proposal -> auto-rejected with 8000.
    let expired_id = dapp.next_rpc_id();
    let expired_propose = JsonRpcRequest::new(
        expired_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                    methods: vec![METHOD_GET_IDENTITIES.into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: dapp_pk_hex.clone(),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(1),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(
                &pairing.sym_key,
                &serde_json::to_vec(&expired_propose).unwrap(),
            )
            .unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();
    match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, expired_id);
            assert_eq!(error.code, WC_ERR_EXPIRED);
        }
        other => panic!("expected expiry rejection, got {other:?}"),
    }

    // 5. Dapp proposes forbidden sign method -> auto-rejected with 5101.
    let sign_id = dapp.next_rpc_id();
    let sign_propose = JsonRpcRequest::new(
        sign_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                    methods: vec!["dashevo_signStateTransition".into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: dapp_pk_hex.clone(),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 300),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(
                &pairing.sym_key,
                &serde_json::to_vec(&sign_propose).unwrap(),
            )
            .unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();
    match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, sign_id);
            assert_eq!(error.code, WC_ERR_UNSUPPORTED_METHODS);
        }
        other => panic!("expected unsupported method rejection, got {other:?}"),
    }

    // 6. Dapp proposes valid testnet session (plus optional bip122 testnet + optional mainnet filtered out).
    let propose_id = dapp.next_rpc_id();
    let propose = JsonRpcRequest::new(
        propose_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                    methods: vec![METHOD_GET_IDENTITIES.into(), METHOD_APP_CONNECT.into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::from([(
                BIP122_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![BIP122_TESTNET_CHAIN.into(), BIP122_MAINNET_CHAIN.into()],
                    methods: vec![],
                    events: vec![],
                },
            )]),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: dapp_pk_hex.clone(),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 300),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(&pairing.sym_key, &serde_json::to_vec(&propose).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    // Drain auto-rejected events until we see ProposalReceived.
    let proposal = loop {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::ProposalReceived(p) => break p,
            WalletEvent::ProposalAutoRejected { .. } | WalletEvent::StateChanged => continue,
            other => panic!("unexpected event before proposal: {other:?}"),
        }
    };
    assert_eq!(proposal.id, propose_id);
    assert_eq!(proposal.proposer.metadata.name, "Dash Test Dapp");

    // Wallet approves proposal.
    let identity_id = "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx".to_owned();
    let settled_summary = wallet
        .approve_proposal(
            &proposal.pairing_topic,
            proposal.id,
            Some("wallet-a".into()),
            std::slice::from_ref(&identity_id),
            &[],
        )
        .await
        .unwrap();
    assert_eq!(settled_summary.wallet_id.as_deref(), Some("wallet-a"));
    assert_eq!(
        wallet
            .session_wallet_id(&settled_summary.topic)
            .await
            .as_deref(),
        Some("wallet-a")
    );

    // Dapp receives wc_sessionPropose response and derives session key + topic.
    let responder_pub_hex = match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Result { id, result } => {
            assert_eq!(id, propose_id);
            let res: SessionProposeResult = serde_json::from_value(result).unwrap();
            assert_eq!(res.relay.protocol, "irn");
            res.responder_public_key
        }
        other => panic!("expected propose result, got {other:?}"),
    };
    let responder_pub = decode_hex_32(&responder_pub_hex).unwrap();
    let session_sym_key = derive_sym_key(&dapp_sk, &responder_pub).unwrap();
    let session_topic = topic_from_sym_key(&session_sym_key);
    assert_eq!(session_topic, settled_summary.topic);

    // Dapp subscribes to derived session topic and receives wc_sessionSettle.
    dapp.relay.subscribe(&session_topic).await.unwrap();
    let settle_id = match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Request { id, method, params } => {
            assert_eq!(method, "wc_sessionSettle");
            let settle: SessionSettleParams = serde_json::from_value(params).unwrap();
            assert_eq!(settle.controller.metadata.name, "DashPay Desktop");
            assert_eq!(
                settle.namespaces[DASHEVO_NAMESPACE].accounts,
                vec![format!("{DASHEVO_TESTNET_CHAIN}:{identity_id}")]
            );
            assert_eq!(
                settle.namespaces[BIP122_NAMESPACE].chains,
                vec![BIP122_TESTNET_CHAIN]
            );
            assert!(settle.namespaces[BIP122_NAMESPACE].methods.is_empty());
            id
        }
        other => panic!("expected wc_sessionSettle, got {other:?}"),
    };
    let settle_ack = JsonRpcResult::new(settle_id, true);
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&settle_ack).unwrap()).unwrap(),
            TTL_SETTLE,
            TAG_SESSION_SETTLE_RESP,
            false,
        )
        .await
        .unwrap();

    // 7. Dapp sends dashevo_getIdentities.
    let get_id_req_id = dapp.next_rpc_id();
    let get_id_req = JsonRpcRequest::new(
        get_id_req_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: METHOD_GET_IDENTITIES.into(),
                params: Value::Array(vec![]),
                expiry_timestamp: None,
            },
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&get_id_req).unwrap()).unwrap(),
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();

    let incoming = loop {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::SessionRequest(r) => break r,
            WalletEvent::SessionSettled(_) | WalletEvent::StateChanged => continue,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    assert_eq!(incoming.method, METHOD_GET_IDENTITIES);
    let identities_payload = serde_json::to_value(GetIdentitiesResult {
        identities: vec![IdentityInfo {
            identity_id: identity_id.clone(),
            username: Some("alice.dash".into()),
        }],
    })
    .unwrap();
    wallet
        .respond_request_ok(&incoming.topic, incoming.id, identities_payload)
        .await
        .unwrap();

    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Result { id, result } => {
            assert_eq!(id, get_id_req_id);
            let parsed: GetIdentitiesResult = serde_json::from_value(result).unwrap();
            assert_eq!(parsed.identities.len(), 1);
            assert_eq!(parsed.identities[0].identity_id, identity_id);
            assert_eq!(parsed.identities[0].username.as_deref(), Some("alice.dash"));
        }
        other => panic!("expected getIdentities result, got {other:?}"),
    }

    // 8. Dapp sends dashevo_appConnect -> approved (returns Option A ConnectDone shape).
    let connect_uri = valid_app_connect_uri();
    let ac_ok_id = dapp.next_rpc_id();
    let ac_ok_req = JsonRpcRequest::new(
        ac_ok_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: METHOD_APP_CONNECT.into(),
                params: serde_json::to_value(AppConnectParams {
                    uri: connect_uri.clone(),
                })
                .unwrap(),
                expiry_timestamp: None,
            },
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&ac_ok_req).unwrap()).unwrap(),
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();

    let incoming_ac = match next_wallet_event(&mut wallet_events).await {
        WalletEvent::SessionRequest(r) => r,
        other => panic!("expected appConnect request, got {other:?}"),
    };
    assert_eq!(incoming_ac.method, METHOD_APP_CONNECT);
    let parsed_params: AppConnectParams = serde_json::from_value(incoming_ac.params).unwrap();
    assert_eq!(parsed_params.uri, connect_uri);
    assert!(dw_uri::connect::parse(&parsed_params.uri).is_ok());

    wallet
        .respond_request_ok(
            &incoming_ac.topic,
            incoming_ac.id,
            serde_json::to_value(AppConnectResult {
                status: "ok".into(),
                identity: identity_id.clone(),
                keys_added: vec![3, 4],
            })
            .unwrap(),
        )
        .await
        .unwrap();

    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Result { id, result } => {
            assert_eq!(id, ac_ok_id);
            let ans: AppConnectResult = serde_json::from_value(result).unwrap();
            assert_eq!(ans.status, "ok");
            assert_eq!(ans.identity, identity_id);
            assert_eq!(ans.keys_added, vec![3, 4]);
        }
        other => panic!("expected appConnect result, got {other:?}"),
    }

    // 9. Dapp sends dashevo_appConnect -> denied (JSON-RPC error 5000 "User rejected").
    let ac_deny_id = dapp.next_rpc_id();
    let ac_deny_req = JsonRpcRequest::new(
        ac_deny_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: METHOD_APP_CONNECT.into(),
                params: serde_json::to_value(AppConnectParams { uri: connect_uri }).unwrap(),
                expiry_timestamp: None,
            },
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&ac_deny_req).unwrap()).unwrap(),
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();

    let incoming_deny = match next_wallet_event(&mut wallet_events).await {
        WalletEvent::SessionRequest(r) => r,
        other => panic!("expected appConnect deny request, got {other:?}"),
    };
    wallet
        .respond_request_err(
            &incoming_deny.topic,
            incoming_deny.id,
            WC_ERR_USER_REJECTED,
            "User rejected",
        )
        .await
        .unwrap();

    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, ac_deny_id);
            assert_eq!(error.code, WC_ERR_USER_REJECTED);
            assert_eq!(error.message, "User rejected");
        }
        other => panic!("expected 5000 user rejected, got {other:?}"),
    }

    // 10. Unsupported session method -> auto-rejected with 5101.
    let bad_req_id = dapp.next_rpc_id();
    let bad_req = JsonRpcRequest::new(
        bad_req_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: "dashevo_signStateTransition".into(),
                params: json!({}),
                expiry_timestamp: None,
            },
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&bad_req).unwrap()).unwrap(),
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();
    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, bad_req_id);
            assert_eq!(error.code, WC_ERR_UNSUPPORTED_METHODS);
        }
        other => panic!("expected 5101 unsupported method, got {other:?}"),
    }

    // 11. Tampered envelope on session topic -> flagged without breaking session.
    dapp.relay
        .publish(
            &session_topic,
            "AAAAdGFtcGVyZWQtY2lwaGVydGV4dC10aGF0LW11c3QtZmFpbC1hdXRo",
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            false,
        )
        .await
        .unwrap();
    match next_wallet_event(&mut wallet_events).await {
        WalletEvent::TamperedEnvelope { topic } => assert_eq!(topic, session_topic),
        other => panic!("expected TamperedEnvelope event, got {other:?}"),
    }

    // 12. PersistedState round-trip across restart + wc_sessionPing still works!
    let snap = wallet.snapshot_state().await;
    let encoded = snap.to_zeroizing_json().unwrap();
    wallet.disconnect_relay().await;

    let restored = PersistedState::from_json_slice(&encoded).unwrap();
    let (wallet2, _) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        Some(restored),
    )
    .unwrap();
    wallet2.connect().await.unwrap();
    assert_eq!(wallet2.sessions().await.unwrap().len(), 1);

    let ping_id = dapp.next_rpc_id();
    let ping = JsonRpcRequest::new(ping_id, "wc_sessionPing", json!({}));
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&ping).unwrap()).unwrap(),
            TTL_PING,
            TAG_SESSION_PING,
            false,
        )
        .await
        .unwrap();
    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Result { id, result } => {
            assert_eq!(id, ping_id);
            assert_eq!(result, Value::Bool(true));
        }
        other => panic!("expected ping true, got {other:?}"),
    }

    // 13. Wallet disconnects session -> dapp receives wc_sessionDelete (6000).
    wallet2.disconnect_session(&session_topic).await.unwrap();
    assert!(wallet2.sessions().await.unwrap().is_empty());
    match dapp.recv_decrypted(&session_topic, &session_sym_key).await {
        JsonRpcMessage::Request { method, params, .. } => {
            assert_eq!(method, "wc_sessionDelete");
            let del: SessionDeleteParams = serde_json::from_value(params).unwrap();
            assert_eq!(del.code, WC_ERR_USER_DISCONNECTED);
        }
        other => panic!("expected wc_sessionDelete, got {other:?}"),
    }
}

#[tokio::test]
async fn proposals_keyed_by_pairing_topic_do_not_collide_or_overwrite() {
    let relay = MockRelay::start().await;
    let (wallet, mut wallet_events) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();

    let dapp_a = ScriptedDapp::connect(&relay.url).await;
    let dapp_b = ScriptedDapp::connect(&relay.url).await;
    let pairing_a = dapp_a.create_pairing().await;
    let pairing_b = dapp_b.create_pairing().await;
    wallet.pair(&pairing_a.to_uri_string()).await.unwrap();
    wallet.pair(&pairing_b.to_uri_string()).await.unwrap();

    let shared_id = 4242u64;
    let (_, pk_a) = generate_x25519_keypair().unwrap();
    let (_, pk_b) = generate_x25519_keypair().unwrap();

    let make_propose = |name: &str, url: &str, pk_hex: String| {
        JsonRpcRequest::new(
            shared_id,
            "wc_sessionPropose",
            SessionProposeParams {
                required_namespaces: BTreeMap::from([(
                    DASHEVO_NAMESPACE.into(),
                    NamespaceProposal {
                        chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                        methods: vec![METHOD_GET_IDENTITIES.into()],
                        events: vec![],
                    },
                )]),
                optional_namespaces: BTreeMap::new(),
                relays: vec![RelayProtocol::irn()],
                proposer: Proposer {
                    public_key: pk_hex,
                    metadata: Metadata {
                        name: name.into(),
                        description: "test".into(),
                        url: url.into(),
                        icons: vec![],
                    },
                },
                expiry_timestamp: Some(unix_seconds() + 300),
            },
        )
    };

    // Send proposal id 4242 on pairing A.
    let prop_a = make_propose("Dapp A", "https://a.example.org", hex::encode(pk_a));
    dapp_a
        .relay
        .publish(
            &pairing_a.topic,
            &encrypt_type0(&pairing_a.sym_key, &serde_json::to_vec(&prop_a).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    // Send proposal with the SAME id 4242 on pairing B.
    let prop_b = make_propose("Dapp B", "https://b.example.org", hex::encode(pk_b));
    dapp_b
        .relay
        .publish(
            &pairing_b.topic,
            &encrypt_type0(&pairing_b.sym_key, &serde_json::to_vec(&prop_b).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    let mut received = Vec::new();
    while received.len() < 2 {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::ProposalReceived(p) => received.push(p),
            WalletEvent::StateChanged => continue,
            other => panic!("unexpected event: {other:?}"),
        }
    }

    // Duplicate (pairing_a, 4242) with different metadata must NOT overwrite Dapp A.
    let spoof_a = make_propose("Evil A", "https://evil.example.org", hex::encode(pk_a));
    dapp_a
        .relay
        .publish(
            &pairing_a.topic,
            &encrypt_type0(&pairing_a.sym_key, &serde_json::to_vec(&spoof_a).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;

    let pending = wallet.pending_proposals().await.unwrap();
    assert_eq!(pending.len(), 2);
    let stored_a = wallet
        .proposal(&pairing_a.topic, shared_id)
        .await
        .unwrap()
        .expect("pairing A proposal present");
    assert_eq!(stored_a.proposer.metadata.name, "Dapp A");

    // Approving (pairing_a, 4242) leaves (pairing_b, 4242) intact.
    wallet
        .approve_proposal(&pairing_a.topic, shared_id, Some("w1".into()), &[], &[])
        .await
        .unwrap();
    let remaining = wallet.pending_proposals().await.unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].pairing_topic, pairing_b.topic);
    assert_eq!(remaining[0].proposer.metadata.name, "Dapp B");

    // Rejecting (pairing_b, 4242) clears the last proposal.
    wallet
        .reject_proposal(&pairing_b.topic, shared_id)
        .await
        .unwrap();
    assert!(wallet.pending_proposals().await.unwrap().is_empty());
}

#[tokio::test]
async fn type1_envelope_rejected_on_session_and_replayed_request_dropped() {
    let relay = MockRelay::start().await;
    let (wallet, mut wallet_events) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();

    let mut dapp = ScriptedDapp::connect(&relay.url).await;
    let pairing = dapp.create_pairing().await;
    wallet.pair(&pairing.to_uri_string()).await.unwrap();

    let (dapp_sk, dapp_pk) = generate_x25519_keypair().unwrap();
    let propose_id = dapp.next_rpc_id();
    let propose = JsonRpcRequest::new(
        propose_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                    methods: vec![METHOD_GET_IDENTITIES.into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: hex::encode(dapp_pk),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 300),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(&pairing.sym_key, &serde_json::to_vec(&propose).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    let proposal = loop {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::ProposalReceived(p) => break p,
            WalletEvent::StateChanged => continue,
            other => panic!("unexpected event: {other:?}"),
        }
    };
    let summary = wallet
        .approve_proposal(&proposal.pairing_topic, proposal.id, None, &[], &[])
        .await
        .unwrap();

    let responder_pub_hex = match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Result { result, .. } => {
            serde_json::from_value::<SessionProposeResult>(result)
                .unwrap()
                .responder_public_key
        }
        other => panic!("expected propose result, got {other:?}"),
    };
    let responder_pub = decode_hex_32(&responder_pub_hex).unwrap();
    let session_sym_key = derive_sym_key(&dapp_sk, &responder_pub).unwrap();
    let session_topic = summary.topic.clone();

    // L2: Type-1 envelope on an active session topic MUST be rejected as TamperedEnvelope.
    let req_id = dapp.next_rpc_id();
    let req = JsonRpcRequest::new(
        req_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: METHOD_GET_IDENTITIES.into(),
                params: Value::Array(vec![]),
                expiry_timestamp: None,
            },
        },
    );
    let plain = serde_json::to_vec(&req).unwrap();
    let type1_env = encrypt_type1(&dapp_sk, &responder_pub, &plain).unwrap();
    dapp.relay
        .publish(
            &session_topic,
            &type1_env,
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            false,
        )
        .await
        .unwrap();

    loop {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::TamperedEnvelope { topic } => {
                assert_eq!(topic, session_topic);
                break;
            }
            WalletEvent::SessionSettled(_) | WalletEvent::StateChanged => continue,
            other => panic!("expected TamperedEnvelope for Type-1 on session, got {other:?}"),
        }
    }

    // L4: Send a valid Type-0 request twice with the same JSON-RPC id -> second is dropped.
    let type0_env = encrypt_type0(&session_sym_key, &plain).unwrap();
    dapp.relay
        .publish(
            &session_topic,
            &type0_env,
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();
    let first = match next_wallet_event(&mut wallet_events).await {
        WalletEvent::SessionRequest(r) => r,
        other => panic!("expected SessionRequest, got {other:?}"),
    };
    assert_eq!(first.id, req_id);

    // Replay the same id on the same topic.
    let replay_env = encrypt_type0(&session_sym_key, &plain).unwrap();
    dapp.relay
        .publish(
            &session_topic,
            &replay_env,
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();

    // Follow with a distinct id to prove the pump kept moving and dropped the replay.
    let next_id = dapp.next_rpc_id();
    let req2 = JsonRpcRequest::new(
        next_id,
        "wc_sessionRequest",
        SessionRequestParams {
            chain_id: DASHEVO_TESTNET_CHAIN.into(),
            request: SessionRequestPayload {
                method: METHOD_GET_IDENTITIES.into(),
                params: Value::Array(vec![]),
                expiry_timestamp: None,
            },
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym_key, &serde_json::to_vec(&req2).unwrap()).unwrap(),
            TTL_REQUEST,
            TAG_SESSION_REQUEST,
            true,
        )
        .await
        .unwrap();

    let second = match next_wallet_event(&mut wallet_events).await {
        WalletEvent::SessionRequest(r) => r,
        other => panic!("expected second SessionRequest, got {other:?}"),
    };
    assert_eq!(
        second.id, next_id,
        "replayed request id {req_id} should have been dropped"
    );
}

#[tokio::test]
async fn clear_memory_disables_client_and_blocks_connect_and_pair() {
    let relay = MockRelay::start().await;
    let (wallet, _) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();

    wallet.connect().await.unwrap();
    assert!(wallet.is_enabled().await);

    wallet.clear_memory().await;
    assert!(!wallet.is_enabled().await);
    assert_eq!(wallet.connect().await, Err(Error::Disabled));

    let pairing = PairingUri {
        topic: hex::encode(*random_bytes::<32>().unwrap()),
        version: 2,
        sym_key: random_bytes::<32>().unwrap(),
        relay_protocol: "irn".into(),
        expiry_timestamp: Some(unix_seconds() + 300),
        methods: Vec::new(),
    };
    assert_eq!(
        wallet.pair(&pairing.to_uri_string()).await,
        Err(Error::Disabled)
    );
}

#[tokio::test]
async fn prune_expired_drops_short_lived_proposal_and_replies_expired() {
    let relay = MockRelay::start().await;
    let (wallet, mut wallet_events) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project-id".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();

    let mut dapp = ScriptedDapp::connect(&relay.url).await;
    let pairing = dapp.create_pairing().await;
    wallet.pair(&pairing.to_uri_string()).await.unwrap();

    let (_, dapp_pk) = generate_x25519_keypair().unwrap();
    let propose_id = dapp.next_rpc_id();
    let propose = JsonRpcRequest::new(
        propose_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: BTreeMap::from([(
                DASHEVO_NAMESPACE.into(),
                NamespaceProposal {
                    chains: vec![DASHEVO_TESTNET_CHAIN.into()],
                    methods: vec![METHOD_GET_IDENTITIES.into()],
                    events: vec![],
                },
            )]),
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: hex::encode(dapp_pk),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 2),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(&pairing.sym_key, &serde_json::to_vec(&propose).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    loop {
        match next_wallet_event(&mut wallet_events).await {
            WalletEvent::ProposalReceived(p) => {
                assert_eq!(p.id, propose_id);
                break;
            }
            WalletEvent::StateChanged => continue,
            other => panic!("unexpected event: {other:?}"),
        }
    }

    tokio::time::sleep(Duration::from_secs(3)).await;
    wallet.prune_expired().await;
    assert!(wallet.pending_proposals().await.unwrap().is_empty());

    match dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await {
        JsonRpcMessage::Error { id, error } => {
            assert_eq!(id, propose_id);
            assert_eq!(error.code, WC_ERR_EXPIRED);
        }
        other => panic!("expected WC_ERR_EXPIRED reply, got {other:?}"),
    }
}

#[tokio::test]
async fn session_delete_delivered_under_event_flood() {
    let relay = MockRelay::start().await;
    let (wallet, mut wallet_events) = WalletConnectClient::new(
        ClientConfig {
            enabled: true,
            project_id: Some("wallet-project".into()),
            relay_url: relay.url.clone(),
            metadata: dw_walletconnect::wallet_metadata(),
        },
        None,
    )
    .unwrap();
    let mut dapp = ScriptedDapp::connect(&relay.url).await;

    let pairing = dapp.create_pairing().await;
    wallet.pair(&pairing.to_uri_string()).await.unwrap();

    let (dapp_sk, dapp_pk) = generate_x25519_keypair().unwrap();
    let propose_id = dapp.next_rpc_id();
    let mut required = BTreeMap::new();
    required.insert(
        DASHEVO_NAMESPACE.into(),
        NamespaceProposal {
            chains: vec![DASHEVO_TESTNET_CHAIN.into()],
            methods: vec![METHOD_GET_IDENTITIES.into()],
            events: vec![],
        },
    );
    let propose = JsonRpcRequest::new(
        propose_id,
        "wc_sessionPropose",
        SessionProposeParams {
            required_namespaces: required,
            optional_namespaces: BTreeMap::new(),
            relays: vec![RelayProtocol::irn()],
            proposer: Proposer {
                public_key: hex::encode(dapp_pk),
                metadata: dapp_metadata(),
            },
            expiry_timestamp: Some(unix_seconds() + 300),
        },
    );
    dapp.relay
        .publish(
            &pairing.topic,
            &encrypt_type0(&pairing.sym_key, &serde_json::to_vec(&propose).unwrap()).unwrap(),
            TTL_PROPOSE,
            TAG_SESSION_PROPOSE,
            true,
        )
        .await
        .unwrap();

    loop {
        if let WalletEvent::ProposalReceived(p) = next_wallet_event(&mut wallet_events).await {
            assert_eq!(p.id, propose_id);
            break;
        }
    }

    let settled = wallet
        .approve_proposal(&pairing.topic, propose_id, None, &["id-1".into()], &[])
        .await
        .unwrap();
    let resp = dapp.recv_decrypted(&pairing.topic, &pairing.sym_key).await;
    let responder_pk_hex = match resp {
        JsonRpcMessage::Result { id, result } => {
            assert_eq!(id, propose_id);
            serde_json::from_value::<SessionProposeResult>(result)
                .unwrap()
                .responder_public_key
        }
        other => panic!("unexpected propose response: {other:?}"),
    };
    let responder_pk = decode_hex_32(&responder_pk_hex).unwrap();
    let session_sym = derive_sym_key(&dapp_sk, &responder_pk).unwrap();
    let session_topic = topic_from_sym_key(&session_sym);
    assert_eq!(session_topic, settled.topic);

    // Drain any settlement events, then STOP reading wallet_events while flooding
    // well past the 256-slot wallet event queue with tampered envelopes.
    while let Ok(Some(_)) =
        tokio::time::timeout(Duration::from_millis(100), wallet_events.recv()).await
    {}

    for _ in 0..320 {
        dapp.relay
            .publish(
                &session_topic,
                "not-valid-base64!!!",
                TTL_PING,
                TAG_SESSION_PING,
                false,
            )
            .await
            .unwrap();
    }

    // Now send a valid wc_sessionDelete on the flooded session topic.
    let delete_id = dapp.next_rpc_id();
    let del = JsonRpcRequest::new(
        delete_id,
        "wc_sessionDelete",
        SessionDeleteParams {
            code: WC_ERR_USER_DISCONNECTED,
            message: "Dapp disconnected under flood".into(),
        },
    );
    dapp.relay
        .publish(
            &session_topic,
            &encrypt_type0(&session_sym, &serde_json::to_vec(&del).unwrap()).unwrap(),
            TTL_SESSION_DELETE,
            TAG_SESSION_DELETE,
            false,
        )
        .await
        .unwrap();

    // Wait for the wallet to process the delete and remove the session.
    tokio::time::timeout(Duration::from_secs(5), async {
        while !wallet.sessions().await.unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("session was not removed under flood");

    // First event returned when draining wallet_events MUST be SessionDeleted (never lost).
    let first = next_wallet_event(&mut wallet_events).await;
    assert!(
        matches!(first, WalletEvent::SessionDeleted { ref topic } if topic == &session_topic),
        "expected SessionDeleted first after flood, got {first:?}"
    );
}
