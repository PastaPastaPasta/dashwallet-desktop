//! Which folder under the data root holds each network's data. By default a
//! network lives in `<data root>/<dir name>` ([`DashNetwork::dir_name`]).
//! After the way out of a refused open (Q107 C1), the network starts over in
//! a new folder beside it, `<dir name>-recovered-<n>`, and
//! `<data root>/network-folders.json` (`{ "<dir name>": "<folder>" }`) names
//! it. The refused folder is left as it is.
//!
//! A missing record means every network uses its default folder. A record
//! that can't be read, doesn't parse, names anything but a
//! `<dir name>-recovered-<n>` folder, or names one that isn't there fails
//! closed: the network's folder is an error, never the default one. So does
//! a network whose default folder is another network's recorded one (a
//! devnet named like a recovery folder). A write replaces the record
//! atomically and durably. A pending record survives an interrupted
//! replacement so the next open finishes the same recovery.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::{DashNetwork, EngineError};
use dw_store_upgrade::RESTORED_MARK;

/// The record's name in the data root.
pub(crate) const NETWORK_FOLDERS_FILE: &str = "network-folders.json";
const PENDING_RECOVERY_FILE: &str = "network-folders.pending";

// InstanceLock excludes other processes. Engines in this process share it.
static REDIRECTS: Mutex<()> = Mutex::new(());

const RECOVERED: &str = "-recovered-";

/// The highest `n` a recovery folder may take.
const MAX_RECOVERED: u32 = 10_000;
const MAX_RECORD_BYTES: u64 = 1024 * 1024;

type Folders = BTreeMap<String, String>;

fn record_path(root: &Path) -> PathBuf {
    root.join(NETWORK_FOLDERS_FILE)
}

fn damaged(detail: impl std::fmt::Display) -> EngineError {
    EngineError::Storage(format!("{NETWORK_FOLDERS_FILE} can't be used: {detail}"))
}

/// Whether `folder` is `<dir_name>-recovered-<n>`, `n` ≥ 1 written without
/// leading zeros.
fn is_recovery_folder(dir_name: &str, folder: &str) -> bool {
    folder
        .strip_prefix(dir_name)
        .and_then(|rest| rest.strip_prefix(RECOVERED))
        .and_then(|n| n.parse::<u32>().ok().filter(|v| v.to_string() == n))
        .is_some_and(|n| (1..=MAX_RECOVERED).contains(&n))
}

fn read(path: &Path) -> Result<Option<Folders>, EngineError> {
    let file = match dw_fs::open_owner_only(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(damaged(e)),
    };
    let mut bytes = Vec::new();
    file.take(MAX_RECORD_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(damaged)?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(damaged("the record exceeds 1 MiB"));
    }
    let folders: Folders = serde_json::from_slice(&bytes).map_err(damaged)?;
    let plain = |name: &str| {
        !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', '\0'])
    };
    for (network, folder) in &folders {
        if !plain(network) || !is_recovery_folder(network, folder) {
            return Err(damaged(format!("{network:?} names {folder:?}")));
        }
    }
    Ok(Some(folders))
}

/// The folder of `network` under `root`.
pub(crate) fn resolve(root: &Path, network: &DashNetwork) -> Result<PathBuf, EngineError> {
    let _guard = REDIRECTS.lock().unwrap_or_else(|e| e.into_inner());
    crate::fsutil::refuse_insecure_dir(root)?;
    let name = network.dir_name();
    let mut folders = read(&record_path(root))?.unwrap_or_default();
    finish_pending(root, &mut folders)?;
    let Some(folder) = folders.get(&name) else {
        if folders.values().any(|folder| *folder == name) {
            return Err(damaged(format!("{name:?} is another network's folder")));
        }
        return Ok(root.join(name));
    };
    checked_folder(root, folder)
}

fn checked_folder(root: &Path, folder: &str) -> Result<PathBuf, EngineError> {
    let path = root.join(folder);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_dir() => Ok(path),
        Ok(_) => Err(damaged(format!("{folder:?} isn't a folder"))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Err(damaged(format!("{folder:?} is missing")))
        }
        Err(e) => Err(damaged(e)),
    }
}

/// Every redirected network's dir name with its folder's name.
pub(crate) fn redirects(root: &Path) -> Result<Folders, EngineError> {
    let _guard = REDIRECTS.lock().unwrap_or_else(|e| e.into_inner());
    crate::fsutil::refuse_insecure_dir(root)?;
    let folders = read(&record_path(root))?.unwrap_or_default();
    if let Some((name, folder)) = pending(root)?
        && folders.get(&name) != Some(&folder)
    {
        return Err(EngineError::RetryableIo(format!(
            "{PENDING_RECOVERY_FILE} awaits recovery before opening a network"
        )));
    }
    Ok(folders)
}

/// Creates `<dir name>-recovered-<n>` beside the network's folders, the
/// lowest `n` free, owner-only, with the restore's RESTORED mark in it, and
/// then records it as the network's folder. Writes only the new folder and
/// the record: nothing in the network's current folder.
pub(crate) fn recover(root: &Path, network: &DashNetwork) -> Result<PathBuf, EngineError> {
    let _guard = REDIRECTS.lock().unwrap_or_else(|e| e.into_inner());
    crate::fsutil::refuse_insecure_dir(root)?;
    let name = network.dir_name();
    let mut folders = read(&record_path(root))?.unwrap_or_default();
    if let Some((pending_name, path)) = finish_pending(root, &mut folders)?
        && pending_name == name
    {
        return Ok(path);
    }
    let left = folders.get(&name).unwrap_or(&name).clone();
    let mut created = None;
    for n in 1..=MAX_RECOVERED {
        let folder = format!("{name}{RECOVERED}{n}");
        let path = root.join(&folder);
        match std::fs::symlink_metadata(&path) {
            Ok(_) => continue,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        match create_owner_only_dir(&path) {
            Ok(()) => {
                created = Some((folder, path));
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    let Some((folder, path)) = created else {
        return Err(EngineError::Storage(format!(
            "no free {name}{RECOVERED}<n> folder up to {MAX_RECOVERED}"
        )));
    };
    let pending = BTreeMap::from([(name, folder)]);
    let written = write_restored_mark(&path, &left)
        .and_then(|()| sync_dir(root))
        .and_then(|()| write(root, PENDING_RECOVERY_FILE, &pending));
    if let Err(e) = written {
        let backups = path.join(dw_store_upgrade::UPGRADE_BACKUPS_DIR);
        let _ = std::fs::remove_file(backups.join(RESTORED_MARK));
        let _ = std::fs::remove_dir(&backups);
        let _ = std::fs::remove_dir(&path);
        return Err(e);
    }
    finish_pending(root, &mut folders)?;
    Ok(path)
}

fn pending(root: &Path) -> Result<Option<(String, String)>, EngineError> {
    let Some(pending) = read(&root.join(PENDING_RECOVERY_FILE))? else {
        return Ok(None);
    };
    if pending.len() != 1 {
        return Err(damaged(format!(
            "{PENDING_RECOVERY_FILE} must name one network"
        )));
    }
    Ok(pending.into_iter().next())
}

fn finish_pending(
    root: &Path,
    folders: &mut Folders,
) -> Result<Option<(String, PathBuf)>, EngineError> {
    let Some((name, folder)) = pending(root)? else {
        return Ok(None);
    };
    let path = checked_folder(root, &folder)?;
    let retry = |e| EngineError::RetryableIo(format!("finish recovering {name}: {e}"));
    if cfg!(windows) || folders.get(&name) != Some(&folder) {
        // The pending record must survive independently of the redirect.
        sync_dir(root).map_err(retry)?;
        folders.insert(name.clone(), folder);
        write(root, NETWORK_FOLDERS_FILE, folders).map_err(retry)?;
    }
    #[cfg(test)]
    if FAIL_FINAL_SYNC.get() {
        return Err(retry(io::Error::other("injected at the final sync").into()));
    }
    sync_dir(root).map_err(retry)?;
    if let Err(e) = remove_pending(root) {
        tracing::warn!(error = %e, "recovery redirect is durable; pending record cleanup will retry");
    }
    Ok(Some((name, path)))
}

fn remove_pending(root: &Path) -> io::Result<()> {
    #[cfg(test)]
    if FAIL_PENDING_CLEANUP.get() {
        return Err(io::Error::other(
            "injected while removing the pending record",
        ));
    }
    std::fs::remove_file(root.join(PENDING_RECOVERY_FILE))
}

fn sync_dir(dir: &Path) -> Result<(), EngineError> {
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Sets dw-store-upgrade's money-gate mark ([`RESTORED_MARK`]) in the new
/// folder `dir`, in the crate's format (it has no public writer), with no
/// pending payment: the folder holds no store whose payments could be held.
/// `left` names the folder the network left.
fn write_restored_mark(dir: &Path, left: &str) -> Result<(), EngineError> {
    let backups = dir.join(dw_store_upgrade::UPGRADE_BACKUPS_DIR);
    create_owner_only_dir(&backups)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let stamp = crate::csv_export::iso_local(now, 0).replace(['-', ':'], "");
    let text = format!("dw-store-upgrade restored\nformat 1\nrestored {stamp}Z from {left}\n");
    write_file(&backups, RESTORED_MARK, text.as_bytes())?;
    #[cfg(unix)]
    {
        std::fs::File::open(&backups)?.sync_all()?;
        std::fs::File::open(dir)?.sync_all()?;
    }
    Ok(())
}

#[cfg(windows)]
fn create_owner_only_dir(path: &Path) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "no recovery directory parent")
    })?;
    let staging = temporary(parent, "recovery-dir");
    std::fs::create_dir(&staging)?;
    let result = dw_fs::rename_write_through(&staging, path, false);
    if result.is_err() {
        let _ = std::fs::remove_dir(&staging);
    }
    result
}

#[cfg(not(windows))]
fn create_owner_only_dir(path: &Path) -> io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

#[cfg(test)]
thread_local! {
    static FAIL_BEFORE_RENAME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static FAIL_FINAL_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static FAIL_PENDING_CLEANUP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static FAIL_BEFORE_MARK_RENAME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Replaces the record: a temporary file of this write's own in `root`,
/// synced and renamed over the record; the caller syncs `root`. A failed
/// write leaves the record as it was and no temporary file.
fn write(root: &Path, record: &str, folders: &Folders) -> Result<(), EngineError> {
    let json =
        serde_json::to_vec_pretty(folders).map_err(|e| EngineError::Internal(e.to_string()))?;
    Ok(write_file(root, record, &json)?)
}

fn temporary(parent: &Path, name: &str) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    parent.join(format!(
        "{name}.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

fn write_file(parent: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let tmp = temporary(parent, name);
    let mut file = dw_fs::create_new_owner_only(&tmp)?;
    let written = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    drop(file);
    let written = written.and_then(|()| {
        #[cfg(test)]
        if (name == RESTORED_MARK && FAIL_BEFORE_MARK_RENAME.get())
            || (name != RESTORED_MARK && FAIL_BEFORE_RENAME.get())
        {
            return Err(io::Error::other("injected before the rename"));
        }
        let destination = parent.join(name);
        #[cfg(windows)]
        return dw_fs::rename_write_through(&tmp, &destination, true);
        #[cfg(not(windows))]
        std::fs::rename(&tmp, destination)
    });
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}
