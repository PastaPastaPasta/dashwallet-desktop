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
use crate::protocol::{JsonRpcMessage, JsonRpcRequest, JsonRpcResult};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_WS_MESSAGE_BYTES: usize = 64 * 1024;
const RELAY_EVENT_QUEUE_CAP: usize = 256;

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
    out_tx: mpsc::UnboundedSender<Message>,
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
    ) -> Result<(Self, mpsc::Receiver<RelaySubscriptionData>), Error> {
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
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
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
                                if method == "irn_subscription" {
                                    // Acknowledge delivery immediately per WalletConnect relay spec.
                                    if let Ok(ack) =
                                        serde_json::to_string(&JsonRpcResult::new(id, true))
                                    {
                                        let _ = out_tx_reader.send(Message::Text(ack.into()));
                                    }
                                    if let Ok(sub) =
                                        serde_json::from_value::<RelaySubscriptionParams>(params)
                                    {
                                        // Never await on the events channel here: RPC replies
                                        // share this reader loop and must not head-of-line block.
                                        if let Err(err) = events_tx.try_send(sub.data) {
                                            tracing::warn!(
                                                error = %err,
                                                "dropping relay subscription event (channel full)"
                                            );
                                        }
                                    }
                                }
                            }
                            Err(e) => {
                                tracing::debug!(error = %e, "ignoring malformed relay frame");
                            }
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = out_tx_reader.send(Message::Pong(payload));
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
            events_rx,
        ))
    }

    async fn rpc<P: Serialize>(&self, method: &str, params: P) -> Result<Value, Error> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = JsonRpcRequest::new(id, method, params);
        let text = serde_json::to_string(&req).map_err(|e| Error::Protocol(e.to_string()))?;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        if self.out_tx.send(Message::Text(text.into())).is_err() {
            self.pending.lock().await.remove(&id);
            return Err(Error::Relay("relay writer closed".into()));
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
        let _ = self.out_tx.send(Message::Close(None));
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
}
