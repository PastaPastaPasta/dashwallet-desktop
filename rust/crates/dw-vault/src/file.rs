//! On-disk vault format (`<network dir>/vault/vault.dwv`, JSON).
//!
//! ```text
//! format, vault_id (16 random bytes), network tag, created_at
//! slot_p    passphrase slot: Argon2id params + salt + DEK sealed under the KEK
//!           AAD = "dw-vault/slot-p/v1" ‖ vault_id ‖ network ‖ params ‖ salt
//! slot_o    OS-store slot: where the DEK lives in the OS secret store
//!           (while unencrypted, or until retirement finishes after `encrypt`
//!           deletes the OS-store entry)
//! throttle  failed passphrase attempts (UX throttling, IOS-012; not authenticated)
//! records   record_id → XChaCha20-Poly1305(DEK, payload)
//!           AAD = "dw-vault/record/v1" ‖ vault_id ‖ network ‖ schema_ver ‖ record_id
//! manifest  XChaCha20-Poly1305(DEK, {generation, record_id → SHA-256(nonce ‖ ct),
//!           policy generation})
//!           AAD = "dw-vault/manifest/v1" ‖ vault_id ‖ network
//! ```
//!
//! The manifest makes a deleted, added, swapped or individually rolled-back
//! record detectable; its generation counter (compared with the highest
//! generation this process has seen) detects a whole-file rollback while the
//! app runs. A whole-file rollback across restarts needs a trusted monotonic
//! anchor outside the file and is not detected.
//!
//! The manifest also names the generation at which the quick-unlock policy
//! was last written, and the sealed policy carries the same number, so an
//! older sealed policy put back on its own is refused and a deleted one is
//! noticed (limit 0). A file without it (v0.1.0, v0.2.0, or one an older
//! build rewrote) keeps the old rule: any authentic policy, the default
//! without one.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::VaultError;
use crate::crypto::{KdfParams, Sealed, hex_bytes};

pub(crate) const FORMAT: u32 = 1;
/// Record payload schema version, bound into every record's AAD.
pub(crate) const SCHEMA_VER: u16 = 1;
pub(crate) const FILE_NAME: &str = "vault.dwv";
pub(crate) const TMP_NAME: &str = "vault.dwv.tmp";
/// A vault holds a few dozen small records; anything larger is not ours.
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct VaultFile {
    pub format: u32,
    #[serde(with = "hex_bytes")]
    pub vault_id: Vec<u8>,
    pub network: String,
    pub created_at: u64,
    pub slot_p: Option<PassphraseSlot>,
    pub slot_o: Option<OsSlot>,
    pub throttle: Throttle,
    pub manifest: Sealed,
    pub records: BTreeMap<String, Sealed>,
    /// Slot B (quick unlock, M2). Absent in files written before M2 and
    /// while quick unlock is not enrolled; omitted from the file when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_b: Option<QuickUnlockSlot>,
    /// Quick-unlock policy (M2). Kept when slot B is removed, so the
    /// spending limit survives re-enrolment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_unlock: Option<QuickUnlockSettings>,
}

/// Slot B: the DEK sealed under the device's 256-bit wrapping key.
/// Device enrollments additionally bind the generation and passphrase slot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct QuickUnlockSlot {
    pub wrapped_dek: Sealed,
    pub enrolled_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct DeviceSlot {
    pub generation: [u8; 16],
    pub wrapped_backup: Sealed,
}

/// The quick-unlock policy. The plain fields are for display while the
/// vault is locked; `sealed` holds the same two values under the DEK and is
/// the copy `authorize` enforces, so editing the file cannot raise the limit
/// or refresh the passphrase time. AAD = "dw-vault/quick-unlock/v1" ‖
/// vault_id ‖ network.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct QuickUnlockSettings {
    pub spend_limit_duffs: u64,
    pub last_passphrase_at: Option<u64>,
    pub sealed: Sealed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct PassphraseSlot {
    pub kdf: KdfParams,
    #[serde(with = "hex_bytes")]
    pub salt: Vec<u8>,
    pub wrapped_dek: Sealed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct OsSlot {
    #[serde(with = "hex_bytes")]
    pub service: Vec<u8>,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Throttle {
    pub failed_attempts: u32,
    pub last_failure_at: Option<u64>,
}

/// Decrypted manifest.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Manifest {
    pub generation: u64,
    /// record id → hex SHA-256 of `nonce ‖ ct`.
    pub records: BTreeMap<String, String>,
    /// The generation at which the quick-unlock policy was last written.
    /// Absent until this build writes one; an older build ignores it and
    /// drops it when it rewrites the manifest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<u64>,
}

pub(crate) fn push_field(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u32).to_le_bytes());
    out.extend_from_slice(field);
}

pub(crate) fn slot_p_aad(vault_id: &[u8], network: &str, kdf: &KdfParams, salt: &[u8]) -> Vec<u8> {
    let mut a = b"dw-vault/slot-p/v1".to_vec();
    push_field(&mut a, vault_id);
    push_field(&mut a, network.as_bytes());
    push_field(&mut a, &kdf.aad_bytes());
    push_field(&mut a, salt);
    a
}

pub(crate) fn record_aad(vault_id: &[u8], network: &str, record_id: &str) -> Vec<u8> {
    let mut a = b"dw-vault/record/v1".to_vec();
    push_field(&mut a, vault_id);
    push_field(&mut a, network.as_bytes());
    push_field(&mut a, &SCHEMA_VER.to_le_bytes());
    push_field(&mut a, record_id.as_bytes());
    a
}

pub(crate) fn manifest_aad(vault_id: &[u8], network: &str) -> Vec<u8> {
    let mut a = b"dw-vault/manifest/v1".to_vec();
    push_field(&mut a, vault_id);
    push_field(&mut a, network.as_bytes());
    a
}

pub(crate) fn slot_b_aad(vault_id: &[u8], network: &str) -> Vec<u8> {
    let mut a = b"dw-vault/slot-b/v1".to_vec();
    push_field(&mut a, vault_id);
    push_field(&mut a, network.as_bytes());
    a
}

pub(crate) fn quick_unlock_aad(vault_id: &[u8], network: &str) -> Vec<u8> {
    let mut a = b"dw-vault/quick-unlock/v1".to_vec();
    push_field(&mut a, vault_id);
    push_field(&mut a, network.as_bytes());
    a
}

/// Manifest digest of one sealed record.
pub(crate) fn record_digest(sealed: &Sealed) -> String {
    let mut h = Sha256::new();
    h.update(&sealed.nonce);
    h.update(&sealed.ct);
    hex::encode(h.finalize())
}

pub(crate) fn file_path(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

/// Reads and parses the vault file; `Ok(None)` when it does not exist.
pub(crate) fn read(dir: &Path) -> Result<Option<VaultFile>, VaultError> {
    let path = file_path(dir);
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if meta.len() > MAX_FILE_BYTES {
        return Err(VaultError::Corrupt(format!(
            "vault file is {} bytes",
            meta.len()
        )));
    }
    let bytes = std::fs::read(&path)?;
    let file: VaultFile = serde_json::from_slice(&bytes)
        .map_err(|e| VaultError::Corrupt(format!("vault file does not parse: {e}")))?;
    if file.format != FORMAT {
        return Err(VaultError::Corrupt(format!(
            "unsupported vault format {}",
            file.format
        )));
    }
    if file.vault_id.len() != 16 {
        return Err(VaultError::Corrupt("vault id length".into()));
    }
    Ok(Some(file))
}

/// Creates the vault directory `dir` owner-only (0700), and its missing
/// parents. An existing one loses its group and other permissions; a symlink
/// there is followed but its target left as it is (dw-fs).
pub(crate) fn create_vault_dir(dir: &Path) -> Result<(), VaultError> {
    match (dir.parent(), dir.file_name()) {
        (Some(parent), Some(name)) => dw_fs::create_owned_dir(parent, Path::new(name))?,
        _ => dw_fs::create_private_dir(dir)?,
    }
    Ok(())
}

/// Writes the vault file atomically: temp file (mode 0600), fsync, rename,
/// fsync of the directory. A crash leaves either the old or the new file.
pub(crate) fn write(dir: &Path, file: &VaultFile) -> Result<(), VaultError> {
    create_vault_dir(dir)?;
    let bytes = serde_json::to_vec_pretty(file)
        .map_err(|e| VaultError::Internal(format!("serialize vault: {e}")))?;
    let tmp = dir.join(TMP_NAME);
    // A temp file a crash left (or anything else there) is never reused or
    // followed: the new one is created fresh, so it is 0600 from the start.
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, file_path(dir))?;
    #[cfg(all(debug_assertions, any(test, feature = "fault-inject")))]
    if crate::fault::take(dir, crate::fault::Fault::DirSync) {
        return Err(std::io::Error::other("injected directory fsync failure").into());
    }
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

/// Prefix of the copies `Vault::recover_with_mnemonic` keeps of a replaced
/// vault file (`vault.dwv.replaced-<unix seconds>`).
pub(crate) const REPLACED_PREFIX: &str = "vault.dwv.replaced-";

/// Copies the current vault file to `vault.dwv.replaced-<now>` (mode 0600;
/// `-<now>-<n>` when that name is taken, so no earlier copy is replaced)
/// and returns the copy's path.
pub(crate) fn keep_replaced_copy(dir: &Path, now: u64) -> Result<PathBuf, VaultError> {
    let source = std::fs::read(file_path(dir))?;
    let mut n = 0u32;
    let copy = loop {
        let name = if n == 0 {
            format!("{REPLACED_PREFIX}{now}")
        } else {
            format!("{REPLACED_PREFIX}{now}-{n}")
        };
        let path = dir.join(name);
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(mut f) => {
                f.write_all(&source)?;
                f.sync_all()?;
                break path;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1000 => n += 1,
            Err(e) => return Err(e.into()),
        }
    };
    Ok(copy)
}

/// Deletes the vault file, its temp file and every replaced copy, then
/// fsyncs the directory. Missing files are not an error.
pub(crate) fn remove_all(dir: &Path) -> Result<(), VaultError> {
    let mut doomed = vec![file_path(dir), dir.join(TMP_NAME)];
    match std::fs::read_dir(dir) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry?;
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(REPLACED_PREFIX)
                {
                    doomed.push(entry.path());
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    }
    for path in doomed {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aad_fields_are_length_prefixed() {
        // "ab" + "c" must not collide with "a" + "bc".
        assert_ne!(record_aad(b"ab", "c", "x"), record_aad(b"a", "bc", "x"));
        assert_ne!(manifest_aad(b"ab", "c"), manifest_aad(b"a", "bc"));
    }

    #[test]
    fn read_missing_is_none_and_garbage_is_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read(dir.path()).unwrap().is_none());
        std::fs::write(file_path(dir.path()), b"{not json").unwrap();
        assert!(matches!(read(dir.path()), Err(VaultError::Corrupt(_))));
    }
}
