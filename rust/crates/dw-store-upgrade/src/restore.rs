//! Restore on restart (R3-RESTORE-DESIGN-v2.md rev 2.1, Q92 v2.1). The user's
//! request is a marker; the next start, before any store opens, copies the
//! live set into `after-upgrade-<UTC>/` and verifies it (D1), stages the
//! before set, writes the money-gate mark and the journal, then renames each
//! staged store over its live file, wallet.sqlite last (D2). A journal makes
//! every stop point resumable; files another build wrote in between are
//! copied into a new `during-restore-<UTC>/` before anything live changes
//! (V1). Once the wallet is replaced (S4), what another build wrote is kept
//! live. Before the journal, a failure removes only the dirs this attempt
//! recorded (92-4).

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::SystemTime;

use dashcore::{OutPoint, Txid};
use key_wallet::managed_account::transaction_record::TransactionRecord;

use crate::error::{Result, StoreUpgradeError};
use crate::fsx::{self, fault};
use crate::snapshot::{self, SIDE_SUFFIXES, STORE_FILES, SnapshotInfo, UPGRADE_BACKUPS_DIR};
use crate::sql::sha256_file;
use crate::token::PersisterOpened;

/// The user's request, written by [`request_restore`].
pub const RESTORE_REQUESTED: &str = "RESTORE-REQUESTED";
/// The journal: present from just before the first replace until the
/// restore is complete.
pub const RESTORE_JOURNAL: &str = "RESTORE-IN-PROGRESS";
/// The money gate's mark (M3-UX), with both sets' pending payments
/// (Q89 §3 option 2). Set before the first replace; cleared by the engine.
pub const RESTORED_MARK: &str = "RESTORED";
/// The paths an attempt creates before its journal (design §3).
pub const RESTORE_ATTEMPT: &str = "RESTORE-ATTEMPT";
/// Written into each dir of an attempt whose cleanup failed.
pub const SAFE_TO_DELETE: &str = "INCOMPLETE-SAFE-TO-DELETE.txt";
/// What a resume moved into its `during-restore-<UTC>/`, and why.
pub const KEPT: &str = "KEPT.txt";
pub(crate) const AFTER_PREFIX: &str = "after-upgrade";
pub(crate) const DURING_PREFIX: &str = "during-restore";
pub(crate) const STAGING_PREFIX: &str = "restore-staging";
const REQUEST_HEADER: &str = "dw-store-upgrade restore-request";
const JOURNAL_HEADER: &str = "dw-store-upgrade restore-journal";
const ATTEMPT_HEADER: &str = "dw-store-upgrade restore-attempt";
const MARK_HEADER: &str = "dw-store-upgrade restored";
const FORMAT: u32 = 1;

/// The journal's record that the caller's [`HoldCheck`] passed before
/// the attempt's first replace.
const HOLDS_CHECKED: &str = "holds checked core v1";
const LEGACY_HOLDS_CHECKED: &str = "holds checked";

/// The caller's check of the live stores, before a requested restore
/// replaces or removes any of them: `Err` (why) when one keeps a hold the
/// before set would not, or can't be read. It runs once per attempt,
/// before anything is written. A resume without a current check evaluates
/// the verified after-upgrade stores against the same snapshot.
pub type HoldCheck<'a> = &'a dyn Fn(&Path, &SnapshotInfo) -> std::result::Result<(), String>;

/// D2: the replace order; wallet.sqlite is always last.
const REPLACE_ORDER: [&str; 4] = [
    "app.sqlite",
    "dispatch.sqlite",
    "shielded.sqlite",
    "wallet.sqlite",
];

/// Lock files of stores that may be open in this or another process.
const STORE_LOCKS: [&str; 2] = ["app.sqlite.lock", "shielded.sqlite.lock"];

/// What a resume does when the live wallet.sqlite is already the before
/// file and another build has written since (S4, design §4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum S4Policy {
    /// Refuse with `RestoreIncomplete{S4OldBuildWrote}`; nothing moves.
    Refuse,
    /// Keep whatever is live, side files included; finish without moving.
    KeepLive,
}

/// The one S4 switch: KeepLive, the shipped default (Q92 v2.1, 92-1). Side
/// files are never moved at S4 in either mode. A live set outside the before
/// lineage is refused in both modes, with [`keep_current_files`] as the way
/// out.
pub const S4_POLICY: S4Policy = S4Policy::KeepLive;

fn s4_policy() -> S4Policy {
    #[cfg(test)]
    if let Some(p) = S4_FOR_TEST.with(|p| p.get()) {
        return p;
    }
    S4_POLICY
}

/// Why a requested restore was refused before anything moved
/// (`storeUpgrade.restore.refused.*`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalCause {
    MissingBackup,
    MismatchedBackup,
    GarbledMarker,
}

impl std::fmt::Display for RefusalCause {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::MissingBackup => "the before-upgrade backup is missing",
            Self::MismatchedBackup => "the before-upgrade backup does not match the request",
            Self::GarbledMarker => "the restore request is unreadable or from another build",
        })
    }
}

/// Why a restore stopped (`storeUpgrade.restore.incomplete.*`, or
/// `restore.notStarted.*` before the journal).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IncompleteCause {
    DiskFull,
    PermissionDenied,
    FileVanished,
    /// S4 under [`S4Policy::Refuse`]: the wallet was already replaced and
    /// another build wrote since.
    S4OldBuildWrote,
    /// S4 with a live set outside the before lineage (Q92 v2.1 S4-2):
    /// nothing moves; [`keep_current_files`] keeps it as it is.
    S4OtherLineage,
    /// The caller's [`HoldCheck`] found, before anything moved, a hold the
    /// live stores keep that the restore would replace, or could not read
    /// them: the request stays, nothing moves.
    HoldsOpen,
    /// An older journal could not pass the current hold check on its
    /// verified after-upgrade stores: the resume is refused.
    HoldsUnchecked,
    Other,
}

impl IncompleteCause {
    pub fn of(e: &io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::DiskFull,
            io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
                Self::PermissionDenied
            }
            io::ErrorKind::NotFound => Self::FileVanished,
            _ => Self::Other,
        }
    }
}

impl std::fmt::Display for IncompleteCause {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::DiskFull => "disk full",
            Self::PermissionDenied => "permission denied",
            Self::FileVanished => "a file vanished",
            Self::S4OldBuildWrote => "another build wrote to the restored wallet data",
            Self::S4OtherLineage => "the wallet data in place is not the restored wallet data",
            Self::HoldsOpen => "the wallet data in place holds a payment the restore would lose",
            Self::HoldsUnchecked => "the restore began without checking for payments it would lose",
            Self::Other => "file system error",
        })
    }
}

/// A completed restore.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestoreInfo {
    pub snapshot_dir: PathBuf,
    /// The verified copy of the replaced set.
    pub after_dir: PathBuf,
    /// Files another build wrote or recreated mid-restore, if any.
    pub during_dirs: Vec<PathBuf>,
    /// Finished from a journal left by an earlier start.
    pub resumed: bool,
    /// S4 under [`S4Policy::KeepLive`]: finished keeping what was live.
    pub kept_live: bool,
}

/// One pending payment of either store set: its txid and the wallet coins it
/// spends (Q89 §3 option 2: the engine holds these inputs).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingPayment {
    /// Legacy mark entries did not name the wallet.
    pub wallet: Option<[u8; 32]>,
    pub txid: Txid,
    pub inputs: Vec<OutPoint>,
}

/// The money gate's mark.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestoredMark {
    pub pending: Vec<PendingPayment>,
}

/// What [`pending_restore`] found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingRestore {
    Requested,
    InProgress,
}

fn root(network_dir: &Path) -> PathBuf {
    snapshot::backups_dir(network_dir)
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Whether a restore is requested or part-done in `network_dir`.
pub fn pending_restore(network_dir: &Path) -> io::Result<Option<PendingRestore>> {
    let root = root(network_dir);
    fsx::check_private_dir(&root)?;
    if exists(&root.join(RESTORE_JOURNAL)) {
        return Ok(Some(PendingRestore::InProgress));
    }
    match fs::symlink_metadata(root.join(RESTORE_REQUESTED)) {
        Ok(_) => Ok(Some(PendingRestore::Requested)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) fn refuse_if_restore_pending(network_dir: &Path) -> Result<()> {
    match pending_restore(network_dir) {
        Ok(None) => Ok(()),
        Ok(Some(_)) => Err(StoreUpgradeError::RestorePending {
            dir: network_dir.to_path_buf(),
        }),
        Err(e) => Err(StoreUpgradeError::io("read the restore marker", true)(e)),
    }
}

fn valid_dir_name(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix)
        .and_then(|r| r.strip_prefix('-'))
        .is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Record the user's "Restart and restore": the marker names `snapshot`'s
/// directory and manifest sha256. Writes nothing else; the restore runs at
/// the next start. Refused while a restore is replacing files: that one can
/// only be finished, and finishing it would drop a new request unread.
pub fn request_restore(network_dir: &Path, snapshot: &SnapshotInfo) -> Result<()> {
    if pending_restore(network_dir)
        .map_err(StoreUpgradeError::io("read the restore marker", true))?
        == Some(PendingRestore::InProgress)
    {
        return Err(incomplete_other(
            "the restore has begun replacing files and can only be finished".into(),
        ));
    }
    let root = root(network_dir);
    let invalid = || StoreUpgradeError::SnapshotInvalid {
        dir: snapshot.dir().to_path_buf(),
        detail: "not a completed snapshot in this directory's upgrade-backups".into(),
    };
    fsx::check_private_dir(snapshot.dir()).map_err(|_| invalid())?;
    let in_root =
        snapshot.dir().parent().and_then(|p| p.canonicalize().ok()) == root.canonicalize().ok();
    let name = file_name_of(snapshot.dir());
    if !in_root || !valid_dir_name(&name, snapshot::BEFORE_PREFIX) {
        return Err(invalid());
    }
    let on_disk = snapshot::read_snapshot(snapshot.dir(), true).map_err(|_| invalid())?;
    if on_disk.manifest_sha256() != snapshot.manifest_sha256() {
        return Err(invalid());
    }
    let text = format!(
        "{REQUEST_HEADER}\nformat {FORMAT}\nsnapshot {name}\nmanifest {}\n",
        snapshot.manifest_sha256()
    );
    fsx::write_durable(&root.join(RESTORE_REQUESTED), text.as_bytes())
        .map_err(StoreUpgradeError::io("write the restore request", true))
}

struct Request {
    snapshot: String,
    manifest: String,
}

fn parse_request(text: &str) -> Option<Request> {
    let mut lines = text.lines();
    if lines.next()? != REQUEST_HEADER || lines.next()? != format!("format {FORMAT}") {
        return None;
    }
    let snapshot = lines.next()?.strip_prefix("snapshot ")?.to_string();
    let manifest = lines.next()?.strip_prefix("manifest ")?.to_string();
    if lines.next().is_some()
        || !valid_dir_name(&snapshot, snapshot::BEFORE_PREFIX)
        || manifest.len() != 64
    {
        return None;
    }
    Some(Request { snapshot, manifest })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct StoreEntry {
    name: String,
    before: Option<String>,
    after: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Journal {
    snapshot: String,
    manifest: String,
    staging: String,
    after: String,
    holds_checked: bool,
    stores: Vec<StoreEntry>,
}

fn render_journal(j: &Journal) -> String {
    let mut s = format!(
        "{JOURNAL_HEADER}\nformat {FORMAT}\nsnapshot {}\nmanifest {}\nstaging {}\nafter {}\n",
        j.snapshot, j.manifest, j.staging, j.after
    );
    if j.holds_checked {
        s += HOLDS_CHECKED;
        s.push('\n');
    }
    for e in &j.stores {
        s += &format!(
            "store {} before {} after {}\n",
            e.name,
            e.before.as_deref().unwrap_or("-"),
            e.after.as_deref().unwrap_or("-")
        );
    }
    s
}

fn parse_journal(text: &str) -> Option<Journal> {
    let mut lines = text.lines();
    if lines.next()? != JOURNAL_HEADER || lines.next()? != format!("format {FORMAT}") {
        return None;
    }
    let mut field = |key: &str| {
        lines
            .next()?
            .strip_prefix(key)?
            .strip_prefix(' ')
            .map(str::to_string)
    };
    let snapshot = field("snapshot")?;
    let manifest = field("manifest")?;
    let staging = field("staging")?;
    let after = field("after")?;
    let mut lines = lines.peekable();
    let holds_checked = lines.next_if_eq(&HOLDS_CHECKED).is_some();
    if !holds_checked {
        lines.next_if_eq(&LEGACY_HOLDS_CHECKED);
    }
    let mut stores = Vec::new();
    for line in lines {
        let parts: Vec<&str> = line.split(' ').collect();
        let ["store", name, "before", before, "after", after] = parts[..] else {
            return None;
        };
        let opt = |v: &str| (v != "-").then(|| v.to_string());
        stores.push(StoreEntry {
            name: name.into(),
            before: opt(before),
            after: opt(after),
        });
    }
    let names: Vec<&str> = stores.iter().map(|e| e.name.as_str()).collect();
    let ok = valid_dir_name(&snapshot, snapshot::BEFORE_PREFIX)
        && valid_dir_name(&staging, STAGING_PREFIX)
        && valid_dir_name(&after, AFTER_PREFIX)
        && names == REPLACE_ORDER;
    ok.then_some(Journal {
        snapshot,
        manifest,
        staging,
        after,
        holds_checked,
        stores,
    })
}

/// The startup entry for a pending restore: resume a journal, run a
/// requested restore once `holds` passed, or do nothing. Runs before any
/// store opens in the process (F4-a, Q86 (f)).
pub fn run_pending_restore(
    network_dir: &Path,
    now: SystemTime,
    holds: HoldCheck<'_>,
) -> Result<Option<RestoreInfo>> {
    let pending = pending_restore(network_dir)
        .map_err(StoreUpgradeError::io("read the restore marker", true))?;
    let Some(pending) = pending else {
        return Ok(None);
    };
    let _locks = gates(network_dir)?;
    sweep_keep_scratch(&root(network_dir));
    match pending {
        PendingRestore::InProgress => resume(network_dir, now, holds).map(Some),
        PendingRestore::Requested => {
            let snapshot = verify_request(network_dir).map_err(|c| refuse(network_dir, c))?;
            fresh(network_dir, &snapshot, now, holds).map(Some)
        }
    }
}

/// Run the restore the request names: the verified `snapshot` back in, the
/// replaced set kept in `upgrade-backups/after-upgrade-<UTC>/`. Reachable
/// only through a request naming `snapshot`.
pub fn restore(
    network_dir: &Path,
    snapshot: &SnapshotInfo,
    now: SystemTime,
    holds: HoldCheck<'_>,
) -> Result<RestoreInfo> {
    let _locks = gates(network_dir)?;
    let pending = pending_restore(network_dir)
        .map_err(StoreUpgradeError::io("read the restore marker", true))?;
    if pending != Some(PendingRestore::Requested) {
        return Err(StoreUpgradeError::SnapshotInvalid {
            dir: snapshot.dir().to_path_buf(),
            detail: "no restore was requested".into(),
        });
    }
    let verified = verify_request(network_dir).map_err(|c| refuse(network_dir, c))?;
    if verified.manifest_sha256() != snapshot.manifest_sha256()
        || verified.dir().file_name() != snapshot.dir().file_name()
    {
        return Err(refuse(network_dir, RefusalCause::MismatchedBackup));
    }
    fresh(network_dir, &verified, now, holds)
}

/// Read the request and the snapshot it names, every file checked against
/// the manifest.
fn verify_request(network_dir: &Path) -> std::result::Result<SnapshotInfo, RefusalCause> {
    let root = root(network_dir);
    let text = fs::read(root.join(RESTORE_REQUESTED)).map_err(|_| RefusalCause::GarbledMarker)?;
    let text = String::from_utf8(text).map_err(|_| RefusalCause::GarbledMarker)?;
    let request = parse_request(&text).ok_or(RefusalCause::GarbledMarker)?;
    let dir = root.join(&request.snapshot);
    fsx::check_private_dir(&dir).map_err(|_| RefusalCause::MismatchedBackup)?;
    if !dir.is_dir() || !dir.join(snapshot::MARKER).exists() {
        return Err(RefusalCause::MissingBackup);
    }
    let info = snapshot::read_snapshot(&dir, true).map_err(|_| {
        if snapshot_files_missing(&dir) {
            RefusalCause::MissingBackup
        } else {
            RefusalCause::MismatchedBackup
        }
    })?;
    if info.manifest_sha256() != request.manifest {
        return Err(RefusalCause::MismatchedBackup);
    }
    Ok(info)
}

pub(crate) fn snapshot_files_missing(dir: &Path) -> bool {
    fsx::check_private_dir(dir).is_ok()
        && fs::read_to_string(dir.join(snapshot::MARKER)).is_ok_and(|text| {
            text.lines()
                .filter_map(|l| l.strip_prefix("file "))
                .filter_map(|r| r.split(' ').next())
                .any(|name| !dir.join(name).exists())
        })
}

/// MG (k): the refusal shows once. The request is removed; nothing else is
/// touched.
fn refuse(network_dir: &Path, cause: RefusalCause) -> StoreUpgradeError {
    if let Err(e) = fsx::remove_durable(&root(network_dir).join(RESTORE_REQUESTED)) {
        tracing::warn!(error = %e, "store upgrade: could not remove the refused restore request");
    }
    tracing::warn!(%cause, "store upgrade: restore refused");
    StoreUpgradeError::RestoreRefused { cause }
}

/// F4-a/F4-b: no store has opened in this process, none is held, and no
/// store lock is taken. Touches nothing.
/// The store locks, held for the whole run so no build opens a store while
/// the restore copies and renames.
#[must_use]
struct StoreLocks(#[allow(dead_code)] Vec<fs::File>);

fn gates(network_dir: &Path) -> Result<StoreLocks> {
    if crate::token::stores_opened_in_process() {
        return Err(StoreUpgradeError::RestoreAfterOpen);
    }
    lock_stores(network_dir)
}

fn lock_stores(network_dir: &Path) -> Result<StoreLocks> {
    crate::token::refuse_if_held(network_dir)?;
    let mut held = Vec::new();
    for lock in STORE_LOCKS {
        let path = network_dir.join(lock);
        let file = match fs::OpenOptions::new().read(true).write(true).open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(StoreUpgradeError::io("open a store lock", true)(e)),
        };
        match file.try_lock() {
            Ok(()) => held.push(file),
            Err(fs::TryLockError::WouldBlock) => {
                return Err(StoreUpgradeError::StoreHeld { path });
            }
            Err(fs::TryLockError::Error(e)) => {
                return Err(StoreUpgradeError::io("probe a store lock", true)(e));
            }
        }
    }
    Ok(StoreLocks(held))
}

fn not_started(e: &io::Error, what: &str) -> StoreUpgradeError {
    StoreUpgradeError::RestoreIncomplete {
        cause: IncompleteCause::of(e),
        journal_written: false,
        detail: format!("{what}: {e}"),
    }
}

fn incomplete(e: &io::Error, what: &str) -> StoreUpgradeError {
    StoreUpgradeError::RestoreIncomplete {
        cause: IncompleteCause::of(e),
        journal_written: true,
        detail: format!("{what}: {e}"),
    }
}

fn incomplete_other(detail: String) -> StoreUpgradeError {
    StoreUpgradeError::RestoreIncomplete {
        cause: IncompleteCause::Other,
        journal_written: true,
        detail,
    }
}

fn side_path(dir: &Path, name: &str, suffix: &str) -> PathBuf {
    dir.join(format!("{name}{suffix}"))
}

fn sides_of(network_dir: &Path, name: &str) -> Vec<PathBuf> {
    SIDE_SUFFIXES
        .iter()
        .map(|s| side_path(network_dir, name, s))
        .filter(|p| exists(p))
        .collect()
}

/// Step 2: fold each live store's log into its main file and close it, so
/// the main file is the whole store and no side file remains. Stores keep
/// their journal mode.
fn quiesce(network_dir: &Path) -> Result<()> {
    let stopped = |detail: String| StoreUpgradeError::RestoreIncomplete {
        cause: IncompleteCause::Other,
        journal_written: false,
        detail,
    };
    for name in STORE_FILES {
        let path = network_dir.join(name);
        if !path.exists() {
            continue;
        }
        let conn = crate::sql::open_existing(&path)
            .map_err(|e| stopped(format!("open {name} to quiesce: {e}")))?;
        let mut stmt = conn
            .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
            .map_err(|e| stopped(format!("quiesce {name}: {e}")))?;
        let busy: i64 = stmt
            .query_row([], |r| r.get(0))
            .map_err(|e| stopped(format!("quiesce {name}: {e}")))?;
        drop(stmt);
        if busy != 0 {
            return Err(stopped(format!("{name} is busy and could not be quiesced")));
        }
        conn.close()
            .map_err(|(_, e)| stopped(format!("close {name}: {e}")))?;
        fsx::fsync_file(&path).map_err(|e| not_started(&e, "fsync a quiesced store"))?;
        if let Some(side) = sides_of(network_dir, name).first() {
            return Err(stopped(format!(
                "{} remains after quiesce",
                file_name_of(side)
            )));
        }
    }
    Ok(())
}

fn hash_opt(path: &Path) -> io::Result<Option<String>> {
    match fs::symlink_metadata(path) {
        Ok(_) => sha256_file(path).map(Some),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn partial_of(dest: &Path) -> PathBuf {
    let mut tmp = dest.as_os_str().to_owned();
    tmp.push(".partial");
    PathBuf::from(tmp)
}

/// Copy `src` to `dest` through `dest.partial`, owner-only, fsynced, checked
/// against `sha`. `Ok(false)` when the copy does not match (the partial is
/// removed).
fn verified_copy(src: &Path, dest: &Path, sha: &str) -> io::Result<bool> {
    fault_io("restore.copy")?;
    let tmp = partial_of(dest);
    let mut file = fsx::create_partial(&tmp)?;
    let copied = fs::File::open(src)
        .and_then(|mut source| io::copy(&mut source, &mut file))
        .and_then(|_| file.sync_all());
    drop(file);
    let copied = copied.and_then(|()| {
        if sha256_file(&tmp)? != sha {
            return Ok(false);
        }
        fs::rename(&tmp, dest)?;
        Ok(true)
    });
    if !matches!(copied, Ok(true)) {
        fs::remove_file(&tmp)?;
    }
    copied
}

/// The dirs a fresh attempt creates before its journal, recorded durably in
/// `RESTORE-ATTEMPT` before each is created (design §3), and whether it
/// created the mark, so a failure or a crash removes exactly these.
struct Attempt {
    root: PathBuf,
    id: Option<String>,
    created: Vec<String>,
    complete: Vec<String>,
    mark_created: bool,
}

const MARK_CREATED: &str = "mark-created";

/// Written into each dir an attempt creates and into the mark it creates,
/// naming the attempt; removed when a journal takes them over. A record
/// removes only what still carries its id.
const ATTEMPT_ID: &str = "ATTEMPT-ID";

/// The text of [`SAFE_TO_DELETE`] (MG, Q93 §2).
const SAFE_TO_DELETE_TEXT: &str = "This folder is an unfinished copy that DashPay Desktop made while \
trying to restore wallet data, and it couldn't remove it.\nYour wallet files are elsewhere in this \
data folder, and this attempt didn't change them.\nYou can delete this folder. Don't delete \
anything else in upgrade-backups: the other folders may hold the only record of recent payments.\n";

/// `{prefix}-YYYYMMDDTHHMMSSZ`, with an optional `-N`: a name
/// [`fsx::fresh_name`] makes.
fn is_fresh_name(name: &str, prefix: &str) -> bool {
    let Some(rest) = name.strip_prefix(prefix).and_then(|r| r.strip_prefix('-')) else {
        return false;
    };
    let b = rest.as_bytes();
    if b.len() < 16 {
        return false;
    }
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    let stamp = digits(0..8) && b[8] == b'T' && digits(9..15) && b[15] == b'Z';
    stamp
        && match &rest[16..] {
            "" => true,
            n => n
                .strip_prefix('-')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())),
        }
}

/// 92-4: a record entry is one of an attempt's own dirs, a single component
/// directly under `upgrade-backups/` in [`fsx::fresh_name`]'s pattern. That
/// rules out separators, `.` and `..`, absolute paths, `before-upgrade-*`,
/// `during-restore-*` and every marker name.
fn attempt_path_allowed(rel: &str) -> bool {
    is_fresh_name(rel, AFTER_PREFIX) || is_fresh_name(rel, STAGING_PREFIX)
}

/// Remove `path` if it is there and not a folder; a symlink is removed as a
/// link, never followed. ENOENT counts as removed (92-5).
fn remove_if_file(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => Err(io::Error::other(format!("{} is a folder", path.display()))),
        Ok(_) => match fs::remove_file(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            r => r,
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn remove_regular_partial(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => remove_if_file(path),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Whether `dir` is a plain folder carrying attempt `id`.
fn carries_id(dir: &Path, id: Option<&str>) -> bool {
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
        && id.is_some_and(|id| {
            fs::read_to_string(dir.join(ATTEMPT_ID)).is_ok_and(|t| t.trim_end() == id)
        })
}

/// Remove one of an attempt's dirs: only the store copies and their partial
/// files in it, then the dir. A symlink, a non-folder, or a folder that
/// doesn't carry the attempt's id (an empty one excepted) is refused and
/// left.
fn remove_attempt_dir(dir: &Path, id: Option<&str>) -> io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => {
            tracing::warn!(path = %dir.display(),
                "store upgrade: refused to remove a restore attempt entry that is not a plain folder");
            return Ok(());
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    }
    if !carries_id(dir, id) {
        return match fs::remove_dir(dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty => {
                tracing::warn!(path = %dir.display(),
                    "store upgrade: refused to remove a folder that isn't this attempt's");
                Ok(())
            }
            r => r,
        };
    }
    for name in STORE_FILES {
        let file = dir.join(name);
        remove_regular_partial(&partial_of(&file))?;
        remove_if_file(&file)?;
    }
    remove_if_file(&dir.join(ATTEMPT_ID))?;
    match fs::remove_dir(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

impl Attempt {
    fn new(root: &Path, now: SystemTime) -> Self {
        let nanos = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let id = format!("{}-{}-{nanos}", fsx::utc_stamp(now), std::process::id());
        Self {
            id: Some(id),
            ..Self::empty(root)
        }
    }

    fn empty(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            id: None,
            created: Vec::new(),
            complete: Vec::new(),
            mark_created: false,
        }
    }

    /// Read the record a crashed attempt left. An entry 92-4 doesn't allow
    /// is refused and logged.
    fn left_over(root: &Path) -> Option<Self> {
        let text = fs::read_to_string(root.join(RESTORE_ATTEMPT)).ok()?;
        let mut attempt = Self::empty(root);
        let mut lines = text.lines();
        if lines.next() != Some(ATTEMPT_HEADER) || lines.next() != Some("format 1") {
            tracing::warn!("store upgrade: refused an unreadable restore attempt record");
            return Some(attempt);
        }
        for line in lines {
            if line == MARK_CREATED {
                attempt.mark_created = true;
                continue;
            }
            if let Some(id) = line.strip_prefix("id ") {
                attempt.id = Some(id.to_string());
                continue;
            }
            if let Some(rel) = line.strip_prefix("complete ") {
                attempt.complete.push(rel.to_string());
                continue;
            }
            match line.strip_prefix("path ") {
                Some(rel) if attempt_path_allowed(rel) => attempt.created.push(rel.to_string()),
                _ => tracing::warn!(
                    entry = line,
                    "store upgrade: refused a restore attempt record entry"
                ),
            }
        }
        Some(attempt)
    }

    fn save(&self) -> io::Result<()> {
        let mut text = format!("{ATTEMPT_HEADER}\nformat {FORMAT}\n");
        if let Some(id) = &self.id {
            text += &format!("id {id}\n");
        }
        if self.mark_created {
            text += MARK_CREATED;
            text.push('\n');
        }
        for p in &self.created {
            text += &format!("path {p}\n");
        }
        for p in &self.complete {
            text += &format!("complete {p}\n");
        }
        fsx::write_durable(&self.root.join(RESTORE_ATTEMPT), text.as_bytes())
    }

    /// Create the recorded dir `rel` and give it this attempt's id.
    fn create(&self, rel: &str) -> io::Result<PathBuf> {
        let dir = self.root.join(rel);
        fsx::create_private_dir(&dir)?;
        if let Some(id) = &self.id {
            fsx::write_durable(&dir.join(ATTEMPT_ID), format!("{id}\n").as_bytes())?;
        }
        Ok(dir)
    }

    /// Record durably that the dir `rel` holds a complete verified set.
    fn completed(&mut self, rel: &str) -> io::Result<()> {
        self.complete.push(rel.to_string());
        self.save()
    }

    /// Record the dir `rel` (directly under `upgrade-backups/`) durably
    /// before it is created.
    fn will_create(&mut self, rel: String) -> io::Result<()> {
        debug_assert!(attempt_path_allowed(&rel), "{rel}");
        self.created.push(rel);
        self.save()
    }

    /// Record durably that this attempt is about to create the mark.
    fn will_create_mark(&mut self) -> io::Result<()> {
        self.mark_created = true;
        self.save()
    }

    /// Remove every recorded dir, newest first, the partial mark and journal
    /// files, a mark this attempt created, then the record. Once a journal
    /// exists nothing is removed but the record: its dirs are the journal's.
    fn cleanup(&self) -> io::Result<()> {
        if exists(&self.root.join(RESTORE_JOURNAL)) {
            tracing::warn!("store upgrade: a restore journal exists; left the attempt's folders");
            return fsx::remove_durable(&self.root.join(RESTORE_ATTEMPT));
        }
        for rel in self.created.iter().rev() {
            fault_cleanup()?;
            remove_attempt_dir(&self.root.join(rel), self.id.as_deref())?;
        }
        for name in ["RESTORED.partial", "RESTORE-IN-PROGRESS.partial"] {
            remove_regular_partial(&self.root.join(name))?;
        }
        let mark = self.root.join(RESTORED_MARK);
        if self.mark_created && mark_attempt(&mark).is_some() && mark_attempt(&mark) == self.id {
            remove_if_file(&mark)?;
        }
        fsx::fsync_dir(&self.root)?;
        fsx::remove_durable(&self.root.join(RESTORE_ATTEMPT))
    }

    /// The cleanup failed: mark each of this attempt's partial dirs safe to
    /// delete (never a complete after set, nor when a journal exists; MG Q93
    /// (6)), then drop the record so no later run removes them.
    fn leave_safe_to_delete(&self, cause: &str) {
        if !exists(&self.root.join(RESTORE_JOURNAL)) {
            for rel in &self.created {
                let dir = self.root.join(rel);
                let complete_after = rel.starts_with(AFTER_PREFIX) && self.complete.contains(rel);
                if complete_after || !carries_id(&dir, self.id.as_deref()) {
                    continue;
                }
                let text = format!("{SAFE_TO_DELETE_TEXT}\ncause: {cause}\n");
                if let Err(e) = fsx::write_durable(&dir.join(SAFE_TO_DELETE), text.as_bytes()) {
                    tracing::warn!(dir = %dir.display(), error = %e,
                        "store upgrade: could not mark a partial restore copy safe to delete");
                }
            }
        }
        if let Err(e) = fsx::remove_durable(&self.root.join(RESTORE_ATTEMPT)) {
            tracing::warn!(error = %e, "store upgrade: could not remove the restore attempt record");
        }
    }

    /// Remove the copies, or mark them safe to delete when that fails.
    fn undo(&self, cause: &str) {
        if let Err(e) = self.cleanup() {
            tracing::warn!(error = %e, "store upgrade: restore attempt cleanup failed");
            self.leave_safe_to_delete(&format!("{cause}; cleanup: {e}"));
        }
    }
}

/// A crash before an earlier attempt's journal left its record: remove what
/// it lists, and only that.
fn sweep_left_over_attempt(root: &Path) {
    if let Some(attempt) = Attempt::left_over(root) {
        attempt.undo("left by an attempt that stopped before its journal");
    }
}

/// Before the journal: ENOSPC is `RestoreNoSpace` with the request cleared
/// (MG (s)); anything else is `RestoreIncomplete{journal_written: false}`
/// with the request kept (MG (o)).
fn before_journal_error(
    network_dir: &Path,
    e: &io::Error,
    what: &str,
    needed: u64,
) -> StoreUpgradeError {
    if IncompleteCause::of(e) == IncompleteCause::DiskFull {
        if let Err(e) = fsx::remove_durable(&root(network_dir).join(RESTORE_REQUESTED)) {
            tracing::warn!(error = %e, "store upgrade: could not clear the restore request");
        }
        return StoreUpgradeError::RestoreNoSpace {
            needed: Some(needed),
        };
    }
    not_started(e, what)
}

enum CopyStop {
    Io(io::Error, &'static str),
    Mismatch,
}

/// Steps 4 and 5: the after set copied and verified into `after-upgrade`,
/// then the before set into `restore-staging`.
fn copy_sets(
    network_dir: &Path,
    snapshot: &SnapshotInfo,
    j: &Journal,
    attempt: &mut Attempt,
) -> std::result::Result<(), CopyStop> {
    let root = root(network_dir);
    let io = |what: &'static str| move |e: io::Error| CopyStop::Io(e, what);
    for (dir_name, what) in [
        (&j.after, "copy the live set into after-upgrade"),
        (&j.staging, "stage the before-upgrade set"),
    ] {
        let staging = dir_name == &j.staging;
        let dir = root.join(dir_name);
        attempt.will_create(dir_name.clone()).map_err(io(what))?;
        attempt.create(dir_name).map_err(io(what))?;
        for e in &j.stores {
            let (src, sha) = match (staging, &e.before, &e.after) {
                (true, Some(sha), _) => (snapshot.dir().join(&e.name), sha),
                (false, _, Some(sha)) => (network_dir.join(&e.name), sha),
                _ => continue,
            };
            let dest = dir.join(&e.name);
            match verified_copy(&src, &dest, sha) {
                Ok(true) => {}
                Ok(false) if staging => return Err(CopyStop::Mismatch),
                Ok(false) => {
                    return Err(CopyStop::Io(
                        io::Error::other(format!("{} changed while it was copied", e.name)),
                        what,
                    ));
                }
                Err(err) => return Err(CopyStop::Io(err, what)),
            }
        }
        fsx::fsync_dir(&dir).map_err(io(what))?;
        attempt.completed(dir_name).map_err(io(what))?;
    }
    fsx::fsync_dir(&root).map_err(io("fsync upgrade-backups"))
}

/// The extra space a restore's copies take: the live set plus the before set.
fn space_needed(network_dir: &Path, snapshot: &SnapshotInfo) -> u64 {
    let live: u64 = STORE_FILES
        .iter()
        .filter_map(|n| fs::metadata(network_dir.join(n)).ok())
        .map(|m| m.len())
        .sum();
    live + snapshot.files().iter().map(|f| f.bytes).sum::<u64>()
}

/// Steps 0–8 of a fresh run (design §2).
fn fresh(
    network_dir: &Path,
    snapshot: &SnapshotInfo,
    now: SystemTime,
    holds: HoldCheck<'_>,
) -> Result<RestoreInfo> {
    holds(network_dir, snapshot).map_err(|detail| StoreUpgradeError::RestoreIncomplete {
        cause: IncompleteCause::HoldsOpen,
        journal_written: false,
        detail,
    })?;
    let root = root(network_dir);
    sweep_left_over_attempt(&root);
    quiesce(network_dir)?;
    fault("restore.after_quiesce")?;
    let mut stores = Vec::new();
    for name in REPLACE_ORDER {
        let after =
            hash_opt(&network_dir.join(name)).map_err(|e| not_started(&e, "hash a live store"))?;
        let before = snapshot
            .files()
            .iter()
            .find(|f| f.name == name)
            .map(|f| f.sha256.clone());
        stores.push(StoreEntry {
            name: name.into(),
            before,
            after,
        });
    }
    let journal = Journal {
        snapshot: file_name_of(snapshot.dir()),
        manifest: snapshot.manifest_sha256().to_string(),
        after: fsx::fresh_name(&root, AFTER_PREFIX, now),
        staging: fsx::fresh_name(&root, STAGING_PREFIX, now),
        holds_checked: true,
        stores,
    };
    let needed = space_needed(network_dir, snapshot);
    let mut attempt = Attempt::new(&root, now);
    match copy_sets(network_dir, snapshot, &journal, &mut attempt) {
        Ok(()) => {}
        Err(CopyStop::Mismatch) => {
            attempt.undo("the before-upgrade backup changed");
            return Err(refuse(network_dir, RefusalCause::MismatchedBackup));
        }
        Err(CopyStop::Io(e, what)) => {
            attempt.undo(&e.to_string());
            return Err(before_journal_error(network_dir, &e, what, needed));
        }
    }
    let after = root.join(&journal.after);
    let marked =
        write_mark_for(network_dir, snapshot, &after, now, Some(&mut attempt)).and_then(|()| {
            fsx::write_durable(
                &root.join(RESTORE_JOURNAL),
                render_journal(&journal).as_bytes(),
            )
        });
    if let Err(e) = marked {
        if exists(&root.join(RESTORE_JOURNAL)) {
            return Err(incomplete(&e, "write the restore journal"));
        }
        attempt.undo(&e.to_string());
        return Err(before_journal_error(
            network_dir,
            &e,
            "write the restore journal",
            needed,
        ));
    }
    if let Err(e) = fsx::remove_durable(&root.join(RESTORE_ATTEMPT)) {
        tracing::warn!(error = %e, "store upgrade: could not remove the restore attempt record");
    }
    fault("restore.after_journal")?;
    #[cfg(test)]
    let started = std::time::Instant::now();
    replace(network_dir, &journal).map_err(|e| incomplete(&e, "replace a store"))?;
    #[cfg(test)]
    LAST_REPLACE.with(|t| t.set(Some(started.elapsed())));
    finish(network_dir, &journal, Vec::new(), false)
}

/// Step 7 (D2): each staged store renamed over its live file in
/// [`REPLACE_ORDER`], wallet.sqlite last. A store the before set lacks is
/// removed (its verified copy is in `after-upgrade`).
fn replace(network_dir: &Path, j: &Journal) -> io::Result<()> {
    let staging = root(network_dir).join(&j.staging);
    for e in &j.stores {
        let live = network_dir.join(&e.name);
        side_before_replace(network_dir, &e.name);
        if let Some(side) = sides_of(network_dir, &e.name).first() {
            return Err(io::Error::other(format!(
                "{} appeared beside a store mid-restore",
                file_name_of(side)
            )));
        }
        match (&e.before, &e.after) {
            (Some(_), _) => {
                fault_rename()?;
                fs::rename(staging.join(&e.name), &live)?;
            }
            (None, Some(_)) => {
                fault_rename()?;
                fs::remove_file(&live)?;
            }
            (None, None) => continue,
        }
        fault_replaced()?;
    }
    fsx::fsync_dir(network_dir)
}

type Payments = Vec<PendingPayment>;

fn pending_payments(wallet: &Path) -> io::Result<Payments> {
    if !wallet.try_exists()? {
        return Ok(Vec::new());
    }
    let conn = crate::sql::open_immutable(wallet).map_err(io::Error::other)?;
    pending_payments_in(&conn)
}

pub(crate) fn pending_payments_in(conn: &rusqlite::Connection) -> io::Result<Payments> {
    if !crate::sql::has_table(conn, "core_transactions").map_err(io::Error::other)? {
        return Ok(Vec::new());
    }
    let mut payments = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT wallet_id, txid, record_blob FROM core_transactions
             WHERE (height IS NULL OR height = 0) AND record_blob IS NOT NULL",
        )
        .map_err(io::Error::other)?;
    let mut rows = stmt.query([]).map_err(io::Error::other)?;
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let wallet: [u8; 32] = row.get(0).map_err(io::Error::other)?;
        let txid = Txid::from_byte_array(row.get(1).map_err(io::Error::other)?);
        let blob: Vec<u8> = row.get(2).map_err(io::Error::other)?;
        let config = bincode::config::standard()
            .with_limit::<{ platform_wallet_storage::SIZE_LIMIT_BYTES }>();
        let (record, used): (TransactionRecord, _) =
            bincode::serde::decode_from_slice(&blob, config).map_err(io::Error::other)?;
        if used != blob.len() || record.txid != txid || record.transaction.txid() != txid {
            return Err(io::Error::other(format!(
                "invalid pending payment record {txid}"
            )));
        }
        let inputs = record
            .input_details
            .iter()
            .map(|input| {
                record
                    .transaction
                    .input
                    .get(input.index as usize)
                    .map(|input| input.previous_output)
                    .ok_or_else(|| {
                        io::Error::other(format!("invalid wallet input in pending payment {txid}"))
                    })
            })
            .collect::<io::Result<BTreeSet<_>>>()?;
        if !inputs.is_empty() {
            payments.push(PendingPayment {
                wallet: Some(wallet),
                txid,
                inputs: inputs.into_iter().collect(),
            });
        }
    }
    Ok(payments)
}

fn app_payment_holds(app: &Path) -> io::Result<Payments> {
    if !app.try_exists()? {
        return Ok(Vec::new());
    }
    let conn = crate::sql::open_immutable(app).map_err(io::Error::other)?;
    if !crate::sql::has_table(&conn, "settings_kv").map_err(io::Error::other)? {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(
            "SELECT scope, key, value FROM settings_kv
         WHERE key GLOB 'sent:*' OR key GLOB 'restore_hold:*'",
        )
        .map_err(io::Error::other)?;
    let mut rows = stmt.query([]).map_err(io::Error::other)?;
    let mut payments = Vec::new();
    while let Some(row) = rows.next().map_err(io::Error::other)? {
        let scope: String = row.get(0).map_err(io::Error::other)?;
        let key: String = row.get(1).map_err(io::Error::other)?;
        let value: String = row.get(2).map_err(io::Error::other)?;
        let invalid = || io::Error::other("invalid wallet payment hold");
        let wallet = unhex(&scope)
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or_else(invalid)?;
        let (_, txid) = key.split_once(':').ok_or_else(invalid)?;
        let txid = Txid::from_str(txid).map_err(io::Error::other)?;
        let inputs: Vec<_> = value
            .split(',')
            .filter(|s| !s.is_empty())
            .map(OutPoint::from_str)
            .collect::<std::result::Result<_, _>>()
            .map_err(io::Error::other)?;
        if !inputs.is_empty() {
            payments.push(PendingPayment {
                wallet: Some(wallet),
                txid,
                inputs,
            });
        }
    }
    Ok(payments)
}

/// S4-5: the live wallet's pending payments with its log applied. The main
/// file and its `-wal`/`-journal` are copied into a private scratch dir and
/// the copy is opened there; the live files are never opened or moved.
fn live_pending_payments(root: &Path, wallet: &Path) -> io::Result<Payments> {
    let scratch = tempfile::Builder::new()
        .prefix(".keep-read-")
        .tempdir_in(root)?;
    let name = file_name_of(wallet);
    let copy = scratch.path().join(&name);
    fsx::copy_with_logs(wallet, &copy, |from, to| fs::copy(from, to).map(drop))?;
    let db = rusqlite::Connection::open(&copy).map_err(io::Error::other)?;
    pending_payments_in(&db)
        .map_err(|e| io::Error::other(format!("read the live wallet's pending payments: {e}")))
}

/// An outpoint blob as platform-wallet-storage writes it (bincode, standard
/// config); trailing bytes are refused.
fn decode_outpoint(bytes: &[u8]) -> Option<OutPoint> {
    let (op, used) = bincode::serde::decode_from_slice(bytes, bincode::config::standard()).ok()?;
    (used == bytes.len()).then_some(op)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// Step 6: the mark, protecting pending payments in both verified copies.
fn write_mark_for(
    network_dir: &Path,
    snapshot: &SnapshotInfo,
    after: &Path,
    now: SystemTime,
    attempt: Option<&mut Attempt>,
) -> io::Result<()> {
    let mut payments = pending_payments(&snapshot.dir().join(STORE_FILES[0]))
        .map_err(|e| io::Error::other(format!("read the backup's pending payments: {e}")))?;
    payments.extend(
        pending_payments(&after.join(STORE_FILES[0])).map_err(|e| {
            io::Error::other(format!("read the live wallet's pending payments: {e}"))
        })?,
    );
    payments.extend(
        app_payment_holds(&after.join("app.sqlite"))
            .map_err(|e| io::Error::other(format!("read the live app's payment holds: {e}")))?,
    );
    write_mark(network_dir, snapshot, now, payments, attempt)
}

/// Write the mark with `payments` added. An existing mark (an earlier
/// restore not yet synced, or this one) keeps its entries.
fn write_mark(
    network_dir: &Path,
    snapshot: &SnapshotInfo,
    now: SystemTime,
    payments: Payments,
    attempt: Option<&mut Attempt>,
) -> io::Result<()> {
    let root = root(network_dir);
    let path = root.join(RESTORED_MARK);
    let mut lines: BTreeSet<_> = match fs::read_to_string(&path) {
        Ok(text) => text
            .lines()
            .filter(|line| line.starts_with("pending "))
            .map(str::to_owned)
            .collect(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeSet::new(),
        Err(e) => return Err(e),
    };
    let mut binding = None;
    if let (Some(attempt), false) = (attempt, exists(&path)) {
        attempt.will_create_mark()?;
        binding = attempt.id.clone();
    }
    for payment in payments {
        let inputs = payment
            .inputs
            .iter()
            .map(|outpoint| {
                bincode::serde::encode_to_vec(outpoint, bincode::config::standard())
                    .map(|bytes| hex(&bytes))
                    .map_err(io::Error::other)
            })
            .collect::<io::Result<Vec<_>>>()?;
        let mut line = format!(
            "pending {} {}",
            hex(payment.txid.as_byte_array()),
            inputs.join(",")
        );
        if let Some(wallet) = payment.wallet {
            line.push(' ');
            line.push_str(&hex(&wallet));
        }
        lines.insert(line);
    }
    let mut text = format!(
        "{MARK_HEADER}\nformat {FORMAT}\nrestored {} from {}\n",
        fsx::utc_stamp(now),
        file_name_of(snapshot.dir())
    );
    if let Some(id) = binding {
        text += &format!("attempt {id}\n");
    }
    for l in lines {
        text += &l;
        text.push('\n');
    }
    fsx::write_durable(&path, text.as_bytes())
}

/// The attempt id a mark carries while the attempt that created it has no
/// journal yet.
fn mark_attempt(mark: &Path) -> Option<String> {
    let text = fs::read_to_string(mark).ok()?;
    text.lines()
        .find_map(|l| l.strip_prefix("attempt "))
        .map(str::to_string)
}

/// Once a journal (or a keep) takes over: the after dir and the mark stop
/// carrying the attempt's id, and the attempt record goes, so no record can
/// remove them later.
fn release_attempt(root: &Path, after: &Path) -> io::Result<()> {
    remove_if_file(&after.join(ATTEMPT_ID))?;
    let mark = root.join(RESTORED_MARK);
    if mark_attempt(&mark).is_some() {
        let text = fs::read_to_string(&mark)?;
        let kept: String = text
            .lines()
            .filter(|l| !l.starts_with("attempt "))
            .map(|l| format!("{l}\n"))
            .collect();
        fsx::write_durable(&mark, kept.as_bytes())?;
    }
    remove_record(root)
}

/// Remove the attempt record; a failure must stop the run (Q102 102-1).
fn remove_record(root: &Path) -> io::Result<()> {
    fault("restore.remove_record").map_err(|_| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "injected record removal failure",
        )
    })?;
    fsx::remove_durable(&root.join(RESTORE_ATTEMPT))
}

/// Whether the money gate's mark is set. A mark that can't be checked
/// counts as set, so the gate stays closed (Q102 102-3).
pub fn restored_mark_present(network_dir: &Path) -> bool {
    match fs::symlink_metadata(root(network_dir).join(RESTORED_MARK)) {
        Ok(_) => true,
        Err(e) => e.kind() != io::ErrorKind::NotFound,
    }
}

/// The money gate's mark and both sets' pending payments, if set. An
/// entry that can't be read fails the call: the holds must never be
/// silently short. The engine answers that error by opening the wallet with
/// the money gate closed (every unmined own payment's outputs withheld, as
/// under H1), never by refusing to open (Q102 102-3).
pub fn restored_mark(network_dir: &Path) -> Result<Option<RestoredMark>> {
    let text = match fs::read_to_string(root(network_dir).join(RESTORED_MARK)) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(StoreUpgradeError::io("read the restored mark", true)(e)),
    };
    let bad = |line: &str| StoreUpgradeError::SnapshotInvalid {
        dir: root(network_dir).join(RESTORED_MARK),
        detail: format!("unreadable pending entry {line:?}"),
    };
    let mut pending = Vec::new();
    for line in text.lines().filter_map(|l| l.strip_prefix("pending ")) {
        let (txid, inputs) = line.split_once(' ').ok_or_else(|| bad(line))?;
        let txid: [u8; 32] = unhex(txid)
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| bad(line))?;
        let (inputs, wallet) = match inputs.split_once(' ') {
            Some((inputs, wallet)) => {
                let wallet = unhex(wallet)
                    .and_then(|w| w.try_into().ok())
                    .ok_or_else(|| bad(line))?;
                (inputs, Some(wallet))
            }
            None => (inputs, None),
        };
        let inputs = inputs
            .split(',')
            .map(|o| {
                unhex(o)
                    .and_then(|b| decode_outpoint(&b))
                    .ok_or_else(|| bad(line))
            })
            .collect::<Result<Vec<_>>>()?;
        pending.push(PendingPayment {
            wallet,
            txid: Txid::from_byte_array(txid),
            inputs,
        });
    }
    Ok(Some(RestoredMark { pending }))
}

/// Remove the money gate's mark. Only the engine's restore-hold code calls
/// this, and only once both H3 and H4 hold (Q102 102-2): the holds were
/// written by a complete history load, every source is Synced (Core,
/// Platform, Shielded; off counts as satisfied), and one `drop_dead` pass
/// has completed after that. All-Synced alone is not enough. Returns whether
/// a mark was removed; a mark that can't be checked is an error, never "no
/// mark". The token proves this process opened the restored store.
pub fn clear_restored_mark_on_first_all_synced(opened: &PersisterOpened) -> Result<bool> {
    let mark = root(opened.network_dir()).join(RESTORED_MARK);
    match fs::symlink_metadata(&mark) {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(StoreUpgradeError::io("check the restored mark", true)(e)),
    }
    fsx::remove_durable(&mark).map_err(StoreUpgradeError::io("clear the restored mark", true))?;
    Ok(true)
}

#[cfg(test)]
fn fault_io(point: &'static str) -> io::Result<()> {
    fault(point)
        .map_err(|_| io::Error::new(io::ErrorKind::StorageFull, format!("injected at {point}")))
}

#[cfg(not(test))]
#[inline(always)]
fn fault_io(_point: &'static str) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
fn fault_cleanup() -> io::Result<()> {
    if FAIL_CLEANUP.with(|f| f.get()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "injected cleanup failure",
        ));
    }
    Ok(())
}

#[cfg(not(test))]
#[inline(always)]
fn fault_cleanup() -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
fn fault_rename() -> io::Result<()> {
    fault("restore.rename")
        .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "injected rename failure"))
}

#[cfg(not(test))]
#[inline(always)]
fn fault_rename() -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
fn fault_replaced() -> io::Result<()> {
    fault("restore.replaced").map_err(|_| io::Error::other("injected crash after a replace"))
}

#[cfg(not(test))]
#[inline(always)]
fn fault_replaced() -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
thread_local! {
    /// The fail-first switch: skip moving side files aside.
    pub(crate) static SKIP_SIDE_MOVE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The S4 switch, flipped by its own test.
    pub(crate) static S4_FOR_TEST: std::cell::Cell<Option<S4Policy>> =
        const { std::cell::Cell::new(None) };
    /// How long the last fresh run's replaces took.
    pub(crate) static LAST_REPLACE: std::cell::Cell<Option<std::time::Duration>> =
        const { std::cell::Cell::new(None) };
    /// The S4-5 fail-first switch: KeepLive moves the wallet's side files
    /// aside before reading.
    pub(crate) static MOVE_SIDES_ON_KEEP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Every attempt cleanup fails, alongside an armed fault point.
    pub(crate) static FAIL_CLEANUP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Another build writes a side file beside this store before its replace.
    pub(crate) static SIDE_BEFORE_REPLACE: std::cell::Cell<Option<&'static str>> =
        const { std::cell::Cell::new(None) };
}

/// Test hook: another build writes a side file just before a replace.
fn side_before_replace(network_dir: &Path, name: &str) {
    #[cfg(test)]
    if SIDE_BEFORE_REPLACE.with(|s| s.get()) == Some(name) {
        let _ = fs::write(side_path(network_dir, name, "-wal"), b"written mid-replace");
    }
    #[cfg(not(test))]
    let _ = (network_dir, name);
}

/// Remove `.keep-read-*` scratch copies a crashed keep left.
fn sweep_keep_scratch(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with(".keep-read-")
            && e.file_type().is_ok_and(|t| t.is_dir())
            && let Err(err) = fs::remove_dir_all(e.path())
        {
            tracing::warn!(error = %err, "store upgrade: could not remove a keep scratch copy");
        }
    }
}

fn skip_side_move() -> bool {
    #[cfg(test)]
    return SKIP_SIDE_MOVE.with(|s| s.get());
    #[cfg(not(test))]
    false
}

fn move_sides_on_keep() -> bool {
    #[cfg(test)]
    return MOVE_SIDES_ON_KEEP.with(|s| s.get());
    #[cfg(not(test))]
    false
}

/// This run's `during-restore-<UTC>/`, created on first use; each run gets
/// its own.
struct During {
    root: PathBuf,
    now: SystemTime,
    dir: Option<PathBuf>,
    kept: Vec<String>,
}

impl During {
    fn new(root: &Path, now: SystemTime) -> Self {
        Self {
            root: root.to_path_buf(),
            now,
            dir: None,
            kept: Vec::new(),
        }
    }

    fn dir(&mut self) -> io::Result<PathBuf> {
        if let Some(d) = &self.dir {
            return Ok(d.clone());
        }
        let d = self
            .root
            .join(fsx::fresh_name(&self.root, DURING_PREFIX, self.now));
        fsx::create_private_dir(&d)?;
        fsx::fsync_dir(&self.root)?;
        self.dir = Some(d.clone());
        Ok(d)
    }

    fn dest_for(&mut self, path: &Path) -> io::Result<PathBuf> {
        let dir = self.dir()?;
        let name = file_name_of(path);
        let mut dest = dir.join(&name);
        let mut n = 2;
        while exists(&dest) || exists(&partial_of(&dest)) {
            dest = dir.join(format!("{name}.{n}"));
            n += 1;
        }
        Ok(dest)
    }

    /// Add `line` to `KEPT.txt`.
    fn note(&mut self, line: String) -> io::Result<()> {
        let dir = self.dir()?;
        self.kept.push(line);
        fsx::write_durable(&dir.join(KEPT), (self.kept.join("\n") + "\n").as_bytes())
    }

    /// V1 step 1: a verified copy of `path` in, unopened, with `why` in
    /// `KEPT.txt`. The original stays until the caller unlinks it.
    fn copy_in(&mut self, path: &Path, why: &str) -> io::Result<()> {
        let dest = self.dest_for(path)?;
        let sha = sha256_file(path)?;
        if !verified_copy(path, &dest, &sha)? {
            return Err(io::Error::other(format!(
                "{} changed while it was copied",
                file_name_of(path)
            )));
        }
        fsx::fsync_dir(dest.parent().unwrap_or(&self.root))?;
        self.note(format!("{}: {why}", file_name_of(&dest)))?;
        tracing::warn!(from = %path.display(), to = %dest.display(),
            "store upgrade: kept a copy of a file written mid-restore");
        fault_io("restore.settle")
    }
}

const WRITTEN_MID_RESTORE: &str = "written by another build while a restore was part-done";

/// The `KEPT.txt` line for S4 KeepLive (MG, Q92 §2 support doc).
const KEPT_LIVE: &str = "kept live: opened by another build after the swap finished";

/// The staged before copy of one store, verified, re-staged from the
/// snapshot when it is missing or doesn't match.
fn ensure_staged(
    staging_dir: &Path,
    snapshot_dir: &Path,
    name: &str,
    sha: &str,
) -> io::Result<PathBuf> {
    fsx::ensure_private_dir(staging_dir)?;
    let staged = staging_dir.join(name);
    if hash_opt(&staged)?.as_deref() == Some(sha) {
        return Ok(staged);
    }
    if !verified_copy(&snapshot_dir.join(name), &staged, sha)? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{name} in the before-upgrade backup no longer matches"),
        ));
    }
    fsx::fsync_dir(staging_dir)?;
    Ok(staged)
}

/// Resume, incomplete phase (design §5, V1 copy-first): bring one store to
/// its before file from whatever is there, never opening it. The staged copy
/// is verified first; anything another build wrote (side files, or a main
/// file that is neither the before nor the after file) is copied into a
/// `during-restore-*` dir and verified; only then are the live side files
/// unlinked and the staged file renamed over the live one. A live main file
/// is in place at every step.
fn settle(
    network_dir: &Path,
    j: &Journal,
    snapshot_dir: &Path,
    e: &StoreEntry,
    during: &mut During,
) -> io::Result<()> {
    let live = network_dir.join(&e.name);
    let sides = if skip_side_move() {
        Vec::new()
    } else {
        sides_of(network_dir, &e.name)
    };
    let found = hash_opt(&live)?;
    let at_before = found.is_some() && found == e.before;
    let at_after = found.is_some() && found == e.after;
    let staged = match (&e.before, at_before) {
        (Some(sha), false) => Some(ensure_staged(
            &root(network_dir).join(&j.staging),
            snapshot_dir,
            &e.name,
            sha,
        )?),
        _ => None,
    };
    if found.is_some() && (!sides.is_empty() || (!at_before && !at_after)) {
        during.copy_in(&live, WRITTEN_MID_RESTORE)?;
    }
    for side in &sides {
        during.copy_in(side, WRITTEN_MID_RESTORE)?;
    }
    if !sides.is_empty() {
        for side in &sides {
            fault_rename()?;
            remove_if_file(side)?;
        }
        fsx::fsync_dir(network_dir)?;
    }
    match (staged, found) {
        (Some(staged), _) => {
            fault_rename()?;
            fs::rename(&staged, &live)?;
        }
        (None, Some(_)) if e.before.is_none() => {
            fault_rename()?;
            fs::remove_file(&live)?;
        }
        _ => return Ok(()),
    }
    fsx::fsync_dir(network_dir)?;
    fault_replaced()
}

/// Step 8, also the end of every resume: each live store is its before file
/// with no side file, then the staging dir, the request and the journal go.
fn finish(
    network_dir: &Path,
    j: &Journal,
    during_dirs: Vec<PathBuf>,
    resumed: bool,
) -> Result<RestoreInfo> {
    let root = root(network_dir);
    let after_dir = root.join(&j.after);
    let fail = |e: io::Error| incomplete(&e, "finish the restore");
    for e in &j.stores {
        let live = hash_opt(&network_dir.join(&e.name)).map_err(fail)?;
        let side_left = !sides_of(network_dir, &e.name).is_empty();
        if live != e.before || side_left {
            return Err(incomplete_other(format!(
                "{} is not the before-upgrade file",
                e.name
            )));
        }
    }
    for dir in [network_dir, &after_dir, &root] {
        fsx::fsync_dir(dir).map_err(fail)?;
    }
    let staging = root.join(&j.staging);
    if fs::symlink_metadata(&staging).is_ok_and(|m| m.is_dir()) {
        for e in &j.stores {
            let staged = staging.join(&e.name);
            if e.before.is_some() && hash_opt(&staged).map_err(fail)? == e.before {
                fs::remove_file(&staged).map_err(fail)?;
            }
            remove_regular_partial(&partial_of(&staged)).map_err(fail)?;
        }
        remove_if_file(&staging.join(ATTEMPT_ID)).map_err(fail)?;
        if let Err(e) = fs::remove_dir(&staging) {
            tracing::warn!(dir = %staging.display(), error = %e,
                "store upgrade: left the restore staging folder");
        }
        fsx::fsync_dir(&root).map_err(fail)?;
    }
    release_attempt(&root, &after_dir).map_err(fail)?;
    fsx::remove_durable(&root.join(RESTORE_REQUESTED)).map_err(fail)?;
    fault("restore.before_journal_removal")?;
    fsx::remove_durable(&root.join(RESTORE_JOURNAL)).map_err(fail)?;
    tracing::info!(after = %after_dir.display(), resumed, "store upgrade: restore complete");
    Ok(RestoreInfo {
        snapshot_dir: root.join(&j.snapshot),
        after_dir,
        during_dirs,
        resumed,
        kept_live: false,
    })
}

/// Where a resume stands against S4 (design §4, Q92 v2.1 S4-2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum S4 {
    /// The wallet is not replaced yet: the incomplete phase runs.
    No,
    /// Replaced and untouched since: the normal finish.
    Clean,
    /// Replaced, and another build wrote within the before lineage.
    InLineage,
    /// Replaced, and the live set is not in the before lineage.
    OtherLineage,
}

fn refinery_max_of(path: &Path) -> rusqlite::Result<i64> {
    crate::sql::open_immutable(path)?.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM refinery_schema_history",
        [],
        |r| r.get(0),
    )
}

fn wallet_ids_of(path: &Path) -> rusqlite::Result<Vec<Vec<u8>>> {
    let conn = crate::sql::open_immutable(path)?;
    let mut stmt = conn.prepare("SELECT wallet_id FROM wallets ORDER BY wallet_id")?;
    stmt.query_map([], |r| r.get(0))?.collect()
}

/// S4 is the wallet's staged copy gone with a live wallet in place: the
/// replace renames the staged file atomically, so from then on whatever is
/// live came after the swap. Only main files are read, the wallet's
/// immutable; no side file is opened, replayed or moved. The live set is in
/// the before lineage when no store is at its after file and the wallet is
/// the before file, or has the before set's refinery version and `wallets`
/// ids.
fn s4_state(network_dir: &Path, j: &Journal, snapshot: &SnapshotInfo) -> io::Result<S4> {
    let Some(wallet) = j.stores.last() else {
        return Ok(S4::No);
    };
    let Some(before) = &wallet.before else {
        return Ok(S4::No);
    };
    if exists(&root(network_dir).join(&j.staging).join(&wallet.name)) {
        return Ok(S4::No);
    }
    let live = network_dir.join(&wallet.name);
    let Some(h) = hash_opt(&live)? else {
        return Ok(S4::No);
    };
    let mut untouched = true;
    let mut at_after = false;
    for e in &j.stores {
        let found = hash_opt(&network_dir.join(&e.name))?;
        untouched &= found == e.before && sides_of(network_dir, &e.name).is_empty();
        at_after |= found.is_some() && found == e.after && e.after != e.before;
    }
    if untouched {
        return Ok(S4::Clean);
    }
    if at_after {
        return Ok(S4::OtherLineage);
    }
    if &h == before {
        return Ok(S4::InLineage);
    }
    let before_wallet = snapshot.dir().join(&wallet.name);
    let same_ids = matches!(
        (wallet_ids_of(&live), wallet_ids_of(&before_wallet)),
        (Ok(a), Ok(b)) if a == b
    );
    let same_version = refinery_max_of(&live).ok() == Some(snapshot.refinery_max());
    Ok(if same_ids && same_version {
        S4::InLineage
    } else {
        S4::OtherLineage
    })
}

/// S4-3 KeepLive: what is live stays, side files included, unopened and
/// unmoved. The live wallet's pending payments, read with its log applied
/// (S4-5), join the mark; a `KEPT.txt` line records the keep; then the
/// request goes, then the journal. The mark stays.
fn keep_live(
    network_dir: &Path,
    j: &Journal,
    snapshot: &SnapshotInfo,
    now: SystemTime,
    user_chosen: bool,
) -> Result<RestoreInfo> {
    let root = root(network_dir);
    let fail = |e: io::Error| incomplete(&e, "keep the wallet data in place");
    let mut during = During::new(&root, now);
    let wallet = network_dir.join(STORE_FILES[0]);
    if move_sides_on_keep() {
        for side in sides_of(network_dir, STORE_FILES[0]) {
            let dest = during.dest_for(&side).map_err(fail)?;
            fs::rename(&side, dest).map_err(fail)?;
        }
    }
    let payments = match live_pending_payments(&root, &wallet) {
        Ok(p) => p,
        Err(e) if user_chosen => {
            tracing::warn!(error = %e,
                "store upgrade: kept wallet data whose pending payments can't be read");
            Vec::new()
        }
        Err(e) => return Err(fail(e)),
    };
    write_mark(network_dir, snapshot, now, payments, None).map_err(fail)?;
    during.note(KEPT_LIVE.into()).map_err(fail)?;
    for e in &j.stores {
        let sha = hash_opt(&network_dir.join(&e.name)).map_err(fail)?;
        let sides: Vec<String> = sides_of(network_dir, &e.name)
            .iter()
            .map(|p| file_name_of(p))
            .collect();
        during
            .note(format!(
                "{}: sha256 {}, side files {}",
                e.name,
                sha.as_deref().unwrap_or("absent"),
                if sides.is_empty() {
                    "none".into()
                } else {
                    sides.join(" ")
                }
            ))
            .map_err(fail)?;
    }
    release_attempt(&root, &root.join(&j.after)).map_err(fail)?;
    fsx::remove_durable(&root.join(RESTORE_REQUESTED)).map_err(fail)?;
    fsx::remove_durable(&root.join(RESTORE_JOURNAL)).map_err(fail)?;
    tracing::warn!("store upgrade: restore finished keeping what another build wrote");
    Ok(RestoreInfo {
        snapshot_dir: root.join(&j.snapshot),
        after_dir: root.join(&j.after),
        during_dirs: during.dir.into_iter().collect(),
        resumed: true,
        kept_live: true,
    })
}

/// Read and check the journal, its after-upgrade set and its snapshot, and
/// make sure the mark is set.
fn load_journal(
    network_dir: &Path,
    now: SystemTime,
    holds: Option<HoldCheck<'_>>,
) -> Result<(Journal, SnapshotInfo)> {
    let root = root(network_dir);
    let path = root.join(RESTORE_JOURNAL);
    let text = fs::read_to_string(&path).map_err(|e| incomplete(&e, "read the restore journal"))?;
    let mut journal = parse_journal(&text)
        .ok_or_else(|| incomplete_other("the restore journal is unreadable".into()))?;
    let after_dir = root.join(&journal.after);
    fsx::check_private_dir(&after_dir).map_err(|e| incomplete(&e, "check after-upgrade"))?;
    if !after_dir.is_dir() {
        return Err(incomplete_other("the after-upgrade copy is missing".into()));
    }
    for e in &journal.stores {
        let file = after_dir.join(&e.name);
        let mismatch = || {
            incomplete_other(format!(
                "after-upgrade {} does not match the journal",
                e.name
            ))
        };
        let found = match fs::symlink_metadata(&file) {
            Ok(m) if m.is_file() => {
                Some(sha256_file(&file).map_err(|e| incomplete(&e, "read after-upgrade"))?)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(incomplete(&err, "read after-upgrade")),
            Ok(_) => return Err(mismatch()),
        };
        if found != e.after || !sides_of(&after_dir, &e.name).is_empty() {
            return Err(mismatch());
        }
    }
    let snapshot_dir = root.join(&journal.snapshot);
    fsx::check_private_dir(&snapshot_dir).map_err(|e| incomplete(&e, "check before-upgrade"))?;
    let snapshot = snapshot::read_snapshot(&snapshot_dir, true)
        .map_err(|d| incomplete_other(format!("the before-upgrade backup: {d}")))?;
    if snapshot.manifest_sha256() != journal.manifest {
        return Err(incomplete_other(
            "the before-upgrade backup changed since the restore began".into(),
        ));
    }
    if !journal.holds_checked {
        let unchecked = |detail: String| StoreUpgradeError::RestoreIncomplete {
            cause: IncompleteCause::HoldsUnchecked,
            journal_written: true,
            detail,
        };
        let check = holds.ok_or_else(|| {
            unchecked("restart to check the verified after-upgrade stores".into())
        })?;
        check(&after_dir, &snapshot).map_err(unchecked)?;
        write_mark_for(network_dir, &snapshot, &after_dir, now, None)
            .map_err(|e| incomplete(&e, "write the restored mark"))?;
        journal.holds_checked = true;
        fsx::write_durable(&path, render_journal(&journal).as_bytes())
            .map_err(|e| incomplete(&e, "record the restore hold check"))?;
    } else if !exists(&root.join(RESTORED_MARK)) {
        write_mark_for(network_dir, &snapshot, &after_dir, now, None)
            .map_err(|e| incomplete(&e, "write the restored mark"))?;
    }
    Ok((journal, snapshot))
}

/// Resume from the journal, before any store opens (design §5).
fn resume(network_dir: &Path, now: SystemTime, holds: HoldCheck<'_>) -> Result<RestoreInfo> {
    let root = root(network_dir);
    let (journal, snapshot) = load_journal(network_dir, now, Some(holds))?;
    remove_record(&root).map_err(|e| incomplete(&e, "remove a stale attempt record"))?;
    sweep_keep_scratch(&root);
    match s4_state(network_dir, &journal, &snapshot)
        .map_err(|e| incomplete(&e, "read the wallet"))?
    {
        S4::Clean => return finish(network_dir, &journal, Vec::new(), true),
        S4::InLineage => {
            return match s4_policy() {
                S4Policy::Refuse => Err(StoreUpgradeError::RestoreIncomplete {
                    cause: IncompleteCause::S4OldBuildWrote,
                    journal_written: true,
                    detail: "the wallet data was already restored and another build wrote to it"
                        .into(),
                }),
                S4Policy::KeepLive => keep_live(network_dir, &journal, &snapshot, now, false),
            };
        }
        S4::OtherLineage => {
            return Err(StoreUpgradeError::RestoreIncomplete {
                cause: IncompleteCause::S4OtherLineage,
                journal_written: true,
                detail: "the wallet data in place is not the restored wallet data; nothing was \
                         changed"
                    .into(),
            });
        }
        S4::No => {}
    }
    let snapshot_dir = root.join(&journal.snapshot);
    let mut during = During::new(&root, now);
    for e in &journal.stores {
        settle(network_dir, &journal, &snapshot_dir, e, &mut during)
            .map_err(|err| incomplete(&err, "finish the restore"))?;
    }
    finish(
        network_dir,
        &journal,
        during.dir.into_iter().collect(),
        true,
    )
}

/// The notStarted screen's "Cancel restore" (MG (x)): drop a restore that
/// hasn't begun replacing files. Removes what a stopped attempt made (only
/// dirs carrying its id, as the next start would), then the request. Once a
/// journal exists the restore can only be finished, so this refuses with
/// `RestoreIncomplete{journal_written: true}` and changes nothing. Nothing
/// pending is `Ok`.
pub fn cancel_restore(network_dir: &Path) -> Result<()> {
    let _locks = lock_stores(network_dir)?;
    let root = root(network_dir);
    match pending_restore(network_dir)
        .map_err(StoreUpgradeError::io("read the restore marker", true))?
    {
        Some(PendingRestore::InProgress) => Err(incomplete_other(
            "the restore has begun replacing files and can only be finished".into(),
        )),
        _ => {
            sweep_left_over_attempt(&root);
            fsx::remove_durable(&root.join(RESTORE_REQUESTED))
                .map_err(StoreUpgradeError::io("clear the restore request", true))
        }
    }
}

/// "Keep the current files" (MG Q93 §1): from an S4 refusal, keep what is
/// live exactly as KeepLive does (S4-3), whatever its lineage. `Ok(None)`
/// when no restore is part-done or it is not at S4: nothing is kept, and the
/// next start resumes as before.
pub fn keep_current_files(network_dir: &Path, now: SystemTime) -> Result<Option<RestoreInfo>> {
    let _locks = gates(network_dir)?;
    let pending = pending_restore(network_dir)
        .map_err(StoreUpgradeError::io("read the restore marker", true))?;
    if pending != Some(PendingRestore::InProgress) {
        return Ok(None);
    }
    sweep_keep_scratch(&root(network_dir));
    let (journal, snapshot) = load_journal(network_dir, now, None)?;
    match s4_state(network_dir, &journal, &snapshot)
        .map_err(|e| incomplete(&e, "read the wallet"))?
    {
        S4::No => Ok(None),
        S4::Clean => finish(network_dir, &journal, Vec::new(), true).map(Some),
        S4::InLineage | S4::OtherLineage => {
            keep_live(network_dir, &journal, &snapshot, now, true).map(Some)
        }
    }
}

/// Every path restore touches in a network directory, in order, for support
/// docs (design §9).
pub fn touched_paths() -> Vec<String> {
    let b = UPGRADE_BACKUPS_DIR;
    let mut v = vec![format!("{b}/{RESTORE_REQUESTED}")];
    v.push(format!("{b}/{}-<UTC>/ (read)", snapshot::BEFORE_PREFIX));
    for name in STORE_FILES {
        v.push(format!(
            "{name}, {name}-wal, {name}-shm, {name}-journal (quiesce)"
        ));
    }
    v.push(format!("{b}/{RESTORE_ATTEMPT}"));
    v.push(format!("{b}/{AFTER_PREFIX}-<UTC>/"));
    v.push(format!("{b}/{STAGING_PREFIX}-<UTC>/"));
    v.push(format!("{b}/{RESTORED_MARK}"));
    v.push(format!("{b}/{RESTORE_JOURNAL}"));
    v.push(format!("{b}/{DURING_PREFIX}-<UTC>/{KEPT} (resume only)"));
    v.push(format!(
        "{b}/{AFTER_PREFIX}-<UTC>/{SAFE_TO_DELETE}, {b}/{STAGING_PREFIX}-<UTC>/{SAFE_TO_DELETE} (failed cleanup only)"
    ));
    v
}
