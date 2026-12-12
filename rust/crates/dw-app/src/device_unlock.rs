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
//! The same store keeps the biometric unlock of a passphrase vault
//! ([`SlotKind::Biometric`]): the vault's slot B key, released only by a
//! strong biometric and invalidated by a new enrollment, so the phone's PIN
//! never stands in for the passphrase.
//!
//! `device-unlock.json` and `biometric-unlock.json` in the network's data
//! directory name the store entry ("slot") of the network's vault. They hold
//! no secret.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::Duration;

use dw_engine::NetworkSession;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zeroize::Zeroizing;

use crate::error::{AppCode, AppError, ErrorData};
use crate::pin_unlock::{self, AttemptRecord, BootClock, PinItems, PinRefusal, SystemBootClock};

/// Bytes of a device secret.
pub const SECRET_LEN: usize = 32;
/// How long a store call may wait on the user before it is closed.
pub const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);
const INDEX_VERSION: u8 = 1;
const LABEL_HEX: usize = 32;

/// What a store entry holds, which sets how the OS releases it. The native
/// stores read the kind from the label's prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotKind {
    /// A device-protected vault's passphrase: a strong biometric or the
    /// screen lock releases it, and it survives a new enrollment.
    Device,
    /// A passphrase vault's slot B key: only a strong biometric releases it,
    /// and a new enrollment invalidates it.
    Biometric,
    /// A PIN wallet's secret sealed by its PIN (src/pin_unlock.rs), under a
    /// device-bound key no prompt guards; its attempt record sits beside it
    /// ([`pin_record_label`]).
    Pin,
    /// A PIN wallet's secret behind a strong biometric only, invalidated by
    /// a new enrollment.
    PinBiometric,
}

impl SlotKind {
    fn index_file(self) -> &'static str {
        match self {
            Self::Device => "device-unlock.json",
            Self::Biometric => "biometric-unlock.json",
            Self::Pin => "pin-unlock.json",
            Self::PinBiometric => "pin-biometric.json",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Self::Device => "dw-unlock-",
            Self::Biometric => "dw-biounlock-",
            Self::Pin => "dw-pin-",
            Self::PinBiometric => "dw-biounlock-pin-",
        }
    }

    /// The kind whose label `label` is.
    pub(crate) fn of(label: &str) -> Option<Self> {
        [Self::Device, Self::Biometric, Self::Pin, Self::PinBiometric]
            .into_iter()
            .find(|k| k.owns(label))
    }

    fn owns(self, label: &str) -> bool {
        label.strip_prefix(self.prefix()).is_some_and(|hex| {
            hex.len() == LABEL_HEX && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
    }
}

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
    /// No strong biometric is enrolled (biometric unlock of a passphrase
    /// wallet).
    NoBiometrics,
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
            DeviceStoreError::Unavailable(
                DeviceUnavailableReason::NoSecureLockScreen | DeviceUnavailableReason::NoBiometrics,
            ) => AppCode::DeviceUnlockUnavailable,
            DeviceStoreError::Unavailable(_) => AppCode::DeviceUnlockUnsupported,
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
/// Labels are a [`SlotKind`] prefix and 32 lower-case hex digits; the prefix
/// sets who may release the entry.
pub trait DeviceSecretStore: Send + Sync {
    fn availability(&self) -> DeviceAvailability;
    fn key_state(&self, label: &str) -> Result<DeviceKeyState, DeviceStoreError>;
    /// Stores `secret` under a new hardware key that only the device's
    /// biometrics or screen lock releases. Replaces an entry of the label.
    fn put(
        &self,
        label: &str,
        secret: &[u8],
        prompt: &DevicePrompt,
    ) -> Result<(), DeviceStoreError>;
    /// The secret, after the user passed the system prompt.
    fn get(
        &self,
        label: &str,
        prompt: &DevicePrompt,
    ) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError>;
    /// Deletes the entry and its key. `Ok(false)` when there was none.
    fn delete(&self, label: &str) -> Result<bool, DeviceStoreError>;
    fn name(&self) -> &'static str;
    /// Keeps `bytes` under a device-bound key no prompt guards (a PIN
    /// slot's seal and attempt record), durably before it returns.
    fn put_bound(&self, _label: &str, _bytes: &[u8]) -> Result<(), DeviceStoreError> {
        Err(DeviceStoreError::Unavailable(
            DeviceUnavailableReason::NotSupported,
        ))
    }
    /// What [`Self::put_bound`] kept. `KeyLost` when there is none.
    fn get_bound(&self, _label: &str) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
        Err(DeviceStoreError::Unavailable(
            DeviceUnavailableReason::NotSupported,
        ))
    }
}

/// The desktop's store: there is none.
pub struct NoDeviceStore;

impl DeviceSecretStore for NoDeviceStore {
    fn availability(&self) -> DeviceAvailability {
        DeviceAvailability::unavailable(DeviceUnavailableReason::NotSupported)
    }
    fn key_state(&self, _: &str) -> Result<DeviceKeyState, DeviceStoreError> {
        Err(DeviceStoreError::Unavailable(
            DeviceUnavailableReason::NotSupported,
        ))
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
    [
        SlotKind::Device,
        SlotKind::Biometric,
        SlotKind::Pin,
        SlotKind::PinBiometric,
    ]
    .iter()
    .any(|k| k.owns(label))
        || label
            .strip_prefix(PIN_RECORD_PREFIX)
            .is_some_and(|hex| SlotKind::Pin.owns(&format!("{}{hex}", SlotKind::Pin.prefix())))
}

const PIN_RECORD_PREFIX: &str = "dw-pinstate-";

/// The attempt record's label of a PIN slot.
pub(crate) fn pin_record_label(pin_label: &str) -> String {
    let hex = pin_label
        .strip_prefix(SlotKind::Pin.prefix())
        .unwrap_or(pin_label);
    format!("{PIN_RECORD_PREFIX}{hex}")
}

/// Deletes the entry `label`, and a PIN slot's attempt record with it.
fn delete_slot(store: &dyn DeviceSecretStore, label: &str) -> Result<bool, DeviceStoreError> {
    let deleted = store.delete(label)?;
    if SlotKind::Pin.owns(label) {
        store.delete(&pin_record_label(label))?;
    }
    Ok(deleted)
}

fn new_label(kind: SlotKind) -> Result<String, AppError> {
    let mut id = [0u8; LABEL_HEX / 2];
    getrandom::getrandom(&mut id)
        .map_err(|e| AppError::app(AppCode::DeviceUnlockFailed, format!("no randomness: {e}")))?;
    Ok(format!("{}{}", kind.prefix(), hex::encode(id)))
}

/// A device secret, zeroed on drop.
pub struct DeviceSecret(Zeroizing<Vec<u8>>);

impl std::fmt::Debug for DeviceSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DeviceSecret(<redacted>)")
    }
}

impl DeviceSecret {
    pub(crate) fn generate() -> Result<Self, AppError> {
        let mut s = Zeroizing::new(vec![0u8; SECRET_LEN]);
        getrandom::getrandom(&mut s).map_err(|e| {
            AppError::app(AppCode::DeviceUnlockFailed, format!("no randomness: {e}"))
        })?;
        Ok(Self(s))
    }

    /// A key made elsewhere (the vault's slot B key).
    pub(crate) fn from_key(key: Zeroizing<Vec<u8>>) -> Result<Self, AppError> {
        if key.len() != SECRET_LEN {
            return Err(AppError::app(
                AppCode::DeviceUnlockFailed,
                "the key is not 32 bytes",
            ));
        }
        Ok(Self(key))
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.0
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

/// An index file ([`SlotKind::index_file`]): the slot of the network's vault.
///
/// `vaultId` is `null` between writing a new slot and the vault that uses it
/// (create, recover); `previous` keeps the replaced vault's slot until a
/// recovery commits. The slot of a vault is, in order: the one recorded for
/// its id, the previous one recorded for its id, or a pending one (the vault
/// was made, then the process stopped before the id was recorded) unless
/// the vault is the one the pending slot `replaces` (a recovery that has
/// not written its vault yet).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Index {
    version: u8,
    slot: String,
    vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous: Option<Entry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaces: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    superseding: bool,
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
            None if self.replaces.as_deref() != Some(vault_id) => Some(&self.slot),
            _ => None,
        }
    }

    fn labels(&self) -> impl Iterator<Item = &str> {
        std::iter::once(&*self.slot).chain(self.previous.as_ref().map(|p| &*p.slot))
    }
}

fn index_path(dir: &Path, kind: SlotKind) -> PathBuf {
    dir.join(kind.index_file())
}

/// The index, `None` when there is none. One that can't be read or names
/// a label this module doesn't make is `KeyLost`: the device can't open
/// the wallet, and nothing falls back.
fn read_index(dir: &Path, kind: SlotKind) -> Result<Option<Index>, DeviceStoreError> {
    let file = kind.index_file();
    let bytes = match std::fs::read(index_path(dir, kind)) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(DeviceStoreError::Failed(format!("{file}: {e}"))),
    };
    let index: Index = serde_json::from_slice(&bytes)
        .map_err(|e| DeviceStoreError::KeyLost(format!("{file} is unreadable: {e}")))?;
    if index.version != INDEX_VERSION || !index.labels().all(|l| kind.owns(l)) {
        return Err(DeviceStoreError::KeyLost(format!(
            "{file} has an unknown version or slot"
        )));
    }
    Ok(Some(index))
}

/// Replaces the index atomically (owner-only, written through).
fn write_index(dir: &Path, kind: SlotKind, index: &Index) -> std::io::Result<()> {
    write_index_bytes(
        dir,
        kind,
        &serde_json::to_vec_pretty(index).map_err(std::io::Error::other)?,
    )
}

fn write_index_bytes(dir: &Path, kind: SlotKind, bytes: &[u8]) -> std::io::Result<()> {
    replace_file(dir, kind.index_file(), bytes, |_| Ok(()))
}

/// Replaces `dir/name` atomically (owner-only, written through); `prepare`
/// runs on the new file before it takes the name.
fn replace_file(
    dir: &Path,
    name: &str,
    bytes: &[u8],
    prepare: impl FnOnce(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let tmp = dir.join(format!("{name}.tmp"));
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut file = dw_fs::create_new_owner_only(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    let target = dir.join(name);
    #[cfg(windows)]
    let renamed = prepare(&tmp).and_then(|()| dw_fs::rename_write_through(&tmp, &target, true));
    #[cfg(not(windows))]
    let renamed = prepare(&tmp)
        .and_then(|()| std::fs::rename(&tmp, &target))
        .and_then(|()| std::fs::File::open(dir)?.sync_all());
    if renamed.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    renamed
}

/// A data directory's install mark (docs/design/MOBILE-UNLOCK.md, "App PIN
/// items (iOS)" 7a). Backups leave the file out, so restoring one brings the
/// PIN items back without the mark their records were bound to.
const MARK_FILE: &str = "pin-install-mark";

/// One read-or-create at a time: two first reads must not make two marks.
static MARK: Mutex<()> = Mutex::new(());

/// `dir`'s install mark, made on first use. A missing or damaged one is
/// replaced, so a record bound to the old one reads as tampering. Keeping it
/// out of backups is asked again at every read; a refusal only logs, since
/// the PIN is the wallet's only unlock and must not wait on it.
fn install_mark(dir: &Path) -> Result<[u8; pin_unlock::MARK_LEN], DeviceStoreError> {
    let _one = MARK.lock().unwrap_or_else(|p| p.into_inner());
    let failed = |e: std::io::Error| DeviceStoreError::Failed(format!("{MARK_FILE}: {e}"));
    let path = dir.join(MARK_FILE);
    match std::fs::read(&path) {
        Ok(bytes) => {
            if let Ok(mark) = <[u8; pin_unlock::MARK_LEN]>::try_from(bytes.as_slice()) {
                keep_out_of_backups(&path);
                return Ok(mark);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(failed(e)),
    }
    let mut mark = [0u8; pin_unlock::MARK_LEN];
    getrandom::getrandom(&mut mark)
        .map_err(|e| DeviceStoreError::Failed(format!("no randomness: {e}")))?;
    replace_file(dir, MARK_FILE, &mark, |tmp| {
        keep_out_of_backups(tmp);
        Ok(())
    })
    .map_err(failed)?;
    Ok(mark)
}

fn keep_out_of_backups(path: &Path) {
    if let Err(e) = exclude_from_backup(path) {
        tracing::warn!(error = %e, "the PIN install mark may be backed up");
    }
}

#[cfg(target_os = "ios")]
use crate::shell::ios::exclude_from_backup;

/// Android backs up no app data (`allowBackup=false`); desktops keep no PIN.
#[cfg(not(target_os = "ios"))]
fn exclude_from_backup(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Removes the index, written through: the caller deletes the slots it
/// named next, and an index that came back after a crash would name them.
fn remove_index(dir: &Path, kind: SlotKind) -> std::io::Result<()> {
    match std::fs::remove_file(index_path(dir, kind)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        #[cfg(not(windows))]
        Ok(()) => std::fs::File::open(dir)?.sync_all(),
        #[cfg(windows)]
        Ok(()) => Ok(()),
    }
}

/// The app's device store and the lock that keeps its prompts one at a time.
pub struct DeviceUnlock {
    store: RwLock<Arc<dyn DeviceSecretStore>>,
    /// The clock PIN waits run on (src/pin_unlock.rs).
    clock: RwLock<Arc<dyn BootClock>>,
    /// One store call at a time: prompts, and PIN attempts, so no two read
    /// the same attempt count.
    prompt: tokio::sync::Mutex<()>,
    changes: tokio::sync::Mutex<()>,
    unsettled: Mutex<Weak<NetworkSession>>,
}

impl Default for DeviceUnlock {
    fn default() -> Self {
        Self {
            store: RwLock::new(Arc::new(NoDeviceStore)),
            clock: RwLock::new(Arc::new(SystemBootClock)),
            prompt: tokio::sync::Mutex::new(()),
            changes: tokio::sync::Mutex::new(()),
            unsettled: Mutex::new(Weak::new()),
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
    /// The network's passphrase vault unlocks with a strong biometric (its
    /// slot B key is in the store and readable), or, on a PIN wallet, the
    /// PIN's biometric item exists.
    pub biometric_unlock: bool,
    /// The network's vault is protected by an app PIN
    /// (docs/design/MOBILE-UNLOCK.md, "App PIN"): `protected` is true as
    /// well, and every place that asks for the passphrase takes the PIN.
    pub pin: bool,
    /// A PIN wallet's wait before the next PIN attempt, after wrong ones.
    pub pin_wait_secs: Option<u64>,
}

/// The store entry of a vault, the vault it was read for, and the data
/// directory whose index names it.
#[derive(Clone)]
pub(crate) struct Slot {
    pub label: String,
    pub vault_id: Vec<u8>,
    pub dir: PathBuf,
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

    /// A vault write of `session` failed in a way that may have replaced the
    /// file: the vault on disk may already use the slot kept pending, and
    /// only a new session, which reads it, tells. Until then no new slot
    /// replaces it.
    pub(crate) fn hold_unsettled(&self, session: &Arc<NetworkSession>) {
        *self.unsettled.lock().unwrap_or_else(|p| p.into_inner()) = Arc::downgrade(session);
    }

    pub(crate) fn settled(&self, session: &Arc<NetworkSession>) -> Result<(), AppError> {
        let held = self
            .unsettled
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .upgrade();
        if held.is_some_and(|h| Arc::ptr_eq(&h, session)) {
            return Err(AppError::app(
                AppCode::DeviceUnlockRestart,
                "an earlier vault write may have finished: restart the app",
            ));
        }
        Ok(())
    }

    fn store(&self) -> Arc<dyn DeviceSecretStore> {
        Arc::clone(&self.store.read().unwrap_or_else(|p| p.into_inner()))
    }

    /// The `kind` slot of the vault `vault_id` in `dir`, if it has one. A
    /// slot marked superseding whose key is gone is none: "Add a passphrase"
    /// changed the vault and then deleted the key, and its index removal did
    /// not survive (a crash), so the vault takes its typed passphrase.
    pub(crate) async fn slot(
        &self,
        dir: &Path,
        kind: SlotKind,
        vault_id: Option<Vec<u8>>,
    ) -> Result<Option<Slot>, AppError> {
        let Some(vault_id) = vault_id else {
            return Ok(None);
        };
        let dir = dir.to_owned();
        let id = hex::encode(&vault_id);
        let index = blocking({
            let dir = dir.clone();
            move || read_index(&dir, kind)
        })
        .await?;
        let Some((label, marked)) = index.as_ref().and_then(|i| {
            i.slot_of(&id)
                .map(|l| (l.to_owned(), i.superseding && i.slot == l))
        }) else {
            return Ok(None);
        };
        if marked {
            let store = self.store();
            let probe = label.clone();
            if let Ok(DeviceKeyState::Missing | DeviceKeyState::Invalidated) =
                blocking(move || store.key_state(&probe)).await
            {
                return Ok(None);
            }
        }
        Ok(Some(Slot {
            label,
            vault_id,
            dir,
        }))
    }

    /// The PIN slot of `vault_id`, as [`Self::slot`], except one still
    /// marked superseding whose seal is not in the store: a "Set a PIN" that
    /// stopped before its seal was written (the vault still takes its
    /// passphrase), or one whose seal was destroyed before its change was
    /// confirmed. Neither releases a secret, so the wallet is not a PIN
    /// wallet and asks for its passphrase.
    pub(crate) async fn pin_slot(
        &self,
        dir: &Path,
        vault_id: Option<Vec<u8>>,
    ) -> Result<Option<Slot>, AppError> {
        let Some(vault_id) = vault_id else {
            return Ok(None);
        };
        let store = self.store();
        let index_dir = dir.to_owned();
        let id = hex::encode(&vault_id);
        let label = blocking(move || {
            let Some(index) = read_index(&index_dir, SlotKind::Pin)? else {
                return Ok(None);
            };
            let Some(label) = index.slot_of(&id).map(str::to_owned) else {
                return Ok(None);
            };
            if index.superseding && label == index.slot {
                match store.key_state(&label) {
                    Ok(DeviceKeyState::Present) => {}
                    Ok(_) | Err(DeviceStoreError::KeyLost(_)) => return Ok(None),
                    Err(e) => return Err(e),
                }
            }
            Ok(Some(label))
        })
        .await?;
        Ok(label.map(|label| Slot {
            label,
            vault_id,
            dir: dir.to_owned(),
        }))
    }

    pub(crate) async fn availability(&self) -> Result<DeviceAvailability, AppError> {
        let store = self.store();
        blocking(move || Ok(store.availability())).await
    }

    /// `encrypted` and `quick_unlock_enrolled` are the vault's status.
    pub(crate) async fn status(
        &self,
        dir: &Path,
        vault_id: Option<Vec<u8>>,
        encrypted: bool,
        quick_unlock_enrolled: bool,
    ) -> Result<DeviceUnlockStatus, AppError> {
        let store = self.store();
        let availability = blocking({
            let store = Arc::clone(&store);
            move || Ok(store.availability())
        })
        .await?;
        // Whether the slot's key is there; `unknown` answers a state that
        // can't be read, other than a key the store says is lost.
        let present = |slot: Option<&Slot>, unknown: bool| {
            let store = Arc::clone(&store);
            let label = slot.map(|s| s.label.clone());
            async move {
                let Some(label) = label else {
                    return false;
                };
                match blocking(move || store.key_state(&label)).await {
                    Ok(state) => state == DeviceKeyState::Present,
                    Err(e) => unknown && e.code_str() != AppCode::DeviceUnlockKeyLost.as_str(),
                }
            }
        };
        // A PIN wallet first: a device slot left by an interrupted "device lock -> PIN" is
        // superseded by it. An index that can't be read is a PIN wallet whose PIN is lost.
        if encrypted {
            let pin = match self.pin_slot(dir, vault_id.clone()).await {
                Ok(slot) => slot.map(Ok),
                Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => Some(Err(())),
                Err(e) => return Err(e),
            };
            if let Some(pin) = pin {
                let state = match &pin {
                    Ok(slot) => self.pin_state(slot).await?,
                    Err(()) => PinState {
                        destroyed: true,
                        wait_secs: None,
                    },
                };
                let biometric = self
                    .slot(dir, SlotKind::PinBiometric, vault_id)
                    .await
                    .ok()
                    .flatten();
                return Ok(DeviceUnlockStatus {
                    available: availability.available(),
                    reason: availability.reason,
                    biometrics: availability.biometrics,
                    protected: true,
                    key_lost: state.destroyed,
                    biometric_unlock: !state.destroyed && present(biometric.as_ref(), false).await,
                    pin: true,
                    pin_wait_secs: state.wait_secs,
                });
            }
        }
        // An index that can't be read is a device-protected vault whose key is lost, never a
        // passphrase vault.
        let (protected, key_lost) = if encrypted {
            match self.slot(dir, SlotKind::Device, vault_id.clone()).await {
                Ok(Some(slot)) => (true, !present(Some(&slot), true).await),
                Ok(None) => (false, false),
                Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => (true, true),
                Err(e) => return Err(e),
            }
        } else {
            (false, false)
        };
        let biometric = if !protected && encrypted && quick_unlock_enrolled {
            self.slot(dir, SlotKind::Biometric, vault_id)
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        let biometric_unlock = present(biometric.as_ref(), false).await;
        Ok(DeviceUnlockStatus {
            available: availability.available(),
            reason: availability.reason,
            biometrics: availability.biometrics,
            protected,
            key_lost,
            biometric_unlock,
            pin: false,
            pin_wait_secs: None,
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

    /// `secret` in a new `kind` slot, after the prompt; returns its label.
    /// The index is set to name it as pending (with `previous`, the slot it
    /// replaces, and `replaces`, the id of the vault the new one will
    /// replace) before the store is written, so a crash leaves a record of
    /// what to clean up.
    pub(crate) async fn create(
        &self,
        dir: &Path,
        kind: SlotKind,
        previous: Option<Slot>,
        replaces: Option<&[u8]>,
        secret: &DeviceSecret,
        prompt: DevicePrompt,
    ) -> Result<String, AppError> {
        let prompt = prompt.checked()?;
        let _one = self.prompt.lock().await;
        let store = self.store();
        let availability = blocking({
            let store = Arc::clone(&store);
            move || Ok(store.availability())
        })
        .await?;
        if let Some(reason) = availability.reason {
            return Err(DeviceStoreError::Unavailable(reason).into());
        }
        if kind == SlotKind::Biometric && !availability.biometrics {
            return Err(
                DeviceStoreError::Unavailable(DeviceUnavailableReason::NoBiometrics).into(),
            );
        }
        let label = new_label(kind)?;
        let index = Index {
            version: INDEX_VERSION,
            slot: label.clone(),
            vault_id: None,
            previous: previous.map(|p| Entry {
                slot: p.label,
                vault_id: hex::encode(p.vault_id),
            }),
            replaces: replaces.map(hex::encode),
            superseding: false,
        };
        let dir = dir.to_owned();
        let stored = blocking({
            let label = label.clone();
            let value = Zeroizing::new(secret.0.to_vec());
            move || {
                write_index(&dir, kind, &index)
                    .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
                if let Err(e) = store.put(&label, &value, &prompt) {
                    // Nothing uses the slot: back to the index before it.
                    let restored = match index.previous {
                        Some(p) => write_index(
                            &dir,
                            kind,
                            &Index {
                                version: INDEX_VERSION,
                                slot: p.slot,
                                vault_id: Some(p.vault_id),
                                previous: None,
                                replaces: None,
                                superseding: false,
                            },
                        ),
                        None => remove_index(&dir, kind),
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
        stored.map(|()| label)
    }

    /// The vault the new slot was made for exists: record its id and delete
    /// the slot it replaced. A failure here leaves the slot pending, which
    /// still resolves to it.
    pub(crate) async fn commit(
        &self,
        dir: &Path,
        kind: SlotKind,
        label: String,
        vault_id: Vec<u8>,
    ) {
        let store = self.store();
        let dir = dir.to_owned();
        let done = blocking(move || {
            let old = read_index(&dir, kind)?;
            write_index(
                &dir,
                kind,
                &Index {
                    version: INDEX_VERSION,
                    slot: label.clone(),
                    vault_id: Some(hex::encode(&vault_id)),
                    previous: None,
                    replaces: None,
                    superseding: false,
                },
            )
            .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
            for stale in old.iter().flat_map(Index::labels).filter(|l| *l != label) {
                if let Err(e) = delete_slot(&*store, stale) {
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
    pub(crate) async fn abandon(&self, dir: &Path, kind: SlotKind, label: String) {
        let store = self.store();
        let dir = dir.to_owned();
        let done = blocking(move || {
            if let Some(index) = read_index(&dir, kind)?
                && index.slot == label
                && index.vault_id.is_none()
            {
                let restored = match index.previous {
                    Some(p) => write_index(
                        &dir,
                        kind,
                        &Index {
                            version: INDEX_VERSION,
                            slot: p.slot,
                            vault_id: Some(p.vault_id),
                            previous: None,
                            replaces: None,
                            superseding: false,
                        },
                    ),
                    None => remove_index(&dir, kind),
                };
                restored
                    .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
            }
            delete_slot(&*store, &label).map(|_| ())
        })
        .await;
        if let Err(e) = done {
            tracing::warn!(error = %e, "an unused device-unlock slot was not cleaned up");
        }
    }

    /// The network's vault no longer uses its `kind` slot (it got a
    /// passphrase, was replaced, was deleted, or biometric unlock was turned
    /// off): removes the index, then every slot it named. The index goes
    /// first, so a failed delete leaves an unreferenced entry, never an
    /// index naming a slot that no longer opens the vault.
    pub(crate) async fn forget(&self, dir: &Path, kind: SlotKind) -> Result<(), AppError> {
        self.forget_where(dir, kind, |_| true).await.map(|_| ())
    }

    /// Marks (`on`) or unmarks `slot` as about to stop opening its vault (an
    /// "Add a passphrase" is changing the vault's passphrase). Only the
    /// index's own slot is marked. A recovery still pending whose vault was
    /// not written (the open vault resolves to the recovery's previous slot)
    /// is abandoned first, so that slot is the index's own again; marking
    /// any other slot is refused. Whether it was marked before. The caller
    /// holds [`Self::changes`] in a [`Self::settled`] session, so no write of
    /// that recovery can still land.
    pub(crate) async fn mark_superseding(
        &self,
        dir: &Path,
        kind: SlotKind,
        slot: &Slot,
        on: bool,
    ) -> Result<bool, AppError> {
        let store = self.store();
        let dir = dir.to_owned();
        let label = slot.label.clone();
        let id = hex::encode(&slot.vault_id);
        blocking(move || {
            let Some(mut index) = read_index(&dir, kind)? else {
                return Ok(false);
            };
            let was = index.superseding;
            if index.slot != label {
                if !on {
                    return Ok(was);
                }
                let unwritten = index.vault_id.is_none()
                    && index
                        .previous
                        .as_ref()
                        .is_some_and(|p| p.slot == label && p.vault_id == id);
                if !unwritten {
                    return Err(DeviceStoreError::Failed(
                        "the device slot is still being replaced".into(),
                    ));
                }
                let pending = std::mem::replace(
                    &mut index,
                    Index {
                        version: INDEX_VERSION,
                        slot: label,
                        vault_id: Some(id),
                        previous: None,
                        replaces: None,
                        superseding: true,
                    },
                );
                write_index(&dir, kind, &index)
                    .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
                if let Err(e) = delete_slot(&*store, &pending.slot) {
                    tracing::warn!(error = %e, "an unused device-unlock slot was not deleted");
                }
                return Ok(false);
            }
            if was == on {
                return Ok(was);
            }
            index.superseding = on;
            write_index(&dir, kind, &index)
                .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
            Ok(was)
        })
        .await
    }

    /// The index file as it is, to put back with [`Self::restore_index`]
    /// (one that can't be read is kept as it is, never dropped).
    pub(crate) async fn index_bytes(
        &self,
        dir: &Path,
        kind: SlotKind,
    ) -> Result<Option<Vec<u8>>, AppError> {
        let path = index_path(dir, kind);
        blocking(move || match std::fs::read(&path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(DeviceStoreError::Failed(format!(
                "{}: {e}",
                kind.index_file()
            ))),
        })
        .await
    }

    pub(crate) async fn restore_index(&self, dir: &Path, kind: SlotKind, bytes: Vec<u8>) {
        let dir = dir.to_owned();
        let done = blocking(move || {
            write_index_bytes(&dir, kind, &bytes)
                .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))
        })
        .await;
        if let Err(e) = done {
            tracing::warn!(error = %e, "the device-unlock index was not put back");
        }
    }

    /// [`Self::forget`], only while the index still gives `slot` as its
    /// vault's and marks it superseding: a slot whose secret no longer opens
    /// the vault because its passphrase changed goes. Any other refusal
    /// (a damaged vault file) keeps it. Whether it went.
    pub(crate) async fn forget_superseded(
        &self,
        dir: &Path,
        kind: SlotKind,
        slot: &Slot,
    ) -> Result<bool, AppError> {
        let id = hex::encode(&slot.vault_id);
        let label = slot.label.clone();
        self.forget_where(dir, kind, move |index| {
            index.is_some_and(|i| {
                i.superseding && i.slot == label && i.slot_of(&id) == Some(&*label)
            })
        })
        .await
    }

    /// A typed passphrase just opened the vault `vault_id`: an index that
    /// still names its slot as marked superseding, with the slot's key gone,
    /// is an "Add a passphrase" that landed, so the index and that slot go. A
    /// `previous` slot it names is left in the store, where it opens nothing.
    /// Whether they went. The caller holds [`Self::changes`].
    pub(crate) async fn forget_keyless_mark(
        &self,
        dir: &Path,
        vault_id: Option<Vec<u8>>,
    ) -> Result<bool, AppError> {
        let Some(vault_id) = vault_id else {
            return Ok(false);
        };
        let id = hex::encode(&vault_id);
        let read = {
            let dir = dir.to_owned();
            move || read_index(&dir, SlotKind::Device)
        };
        let marked = |i: &Index, id: &str| i.superseding && i.slot_of(id) == Some(&*i.slot);
        let Some(label) = blocking(read)
            .await?
            .filter(|i| marked(i, &id))
            .map(|i| i.slot)
        else {
            return Ok(false);
        };
        let store = self.store();
        let probe = label.clone();
        let state = blocking(move || store.key_state(&probe)).await;
        if !matches!(
            state,
            Ok(DeviceKeyState::Missing | DeviceKeyState::Invalidated)
        ) {
            return Ok(false);
        }
        let which =
            move |index: Option<&Index>| index.is_some_and(|i| marked(i, &id) && i.slot == label);
        self.forget_index(dir, SlotKind::Device, which, false).await
    }

    async fn forget_where(
        &self,
        dir: &Path,
        kind: SlotKind,
        which: impl FnOnce(Option<&Index>) -> bool + Send + 'static,
    ) -> Result<bool, AppError> {
        self.forget_index(dir, kind, which, true).await
    }

    /// Removes the index when `which` holds, then its slot, and its
    /// `previous` slot too when `with_previous`.
    async fn forget_index(
        &self,
        dir: &Path,
        kind: SlotKind,
        which: impl FnOnce(Option<&Index>) -> bool + Send + 'static,
        with_previous: bool,
    ) -> Result<bool, AppError> {
        let store = self.store();
        let dir = dir.to_owned();
        blocking(move || {
            let index = match read_index(&dir, kind) {
                Ok(index) => index,
                Err(DeviceStoreError::KeyLost(_)) => None,
                Err(e) => return Err(e),
            };
            if !which(index.as_ref()) {
                return Ok(false);
            }
            remove_index(&dir, kind)
                .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
            let labels = index
                .iter()
                .flat_map(|i| i.labels().take(if with_previous { 2 } else { 1 }));
            for label in labels {
                if let Err(e) = delete_slot(&*store, label) {
                    tracing::warn!(error = %e, "a device-unlock slot was not deleted");
                }
            }
            Ok(true)
        })
        .await
    }
}

/// A PIN slot's device-bound items in the store, its attempt record bound
/// to the install mark of the slot's data directory.
struct StoreItems<'a> {
    store: &'a dyn DeviceSecretStore,
    label: &'a str,
    record: String,
    mark: [u8; pin_unlock::MARK_LEN],
}

impl<'a> StoreItems<'a> {
    fn new(
        store: &'a dyn DeviceSecretStore,
        label: &'a str,
        dir: &Path,
    ) -> Result<Self, DeviceStoreError> {
        Ok(Self {
            store,
            label,
            record: pin_record_label(label),
            mark: install_mark(dir)?,
        })
    }
}

impl PinItems for StoreItems<'_> {
    fn read_record(&self) -> Result<Option<Zeroizing<Vec<u8>>>, DeviceStoreError> {
        let stored = match self.store.get_bound(&self.record) {
            Ok(bytes) => bytes,
            Err(DeviceStoreError::KeyLost(_)) => return Ok(None),
            Err(e) => return Err(e),
        };
        Ok(pin_unlock::unbind_record(&stored, &self.mark).map(|r| Zeroizing::new(r.to_vec())))
    }
    fn write_record(&self, record: &[u8]) -> Result<(), DeviceStoreError> {
        self.store
            .put_bound(&self.record, &pin_unlock::bind_record(record, &self.mark))
    }
    fn read_seal(&self) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
        self.store.get_bound(self.label)
    }
    fn destroy(&self) -> Result<(), DeviceStoreError> {
        self.store.delete(self.label)?;
        self.store.delete(&self.record).map(|_| ())
    }
}

/// A refused PIN as the renderer reads it (docs/design/MOBILE-UNLOCK.md,
/// "App PIN": error codes).
pub(crate) fn pin_error(r: PinRefusal) -> AppError {
    match r {
        PinRefusal::Wrong { attempts_left } => {
            AppError::app(AppCode::PinWrong, "wrong PIN").with(ErrorData::PinWrong {
                attempts_left: (attempts_left <= 3).then_some(attempts_left),
            })
        }
        PinRefusal::Wait { secs } => {
            AppError::app(AppCode::PinWait, "wrong PINs: wait").with(ErrorData::RetryAfter { secs })
        }
        PinRefusal::Destroyed => AppError::app(
            AppCode::PinDestroyed,
            "the PIN is gone: restore with the recovery phrase",
        ),
        PinRefusal::Store(DeviceStoreError::Unavailable(_)) => {
            AppError::app(AppCode::PinUnavailable, "this device can't keep an app PIN")
        }
        PinRefusal::Store(e) => e.into(),
    }
}

/// A store that can't hold a PIN item answers `app.pin_unavailable`, as an
/// attempt does.
fn pin_unavailable(e: AppError) -> AppError {
    if e.code_str() == AppCode::DeviceUnlockUnsupported.as_str()
        || e.code_str() == AppCode::DeviceUnlockUnavailable.as_str()
    {
        AppError::app(AppCode::PinUnavailable, e.message)
    } else {
        e
    }
}

fn pin_store_error(e: DeviceStoreError) -> AppError {
    match e {
        DeviceStoreError::Unavailable(_) => AppError::app(
            AppCode::PinUnavailable,
            format!("this device can't keep an app PIN: {e}"),
        ),
        e => e.into(),
    }
}

/// What a PIN slot says without a PIN: whether its seal is gone (only the
/// recovery phrase helps) and the wait before the next attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PinState {
    pub destroyed: bool,
    pub wait_secs: Option<u64>,
}

impl DeviceUnlock {
    /// Puts the clock PIN waits run on in place (tests).
    pub fn install_clock(&self, clock: Arc<dyn BootClock>) {
        *self.clock.write().unwrap_or_else(|p| p.into_inner()) = clock;
    }

    fn clock(&self) -> Arc<dyn BootClock> {
        Arc::clone(&self.clock.read().unwrap_or_else(|p| p.into_inner()))
    }

    /// A new PIN slot holding `secret` sealed under `pin`: the index names
    /// it as pending first (as [`Self::create`] does), then the attempt
    /// record is written, then the seal, so a seal never exists without its
    /// record. No prompt. `superseding` writes it already marked: its secret
    /// does not open the vault until the caller changes the vault's
    /// passphrase to it (passphrase -> PIN), so a crash before that leaves a
    /// slot a refused unlock removes.
    pub(crate) async fn create_pin(
        &self,
        dir: &Path,
        previous: Option<Slot>,
        replaces: Option<&[u8]>,
        secret: &DeviceSecret,
        pin: &str,
        superseding: bool,
    ) -> Result<String, AppError> {
        let _one = self.prompt.lock().await;
        let store = self.store();
        let label = new_label(SlotKind::Pin)?;
        let sealed = {
            let pin = Zeroizing::new(pin.to_owned());
            let secret = DeviceSecret::from_key(Zeroizing::new(secret.bytes().to_vec()))?;
            let label = label.clone();
            blocking(move || pin_unlock::seal(&pin, &secret, &label)).await?
        };
        let index = Index {
            version: INDEX_VERSION,
            slot: label.clone(),
            vault_id: None,
            previous: previous.map(|p| Entry {
                slot: p.label,
                vault_id: hex::encode(p.vault_id),
            }),
            replaces: replaces.map(hex::encode),
            superseding,
        };
        let dir = dir.to_owned();
        let kind = SlotKind::Pin;
        let stored = blocking({
            let label = label.clone();
            move || {
                let items = StoreItems::new(&*store, &label, &dir)?;
                write_index(&dir, kind, &index)
                    .map_err(|e| DeviceStoreError::Failed(format!("{}: {e}", kind.index_file())))?;
                let written = items
                    .write_record(&AttemptRecord::default().encode())
                    .and_then(|()| store.put_bound(&label, &sealed));
                if let Err(e) = written {
                    let restored = match index.previous {
                        Some(p) => write_index(
                            &dir,
                            kind,
                            &Index {
                                version: INDEX_VERSION,
                                slot: p.slot,
                                vault_id: Some(p.vault_id),
                                previous: None,
                                replaces: None,
                                superseding: false,
                            },
                        ),
                        None => remove_index(&dir, kind),
                    };
                    if let Err(r) = restored {
                        tracing::warn!(error = %r, "the PIN index was not restored");
                    }
                    let _ = delete_slot(&*store, &label);
                    return Err(e);
                }
                Ok(())
            }
        })
        .await;
        stored.map_err(pin_unavailable)?;
        Ok(label)
    }

    /// One PIN attempt on `slot` (src/pin_unlock.rs `attempt`): counted
    /// before the PIN is tried, refused during a wait, the items destroyed at
    /// the cap. The PIN is zeroed when this returns.
    pub(crate) async fn pin_attempt(
        &self,
        slot: &Slot,
        pin: Zeroizing<String>,
    ) -> Result<DeviceSecret, AppError> {
        let _one = self.prompt.lock().await;
        let store = self.store();
        let clock = self.clock();
        let label = slot.label.clone();
        let dir = slot.dir.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            let items = StoreItems::new(&*store, &label, &dir).map_err(PinRefusal::Store)?;
            pin_unlock::attempt(&items, &*clock, &pin, &label)
        })
        .await
        .map_err(|e| AppError::app(AppCode::DeviceUnlockFailed, format!("store task: {e}")))?;
        result.map_err(pin_error)
    }

    /// Seals `secret` under `pin` in `slot` in place of what it held (change
    /// PIN). The store replaces the entry atomically, so a crash leaves the
    /// old seal or the new one. The attempt that released `secret` reset the
    /// record already; this resets it again, and a failure there only logs,
    /// since the new PIN is in force.
    pub(crate) async fn reseal_pin(
        &self,
        slot: &Slot,
        secret: &DeviceSecret,
        pin: &str,
    ) -> Result<(), AppError> {
        let _one = self.prompt.lock().await;
        let store = self.store();
        let pin = Zeroizing::new(pin.to_owned());
        let secret = DeviceSecret::from_key(Zeroizing::new(secret.bytes().to_vec()))?;
        let label = slot.label.clone();
        let dir = slot.dir.clone();
        blocking(move || {
            let items = StoreItems::new(&*store, &label, &dir)?;
            let sealed = pin_unlock::seal(&pin, &secret, &label)?;
            store.put_bound(&label, &sealed)?;
            if let Err(e) = items.write_record(&AttemptRecord::default().encode()) {
                tracing::warn!(error = %e, "the PIN attempt record was not reset");
            }
            Ok(())
        })
        .await
        .map_err(pin_unavailable)
    }

    /// `slot`'s state without a PIN.
    pub(crate) async fn pin_state(&self, slot: &Slot) -> Result<PinState, AppError> {
        let store = self.store();
        let clock = self.clock();
        let label = slot.label.clone();
        let dir = slot.dir.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let seal = store.key_state(&label).map_err(pin_store_error)?;
            if seal != DeviceKeyState::Present {
                return Ok(PinState {
                    destroyed: true,
                    wait_secs: None,
                });
            }
            let items = StoreItems::new(&*store, &label, &dir).map_err(pin_store_error)?;
            let record = pin_unlock::current_record(&items, &*clock).map_err(pin_error)?;
            let now = clock.now().map_err(pin_store_error)?;
            let wait = record.wait_secs(now);
            Ok(PinState {
                destroyed: record.failures >= pin_unlock::PIN_MAX_ATTEMPTS,
                wait_secs: (wait > 0).then_some(wait),
            })
        })
        .await
        .map_err(|e| AppError::app(AppCode::DeviceUnlockFailed, format!("store task: {e}")))?
    }

    /// The PIN wallet's secret behind the biometric prompt.
    pub(crate) async fn read_pin_biometric(
        &self,
        slot: &Slot,
        prompt: DevicePrompt,
    ) -> Result<DeviceSecret, AppError> {
        self.read(slot, prompt).await
    }
}

/// The phone's store: tauri-plugin-dw-device's secure store (Android
/// Keystore, iOS Keychain).
#[cfg(mobile)]
pub mod native {
    use tauri::{AppHandle, Runtime};
    use tauri_plugin_dw_device::secure_store::{KeyState, Prompt, SecureStoreExt as _, StoreError};

    use super::*;

    pub struct MobileStore<R: Runtime>(pub AppHandle<R>);

    fn reason(code: &str) -> DeviceUnavailableReason {
        match code {
            "notSupported" => DeviceUnavailableReason::NotSupported,
            "noSecureLockScreen" => DeviceUnavailableReason::NoSecureLockScreen,
            "osTooOld" => DeviceUnavailableReason::OsTooOld,
            "noBiometrics" => DeviceUnavailableReason::NoBiometrics,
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

    /// Device-bound entries (`dw-pin`) show no prompt; the native side
    /// ignores this.
    const BOUND_PROMPT: Prompt<'static> = Prompt {
        title: "",
        subtitle: None,
        cancel: "",
    };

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
            Ok(
                match self.0.secure_store().key_state(label).map_err(error)? {
                    KeyState::Present => DeviceKeyState::Present,
                    KeyState::Missing => DeviceKeyState::Missing,
                    KeyState::Invalidated => DeviceKeyState::Invalidated,
                },
            )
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

        fn put_bound(&self, label: &str, bytes: &[u8]) -> Result<(), DeviceStoreError> {
            self.0
                .secure_store()
                .put(label, bytes, &BOUND_PROMPT, PROMPT_TIMEOUT)
                .map_err(error)
        }

        fn get_bound(&self, label: &str) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
            self.0
                .secure_store()
                .get(label, &BOUND_PROMPT, PROMPT_TIMEOUT)
                .map_err(error)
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
        /// The store refuses once its key is made, though it was available
        /// (Android: a key outside secure hardware).
        Refuse(DeviceUnavailableReason),
    }

    #[derive(Default)]
    pub struct FakeStore {
        pub entries: Mutex<HashMap<String, Zeroizing<Vec<u8>>>>,
        pub invalidated: Mutex<Vec<String>>,
        pub script: Mutex<VecDeque<Outcome>>,
        pub prompts: Mutex<Vec<String>>,
        pub reason: Mutex<Option<DeviceUnavailableReason>>,
        pub no_biometrics: Mutex<bool>,
        pub state_error: Mutex<Option<DeviceStoreError>>,
        /// The next device-bound reads of labels with this prefix fail so.
        pub bound_failures: Mutex<VecDeque<(String, DeviceStoreError)>>,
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

        /// A new fingerprint or face was enrolled: biometric-only keys are
        /// invalidated, the phone-lock ones are not.
        pub fn enroll_new_biometric(&self) {
            let labels: Vec<String> = self
                .entries
                .lock()
                .unwrap()
                .keys()
                .filter(|l| SlotKind::Biometric.owns(l) || SlotKind::PinBiometric.owns(l))
                .cloned()
                .collect();
            self.invalidated.lock().unwrap().extend(labels);
        }

        /// The screen lock was removed: every key that needs an
        /// authentication is invalidated (device-bound ones need none).
        pub fn remove_screen_lock(&self) {
            self.set_unavailable(Some(DeviceUnavailableReason::NoSecureLockScreen));
            let labels: Vec<String> = self
                .entries
                .lock()
                .unwrap()
                .keys()
                .filter(|l| !l.starts_with("dw-pin"))
                .cloned()
                .collect();
            self.invalidated.lock().unwrap().extend(labels);
        }

        fn prompt(&self, label: &str, prompt: &DevicePrompt) -> Result<(), DeviceStoreError> {
            assert!(valid_label(label), "{label}");
            if self.invalidated.lock().unwrap().iter().any(|l| l == label) {
                return Err(DeviceStoreError::KeyLost(
                    "key permanently invalidated".into(),
                ));
            }
            if let Some(reason) = *self.reason.lock().unwrap() {
                return Err(DeviceStoreError::Unavailable(reason));
            }
            self.prompts.lock().unwrap().push(prompt.title.clone());
            match self
                .script
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Outcome::Pass)
            {
                Outcome::Pass | Outcome::Return(_) | Outcome::Corrupt => Ok(()),
                Outcome::Cancel => Err(DeviceStoreError::Cancelled),
                Outcome::LockOut => Err(DeviceStoreError::LockedOut { permanent: false }),
                Outcome::Timeout => Err(DeviceStoreError::Timeout),
                Outcome::Refuse(reason) => Err(DeviceStoreError::Unavailable(reason)),
            }
        }
    }

    impl DeviceSecretStore for FakeStore {
        fn availability(&self) -> DeviceAvailability {
            DeviceAvailability {
                reason: *self.reason.lock().unwrap(),
                biometrics: !*self.no_biometrics.lock().unwrap(),
            }
        }

        fn key_state(&self, label: &str) -> Result<DeviceKeyState, DeviceStoreError> {
            if let Some(e) = self.state_error.lock().unwrap().clone() {
                return Err(e);
            }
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

        fn put_bound(&self, label: &str, bytes: &[u8]) -> Result<(), DeviceStoreError> {
            assert!(valid_label(label), "{label}");
            if let Some(reason) = *self.reason.lock().unwrap()
                && reason != DeviceUnavailableReason::NoSecureLockScreen
                && reason != DeviceUnavailableReason::NoBiometrics
            {
                return Err(DeviceStoreError::Unavailable(reason));
            }
            self.entries
                .lock()
                .unwrap()
                .insert(label.to_owned(), Zeroizing::new(bytes.to_vec()));
            Ok(())
        }

        fn get_bound(&self, label: &str) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
            assert!(valid_label(label), "{label}");
            {
                let mut failures = self.bound_failures.lock().unwrap();
                if let Some(at) = failures
                    .iter()
                    .position(|(prefix, _)| label.starts_with(prefix.as_str()))
                {
                    return Err(failures.remove(at).unwrap().1);
                }
            }
            self.entries
                .lock()
                .unwrap()
                .get(label)
                .cloned()
                .ok_or_else(|| DeviceStoreError::KeyLost("no entry".into()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(n: u8) -> String {
        format!("dw-unlock-{}", hex::encode([n; 16]))
    }

    #[test]
    fn labels_are_checked() {
        assert!(valid_label(&label(1)));
        assert!(!valid_label("dw-unlock-"));
        assert!(!valid_label(&format!("dw-unlock-{}", "A".repeat(32))));
        let bio = format!("dw-biounlock-{}", hex::encode([1; 16]));
        assert!(valid_label(&bio));
        assert!(SlotKind::Biometric.owns(&bio) && !SlotKind::Device.owns(&bio));
        assert!(SlotKind::Device.owns(&label(1)) && !SlotKind::Biometric.owns(&label(1)));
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
            replaces: None,
            superseding: false,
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
            replaces: None,
            superseding: false,
        };
        // The recovery did not commit: the old vault keeps its slot.
        assert_eq!(recovering.slot_of("aa"), Some(&*label(1)));
        // It committed, then the process stopped before the id was written.
        assert_eq!(recovering.slot_of("cc"), Some(&*label(2)));

        // A recovery from a passphrase vault that has not written its vault: the passphrase vault
        // is not device-protected.
        let from_passphrase = Index {
            version: 1,
            slot: label(2),
            vault_id: None,
            previous: None,
            replaces: Some("aa".into()),
            superseding: false,
        };
        assert_eq!(from_passphrase.slot_of("aa"), None);
        assert_eq!(from_passphrase.slot_of("cc"), Some(&*label(2)));
    }

    #[test]
    fn the_index_round_trips_and_refuses_foreign_labels() {
        let dir = dw_testutil::private_tempdir();
        assert_eq!(read_index(dir.path(), SlotKind::Device).unwrap(), None);
        let index = Index {
            version: 1,
            slot: label(3),
            vault_id: Some("aa".into()),
            previous: None,
            replaces: None,
            superseding: false,
        };
        write_index(dir.path(), SlotKind::Device, &index).unwrap();
        assert_eq!(
            read_index(dir.path(), SlotKind::Device).unwrap(),
            Some(index)
        );

        std::fs::write(
            index_path(dir.path(), SlotKind::Device),
            br#"{"version":1,"slot":"../../etc/passwd","vaultId":null}"#,
        )
        .unwrap();
        assert!(matches!(
            read_index(dir.path(), SlotKind::Device),
            Err(DeviceStoreError::KeyLost(_))
        ));
        std::fs::write(index_path(dir.path(), SlotKind::Device), b"{").unwrap();
        assert!(matches!(
            read_index(dir.path(), SlotKind::Device),
            Err(DeviceStoreError::KeyLost(_))
        ));
        remove_index(dir.path(), SlotKind::Device).unwrap();
        remove_index(dir.path(), SlotKind::Device).unwrap();
        assert_eq!(read_index(dir.path(), SlotKind::Device).unwrap(), None);

        // Each kind's index names only its own kind's labels.
        let bio = Index {
            version: 1,
            slot: format!("dw-biounlock-{}", hex::encode([3; 16])),
            vault_id: Some("aa".into()),
            previous: None,
            replaces: None,
            superseding: false,
        };
        write_index(dir.path(), SlotKind::Biometric, &bio).unwrap();
        assert_eq!(
            read_index(dir.path(), SlotKind::Biometric).unwrap(),
            Some(bio.clone())
        );
        write_index(dir.path(), SlotKind::Device, &bio).unwrap();
        assert!(matches!(
            read_index(dir.path(), SlotKind::Device),
            Err(DeviceStoreError::KeyLost(_))
        ));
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
            replaces: None,
            superseding: false,
        };
        write_index(dir.path(), SlotKind::Device, &index).unwrap();
        let mode = std::fs::metadata(index_path(dir.path(), SlotKind::Device))
            .unwrap()
            .permissions()
            .mode();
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
        assert!(
            DevicePrompt {
                title: " ".into(),
                ..ok.clone()
            }
            .checked()
            .is_err()
        );
        assert!(
            DevicePrompt {
                cancel: "x".repeat(41),
                ..ok.clone()
            }
            .checked()
            .is_err()
        );
        assert!(
            DevicePrompt {
                subtitle: Some("x".repeat(201)),
                ..ok
            }
            .checked()
            .is_err()
        );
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
