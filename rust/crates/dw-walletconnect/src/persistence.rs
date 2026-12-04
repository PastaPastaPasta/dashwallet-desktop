//! Encrypted persistence for WalletConnect sessions.
//!
//! All symmetric keys and X25519/Ed25519 secrets are wrapped in [`Zeroizing`]
//! so they are erased on drop. `PersistedState` is also serde-serializable so
//! `dw-app` can seal it directly with `dw_vault::Vault::seal_wallet_data`.

use std::collections::BTreeMap;
#[cfg(test)]
use std::io::Write as _;
#[cfg(test)]
use std::path::Path;

#[cfg(test)]
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
#[cfg(test)]
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::Error;
use crate::crypto::decode_hex_32;
#[cfg(test)]
use crate::crypto::random_bytes;
use crate::protocol::{ApprovedNamespace, Metadata};

#[cfg(test)]
const STATE_AAD: &[u8] = b"dw-walletconnect:state:v1";
const STORE_VERSION: u32 = 1;

#[derive(Clone, Serialize, Deserialize)]
pub struct PersistedPairing {
    pub topic: String,
    #[serde(with = "hex_key_32")]
    pub sym_key: Zeroizing<[u8; 32]>,
    pub expiry: u64,
    pub peer_metadata: Option<Metadata>,
}

impl std::fmt::Debug for PersistedPairing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistedPairing")
            .field("topic", &self.topic)
            .field("expiry", &self.expiry)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PersistedSession {
    pub topic: String,
    pub pairing_topic: String,
    #[serde(with = "hex_key_32")]
    pub sym_key: Zeroizing<[u8; 32]>,
    pub peer_public_key: String,
    pub peer: Metadata,
    pub namespaces: BTreeMap<String, ApprovedNamespace>,
    pub expiry: u64,
    /// Wallet whose public identities were approved for this session.
    #[serde(default)]
    pub wallet_id: Option<String>,
}

impl std::fmt::Debug for PersistedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PersistedSession")
            .field("topic", &self.topic)
            .field("peer", &self.peer.name)
            .field("expiry", &self.expiry)
            .finish_non_exhaustive()
    }
}

/// Saved sessions. Pairings and the relay auth key stay in memory: pairings
/// are short-lived and a fresh relay key per launch is fine.
#[derive(Clone, Serialize, Deserialize)]
pub struct PersistedState {
    pub version: u32,
    #[serde(default)]
    pub sessions: Vec<PersistedSession>,
}

impl PersistedState {
    pub fn empty() -> Self {
        Self {
            version: STORE_VERSION,
            sessions: Vec::new(),
        }
    }

    pub fn to_zeroizing_json(&self) -> Result<Zeroizing<Vec<u8>>, Error> {
        serde_json::to_vec(self)
            .map(Zeroizing::new)
            .map_err(|e| Error::Storage(e.to_string()))
    }

    pub fn from_json_slice(bytes: &[u8]) -> Result<Self, Error> {
        let mut state: Self =
            serde_json::from_slice(bytes).map_err(|e| Error::Storage(e.to_string()))?;
        if state.version != STORE_VERSION {
            return Err(Error::Storage(format!(
                "unsupported state version {}",
                state.version
            )));
        }
        for session in &mut state.sessions {
            session.peer = session.peer.clone().bounded();
        }
        Ok(state)
    }
}

/// Test-only ChaCha20-Poly1305 file store. Production code persists
/// [`PersistedState`] exclusively through `dw_vault::Vault::seal_wallet_data`.
#[cfg(test)]
pub(crate) struct EncryptedStore {
    key: Zeroizing<[u8; 32]>,
}

#[cfg(test)]
impl EncryptedStore {
    pub fn new(key: [u8; 32]) -> Self {
        Self {
            key: Zeroizing::new(key),
        }
    }

    pub fn save(&self, path: &Path, state: &PersistedState) -> Result<(), Error> {
        let plain = state.to_zeroizing_json()?;
        let cipher = ChaCha20Poly1305::new((&*self.key).into());
        let nonce = random_bytes::<12>()?;
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce[..]),
                Payload {
                    msg: &plain,
                    aad: STATE_AAD,
                },
            )
            .map_err(|_| Error::Storage("encrypt failed".into()))?;
        let mut data = Vec::with_capacity(12 + ciphertext.len());
        data.extend_from_slice(&nonce[..]);
        data.extend_from_slice(&ciphertext);

        let tmp = path.with_extension("tmp");
        write_owner_only_file(&tmp, &data)?;
        std::fs::rename(&tmp, path).map_err(|e| Error::Storage(e.to_string()))?;
        Ok(())
    }

    pub fn load(&self, path: &Path) -> Result<PersistedState, Error> {
        let data = std::fs::read(path).map_err(|e| Error::Storage(e.to_string()))?;
        if data.len() < 12 + 16 {
            return Err(Error::Storage("truncated state".into()));
        }
        let plain = Zeroizing::new(
            ChaCha20Poly1305::new((&*self.key).into())
                .decrypt(
                    Nonce::from_slice(&data[..12]),
                    Payload {
                        msg: &data[12..],
                        aad: STATE_AAD,
                    },
                )
                .map_err(|_| Error::Storage("state authentication failed".into()))?,
        );
        PersistedState::from_json_slice(&plain)
    }
}

#[cfg(test)]
fn write_owner_only_file(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path).map_err(|e| Error::Storage(e.to_string()))?;
    file.write_all(bytes)
        .map_err(|e| Error::Storage(e.to_string()))?;
    file.sync_all().map_err(|e| Error::Storage(e.to_string()))?;
    Ok(())
}

mod hex_key_32 {
    use serde::{Deserialize, Deserializer, Serializer};
    use zeroize::Zeroizing;

    use super::decode_hex_32;

    pub fn serialize<S: Serializer>(key: &Zeroizing<[u8; 32]>, s: S) -> Result<S::Ok, S::Error> {
        let encoded = Zeroizing::new(hex::encode(&key[..]));
        s.serialize_str(&encoded)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Zeroizing<[u8; 32]>, D::Error> {
        let encoded = Zeroizing::new(String::deserialize(d)?);
        let bytes = decode_hex_32(&encoded).map_err(serde::de::Error::custom)?;
        Ok(Zeroizing::new(bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_store_round_trip_and_tamper_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wc.bin");
        let store = EncryptedStore::new([0x11; 32]);
        let mut state = PersistedState::empty();
        state.sessions.push(PersistedSession {
            topic: "ab".repeat(32),
            pairing_topic: "cd".repeat(32),
            sym_key: Zeroizing::new([0x33; 32]),
            peer_public_key: "ef".repeat(32),
            peer: Metadata {
                name: "Dapp".into(),
                description: String::new(),
                url: "https://dapp.example".into(),
                icons: vec![],
            },
            namespaces: BTreeMap::new(),
            expiry: 2_000_000_000,
            wallet_id: None,
        });
        store.save(&path, &state).unwrap();
        let loaded = store.load(&path).unwrap();
        assert_eq!(loaded.sessions.len(), 1);
        assert_eq!(*loaded.sessions[0].sym_key, [0x33; 32]);

        // Tamper with ciphertext -> load must fail.
        let mut raw = std::fs::read(&path).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0x01;
        std::fs::write(&path, raw).unwrap();
        assert!(matches!(store.load(&path), Err(Error::Storage(_))));
    }
}
