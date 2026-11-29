//! WalletConnect v2 Relay JSON-RPC client (`irn_subscribe`, `irn_unsubscribe`,
//! `irn_publish`, `irn_subscription`) over `tokio-tungstenite`.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::Error;
use crate::crypto::RelayAuthKey;
use crate::protocol::{JsonRpcMessage, JsonRpcRequest, JsonRpcResult, TAG_SESSION_DELETE};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024;
const RELAY_EVENT_QUEUE_CAP: usize = 256;
const RELAY_PRIORITY_EVENT_QUEUE_CAP: usize = 64;
const RELAY_OUTBOUND_QUEUE_CAP: usize = 256;

/// Incoming relay subscription receiver that drains priority control frames
/// (such as `wc_sessionDelete`) ahead of flooded regular frames.
pub struct RelayEventReceiver {
    priority_rx: mpsc::Receiver<RelaySubscriptionData>,
    regular_rx: mpsc::Receiver<RelaySubscriptionData>,
}

impl RelayEventReceiver {
    pub async fn recv(&mut self) -> Option<RelaySubscriptionData> {
        let mut priority_open = true;
        let mut regular_open = true;
        loop {
            tokio::select! {
                biased;
                maybe = self.priority_rx.recv(), if priority_open => match maybe {
                    Some(data) => return Some(data),
                    None => {
                        priority_open = false;
                        if !regular_open {
                            return None;
                        }
                    }
                },
                maybe = self.regular_rx.recv(), if regular_open => match maybe {
                    Some(data) => return Some(data),
                    None => {
                        regular_open = false;
                        if !priority_open {
                            return None;
                        }
                    }
                },
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RelaySubscriptionData {
    pub topic: String,
    pub message: String,
    #[serde(rename = "publishedAt", default)]
    pub published_at: u64,
    #[serde(default)]
    pub tag: u32,
}

#[derive(Debug, Clone, Deserialize)]
struct RelaySubscriptionParams {
    #[allow(dead_code)]
    id: String,
    data: RelaySubscriptionData,
}

#[derive(Debug, Serialize)]
struct PublishParams<'a> {
    topic: &'a str,
    message: &'a str,
    ttl: u64,
    tag: u32,
    prompt: bool,
}

#[derive(Debug, Serialize)]
struct SubscribeParams<'a> {
    topic: &'a str,
}

#[derive(Debug, Serialize)]
struct UnsubscribeParams<'a> {
    topic: &'a str,
    id: &'a str,
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, Error>>>>>;

/// Active connection to a WalletConnect v2 `irn` relay.
#[derive(Clone)]
pub struct RelayClient {
    out_tx: mpsc::Sender<Message>,
    pending: PendingMap,
    next_id: Arc<AtomicU64>,
    reader_abort: Arc<Mutex<Option<tokio::task::AbortHandle>>>,
    writer_abort: Arc<Mutex<Option<tokio::task::AbortHandle>>>,
}

impl RelayClient {
    /// Connects to `relay_url` authenticated with `project_id` and an Ed25519
    /// `did:key` JWT signed by `auth_key`.
    pub async fn connect(
        relay_url: &str,
        project_id: &str,
        auth_key: &RelayAuthKey,
        now_secs: u64,
    ) -> Result<(Self, RelayEventReceiver), Error> {
        if project_id.trim().is_empty() {
            return Err(Error::MissingProjectId);
        }
        let jwt = auth_key.sign_jwt(relay_url, now_secs)?;
        let mut parsed = url::Url::parse(relay_url)
            .map_err(|e| Error::Protocol(format!("bad relay url: {e}")))?;
        {
            let mut pairs = parsed.query_pairs_mut();
            pairs.append_pair("auth", &jwt);
            pairs.append_pair("projectId", project_id);
        }
        let ws_config = WebSocketConfig::default()
            .max_message_size(Some(MAX_WS_MESSAGE_BYTES))
            .max_frame_size(Some(MAX_WS_MESSAGE_BYTES));
        let (ws, _) = connect_async_with_config(parsed.as_str(), Some(ws_config), false)
            .await
            .map_err(|e| Error::Relay(e.to_string()))?;

        let (mut sink, mut stream) = ws.split();
        let (out_tx, mut out_rx) = mpsc::channel::<Message>(RELAY_OUTBOUND_QUEUE_CAP);
        let (priority_tx, priority_rx) =
            mpsc::channel::<RelaySubscriptionData>(RELAY_PRIORITY_EVENT_QUEUE_CAP);
        let (events_tx, events_rx) = mpsc::channel::<RelaySubscriptionData>(RELAY_EVENT_QUEUE_CAP);
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));

        let writer_handle = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                if sink.send(msg).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let pending_reader = Arc::clone(&pending);
        let out_tx_reader = out_tx.clone();
        let reader_handle = tokio::spawn(async move {
            while let Some(item) = stream.next().await {
                match item {
                    Ok(Message::Text(text)) => {
                        match JsonRpcMessage::parse(text.as_bytes()) {
                            Ok(JsonRpcMessage::Result { id, result }) => {
                                if let Some(tx) = pending_reader.lock().await.remove(&id) {
                                    let _ = tx.send(Ok(result));
                                }
                            }
                            Ok(JsonRpcMessage::Error { id, error }) => {
                                if let Some(tx) = pending_reader.lock().await.remove(&id) {
                                    let _ = tx.send(Err(Error::Relay(format!(
                                        "relay error {}: {}",
                                        error.code, error.message
                                    ))));
                                }
                            }
                            Ok(JsonRpcMessage::Request { id, method, params }) => {
                                if method == "irn_subscription"
                                    && let Ok(sub) =
                                        serde_json::from_value::<RelaySubscriptionParams>(params)
                                {
                                    // Never await on the events channels here: RPC replies
                                    // share this reader loop and must not head-of-line block.
                                    // Route session deletes to the priority queue and only ack
                                    // the relay when the frame was accepted into a queue.
                                    let accepted = if sub.data.tag == TAG_SESSION_DELETE {
                                        priority_tx.try_send(sub.data).is_ok()
                                    } else {
                                        events_tx.try_send(sub.data).is_ok()
                                    };
                                    if accepted {
                                        if let Ok(ack) =
                                            serde_json::to_string(&JsonRpcResult::new(id, true))
                                            && let Err(err) =
                                                out_tx_reader.try_send(Message::Text(ack.into()))
                                        {
                                            tracing::warn!(
                                                error = %err,
                                                "dropping relay subscription ack (outbound queue full)"
                                            );
                                        }
                                    } else {
                                        tracing::warn!(
                                            "dropping relay subscription event (channel full; not acked)"
                                        );
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::debug!(error = %e, "ignoring malformed relay frame");
                            }
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        if let Err(err) = out_tx_reader.try_send(Message::Pong(payload)) {
                            tracing::warn!(error = %err, "dropping relay pong (outbound queue full)");
                        }
                    }
                    Ok(Message::Close(_)) => break,
                    Ok(_) => {}
                    Err(e) => {
                        tracing::debug!(error = %e, "relay websocket closed");
                        break;
                    }
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err(Error::Relay("relay connection closed".into())));
            }
        });

        Ok((
            Self {
                out_tx,
                pending,
                next_id: Arc::new(AtomicU64::new(1)),
                reader_abort: Arc::new(Mutex::new(Some(reader_handle.abort_handle()))),
                writer_abort: Arc::new(Mutex::new(Some(writer_handle.abort_handle()))),
            },
            RelayEventReceiver {
                priority_rx,
                regular_rx: events_rx,
            },
        ))
    }

    async fn rpc<P: Serialize>(&self, method: &str, params: P) -> Result<Value, Error> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = JsonRpcRequest::new(id, method, params);
        let text = serde_json::to_string(&req).map_err(|e| Error::Protocol(e.to_string()))?;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        if let Err(err) = self.out_tx.try_send(Message::Text(text.into())) {
            self.pending.lock().await.remove(&id);
            let reason = match err {
                mpsc::error::TrySendError::Full(_) => "relay outbound queue full",
                mpsc::error::TrySendError::Closed(_) => "relay writer closed",
            };
            return Err(Error::Relay(reason.into()));
        }
        match tokio::time::timeout(RPC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(Error::Relay("relay closed before reply".into())),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(Error::Relay("relay request timed out".into()))
            }
        }
    }

    pub async fn subscribe(&self, topic: &str) -> Result<String, Error> {
        let res = self.rpc("irn_subscribe", SubscribeParams { topic }).await?;
        res.as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::Relay("irn_subscribe did not return subscription id".into()))
    }

    pub async fn unsubscribe(&self, topic: &str, subscription_id: &str) -> Result<(), Error> {
        let _ = self
            .rpc(
                "irn_unsubscribe",
                UnsubscribeParams {
                    topic,
                    id: subscription_id,
                },
            )
            .await?;
        Ok(())
    }

    pub async fn publish(
        &self,
        topic: &str,
        message: &str,
        ttl: u64,
        tag: u32,
        prompt: bool,
    ) -> Result<(), Error> {
        let _ = self
            .rpc(
                "irn_publish",
                PublishParams {
                    topic,
                    message,
                    ttl,
                    tag,
                    prompt,
                },
            )
            .await?;
        Ok(())
    }

    pub async fn close(&self) {
        let _ = self.out_tx.try_send(Message::Close(None));
        if let Some(h) = self.reader_abort.lock().await.take() {
            h.abort();
        }
        if let Some(h) = self.writer_abort.lock().await.take() {
            h.abort();
        }
    }
}

/// Helper to build a JSON-RPC ack payload for tests.
pub fn jsonrpc_true(id: u64) -> Value {
    json!({ "id": id, "jsonrpc": "2.0", "result": true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    #[tokio::test]
    async fn rpc_replies_do_not_head_of_line_block_when_events_channel_is_full() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = accept_async(stream).await.unwrap();
            let (mut sink, mut rx) = ws.split();

            // Flood well past RELAY_EVENT_QUEUE_CAP (256) before answering RPCs.
            for i in 1..=(RELAY_EVENT_QUEUE_CAP as u64 + 64) {
                let push = json!({
                    "id": i,
                    "jsonrpc": "2.0",
                    "method": "irn_subscription",
                    "params": {
                        "id": "sub-flood",
                        "data": {
                            "topic": "aa".repeat(32),
                            "message": "ping",
                            "publishedAt": 1,
                            "tag": 1114
                        }
                    }
                });
                sink.send(Message::Text(push.to_string().into()))
                    .await
                    .unwrap();
            }

            while let Some(Ok(Message::Text(text))) = rx.next().await {
                if let Ok(JsonRpcMessage::Request { id, method, .. }) =
                    JsonRpcMessage::parse(text.as_bytes())
                    && method == "irn_publish"
                {
                    let reply = jsonrpc_true(id);
                    sink.send(Message::Text(reply.to_string().into()))
                        .await
                        .unwrap();
                    break;
                }
            }
        });

        let auth = RelayAuthKey::generate().unwrap();
        let (relay, _unread_events_rx) = RelayClient::connect(
            &format!("ws://127.0.0.1:{}", addr.port()),
            "test-project",
            &auth,
            1_800_000_000,
        )
        .await
        .unwrap();

        // Give the server a moment to fill the unread 256-slot events buffer.
        tokio::time::sleep(Duration::from_millis(50)).await;

        // RPC publish must still resolve quickly without waiting for _unread_events_rx.
        tokio::time::timeout(
            Duration::from_secs(3),
            relay.publish(&"aa".repeat(32), "hello", 300, 1109, false),
        )
        .await
        .expect("publish head-of-line blocked behind full events channel")
        .unwrap();

        relay.close().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_relay_message_is_rejected() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = accept_async(stream).await.unwrap();
            let (mut sink, _rx) = ws.split();
            let huge = "x".repeat(MAX_WS_MESSAGE_BYTES + 1024);
            let _ = sink.send(Message::Text(huge.into())).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        });

        let auth = RelayAuthKey::generate().unwrap();
        let (relay, mut events_rx) = RelayClient::connect(
            &format!("ws://127.0.0.1:{}", addr.port()),
            "test-project",
            &auth,
            1_800_000_000,
        )
        .await
        .unwrap();

        // Reader must drop the connection on the >64 KiB frame and close events_rx.
        let next = tokio::time::timeout(Duration::from_secs(3), events_rx.recv())
            .await
            .expect("reader did not drop oversized message promptly");
        assert!(next.is_none(), "oversized frame must not yield an event");

        relay.close().await;
        server.await.unwrap();
    }

    #[tokio::test]
    async fn session_delete_is_prioritized_and_dropped_flood_events_are_not_acked() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let flood_count = RELAY_EVENT_QUEUE_CAP as u64 + 64;
        let delete_push_id = flood_count + 1;

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let ws = accept_async(stream).await.unwrap();
            let (mut sink, mut rx) = ws.split();

            for i in 1..=flood_count {
                let push = json!({
                    "id": i,
                    "jsonrpc": "2.0",
                    "method": "irn_subscription",
                    "params": {
                        "id": "sub-flood",
                        "data": {
                            "topic": "aa".repeat(32),
                            "message": format!("ping-{i}"),
                            "publishedAt": 1,
                            "tag": 1114
                        }
                    }
                });
                sink.send(Message::Text(push.to_string().into()))
                    .await
                    .unwrap();
            }

            let delete_push = json!({
                "id": delete_push_id,
                "jsonrpc": "2.0",
                "method": "irn_subscription",
                "params": {
                    "id": "sub-delete",
                    "data": {
                        "topic": "aa".repeat(32),
                        "message": "delete-payload",
                        "publishedAt": 2,
                        "tag": TAG_SESSION_DELETE
                    }
                }
            });
            sink.send(Message::Text(delete_push.to_string().into()))
                .await
                .unwrap();

            let mut acked_ids = Vec::new();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    break;
                }
                match tokio::time::timeout(remaining, rx.next()).await {
                    Ok(Some(Ok(Message::Text(text)))) => {
                        if let Ok(JsonRpcMessage::Result { id, .. }) =
                            JsonRpcMessage::parse(text.as_bytes())
                        {
                            acked_ids.push(id);
                            if id == delete_push_id {
                                break;
                            }
                        }
                    }
                    _ => break,
                }
            }
            acked_ids
        });

        let auth = RelayAuthKey::generate().unwrap();
        let (relay, mut events_rx) = RelayClient::connect(
            &format!("ws://127.0.0.1:{}", addr.port()),
            "test-project",
            &auth,
            1_800_000_000,
        )
        .await
        .unwrap();

        let acked_ids = server.await.unwrap();
        // Dropped flood frames beyond RELAY_EVENT_QUEUE_CAP must not be acked;
        // the priority session delete frame must be acked.
        assert!(acked_ids.contains(&delete_push_id));
        assert!(
            acked_ids.len() <= RELAY_EVENT_QUEUE_CAP + 1,
            "expected dropped frames not to be acked, got {} acks",
            acked_ids.len()
        );
        assert!(
            !acked_ids.contains(&flood_count),
            "last dropped flood frame must not be acked"
        );

        // Priority session delete must be delivered FIRST ahead of buffered pings.
        let first = tokio::time::timeout(Duration::from_secs(2), events_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.tag, TAG_SESSION_DELETE);
        assert_eq!(first.message, "delete-payload");

        relay.close().await;
    }

    #[tokio::test]
    async fn outbound_queue_rejects_when_full() {
        let (out_tx, _stalled_out_rx) = mpsc::channel::<Message>(RELAY_OUTBOUND_QUEUE_CAP);
        for _ in 0..RELAY_OUTBOUND_QUEUE_CAP {
            out_tx.try_send(Message::Ping(Default::default())).unwrap();
        }
        let relay = RelayClient {
            out_tx,
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicU64::new(1)),
            reader_abort: Arc::new(Mutex::new(None)),
            writer_abort: Arc::new(Mutex::new(None)),
        };

        let err = relay
            .publish(&"aa".repeat(32), "msg", 300, 1109, false)
            .await
            .unwrap_err();
        assert!(
            matches!(err, Error::Relay(ref s) if s.contains("outbound queue full")),
            "unexpected error: {err:?}"
        );
        assert!(
            relay.pending.lock().await.is_empty(),
            "failed enqueue must clean up pending map"
        );
    }
}
