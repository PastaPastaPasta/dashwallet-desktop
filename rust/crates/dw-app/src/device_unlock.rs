//! Device-protected unlock on phones (docs/design/MOBILE-UNLOCK.md).
//!
//! A device-protected wallet is an encrypted vault whose passphrase is a
//! random 256-bit secret that nobody types or sees. The secret is held by
//! the OS secure store ([`DeviceSecretStore`]: an Android Keystore key or an
//! iOS Keychain item behind the device's biometrics or screen lock), and
//! every read of it shows the system prompt. The vault does not know: it
//! locks, throttles, issues grants and asks again exactly as for a typed
//! passphrase, and the secret stands in for the passphrase at each of those
//! places.
//!
//! The secret is never stored anywhere else and there is no weaker fallback:
//! a device without a secure lock screen, a cancelled prompt, a lockout or a
//! lost key refuses, and the recovery phrase is the way back.
//!
//! `device-unlock.json` in the network's data directory names the store
//! entry ("slot") of the network's vault. It holds no secret.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zeroize::Zeroizing;

use crate::error::{AppCode, AppError};

/// Bytes of a device secret.
pub const SECRET_LEN: usize = 32;
/// How long a store call may wait on the user before it is closed.
pub const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);
const INDEX_FILE: &str = "device-unlock.json";
const INDEX_VERSION: u8 = 1;
const LABEL_PREFIX: &str = "dw-unlock-";
const LABEL_HEX: usize = 32;

/// Why a device can't protect a wallet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DeviceUnavailableReason {
    /// Not a phone build (the desktop keeps its own keyring).
    NotSupported,
    /// No PIN, pattern, password or passcode is set.
    NoSecureLockScreen,
    /// No hardware-backed key store.
    NoHardware,
    /// The OS is older than the store needs (Android 11, iOS 15).
    OsTooOld,
}

/// What the device offers right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeviceAvailability {
    pub reason: Option<DeviceUnavailableReason>,
    /// A biometric is enrolled (fingerprint, face): the prompt offers it
    /// before the screen lock.
    pub biometrics: bool,
}

impl DeviceAvailability {
    pub fn available(&self) -> bool {
        self.reason.is_none()
    }

    pub const fn unavailable(reason: DeviceUnavailableReason) -> Self {
        Self {
            reason: Some(reason),
            biometrics: false,
        }
    }
}

/// The state of one store entry, read without a prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceKeyState {
    Present,
    /// No entry (never written, deleted, or the app's data was cleared).
    Missing,
    /// The entry is there but the OS invalidated its key (the screen lock
    /// was removed): it can never be read again.
    Invalidated,
}

/// Why a store call failed. Every one leaves the wallet as it was.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DeviceStoreError {
    #[error("device unlock is unavailable: {0:?}")]
    Unavailable(DeviceUnavailableReason),
    #[error("the user cancelled the prompt")]
    Cancelled,
    #[error("too many failed attempts (permanent: {permanent})")]
    LockedOut { permanent: bool },
    #[error("the device key is lost: {0}")]
    KeyLost(String),
    #[error("the prompt timed out")]
    Timeout,
    #[error("the secure store failed: {0}")]
    Failed(String),
}

impl From<DeviceStoreError> for AppError {
    fn from(e: DeviceStoreError) -> Self {
        let code = match &e {
            DeviceStoreError::Unavailable(_) => AppCode::DeviceUnlockUnavailable,
            DeviceStoreError::Cancelled => AppCode::DeviceUnlockCancelled,
            DeviceStoreError::LockedOut { .. } => AppCode::DeviceUnlockLockedOut,
            DeviceStoreError::KeyLost(_) => AppCode::DeviceUnlockKeyLost,
            DeviceStoreError::Timeout => AppCode::DeviceUnlockTimeout,
            DeviceStoreError::Failed(_) => AppCode::DeviceUnlockFailed,
        };
        AppError::app(code, e.to_string())
    }
}

/// The text of the system prompt, in the user's language (the renderer's
/// catalog).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DevicePrompt {
    pub title: String,
    #[ts(optional, as = "Option<String>")]
    #[serde(default)]
    pub subtitle: Option<String>,
    /// The cancel button (Android; iOS names it itself).
    pub cancel: String,
}

impl DevicePrompt {
    fn checked(self) -> Result<Self, AppError> {
        let fits = |s: &str, max: usize| !s.trim().is_empty() && s.chars().count() <= max;
        if !fits(&self.title, 120)
            || !fits(&self.cancel, 40)
            || self.subtitle.as_deref().is_some_and(|s| !fits(s, 200))
        {
            return Err(AppError::invalid_argument(
                "the device prompt needs a title (≤ 120), a cancel label (≤ 40) and at most a 200-character subtitle",
            ));
        }
        Ok(self)
    }
}

/// The OS secure store. Every call blocks: run it on a blocking thread,
/// never on the async runtime or the UI thread. `put` and `get` may show the
/// system prompt and return when it closes, within [`PROMPT_TIMEOUT`]; the
/// others never prompt.
///
/// Labels are `dw-unlock-` and 32 lower-case hex digits.
pub trait DeviceSecretStore: Send + Sync {
    fn availability(&self) -> DeviceAvailability;
    fn key_state(&self, label: &str) -> Result<DeviceKeyState, DeviceStoreError>;
    /// Stores `secret` under a new hardware key that only the device's
    /// biometrics or screen lock releases. Replaces an entry of the label.
    fn put(&self, label: &str, secret: &[u8], prompt: &DevicePrompt)
    -> Result<(), DeviceStoreError>;
    /// The secret, after the user passed the system prompt.
    fn get(
        &self,
        label: &str,
        prompt: &DevicePrompt,
    ) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError>;
    /// Deletes the entry and its key. `Ok(false)` when there was none.
    fn delete(&self, label: &str) -> Result<bool, DeviceStoreError>;
    fn name(&self) -> &'static str;
}

/// The desktop's store: there is none.
pub struct NoDeviceStore;

impl DeviceSecretStore for NoDeviceStore {
    fn availability(&self) -> DeviceAvailability {
        DeviceAvailability::unavailable(DeviceUnavailableReason::NotSupported)
    }
    fn key_state(&self, _: &str) -> Result<DeviceKeyState, DeviceStoreError> {
        Ok(DeviceKeyState::Missing)
    }
    fn put(&self, _: &str, _: &[u8], _: &DevicePrompt) -> Result<(), DeviceStoreError> {
        Err(DeviceStoreError::Unavailable(
            DeviceUnavailableReason::NotSupported,
        ))
    }
    fn get(&self, _: &str, _: &DevicePrompt) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
        Err(DeviceStoreError::Unavailable(
            DeviceUnavailableReason::NotSupported,
        ))
    }
    fn delete(&self, _: &str) -> Result<bool, DeviceStoreError> {
        Ok(false)
    }
    fn name(&self) -> &'static str {
        "none"
    }
}

/// Whether `label` is one this module makes.
pub fn valid_label(label: &str) -> bool {
    label.strip_prefix(LABEL_PREFIX).is_some_and(|hex| {
        hex.len() == LABEL_HEX && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn new_label() -> Result<String, AppError> {
    let mut id = [0u8; LABEL_HEX / 2];
    getrandom::getrandom(&mut id)
        .map_err(|e| AppError::app(AppCode::DeviceUnlockFailed, format!("no randomness: {e}")))?;
    Ok(format!("{LABEL_PREFIX}{}", hex::encode(id)))
}

/// A device secret, zeroed on drop.
pub struct DeviceSecret(Zeroizing<Vec<u8>>);

impl DeviceSecret {
    fn generate() -> Result<Self, AppError> {
        let mut s = Zeroizing::new(vec![0u8; SECRET_LEN]);
        getrandom::getrandom(&mut s).map_err(|e| {
            AppError::app(AppCode::DeviceUnlockFailed, format!("no randomness: {e}"))
        })?;
        Ok(Self(s))
    }

    /// What the store returned, which must be a whole secret.
    fn from_store(bytes: Zeroizing<Vec<u8>>) -> Result<Self, DeviceStoreError> {
        if bytes.len() != SECRET_LEN {
            return Err(DeviceStoreError::KeyLost(format!(
                "the stored secret has {} bytes",
                bytes.len()
            )));
        }
        Ok(Self(bytes))
    }

    /// The vault passphrase the secret stands for: its lower-case hex.
    pub fn passphrase(&self) -> Zeroizing<Vec<u8>> {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = Zeroizing::new(Vec::with_capacity(SECRET_LEN * 2));
        for b in self.0.iter() {
            out.push(HEX[usize::from(b >> 4)]);
            out.push(HEX[usize::from(b & 15)]);
        }
        out
    }
}

/// `device-unlock.json`: the slot of the network's vault.
///
/// `vaultId` is `null` between writing a new slot and the vault that uses it
/// (create, recover); `previous` keeps the replaced vault's slot until a
/// recovery commits. The slot of a vault is, in order: the one recorded for
/// its id, the previous one recorded for its id, or a pending one (the vault
/// was made, then the process stopped before the id was recorded).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Index {
    version: u8,
    slot: String,
    vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous: Option<Entry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    slot: String,
    vault_id: String,
}

impl Index {
    fn slot_of(&self, vault_id: &str) -> Option<&str> {
        let previous = self.previous.as_ref();
        match &self.vault_id {
            Some(id) if id == vault_id => Some(&self.slot),
            _ if previous.is_some_and(|p| p.vault_id == vault_id) => previous.map(|p| &*p.slot),
            None => Some(&self.slot),
            Some(_) => None,
        }
    }

    fn labels(&self) -> impl Iterator<Item = &str> {
        std::iter::once(&*self.slot).chain(self.previous.as_ref().map(|p| &*p.slot))
    }
}

fn index_path(dir: &Path) -> PathBuf {
    dir.join(INDEX_FILE)
}

/// The index, `None` when there is none. One that can't be read or names
/// a label this module doesn't make is `KeyLost`: the device can't open
/// the wallet, and nothing falls back.
fn read_index(dir: &Path) -> Result<Option<Index>, DeviceStoreError> {
    let bytes = match std::fs::read(index_path(dir)) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(DeviceStoreError::Failed(format!("{INDEX_FILE}: {e}"))),
    };
    let index: Index = serde_json::from_slice(&bytes)
        .map_err(|e| DeviceStoreError::KeyLost(format!("{INDEX_FILE} is unreadable: {e}")))?;
    if index.version != INDEX_VERSION || !index.labels().all(valid_label) {
        return Err(DeviceStoreError::KeyLost(format!(
            "{INDEX_FILE} has an unknown version or slot"
        )));
    }
    Ok(Some(index))
}

/// Replaces the index atomically (owner-only, written through).
fn write_index(dir: &Path, index: &Index) -> std::io::Result<()> {
    let tmp = dir.join(format!("{INDEX_FILE}.tmp"));
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut file = dw_fs::create_new_owner_only(&tmp)?;
    file.write_all(&serde_json::to_vec_pretty(index).map_err(std::io::Error::other)?)?;
    file.sync_all()?;
    drop(file);
    #[cfg(windows)]
    let renamed = dw_fs::rename_write_through(&tmp, &index_path(dir), true);
    #[cfg(not(windows))]
    let renamed = std::fs::rename(&tmp, index_path(dir)).and_then(|()| std::fs::File::open(dir)?.sync_all());
    if renamed.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    renamed
}

fn remove_index(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(index_path(dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// The app's device store and the lock that keeps its prompts one at a time.
pub struct DeviceUnlock {
    store: RwLock<Arc<dyn DeviceSecretStore>>,
    prompt: tokio::sync::Mutex<()>,
    changes: tokio::sync::Mutex<()>,
}

impl Default for DeviceUnlock {
    fn default() -> Self {
        Self {
            store: RwLock::new(Arc::new(NoDeviceStore)),
            prompt: tokio::sync::Mutex::new(()),
            changes: tokio::sync::Mutex::new(()),
        }
    }
}

/// `deviceUnlockStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceUnlockStatus {
    /// This device can protect a wallet with its lock now.
    pub available: bool,
    /// Why not, when it can't.
    pub reason: Option<DeviceUnavailableReason>,
    /// A fingerprint or face is enrolled.
    pub biometrics: bool,
    /// The network's vault is device-protected: every place that asks for
    /// the passphrase asks for the device lock instead.
    pub protected: bool,
    /// A device-protected vault's key is gone (the screen lock was removed,
    /// or the app's store was cleared): only the recovery phrase opens the
    /// wallet again.
    pub key_lost: bool,
}

/// The store entry of a device-protected vault and the vault it was read for.
pub(crate) struct Slot {
    pub label: String,
    pub vault_id: Vec<u8>,
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, DeviceStoreError> + Send + 'static,
) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::app(AppCode::DeviceUnlockFailed, format!("store task: {e}")))?
        .map_err(AppError::from)
}

impl DeviceUnlock {
    /// Puts the platform's store in place (the mobile shell, at start; tests).
    pub fn install(&self, store: Arc<dyn DeviceSecretStore>) {
        *self.store.write().unwrap_or_else(|p| p.into_inner()) = store;
    }

    /// Held across every change of which vault a slot belongs to (create,
    /// recover, add a passphrase, wipe), so two never interleave.
    pub(crate) async fn changes(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.changes.lock().await
    }

    fn store(&self) -> Arc<dyn DeviceSecretStore> {
        Arc::clone(&self.store.read().unwrap_or_else(|p| p.into_inner()))
    }

    /// The slot of the vault `vault_id` in `dir`, if it is device-protected.
    pub(crate) async fn slot(
        &self,
        dir: &Path,
        vault_id: Option<Vec<u8>>,
    ) -> Result<Option<Slot>, AppError> {
        let Some(vault_id) = vault_id else {
            return Ok(None);
        };
        let dir = dir.to_owned();
        let id = hex::encode(&vault_id);
        let index = blocking(move || read_index(&dir)).await?;
        Ok(index
            .as_ref()
            .and_then(|i| i.slot_of(&id))
            .map(|label| Slot {
                label: label.to_owned(),
                vault_id,
            }))
    }

    pub(crate) async fn status(
        &self,
        dir: &Path,
        vault_id: Option<Vec<u8>>,
        encrypted: bool,
    ) -> Result<DeviceUnlockStatus, AppError> {
        let store = self.store();
        let availability = blocking({
            let store = Arc::clone(&store);
            move || Ok(store.availability())
        })
        .await?;
        let slot = if encrypted {
            self.slot(dir, vault_id).await?
        } else {
            None
        };
        let key_lost = match &slot {
            Some(slot) => {
                let label = slot.label.clone();
                blocking(move || store.key_state(&label)).await? != DeviceKeyState::Present
            }
            None => false,
        };
        Ok(DeviceUnlockStatus {
            available: availability.available(),
            reason: availability.reason,
            biometrics: availability.biometrics,
            protected: slot.is_some(),
            key_lost,
        })
    }

    /// Shows the prompt and returns the secret of `slot`. One prompt at a
    /// time: a second call waits for the first.
    pub(crate) async fn read(
        &self,
        slot: &Slot,
        prompt: DevicePrompt,
    ) -> Result<DeviceSecret, AppError> {
        let prompt = prompt.checked()?;
        let _one = self.prompt.lock().await;
        let store = self.store();
        let label = slot.label.clone();
        blocking(move || DeviceSecret::from_store(store.get(&label, &prompt)?)).await
    }

    /// A new secret in a new slot, after the prompt. The index is set to
    /// name it as pending (with `previous`, the slot it replaces) before the
    /// store is written, so a crash leaves a record of what to clean up.
    pub(crate) async fn create(
        &self,
        dir: &Path,
        previous: Option<Slot>,
        prompt: DevicePrompt,
    ) -> Result<(String, DeviceSecret), AppError> {
        let prompt = prompt.checked()?;
        let _one = self.prompt.lock().await;
        let store = self.store();
        let availability = store.availability();
        if let Some(reason) = availability.reason {
            return Err(DeviceStoreError::Unavailable(reason).into());
        }
        let label = new_label()?;
        let secret = DeviceSecret::generate()?;
        let index = Index {
            version: INDEX_VERSION,
            slot: label.clone(),
            vault_id: None,
            previous: previous.map(|p| Entry {
                slot: p.label,
                vault_id: hex::encode(p.vault_id),
            }),
        };
        let dir = dir.to_owned();
        let stored = blocking({
            let label = label.clone();
            let value = Zeroizing::new(secret.0.to_vec());
            move || {
                write_index(&dir, &index)
                    .map_err(|e| DeviceStoreError::Failed(format!("{INDEX_FILE}: {e}")))?;
                if let Err(e) = store.put(&label, &value, &prompt) {
                    // Nothing uses the slot: back to the index before it.
                    let restored = match index.previous {
                        Some(p) => write_index(
                            &dir,
                            &Index {
                                version: INDEX_VERSION,
                                slot: p.slot,
                                vault_id: Some(p.vault_id),
                                previous: None,
                            },
                        ),
                        None => remove_index(&dir),
                    };
                    if let Err(r) = restored {
                        tracing::warn!(error = %r, "the device-unlock index was not restored");
                    }
                    let _ = store.delete(&label);
                    return Err(e);
                }
                Ok(())
            }
        })
        .await;
        stored.map(|()| (label, secret))
    }

    /// The vault the new slot was made for exists: record its id and delete
    /// the slot it replaced. A failure here leaves the slot pending, which
    /// still resolves to it.
    pub(crate) async fn commit(&self, dir: &Path, label: String, vault_id: Vec<u8>) {
        let store = self.store();
        let dir = dir.to_owned();
        let done = blocking(move || {
            let old = read_index(&dir)?;
            write_index(
                &dir,
                &Index {
                    version: INDEX_VERSION,
                    slot: label.clone(),
                    vault_id: Some(hex::encode(&vault_id)),
                    previous: None,
                },
            )
            .map_err(|e| DeviceStoreError::Failed(format!("{INDEX_FILE}: {e}")))?;
            for stale in old.iter().flat_map(Index::labels).filter(|l| *l != label) {
                if let Err(e) = store.delete(stale) {
                    tracing::warn!(error = %e, "a replaced device-unlock slot was not deleted");
                }
            }
            Ok(())
        })
        .await;
        if let Err(e) = done {
            tracing::warn!(error = %e, "the device-unlock slot stays pending");
        }
    }

    /// The new slot's vault was not made: delete the slot and restore the
    /// index it replaced.
    pub(crate) async fn abandon(&self, dir: &Path, label: String) {
        let store = self.store();
        let dir = dir.to_owned();
        let done = blocking(move || {
            if let Some(index) = read_index(&dir)?
                && index.slot == label
                && index.vault_id.is_none()
            {
                let restored = match index.previous {
                    Some(p) => write_index(
                        &dir,
                        &Index {
                            version: INDEX_VERSION,
                            slot: p.slot,
                            vault_id: Some(p.vault_id),
                            previous: None,
                        },
                    ),
                    None => remove_index(&dir),
                };
                restored.map_err(|e| DeviceStoreError::Failed(format!("{INDEX_FILE}: {e}")))?;
            }
            store.delete(&label).map(|_| ())
        })
        .await;
        if let Err(e) = done {
            tracing::warn!(error = %e, "an unused device-unlock slot was not cleaned up");
        }
    }

    /// The network's vault is no longer device-protected (it got a
    /// passphrase, was replaced by a passphrase vault, or was deleted):
    /// removes the index, then every slot it named. The index goes first,
    /// so a failed delete leaves an unreferenced entry, never an index
    /// naming a slot that no longer opens the vault.
    pub(crate) async fn forget(&self, dir: &Path) -> Result<(), AppError> {
        let store = self.store();
        let dir = dir.to_owned();
        blocking(move || {
            let index = match read_index(&dir) {
                Ok(index) => index,
                Err(DeviceStoreError::KeyLost(_)) => None,
                Err(e) => return Err(e),
            };
            remove_index(&dir)
                .map_err(|e| DeviceStoreError::Failed(format!("{INDEX_FILE}: {e}")))?;
            for label in index.iter().flat_map(Index::labels) {
                if let Err(e) = store.delete(label) {
                    tracing::warn!(error = %e, "a device-unlock slot was not deleted");
                }
            }
            Ok(())
        })
        .await
    }
}

/// The phone's store: tauri-plugin-dw-device's secure store (Android
/// Keystore, iOS Keychain).
#[cfg(mobile)]
pub mod native {
    use tauri::{AppHandle, Runtime};
    use tauri_plugin_dw_device::secure_store::{
        KeyState, Prompt, SecureStoreExt as _, StoreError,
    };

    use super::*;

    pub struct MobileStore<R: Runtime>(pub AppHandle<R>);

    fn reason(code: &str) -> DeviceUnavailableReason {
        match code {
            "notSupported" => DeviceUnavailableReason::NotSupported,
            "noSecureLockScreen" => DeviceUnavailableReason::NoSecureLockScreen,
            "osTooOld" => DeviceUnavailableReason::OsTooOld,
            _ => DeviceUnavailableReason::NoHardware,
        }
    }

    fn error(e: StoreError) -> DeviceStoreError {
        match e {
            StoreError::Unavailable(code) => DeviceStoreError::Unavailable(reason(&code)),
            StoreError::Cancelled => DeviceStoreError::Cancelled,
            StoreError::LockedOut { permanent } => DeviceStoreError::LockedOut { permanent },
            StoreError::KeyLost(why) => DeviceStoreError::KeyLost(why),
            StoreError::Timeout => DeviceStoreError::Timeout,
            StoreError::Failed(why) => DeviceStoreError::Failed(why),
        }
    }

    fn prompt(p: &DevicePrompt) -> Prompt<'_> {
        Prompt {
            title: &p.title,
            subtitle: p.subtitle.as_deref(),
            cancel: &p.cancel,
        }
    }

    impl<R: Runtime> DeviceSecretStore for MobileStore<R> {
        fn availability(&self) -> DeviceAvailability {
            match self.0.secure_store().availability() {
                Ok(a) => DeviceAvailability {
                    reason: a.reason.as_deref().map(reason),
                    biometrics: a.biometrics,
                },
                Err(e) => {
                    tracing::warn!(error = %e, "the secure store did not answer");
                    DeviceAvailability::unavailable(DeviceUnavailableReason::NoHardware)
                }
            }
        }

        fn key_state(&self, label: &str) -> Result<DeviceKeyState, DeviceStoreError> {
            Ok(match self.0.secure_store().key_state(label).map_err(error)? {
                KeyState::Present => DeviceKeyState::Present,
                KeyState::Missing => DeviceKeyState::Missing,
                KeyState::Invalidated => DeviceKeyState::Invalidated,
            })
        }

        fn put(
            &self,
            label: &str,
            secret: &[u8],
            p: &DevicePrompt,
        ) -> Result<(), DeviceStoreError> {
            self.0
                .secure_store()
                .put(label, secret, &prompt(p), PROMPT_TIMEOUT)
                .map_err(error)
        }

        fn get(
            &self,
            label: &str,
            p: &DevicePrompt,
        ) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
            self.0
                .secure_store()
                .get(label, &prompt(p), PROMPT_TIMEOUT)
                .map_err(error)
        }

        fn delete(&self, label: &str) -> Result<bool, DeviceStoreError> {
            self.0.secure_store().delete(label).map_err(error)
        }

        fn name(&self) -> &'static str {
            "mobile-secure-store"
        }
    }
}

#[cfg(test)]
pub(crate) mod fake {
    //! A scripted store: the native bridge's outcomes without a phone.

    use std::collections::{HashMap, VecDeque};
    use std::sync::Mutex;

    use super::*;

    /// What the next prompt does.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum Outcome {
        Pass,
        Cancel,
        LockOut,
        Timeout,
        /// The ciphertext no longer authenticates.
        Corrupt,
        /// The store returns these bytes instead of the secret.
        Return(Vec<u8>),
    }

    #[derive(Default)]
    pub struct FakeStore {
        pub entries: Mutex<HashMap<String, Zeroizing<Vec<u8>>>>,
        pub invalidated: Mutex<Vec<String>>,
        pub script: Mutex<VecDeque<Outcome>>,
        pub prompts: Mutex<Vec<String>>,
        pub reason: Mutex<Option<DeviceUnavailableReason>>,
    }

    impl FakeStore {
        pub fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        pub fn then(&self, outcome: Outcome) {
            self.script.lock().unwrap().push_back(outcome);
        }

        pub fn prompt_count(&self) -> usize {
            self.prompts.lock().unwrap().len()
        }

        pub fn set_unavailable(&self, reason: Option<DeviceUnavailableReason>) {
            *self.reason.lock().unwrap() = reason;
        }

        /// The screen lock was removed: every key is invalidated.
        pub fn remove_screen_lock(&self) {
            self.set_unavailable(Some(DeviceUnavailableReason::NoSecureLockScreen));
            let labels: Vec<String> = self.entries.lock().unwrap().keys().cloned().collect();
            self.invalidated.lock().unwrap().extend(labels);
        }

        fn prompt(&self, label: &str, prompt: &DevicePrompt) -> Result<(), DeviceStoreError> {
            assert!(valid_label(label), "{label}");
            if self.invalidated.lock().unwrap().iter().any(|l| l == label) {
                return Err(DeviceStoreError::KeyLost("key permanently invalidated".into()));
            }
            if let Some(reason) = *self.reason.lock().unwrap() {
                return Err(DeviceStoreError::Unavailable(reason));
            }
            self.prompts.lock().unwrap().push(prompt.title.clone());
            match self.script.lock().unwrap().pop_front().unwrap_or(Outcome::Pass) {
                Outcome::Pass | Outcome::Return(_) | Outcome::Corrupt => Ok(()),
                Outcome::Cancel => Err(DeviceStoreError::Cancelled),
                Outcome::LockOut => Err(DeviceStoreError::LockedOut { permanent: false }),
                Outcome::Timeout => Err(DeviceStoreError::Timeout),
            }
        }
    }

    impl DeviceSecretStore for FakeStore {
        fn availability(&self) -> DeviceAvailability {
            DeviceAvailability {
                reason: *self.reason.lock().unwrap(),
                biometrics: true,
            }
        }

        fn key_state(&self, label: &str) -> Result<DeviceKeyState, DeviceStoreError> {
            if self.invalidated.lock().unwrap().iter().any(|l| l == label) {
                return Ok(DeviceKeyState::Invalidated);
            }
            Ok(if self.entries.lock().unwrap().contains_key(label) {
                DeviceKeyState::Present
            } else {
                DeviceKeyState::Missing
            })
        }

        fn put(
            &self,
            label: &str,
            secret: &[u8],
            prompt: &DevicePrompt,
        ) -> Result<(), DeviceStoreError> {
            self.prompt(label, prompt)?;
            self.entries
                .lock()
                .unwrap()
                .insert(label.to_owned(), Zeroizing::new(secret.to_vec()));
            Ok(())
        }

        fn get(
            &self,
            label: &str,
            prompt: &DevicePrompt,
        ) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
            let peeked = self.script.lock().unwrap().front().cloned();
            self.prompt(label, prompt)?;
            match peeked {
                Some(Outcome::Corrupt) => {
                    return Err(DeviceStoreError::KeyLost("tag mismatch".into()));
                }
                Some(Outcome::Return(bytes)) => return Ok(Zeroizing::new(bytes)),
                _ => {}
            }
            self.entries
                .lock()
                .unwrap()
                .get(label)
                .cloned()
                .ok_or_else(|| DeviceStoreError::KeyLost("no entry".into()))
        }

        fn delete(&self, label: &str) -> Result<bool, DeviceStoreError> {
            self.invalidated.lock().unwrap().retain(|l| l != label);
            Ok(self.entries.lock().unwrap().remove(label).is_some())
        }

        fn name(&self) -> &'static str {
            "fake"
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(n: u8) -> String {
        format!("{LABEL_PREFIX}{}", hex::encode([n; 16]))
    }

    #[test]
    fn labels_are_checked() {
        assert!(valid_label(&label(1)));
        assert!(!valid_label("dw-unlock-"));
        assert!(!valid_label(&format!("{LABEL_PREFIX}{}", "A".repeat(32))));
        assert!(!valid_label(&format!("x{}", label(1))));
        assert!(!valid_label(&format!("{}0", label(1))));
    }

    #[test]
    fn the_passphrase_is_the_secret_in_hex() {
        let s = DeviceSecret::from_store(Zeroizing::new((0..32).collect())).unwrap();
        assert_eq!(
            &s.passphrase()[..],
            b"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
        );
        assert!(matches!(
            DeviceSecret::from_store(Zeroizing::new(vec![0; 31])),
            Err(DeviceStoreError::KeyLost(_))
        ));
    }

    #[test]
    fn a_vault_resolves_to_its_recorded_previous_or_pending_slot() {
        let committed = Index {
            version: 1,
            slot: label(1),
            vault_id: Some("aa".into()),
            previous: None,
        };
        assert_eq!(committed.slot_of("aa"), Some(&*label(1)));
        assert_eq!(committed.slot_of("bb"), None);

        let recovering = Index {
            version: 1,
            slot: label(2),
            vault_id: None,
            previous: Some(Entry {
                slot: label(1),
                vault_id: "aa".into(),
            }),
        };
        // The recovery did not commit: the old vault keeps its slot.
        assert_eq!(recovering.slot_of("aa"), Some(&*label(1)));
        // It committed, then the process stopped before the id was written.
        assert_eq!(recovering.slot_of("cc"), Some(&*label(2)));
    }

    #[test]
    fn the_index_round_trips_and_refuses_foreign_labels() {
        let dir = dw_testutil::private_tempdir();
        assert_eq!(read_index(dir.path()).unwrap(), None);
        let index = Index {
            version: 1,
            slot: label(3),
            vault_id: Some("aa".into()),
            previous: None,
        };
        write_index(dir.path(), &index).unwrap();
        assert_eq!(read_index(dir.path()).unwrap(), Some(index));

        std::fs::write(
            index_path(dir.path()),
            br#"{"version":1,"slot":"../../etc/passwd","vaultId":null}"#,
        )
        .unwrap();
        assert!(matches!(
            read_index(dir.path()),
            Err(DeviceStoreError::KeyLost(_))
        ));
        std::fs::write(index_path(dir.path()), b"{").unwrap();
        assert!(matches!(
            read_index(dir.path()),
            Err(DeviceStoreError::KeyLost(_))
        ));
        remove_index(dir.path()).unwrap();
        remove_index(dir.path()).unwrap();
        assert_eq!(read_index(dir.path()).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_index_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = dw_testutil::private_tempdir();
        let index = Index {
            version: 1,
            slot: label(4),
            vault_id: None,
            previous: None,
        };
        write_index(dir.path(), &index).unwrap();
        let mode = std::fs::metadata(index_path(dir.path())).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn prompts_need_text_that_fits() {
        let ok = DevicePrompt {
            title: "Unlock".into(),
            subtitle: None,
            cancel: "Cancel".into(),
        };
        assert!(ok.clone().checked().is_ok());
        assert!(DevicePrompt { title: " ".into(), ..ok.clone() }.checked().is_err());
        assert!(DevicePrompt { cancel: "x".repeat(41), ..ok.clone() }.checked().is_err());
        assert!(DevicePrompt { subtitle: Some("x".repeat(201)), ..ok }.checked().is_err());
    }

    #[test]
    fn the_desktop_has_no_store() {
        let s = NoDeviceStore;
        assert_eq!(
            s.availability().reason,
            Some(DeviceUnavailableReason::NotSupported)
        );
        let prompt = DevicePrompt {
            title: "t".into(),
            subtitle: None,
            cancel: "c".into(),
        };
        assert!(matches!(
            s.get(&label(1), &prompt),
            Err(DeviceStoreError::Unavailable(_))
        ));
        assert!(matches!(
            s.put(&label(1), b"x", &prompt),
            Err(DeviceStoreError::Unavailable(_))
        ));
    }
}
