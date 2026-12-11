//! Backups (`.dwbackup`), restore and Dash Core compatibility (import and
//! export of dumpwallet, `wallet.dat` and raw key material).
//!
//! Paths cross as strings. Backup passphrases, wallet passphrases and key
//! material are secrets: they arrive as `String`s and are wrapped in
//! `Zeroizing` before anything else touches them (the copy serde decoded
//! them from is a documented limit, G-01 H-01).

use std::path::{Component, Path, PathBuf};

use dw_engine::backup::BackupHeader;
use dw_engine::{
    BackupFailure, BackupInfo, BackupPolicy, CompatFailure, CoreExportFormat,
    CoreMnemonicCompatibility, ExportReport, ExportWarning, ImportReport, KeyMaterial,
    WalletFileKind,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zeroize::Zeroizing;

use super::wallets::ImportOptions;
use crate::dto::{NetworkInfo, mirror_enum};
use crate::error::{AppCode, AppError};
use crate::ipc::commands;
use crate::state::parse_wallet_id;

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

/// A `.dwbackup` file: the wallet it holds and when it was written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub path: String,
    pub wallet_id: String,
    /// UNIX seconds.
    pub created_at: u64,
    pub size_bytes: u64,
    /// Written by the automatic rotation rather than on request.
    pub automatic: bool,
}

impl From<BackupInfo> for BackupSummary {
    fn from(b: BackupInfo) -> Self {
        let BackupInfo {
            path,
            wallet_id,
            created_at,
            size_bytes,
            automatic,
        } = b;
        BackupSummary {
            path: path.to_string_lossy().into_owned(),
            wallet_id: wallet_id.to_string(),
            created_at,
            size_bytes,
            automatic,
        }
    }
}

/// A wallet whose latest automatic backup failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticBackupFailure {
    pub wallet_id: String,
    /// UNIX seconds.
    pub failed_at: u64,
}

/// How many automatic backups to keep per wallet, and where they go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BackupPolicyInfo {
    /// 0..=10; 0 turns automatic backups off.
    pub keep: u32,
    pub directory: String,
}

impl From<BackupPolicy> for BackupPolicyInfo {
    fn from(p: BackupPolicy) -> Self {
        let BackupPolicy { keep, directory } = p;
        BackupPolicyInfo {
            keep,
            directory: directory.to_string_lossy().into_owned(),
        }
    }
}

/// The readable header of a `.dwbackup`: no secrets, nothing decrypted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BackupFileHeader {
    pub format: String,
    pub format_version: u32,
    /// The network's directory name (`mainnet`, `devnet-<name>`, …).
    pub network: String,
    /// UNIX seconds.
    pub created_at: u64,
    /// Lower-case hex wallet ids.
    pub wallet_ids: Vec<String>,
    pub automatic: bool,
    pub app_version: String,
}

impl From<BackupHeader> for BackupFileHeader {
    fn from(h: BackupHeader) -> Self {
        let BackupHeader {
            format,
            format_version,
            network,
            created_at,
            wallet_ids,
            automatic,
            app_version,
        } = h;
        BackupFileHeader {
            format,
            format_version,
            network,
            created_at,
            wallet_ids,
            automatic,
            app_version,
        }
    }
}

/// What a user-chosen file is, detected from its content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WalletFileInfo {
    /// Dash Core `dumpwallet` text.
    DumpWallet {
        /// The network of its keys; `null` when the file has no keys.
        network: Option<NetworkInfo>,
        has_mnemonic: bool,
        has_hd_seed: bool,
        has_xprv: bool,
        /// Loose (non-HD) WIF keys, which an import leaves out.
        loose_key_count: u32,
        script_count: u32,
        label_count: u32,
    },
    /// Dash Core v21+ SQLite descriptor `wallet.dat`.
    WalletDatSqlite {
        encrypted: bool,
        has_mnemonic: bool,
    },
    /// Legacy Berkeley DB `wallet.dat`. `encrypted` is null when the file
    /// is recognised but does not parse.
    WalletDatBdb { encrypted: Option<bool> },
    /// This app's `.dwbackup` (`restoreBackup`).
    DwBackup {
        /// `null` when the backup names a network this build does not know.
        network: Option<NetworkInfo>,
        wallet_count: u32,
        created_at: u64,
        format_version: u32,
    },
    Psbt,
    Unknown,
}

impl From<WalletFileKind> for WalletFileInfo {
    fn from(k: WalletFileKind) -> Self {
        match k {
            WalletFileKind::DumpWallet {
                network,
                has_mnemonic,
                has_hd_seed,
                has_xprv,
                loose_key_count,
                script_count,
                label_count,
            } => WalletFileInfo::DumpWallet {
                network: network.as_ref().map(NetworkInfo::from),
                has_mnemonic,
                has_hd_seed,
                has_xprv,
                loose_key_count,
                script_count,
                label_count,
            },
            WalletFileKind::WalletDatSqlite {
                encrypted,
                has_mnemonic,
            } => WalletFileInfo::WalletDatSqlite {
                encrypted,
                has_mnemonic,
            },
            WalletFileKind::WalletDatBdb { encrypted } => {
                WalletFileInfo::WalletDatBdb { encrypted }
            }
            WalletFileKind::DwBackup {
                network,
                wallet_count,
                created_at,
                format_version,
            } => WalletFileInfo::DwBackup {
                network: network.as_ref().map(NetworkInfo::from),
                wallet_count,
                created_at,
                format_version,
            },
            WalletFileKind::Psbt => WalletFileInfo::Psbt,
            WalletFileKind::Unknown => WalletFileInfo::Unknown,
        }
    }
}

/// Raw key material for "Import from hdseed, xprv or listdescriptors". A
/// secret: it is wrapped in `Zeroizing` on conversion and never printed.
#[derive(Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum KeyMaterialInput {
    /// A BIP32 seed, 16 to 64 bytes, as hex (dashd `dumphdinfo` `hdseed`).
    HdSeed { seed_hex: String },
    /// The master extended private key, base58.
    Xprv { xprv: String },
    /// dashd `listdescriptors true` JSON.
    Descriptors { json: String },
}

impl std::fmt::Debug for KeyMaterialInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kind = match self {
            KeyMaterialInput::HdSeed { .. } => "HdSeed",
            KeyMaterialInput::Xprv { .. } => "Xprv",
            KeyMaterialInput::Descriptors { .. } => "Descriptors",
        };
        write!(f, "KeyMaterialInput::{kind}(<redacted>)")
    }
}

impl KeyMaterialInput {
    fn into_engine(self) -> Result<KeyMaterial, AppError> {
        Ok(match self {
            KeyMaterialInput::HdSeed { seed_hex } => {
                let seed_hex = Zeroizing::new(seed_hex);
                let seed = hex::decode(seed_hex.trim())
                    .map_err(|_| AppError::invalid_argument("the HD seed is not hex"))?;
                KeyMaterial::HdSeed(Zeroizing::new(seed))
            }
            KeyMaterialInput::Xprv { xprv } => {
                KeyMaterial::Xprv(Zeroizing::new(xprv.into_bytes()))
            }
            KeyMaterialInput::Descriptors { json } => {
                KeyMaterial::Descriptors(Zeroizing::new(json.into_bytes()))
            }
        })
    }
}

/// The wallet an import registered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CoreImportReport {
    pub wallet_id: String,
    pub labels_imported: u32,
    pub labels_not_imported: u32,
    pub keys_not_imported: u32,
    pub scripts_not_imported: u32,
    /// The seed was derived with Dash Core's BIP39 rules.
    pub core_compat_seed: bool,
}

impl From<ImportReport> for CoreImportReport {
    fn from(r: ImportReport) -> Self {
        let ImportReport {
            wallet_id,
            labels_imported,
            labels_not_imported,
            keys_not_imported,
            scripts_not_imported,
            core_compat_seed,
        } = r;
        CoreImportReport {
            wallet_id: wallet_id.to_string(),
            labels_imported,
            labels_not_imported,
            keys_not_imported,
            scripts_not_imported,
            core_compat_seed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CoreExportFormatName {
    /// `dumpwallet` text.
    DumpWallet,
    /// `importdescriptors` JSON.
    ImportDescriptorsJson,
    /// SQLite descriptor `wallet.dat`.
    WalletDat,
}

mirror_enum!(CoreExportFormatName => CoreExportFormat { DumpWallet, ImportDescriptorsJson, WalletDat });

mirror_enum!(CoreExportFormat => CoreExportFormatName { DumpWallet, ImportDescriptorsJson, WalletDat });

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CoreExportWarningName {
    MnemonicNotCoreCompatible,
    CoinJoinAccountNotScannedByLegacyCore,
}

mirror_enum!(ExportWarning => CoreExportWarningName {
    MnemonicNotCoreCompatible, CoinJoinAccountNotScannedByLegacyCore
});

/// What an export to Dash Core wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CoreExportReport {
    pub path: String,
    pub format: CoreExportFormatName,
    pub key_count: u32,
    pub warnings: Vec<CoreExportWarningName>,
}

impl From<ExportReport> for CoreExportReport {
    fn from(r: ExportReport) -> Self {
        let ExportReport {
            path,
            format,
            key_count,
            warnings,
        } = r;
        CoreExportReport {
            path: path.to_string_lossy().into_owned(),
            format: format.into(),
            key_count,
            warnings: warnings.into_iter().map(Into::into).collect(),
        }
    }
}

/// Whether Dash Core can rebuild the wallet from its phrase.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CoreMnemonicCheck {
    pub core_compatible: bool,
    pub warnings: Vec<CoreExportWarningName>,
}

impl From<CoreMnemonicCompatibility> for CoreMnemonicCheck {
    fn from(c: CoreMnemonicCompatibility) -> Self {
        let CoreMnemonicCompatibility {
            core_compatible,
            warnings,
        } = c;
        CoreMnemonicCheck {
            core_compatible,
            warnings: warnings.into_iter().map(Into::into).collect(),
        }
    }
}

/// A secret the renderer sent, as the bytes the engine takes.
fn secret_bytes(s: Option<String>) -> Option<Zeroizing<Vec<u8>>> {
    s.map(|s| Zeroizing::new(s.into_bytes()))
}

/// Maximum byte length of a backup or Dash Core export file name.
const MAX_BACKUP_FILE_NAME_BYTES: usize = 200;

/// Resolves `file_name` to a file directly inside `dir`: a bare file name
/// only — non-empty, no path separators (`/` or `\`), no drive or alternate
/// data stream colon, no control characters, no `.` or `..` (or leading/trailing
/// dot or whitespace), at most 200 bytes, and parsed as a single
/// `Component::Normal`.
fn backup_destination(dir: &Path, file_name: &str) -> Result<PathBuf, AppError> {
    if file_name.is_empty()
        || file_name.len() > MAX_BACKUP_FILE_NAME_BYTES
        || file_name.trim() != file_name
        || file_name.starts_with('.')
        || file_name.ends_with('.')
        || file_name.contains(['/', '\\', ':', '\0'])
        || file_name.chars().any(char::is_control)
    {
        return Err(AppError::invalid_argument(
            "fileName must be a bare file name without path separators",
        ));
    }
    let mut components = Path::new(file_name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(dir.join(file_name)),
        _ => Err(AppError::invalid_argument(
            "fileName must be a bare file name without path separators",
        )),
    }
}

/// Creates the session's backup directory (0700 on Unix) when missing, so a
/// manual backup or Dash Core export works before the first automatic backup
/// has run (or when automatic backups are off), and refuses it, with
/// `unwritable`'s error, unless it is the folder itself: a symlink or
/// junction there would send the file somewhere else.
async fn prepare_backup_directory(
    session: &dw_engine::NetworkSession,
    unwritable: fn(String) -> dw_engine::EngineError,
) -> Result<(), AppError> {
    let data_dir = session.data_dir().to_path_buf();
    let dir = session.backup_directory();
    let prepared = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let name = dir.display();
        let linked = || {
            format!(
                "{name} is a link; backups and exports are written only to the wallet's own folder"
            )
        };
        let is_link = |meta: &std::fs::Metadata| meta.file_type().is_symlink();
        if std::fs::symlink_metadata(&dir).is_ok_and(|meta| is_link(&meta)) {
            return Err(linked());
        }
        dw_fs::create_owned_dir(&data_dir, Path::new(dw_engine::backup::BACKUP_DIR))
            .map_err(|e| format!("{name}: {e}"))?;
        let meta = std::fs::symlink_metadata(&dir).map_err(|e| format!("{name}: {e}"))?;
        if is_link(&meta) {
            return Err(linked());
        }
        if !meta.is_dir() {
            return Err(format!("{name} is not a directory"));
        }
        Ok(())
    })
    .await
    .map_err(dw_engine::EngineError::from)?;
    prepared.map_err(|e| unwritable(e).into())
}

commands! {
    /// dash-qt "Backup Wallet" (QT-110): writes a `.dwbackup` of the wallet
    /// to `fileName` inside the session's backup directory (bare file name
    /// only, never over an existing file). Encrypted vault: the file is
    /// wrapped with the vault's passphrase slot and needs the vault unlocked;
    /// `backupPassphrase` must be `null` (`invalid_argument` otherwise).
    /// Unencrypted vault: `backupPassphrase` is required
    /// (`backup.passphrase_required`), must not be empty, and wraps the
    /// file. Watch-only wallets have nothing to back up (`not_implemented`).
    #[facade("NetworkSession::backup_wallet")]
    fn backup_wallet(
        state,
        wallet_id: String,
        file_name: String,
        backup_passphrase: Option<String>,
    ) -> BackupSummary {
        let passphrase = secret_bytes(backup_passphrase);
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        if crate::api::vault::device_protected(&state, &session).await {
            return Err(AppError::app(
                AppCode::DeviceProtectedBackup,
                "a device-protected wallet's backup would open only on this device",
            ));
        }
        let dest = backup_destination(&session.backup_directory(), &file_name)?;
        prepare_backup_directory(&session, |e| BackupFailure::DestinationUnwritable(e).into()).await?;
        let summary: BackupSummary = session.backup_wallet(id, dest, passphrase).await?.into();
        #[cfg(mobile)]
        share_written(&state, &summary.path).await;
        Ok(summary)
    }

    /// Restores the wallets of a `.dwbackup`: verifies it, stores each
    /// wallet's secrets under this vault's key and registers it. Returns
    /// the wallet ids. `passphrase` is the one that wrapped the file (the
    /// backing-up vault's passphrase, or its backup passphrase).
    #[facade("NetworkSession::restore_backup")]
    fn restore_backup(state, path: String, passphrase: Option<String>) -> Vec<String> {
        let passphrase = secret_bytes(passphrase);
        let session = state.session().await?;
        let ids = session.restore_backup(PathBuf::from(path), passphrase).await?;
        Ok(ids.into_iter().map(|id| id.to_string()).collect())
    }

    /// Automatic backups of a wallet (every wallet when `walletId` is
    /// `null`), newest first.
    #[facade("NetworkSession::automatic_backups")]
    fn automatic_backups(state, wallet_id: Option<String>) -> Vec<BackupSummary> {
        let id = wallet_id.as_deref().map(parse_wallet_id).transpose()?;
        let backups = state.session().await?.automatic_backups(id).await?;
        Ok(backups.into_iter().map(Into::into).collect())
    }

    /// Wallets whose latest automatic backup failed, and when. A wallet's
    /// entry goes when one succeeds, when automatic backups are turned off
    /// and with the wallet.
    #[facade("NetworkSession::automatic_backup_failures")]
    fn automatic_backup_failures(state) -> Vec<AutomaticBackupFailure> {
        let failures = state.session().await?.automatic_backup_failures().await?;
        Ok(failures
            .into_iter()
            .map(|(id, failed_at)| AutomaticBackupFailure {
                wallet_id: id.to_string(),
                failed_at,
            })
            .collect())
    }

    /// The directory of the network's automatic backups.
    #[facade("NetworkSession::backup_directory")]
    fn backup_directory(state) -> String {
        let dir = state.session().await?.backup_directory();
        Ok(dir.to_string_lossy().into_owned())
    }

    /// Shows the network's automatic-backup folder in the system file
    /// manager (Settings ▸ Backups ▸ Show folder). The folder is the
    /// session's own, never an argument; one not written yet is refused.
    #[facade()]
    fn open_backup_directory(state) -> () {
        let dir = state.session().await?.backup_directory();
        // The folder check and the opener both touch the disk: off the async runtime. Only a folder
        // that isn't there is "missing"; one that can't be read is a failed open.
        tauri::async_runtime::spawn_blocking(move || match std::fs::metadata(&dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(AppError::app(AppCode::BackupFolderMissing, "no backup folder yet".to_string()))
            }
            Err(e) => Err(AppError::app(AppCode::FolderOpen, e.to_string())),
            Ok(m) if !m.is_dir() => Err(AppError::app(AppCode::FolderOpen, "the backup path is not a folder".to_string())),
            // Detached: the file manager can outlive this command.
            Ok(_) => crate::shell::open_detached(&dir).map_err(|e| AppError::app(AppCode::FolderOpen, e.to_string())),
        })
        .await
        .map_err(|e| AppError::app(AppCode::FolderOpen, e.to_string()))?
    }

    /// How many automatic backups are kept per wallet, and where.
    #[facade("NetworkSession::backup_policy")]
    fn backup_policy(state) -> BackupPolicyInfo {
        // A settings read through the app database's single connection,
        // which a long write may hold.
        let session = state.session().await?;
        let policy = tokio::task::spawn_blocking(move || session.backup_policy())
            .await
            .map_err(dw_engine::EngineError::from)??;
        Ok(policy.into())
    }

    /// Sets how many automatic backups to keep per wallet (0..=10) and
    /// deletes the oldest beyond it.
    #[facade("NetworkSession::set_backup_policy")]
    fn set_backup_policy(state, keep: u32) -> BackupPolicyInfo {
        Ok(state.session().await?.set_backup_policy(keep).await?.into())
    }

    /// Reads a `.dwbackup`'s header: which wallets and network it holds.
    /// Decrypts nothing and opens no session.
    #[facade("dw_engine::backup::read_header")]
    fn read_backup_header(state, path: String) -> BackupFileHeader {
        if path.is_empty() {
            return Err(AppError::invalid_argument("empty path"));
        }
        let path = PathBuf::from(path);
        let header = tokio::task::spawn_blocking(move || dw_engine::backup::read_header(&path))
            .await
            .map_err(dw_engine::EngineError::from)??;
        Ok(header.into())
    }

    /// Detects what a user-chosen file is from its content, not its
    /// extension. Reads what detection needs and decrypts nothing; opens no
    /// session.
    #[facade("Engine::inspect_wallet_file")]
    fn inspect_wallet_file(state, path: String) -> WalletFileInfo {
        if path.is_empty() {
            return Err(AppError::invalid_argument("empty path"));
        }
        let engines = state.engine.clone();
        let kind = engines
            .wait()
            .await?
            .inspect_wallet_file(PathBuf::from(path))
            .await?;
        Ok(kind.into())
    }

    /// Imports a Dash Core `dumpwallet` file: rebuilds the HD wallet from
    /// its header, carries the labels into the address book and reports the
    /// loose keys left out.
    #[facade("NetworkSession::import_dump_wallet")]
    fn import_dump_wallet(
        state,
        path: String,
        options: ImportOptions,
    ) -> CoreImportReport {
        let session = state.session().await?;
        Ok(session
            .import_dump_wallet(PathBuf::from(path), options.into())
            .await?
            .into())
    }

    /// Restores from a Dash Core `wallet.dat` (SQLite descriptor wallets
    /// and legacy Berkeley DB). `walletPassphrase` opens an encrypted file.
    #[facade("NetworkSession::import_wallet_dat")]
    fn import_wallet_dat(
        state,
        path: String,
        wallet_passphrase: Option<String>,
        options: ImportOptions,
    ) -> CoreImportReport {
        let passphrase = secret_bytes(wallet_passphrase);
        let session = state.session().await?;
        Ok(session
            .import_wallet_dat(PathBuf::from(path), passphrase, options.into())
            .await?
            .into())
    }

    /// Imports a wallet from an HD seed, xprv or `listdescriptors true`
    /// JSON.
    #[facade("NetworkSession::import_key_material")]
    fn import_key_material(
        state,
        material: KeyMaterialInput,
        options: ImportOptions,
    ) -> CoreImportReport {
        let material = material.into_engine()?;
        let session = state.session().await?;
        Ok(session.import_key_material(material, options.into()).await?.into())
    }

    /// Whether "phrase + passphrase + `upgradetohd`" in dash-qt rebuilds
    /// the wallet. Needs the data key (unlocked or unencrypted vault).
    #[facade("NetworkSession::core_mnemonic_compatibility")]
    fn core_mnemonic_compatibility(state, wallet_id: String) -> CoreMnemonicCheck {
        let id = parse_wallet_id(&wallet_id)?;
        Ok(state.session().await?.core_mnemonic_compatibility(id).await?.into())
    }

    /// Writes the wallet for dash-qt to `fileName` inside the session's backup
    /// directory (bare file name only, mode 0600, never over an existing
    /// file). The file holds private keys: needs a `revealSecret` grant for
    /// the wallet (`grantId`), redeemed after the checks.
    #[facade("NetworkSession::export_for_core")]
    fn export_for_core(
        state,
        wallet_id: String,
        format: CoreExportFormatName,
        file_name: String,
        grant_id: String,
    ) -> CoreExportReport {
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        let dest = backup_destination(&session.backup_directory(), &file_name)?;
        prepare_backup_directory(&session, |e| CompatFailure::DestinationUnwritable(e).into()).await?;
        #[cfg(mobile)]
        let written = dest.clone();
        let report = session
            .export_for_core(id, format.into(), dest, grant_id)
            .await?
            .into();
        // The file holds private keys and a phone's user cannot see or
        // delete it inside the app: it goes once the share sheet closed.
        #[cfg(mobile)]
        {
            share_written(&state, &written.to_string_lossy()).await;
            let _ = std::fs::remove_file(&written);
        }
        Ok(report)
    }
}

/// On a phone the backup directory is inside the app, out of the user's
/// reach: a file written there is also handed to the share sheet, so the
/// user keeps a copy where they choose. Cancelling it keeps the file in the
/// app's own backups; a share that fails is logged, the export stands.
#[cfg(mobile)]
async fn share_written(state: &crate::state::AppState, path: &str) {
    let path = std::path::PathBuf::from(path);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let data = match tauri::async_runtime::spawn_blocking(move || std::fs::read(path)).await {
        Ok(Ok(data)) => data,
        _ => return eprintln!("dw-app: the written export could not be read to share"),
    };
    if let Err(e) = crate::api::device::share_file(state, &name, &data).await {
        eprintln!("dw-app: share of the export: {}", e.code_str());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_material_decodes_by_kind_and_never_prints() {
        let seed: KeyMaterialInput =
            serde_json::from_str(r#"{"kind":"hdSeed","seedHex":"00ff10"}"#).unwrap();
        assert!(!format!("{seed:?}").contains("00ff10"));
        match seed.into_engine().unwrap() {
            KeyMaterial::HdSeed(s) => assert_eq!(&s[..], [0x00, 0xff, 0x10]),
            _ => panic!("not a seed"),
        }
        let xprv: KeyMaterialInput =
            serde_json::from_str(r#"{"kind":"xprv","xprv":"xprv9s21"}"#).unwrap();
        assert!(!format!("{xprv:?}").contains("xprv9s21"));
        match xprv.into_engine().unwrap() {
            KeyMaterial::Xprv(x) => assert_eq!(&x[..], b"xprv9s21"),
            _ => panic!("not an xprv"),
        }
        let json: KeyMaterialInput =
            serde_json::from_str(r#"{"kind":"descriptors","json":"{}"}"#).unwrap();
        assert!(matches!(
            json.into_engine().unwrap(),
            KeyMaterial::Descriptors(_)
        ));
        let bad: KeyMaterialInput =
            serde_json::from_str(r#"{"kind":"hdSeed","seedHex":"zz"}"#).unwrap();
        let err = bad.into_engine().err().expect("not hex");
        assert_eq!(err.code_str(), "invalid_argument");
        assert!(!err.to_string().contains("zz"));
    }

    #[test]
    fn import_options_default_when_left_out() {
        let o: ImportOptions = serde_json::from_str("{}").unwrap();
        assert_eq!(
            dw_engine::ImportOptions::from(o),
            dw_engine::ImportOptions::default()
        );
        let o: ImportOptions =
            serde_json::from_str(r#"{"birthHeight":0,"coreCompat":true,"lookahead":1000}"#)
                .unwrap();
        let o = dw_engine::ImportOptions::from(o);
        assert_eq!(o.birth_height, Some(0));
        assert!(o.core_compat);
        assert_eq!(o.lookahead, Some(1000));
    }

    #[test]
    fn passphrases_become_zeroizing_bytes() {
        assert!(secret_bytes(None).is_none());
        assert_eq!(&secret_bytes(Some("pässword".into())).unwrap()[..], "pässword".as_bytes());
    }

    #[test]
    fn wallet_file_kinds_are_tagged() {
        let json = serde_json::to_value(WalletFileInfo::from(WalletFileKind::WalletDatSqlite {
            encrypted: true,
            has_mnemonic: false,
        }))
        .unwrap();
        assert_eq!(json["kind"], "walletDatSqlite");
        assert_eq!(json["hasMnemonic"], false);
        let json = serde_json::to_value(WalletFileInfo::from(WalletFileKind::DwBackup {
            network: Some(dw_engine::DashNetwork::Testnet),
            wallet_count: 2,
            created_at: 9,
            format_version: 1,
        }))
        .unwrap();
        assert_eq!(json["kind"], "dwBackup");
        assert_eq!(json["network"]["dirName"], "testnet");
        assert_eq!(json["walletCount"], 2);
        let json = serde_json::to_value(WalletFileInfo::from(WalletFileKind::Psbt)).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "psbt" }));
    }

    #[test]
    fn a_backup_header_keeps_every_field() {
        let h = BackupFileHeader::from(BackupHeader {
            format: "dwbackup".into(),
            format_version: 1,
            network: "devnet-x".into(),
            created_at: 7,
            wallet_ids: vec!["aa".into()],
            automatic: true,
            app_version: "0.1".into(),
        });
        let json = serde_json::to_value(&h).unwrap();
        assert_eq!(json["walletIds"][0], "aa");
        assert_eq!(json["appVersion"], "0.1");
        assert_eq!(json["formatVersion"], 1);
    }

    #[test]
    fn backup_destination_allows_only_bare_file_names() {
        let dir = Path::new("/data/regtest/backups");
        assert_eq!(
            backup_destination(dir, "Main-2026-10-06-09-05-00.dwbackup").unwrap(),
            dir.join("Main-2026-10-06-09-05-00.dwbackup")
        );
        assert_eq!(
            backup_destination(dir, "Main-2026-10-06-09-05-00-dumpwallet.txt").unwrap(),
            dir.join("Main-2026-10-06-09-05-00-dumpwallet.txt")
        );
        let longest = "é".repeat(MAX_BACKUP_FILE_NAME_BYTES / 2);
        assert!(backup_destination(dir, &longest).is_ok());
        assert!(backup_destination(dir, "\u{feff}x.dwbackup").is_ok());
        let too_long = "a".repeat(MAX_BACKUP_FILE_NAME_BYTES + 1);
        let too_long_unicode = "é".repeat(MAX_BACKUP_FILE_NAME_BYTES / 2 + 1);
        for bad in [
            "",
            " ",
            ".",
            "..",
            ".hidden.dwbackup",
            "trailing.",
            " leading.dwbackup",
            "trailing.dwbackup ",
            "../outside.dwbackup",
            "..\\outside.dwbackup",
            "sub/file.dwbackup",
            "sub\\file.dwbackup",
            "/tmp/abs.dwbackup",
            "/data/regtest/backups/abs.dwbackup",
            "C:\\Windows\\evil.dwbackup",
            "C:evil.dwbackup",
            "file:stream.dwbackup",
            "bad\0name.dwbackup",
            "bad\nname.dwbackup",
            too_long.as_str(),
            too_long_unicode.as_str(),
            "x\u{85}",
            "x\u{80}y.dwbackup",
            "x\u{3000}",
            "\u{2028}x.dwbackup",
        ] {
            let err = backup_destination(dir, bad).unwrap_err();
            assert_eq!(err.code_str(), "invalid_argument", "accepted {bad:?}");
        }
    }
}
