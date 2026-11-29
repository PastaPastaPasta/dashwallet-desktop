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
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use crate::Error;
use crate::crypto::RelayAuthKey;
use crate::protocol::{JsonRpcMessage, JsonRpcRequest, JsonRpcResult};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);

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
        let (ws, _) = connect_async(parsed.as_str())
            .await
            .map_err(|e| Error::Relay(e.to_string()))?;

        let (mut sink, mut stream) = ws.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
        let (events_tx, events_rx) = mpsc::channel::<RelaySubscriptionData>(256);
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
                                        let _ = events_tx.send(sub.data).await;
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
