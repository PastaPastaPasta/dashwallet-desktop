//! File-system helpers: private directories, durable writes, UTC stamps and
//! the test-only fault points.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn create_private_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    fs::DirBuilder::new().create(path)
}

#[cfg(any(windows, test))]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[cfg(any(windows, test))]
fn is_reparse_point(file_attributes: u32) -> bool {
    file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub(crate) fn check_private_dir(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let safe = meta.is_dir();
    #[cfg(unix)]
    let safe = safe && {
        use std::os::unix::fs::MetadataExt;
        meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o022 == 0
    };
    #[cfg(windows)]
    let safe = safe && {
        use std::os::windows::fs::MetadataExt;
        !is_reparse_point(meta.file_attributes())
    };
    if !safe {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{} is not an owner-controlled directory", path.display()),
        ));
    }
    Ok(())
}

pub(crate) fn ensure_private_dir(path: &Path) -> io::Result<()> {
    match create_private_dir(path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => check_private_dir(path),
        other => other,
    }
}

pub(crate) fn fsync_dir(path: &Path) -> io::Result<()> {
    #[cfg(test)]
    if let Err(e) = fault("fsx.fsync_dir") {
        return Err(io::Error::other(e.to_string()));
    }
    #[cfg(unix)]
    {
        fs::File::open(path)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

pub(crate) fn fsync_file(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .read(true)
        .write(!cfg!(unix))
        .open(path)?
        .sync_all()
}

/// Write `bytes` to `path` via `path.partial`, fsync, rename, fsync the dir.
pub(crate) fn write_durable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".partial");
    let tmp = std::path::PathBuf::from(tmp);
    let mut file = create_partial(&tmp)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = written.and_then(|()| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    fsync_dir(dir)
}

pub(crate) fn create_partial(path: &Path) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Err(e)
            if e.kind() == io::ErrorKind::AlreadyExists
                && fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) =>
        {
            fs::remove_file(path)?;
            options.open(path)
        }
        result => result,
    }
}

/// Remove `path` if present and fsync its directory.
pub(crate) fn remove_durable(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    }
    fsync_dir(path.parent().unwrap_or(Path::new(".")))
}

/// The logs SQLite keeps beside a store.
pub(crate) const LOG_SUFFIXES: [&str; 2] = ["-wal", "-journal"];

/// `path` with `suffix` appended to its file name.
pub(crate) fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(suffix);
    PathBuf::from(p)
}

/// Copies [`copy_with_logs`] tries before it gives up.
const LOG_COPY_ATTEMPTS: usize = 3;

fn log_state(path: &Path) -> io::Result<Option<(u64, [u8; 32], usize)>> {
    use std::io::Read as _;
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let len = file.metadata()?.len();
    let mut head = [0u8; 32];
    let mut read = 0;
    while read < head.len() {
        match file.read(&mut head[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(Some((len, head, read)))
}

/// `from` and its logs copied to `to` with `copy`, as one set. A log that
/// comes or goes while the set is copied means a connection on `from`
/// checkpointed or committed into it meanwhile, so the copy of `from` may
/// be older than its log or torn: the whole set is copied again, up to
/// [`LOG_COPY_ATTEMPTS`] times, then an error. The same holds for a log
/// that stays but changes: each log's header and length are compared
/// before and after the copy. A log's copy failing while the log is still
/// there is returned, as is any failure on `from`.
pub(crate) fn copy_with_logs(
    from: &Path,
    to: &Path,
    copy: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let there = |suffix| fs::symlink_metadata(suffixed(from, suffix)).is_ok();
    let states = || -> io::Result<_> {
        let mut out = [None; LOG_SUFFIXES.len()];
        for (slot, suffix) in out.iter_mut().zip(LOG_SUFFIXES) {
            *slot = log_state(&suffixed(from, suffix))?;
        }
        Ok(out)
    };
    for _ in 0..LOG_COPY_ATTEMPTS {
        let before = states()?;
        copy(from, to)?;
        #[cfg(test)]
        AFTER_MAIN_COPY.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(from);
            }
        });
        let mut stable = true;
        for (suffix, was_there) in LOG_SUFFIXES.into_iter().zip(before) {
            if was_there.is_none() {
                continue;
            }
            match copy(&suffixed(from, suffix), &suffixed(to, suffix)) {
                Err(_) if !there(suffix) => {
                    stable = false;
                    break;
                }
                other => other?,
            }
        }
        if stable && states()? == before {
            return Ok(());
        }
        for path in std::iter::once(to.to_path_buf()).chain(LOG_SUFFIXES.map(|s| suffixed(to, s))) {
            match fs::remove_file(&path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
    }
    Err(io::Error::other(format!(
        "the log of {} kept changing while it was copied",
        from.display()
    )))
}

#[cfg(test)]
type LogCopyHook = Box<dyn FnMut(&Path)>;

#[cfg(test)]
thread_local! {
    /// Runs with `from` once [`copy_with_logs`] has copied it, before its
    /// logs.
    pub(crate) static AFTER_MAIN_COPY: std::cell::RefCell<Option<LogCopyHook>> =
        std::cell::RefCell::new(None);
}

/// `YYYYMMDDTHHMMSSZ` for `now`, in UTC.
pub(crate) fn utc_stamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

/// A directory name `{prefix}-{stamp}`, suffixed `-2`, `-3`… when taken.
pub(crate) fn fresh_name(parent: &Path, prefix: &str, now: SystemTime) -> String {
    let base = format!("{prefix}-{}", utc_stamp(now));
    if !parent.join(&base).exists() && !parent.join(format!("{base}.staging")).exists() {
        return base;
    }
    (2..)
        .map(|n| format!("{base}-{n}"))
        .find(|name| !parent.join(name).exists())
        .unwrap_or(base)
}

#[cfg(test)]
thread_local! {
    static FAULT: std::cell::RefCell<Option<(&'static str, u32)>> =
        const { std::cell::RefCell::new(None) };
}

/// Arm a one-shot fault at the `skip`-th hit (0-based) of `point`.
#[cfg(test)]
pub(crate) fn arm_fault(point: &'static str, skip: u32) {
    FAULT.with(|f| *f.borrow_mut() = Some((point, skip)));
}

#[cfg(test)]
pub(crate) fn disarm_fault() {
    FAULT.with(|f| *f.borrow_mut() = None);
}

#[cfg(test)]
pub(crate) fn fault(point: &'static str) -> crate::Result<()> {
    FAULT.with(|f| {
        let mut f = f.borrow_mut();
        match *f {
            Some((p, 0)) if p == point => {
                *f = None;
                Err(crate::StoreUpgradeError::InjectedFault(point))
            }
            Some((p, n)) if p == point => {
                *f = Some((p, n - 1));
                Ok(())
            }
            _ => Ok(()),
        }
    })
}

#[cfg(not(test))]
#[inline(always)]
pub(crate) fn fault(_point: &'static str) -> crate::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn utc_stamp_formats_known_instants() {
        assert_eq!(utc_stamp(UNIX_EPOCH), "19700101T000000Z");
        let t = UNIX_EPOCH + Duration::from_secs(1_795_567_800);
        assert_eq!(utc_stamp(t), "20261125T005000Z");
        let leap = UNIX_EPOCH + Duration::from_secs(951_782_400);
        assert_eq!(utc_stamp(leap), "20000229T000000Z");
    }

    fn plain_copy(from: &Path, to: &Path) -> io::Result<()> {
        fs::copy(from, to).map(drop)
    }

    fn after_main_copy(hook: impl FnMut(&Path) + 'static) {
        AFTER_MAIN_COPY.with(|h| *h.borrow_mut() = Some(Box::new(hook)));
    }

    fn clear_hook() {
        AFTER_MAIN_COPY.with(|h| *h.borrow_mut() = None);
    }

    #[test]
    fn a_log_that_goes_mid_copy_recopies_the_main_file() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&from, b"old").unwrap();
        fs::write(suffixed(&from, "-wal"), b"log").unwrap();
        let mut fired = 0;
        after_main_copy(move |from| {
            fired += 1;
            if fired == 1 {
                fs::write(from, b"checkpointed").unwrap();
                fs::remove_file(suffixed(from, "-wal")).unwrap();
            }
        });
        let copied = copy_with_logs(&from, &to, plain_copy);
        clear_hook();
        copied.unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"checkpointed");
        assert!(!suffixed(&to, "-wal").exists());
    }

    #[test]
    fn a_log_that_appears_mid_copy_is_copied_with_its_main_file() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&from, b"old").unwrap();
        let mut fired = 0;
        after_main_copy(move |from| {
            fired += 1;
            if fired == 1 {
                fs::write(from, b"new").unwrap();
                fs::write(suffixed(from, "-journal"), b"hot").unwrap();
            }
        });
        let copied = copy_with_logs(&from, &to, plain_copy);
        clear_hook();
        copied.unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"new");
        assert_eq!(fs::read(suffixed(&to, "-journal")).unwrap(), b"hot");
    }

    #[test]
    fn a_log_that_keeps_changing_fails_after_three_copies_and_leaves_none() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&from, b"main").unwrap();
        fs::write(suffixed(&from, "-wal"), b"log").unwrap();
        let fired = std::rc::Rc::new(std::cell::Cell::new(0));
        let count = std::rc::Rc::clone(&fired);
        after_main_copy(move |from| {
            count.set(count.get() + 1);
            let wal = suffixed(from, "-wal");
            if wal.exists() {
                fs::remove_file(wal).unwrap();
            } else {
                fs::write(wal, b"log").unwrap();
            }
        });
        let err = copy_with_logs(&from, &to, plain_copy).unwrap_err();
        clear_hook();
        assert_eq!(err.kind(), io::ErrorKind::Other);
        assert_eq!(fired.get(), LOG_COPY_ATTEMPTS);
        assert!(!to.exists());
        assert!(!suffixed(&to, "-wal").exists());
    }

    #[test]
    fn a_missing_main_file_is_not_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(suffixed(&from, "-wal"), b"log").unwrap();
        let err = copy_with_logs(&from, &to, plain_copy).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert!(!suffixed(&to, "-wal").exists());
    }

    #[test]
    fn a_log_copy_failing_while_the_log_is_there_is_returned() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&from, b"main").unwrap();
        fs::write(suffixed(&from, "-wal"), b"log").unwrap();
        let err = copy_with_logs(&from, &to, |from, to| {
            if from.ends_with("a-wal") {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            plain_copy(from, to)
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }

    #[test]
    fn reparse_point_flag_detects_windows_reparse_directories() {
        assert!(!is_reparse_point(0x0010));
        assert!(is_reparse_point(FILE_ATTRIBUTE_REPARSE_POINT));
        assert!(is_reparse_point(0x0010 | FILE_ATTRIBUTE_REPARSE_POINT));
    }
}
