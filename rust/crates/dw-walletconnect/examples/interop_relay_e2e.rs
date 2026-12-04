//! Offline end-to-end interop harness: runs an in-process mock `irn_*` relay
//! and a real `dw_walletconnect::WalletConnectClient`, speaking live wire
//! protocol with Reown's real `@walletconnect/sign-client@2.26.1` driven by
//! `tools/walletconnect-test-dapp/scripts/interop-check.mjs`.

use std::collections::HashMap;
use std::io::{BufRead as _, Write as _};
use std::sync::Arc;
use std::time::Duration;

use dw_walletconnect::crypto::verify_relay_jwt;
use dw_walletconnect::protocol::{
    AppConnectParams, AppConnectResult, GetIdentitiesResult, IdentityInfo, Metadata,
};
use dw_walletconnect::{
    ClientConfig, METHOD_APP_CONNECT, METHOD_GET_IDENTITIES, WalletConnectClient, WalletEvent,
    unix_seconds,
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
    subscribers: HashMap<String, Vec<(String, mpsc::UnboundedSender<String>)>>,
    mailbox: HashMap<String, Vec<StoredMessage>>,
}

async fn subscribe_topic(
    state: &Arc<Mutex<RelayState>>,
    tx: &mpsc::UnboundedSender<String>,
    conn_subs: &mut Vec<(String, String)>,
    topic: String,
) -> (String, Vec<StoredMessage>) {
    let mut st = state.lock().await;
    st.next_sub += 1;
    let sub_id = format!("sub-{}", st.next_sub);
    st.subscribers
        .entry(topic.clone())
        .or_default()
        .push((sub_id.clone(), tx.clone()));
    let queued = st.mailbox.remove(&topic).unwrap_or_default();
    conn_subs.push((topic, sub_id.clone()));
    (sub_id, queued)
}

async fn flush_queued(
    state: &Arc<Mutex<RelayState>>,
    tx: &mpsc::UnboundedSender<String>,
    sub_id: &str,
    queued: Vec<StoredMessage>,
) {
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

async fn publish_one(
    state: &Arc<Mutex<RelayState>>,
    tx: &mpsc::UnboundedSender<String>,
    params: &Value,
) {
    let topic = params["topic"].as_str().unwrap_or("").to_owned();
    let message = params["message"].as_str().unwrap_or("").to_owned();
    let tag = params["tag"].as_u64().unwrap_or(0) as u32;
    let published_at = unix_seconds() * 1000;
    let targets: Vec<(String, mpsc::UnboundedSender<String>, u64)> = {
        let mut st = state.lock().await;
        let mut targets = Vec::new();
        let existing = st.subscribers.get(&topic).cloned().unwrap_or_default();
        let other_targets: Vec<_> = existing
            .into_iter()
            .filter(|(_, s)| !s.same_channel(tx))
            .collect();
        if other_targets.is_empty() {
            st.mailbox
                .entry(topic.clone())
                .or_default()
                .push(StoredMessage {
                    topic: topic.clone(),
                    message: message.clone(),
                    published_at,
                    tag,
                });
        } else {
            for (sub_id, sender) in other_targets {
                st.next_push_id += 1;
                targets.push((sub_id, sender, st.next_push_id));
            }
        }
        targets
    };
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

async fn start_mock_relay() -> (String, tokio::task::AbortHandle) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let url = format!("ws://{addr}");
    let state = Arc::new(Mutex::new(RelayState::default()));
    let expected_url = url.clone();

    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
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
                        let now = unix_seconds();
                        let aud_slash = format!("{expected_aud}/");
                        let ok = auth.as_deref().is_some_and(|jwt| {
                            verify_relay_jwt(jwt, Some(&expected_aud), now).is_ok()
                                || verify_relay_jwt(jwt, Some(&aud_slash), now).is_ok()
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
                    let Ok(val) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    let Some(method) = val.get("method").and_then(Value::as_str) else {
                        continue;
                    };
                    let id = val.get("id").cloned().unwrap_or(Value::Null);
                    let params = val.get("params").cloned().unwrap_or(Value::Null);
                    let make_reply = |result: Value| -> String {
                        json!({ "id": id, "jsonrpc": "2.0", "result": result }).to_string()
                    };
                    if id.as_u64().is_some_and(|n| n < 1_000_000_000) {
                        let _ = tx.send(
                            json!({
                                "id": id,
                                "jsonrpc": "2.0",
                                "error": { "code": -32600, "message": "Invalid request id" },
                            })
                            .to_string(),
                        );
                        continue;
                    }
                    match method {
                        "wc_proposeSession" => {
                            let pairing_topic =
                                params["pairingTopic"].as_str().unwrap_or("").to_owned();
                            let (sub_id, queued) =
                                subscribe_topic(&state, &tx, &mut conn_subs, pairing_topic.clone())
                                    .await;
                            let synth = json!({
                                "topic": pairing_topic,
                                "message": params["sessionProposal"],
                                "tag": 1100,
                            });
                            publish_one(&state, &tx, &synth).await;
                            let _ = tx.send(make_reply(json!(true)));
                            flush_queued(&state, &tx, &sub_id, queued).await;
                        }
                        "irn_subscribe" => {
                            let topic = params["topic"].as_str().unwrap_or("").to_owned();
                            let (sub_id, queued) =
                                subscribe_topic(&state, &tx, &mut conn_subs, topic).await;
                            let _ = tx.send(make_reply(json!(sub_id)));
                            flush_queued(&state, &tx, &sub_id, queued).await;
                        }
                        "irn_batchSubscribe" => {
                            let topics = params["topics"].as_array().cloned().unwrap_or_default();
                            let mut sub_ids = Vec::with_capacity(topics.len());
                            let mut pending = Vec::new();
                            for t in topics {
                                if let Some(topic) = t.as_str() {
                                    let (sub_id, queued) = subscribe_topic(
                                        &state,
                                        &tx,
                                        &mut conn_subs,
                                        topic.to_owned(),
                                    )
                                    .await;
                                    sub_ids.push(sub_id.clone());
                                    pending.push((sub_id, queued));
                                }
                            }
                            let _ = tx.send(make_reply(json!(sub_ids)));
                            for (sub_id, queued) in pending {
                                flush_queued(&state, &tx, &sub_id, queued).await;
                            }
                        }
                        "irn_unsubscribe" => {
                            let topic = params["topic"].as_str().unwrap_or("");
                            let sub_id = params["id"].as_str().unwrap_or("");
                            let mut st = state.lock().await;
                            if let Some(list) = st.subscribers.get_mut(topic) {
                                list.retain(|(s, _)| s != sub_id);
                            }
                            let _ = tx.send(make_reply(json!(true)));
                        }
                        "irn_batchUnsubscribe" => {
                            if let Some(subs) = params["subscriptions"].as_array() {
                                let mut st = state.lock().await;
                                for s in subs {
                                    let topic = s["topic"].as_str().unwrap_or("");
                                    let sub_id = s["id"].as_str().unwrap_or("");
                                    if let Some(list) = st.subscribers.get_mut(topic) {
                                        list.retain(|(existing, _)| existing != sub_id);
                                    }
                                }
                            }
                            let _ = tx.send(make_reply(json!(true)));
                        }
                        "irn_publish" => {
                            let _ = tx.send(make_reply(json!(true)));
                            publish_one(&state, &tx, &params).await;
                        }
                        "irn_batchPublish" => {
                            let _ = tx.send(make_reply(json!(true)));
                            if let Some(msgs) = params["messages"].as_array() {
                                for m in msgs {
                                    publish_one(&state, &tx, m).await;
                                }
                            }
                        }
                        "irn_batchFetchMessages" => {
                            let _ = tx.send(make_reply(json!({
                                "messages": [],
                                "hasMore": false
                            })));
                        }
                        _ => {
                            let _ = tx.send(make_reply(json!(true)));
                        }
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
    (url, task.abort_handle())
}

#[tokio::main]
async fn main() {
    let (relay_url, relay_abort) = start_mock_relay().await;
    println!("{}", json!({ "relayUrl": relay_url }));
    std::io::stdout().flush().unwrap();

    // Read pairing URI produced by Reown's real `@walletconnect/sign-client`.
    let uri = tokio::task::spawn_blocking(|| {
        let stdin = std::io::stdin();
        let mut line = String::new();
        stdin.lock().read_line(&mut line).unwrap();
        line.trim().to_owned()
    })
    .await
    .unwrap();

    let cfg = ClientConfig {
        enabled: true,
        project_id: Some("offline-interop-test".to_owned()),
        relay_url,
        metadata: Metadata {
            name: "DashPay Desktop (Interop Test)".to_owned(),
            description: "Testnet WalletConnect v2 wallet".to_owned(),
            url: "https://dash.org".to_owned(),
            icons: vec![],
        },
    };

    let (client, mut events) = WalletConnectClient::new(cfg, None).unwrap();
    client.connect().await.unwrap();
    client.pair(&uri).await.unwrap();

    let fixture_identity = "5DbLwAxGBzUzo81VewMUwn4b5P4bpv9FNFybi25XB5Bk";
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);

    loop {
        let ev = tokio::time::timeout_at(deadline, events.recv())
            .await
            .expect("timed out waiting for SignClient event")
            .expect("event channel closed");
        match ev {
            WalletEvent::ProposalReceived(proposal) => {
                client
                    .approve_proposal(
                        &proposal.pairing_topic,
                        proposal.id,
                        None,
                        &[fixture_identity.to_owned()],
                        &[],
                    )
                    .await
                    .unwrap();
            }
            WalletEvent::SessionRequest(req) => match req.method.as_str() {
                METHOD_GET_IDENTITIES => {
                    let result = GetIdentitiesResult {
                        identities: vec![IdentityInfo {
                            identity_id: fixture_identity.to_owned(),
                            username: Some("alice.dash".to_owned()),
                        }],
                    };
                    client
                        .respond_request_ok(
                            &req.topic,
                            req.id,
                            serde_json::to_value(result).unwrap(),
                        )
                        .await
                        .unwrap();
                }
                METHOD_APP_CONNECT => {
                    let params: AppConnectParams = serde_json::from_value(req.params).unwrap();
                    let parsed = dw_uri::connect::parse(&params.uri).unwrap();
                    assert_eq!(parsed.network, dw_uri::connect::NetworkSel::Testnet);
                    let result = AppConnectResult {
                        status: "ok".to_owned(),
                        identity: fixture_identity.to_owned(),
                        keys_added: vec![2],
                    };
                    client
                        .respond_request_ok(
                            &req.topic,
                            req.id,
                            serde_json::to_value(result).unwrap(),
                        )
                        .await
                        .unwrap();
                }
                other => panic!("unexpected method passed through to app handler: {other}"),
            },
            WalletEvent::SessionDeleted { .. } => {
                // Allow the spawned wc_sessionDelete ack and mock relay
                // irn_publish reply to flush to SignClient before tearing down.
                tokio::time::sleep(Duration::from_millis(200)).await;
                println!("{}", json!({ "done": true }));
                std::io::stdout().flush().unwrap();
                break;
            }
            _ => {}
        }
    }

    client.clear_memory().await;
    relay_abort.abort();
}
