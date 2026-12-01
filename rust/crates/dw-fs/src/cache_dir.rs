//! Descriptor-bound owner-only cache directory operations.
//!
//! On Unix, every open, write, publish, list, and unlink runs through an open
//! `O_DIRECTORY | O_NOFOLLOW` descriptor (`openat`, `mkdirat`, `renameat_with`,
//! `linkat`, `unlinkat`, `statat`, `Dir::read_from`), so a symlink swapped into
//! the path after verification is never followed. Non-Unix platforms return
//! `io::ErrorKind::Unsupported` so callers fall back cleanly to in-memory
//! caching without pathname-race or ACL gaps.

use std::io;
use std::path::Path;
use std::time::SystemTime;

fn check_leaf(name: &str) -> io::Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains('\0')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid cache entry name",
        ));
    }
    let mut components = Path::new(name).components();
    if !matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    ) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid cache entry name",
        ));
    }
    Ok(())
}

/// Stable identity of a verified regular file inside [`PrivateCacheDir`].
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct CacheEntryId {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

/// Result of reading a verified owner-only, sole-linked regular file.
pub enum CacheRead {
    /// The file contents (non-empty and within `max_bytes`) and its identity.
    Hit(Vec<u8>, CacheEntryId),
    /// The file passed ownership/link checks but was empty or exceeded `max_bytes`.
    InvalidSize(CacheEntryId),
}

/// An owner-only local cache directory bound to a verified directory handle.
pub struct PrivateCacheDir {
    #[cfg(unix)]
    fd: std::os::fd::OwnedFd,
}

impl PrivateCacheDir {
    /// Opens an existing owner-only cache directory (or creates the leaf
    /// directory with mode `0700` when `create` is true) without following a
    /// symlink at the leaf or accepting an insecure ancestor.
    pub fn open(dir: &Path, create: bool) -> io::Result<Self> {
        #[cfg(unix)]
        return unix_impl::open(dir, create);
        #[cfg(not(unix))]
        {
            let _ = (dir, create);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "descriptor-bound private cache directory is unsupported on this platform",
            ))
        }
    }

    /// Reads an owner-only regular file (single hard link, not a symlink)
    /// directly inside this directory, capped at `max_bytes`, returning
    /// [`CacheRead::InvalidSize`] if the verified regular entry is empty or
    /// oversized so callers can repair only that exact entry.
    pub fn read_file_checked(&self, name: &str, max_bytes: u64) -> io::Result<CacheRead> {
        check_leaf(name)?;
        #[cfg(unix)]
        return unix_impl::read_file_checked(&self.fd, name, max_bytes);
        #[cfg(not(unix))]
        {
            let _ = (name, max_bytes);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "descriptor-bound private cache directory is unsupported on this platform",
            ))
        }
    }

    /// Exclusively creates `tmp_name`, writes `bytes`, and atomically publishes
    /// it to `final_name` without overwriting an existing entry. If publishing
    /// fails, removes only the `tmp_name` created by this call inside this
    /// directory.
    pub fn write_new_exclusive(
        &self,
        tmp_name: &str,
        final_name: &str,
        bytes: &[u8],
    ) -> io::Result<()> {
        check_leaf(tmp_name)?;
        check_leaf(final_name)?;
        #[cfg(unix)]
        return unix_impl::write_new_exclusive(&self.fd, tmp_name, final_name, bytes);
        #[cfg(not(unix))]
        {
            let _ = (tmp_name, final_name, bytes);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "descriptor-bound private cache directory is unsupported on this platform",
            ))
        }
    }

    /// Lists regular, sole-linked, owner-owned files directly inside this
    /// directory along with their modification times.
    pub fn list_regular_files(&self) -> io::Result<Vec<(String, SystemTime)>> {
        #[cfg(unix)]
        return unix_impl::list_regular_files(&self.fd);
        #[cfg(not(unix))]
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "descriptor-bound private cache directory is unsupported on this platform",
        ))
    }

    /// Unlinks a regular, sole-linked file directly inside this directory.
    pub fn unlink_regular(&self, name: &str) -> io::Result<()> {
        check_leaf(name)?;
        #[cfg(unix)]
        return unix_impl::unlink_regular(&self.fd, name, None);
        #[cfg(not(unix))]
        {
            let _ = name;
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "descriptor-bound private cache directory is unsupported on this platform",
            ))
        }
    }

    /// Unlinks a regular, sole-linked file directly inside this directory only
    /// if its identity still matches `expected`.
    pub fn unlink_if_matches(&self, name: &str, expected: CacheEntryId) -> io::Result<()> {
        check_leaf(name)?;
        #[cfg(unix)]
        return unix_impl::unlink_regular(&self.fd, name, Some(expected));
        #[cfg(not(unix))]
        {
            let _ = (name, expected);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "descriptor-bound private cache directory is unsupported on this platform",
            ))
        }
    }
}

#[cfg(unix)]
mod unix_impl {
    use std::ffi::OsStr;
    use std::io::{self, Read, Write};
    use std::os::fd::OwnedFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, Path};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use rustix::fs::{
        AtFlags, Dir, FileType, Mode, OFlags, Stat, fstat, linkat, mkdirat, openat, statat,
        unlinkat,
    };
    use rustix::io::Errno;

    use super::{CacheEntryId, CacheRead, PrivateCacheDir};

    const DIR_FLAGS: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    fn mode_0700() -> Mode {
        Mode::RUSR | Mode::WUSR | Mode::XUSR
    }

    fn mode_0600() -> Mode {
        Mode::RUSR | Mode::WUSR
    }

    fn verify_dir_stat(stat: &Stat) -> io::Result<()> {
        let euid = rustix::process::geteuid().as_raw();
        if FileType::from_raw_mode(stat.st_mode) != FileType::Directory {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                "not a directory",
            ));
        }
        if stat.st_uid != euid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "directory owned by another user",
            ));
        }
        #[allow(clippy::unnecessary_cast)]
        let mode = stat.st_mode as u32;
        if mode & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "directory permissions too open",
            ));
        }
        Ok(())
    }

    fn mtime_of(stat: &Stat) -> SystemTime {
        if stat.st_mtime >= 0 {
            UNIX_EPOCH + Duration::from_secs(stat.st_mtime as u64)
        } else {
            UNIX_EPOCH
        }
    }

    pub(super) fn open(dir: &Path, create: bool) -> io::Result<PrivateCacheDir> {
        let parent = dir
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let leaf = match dir.components().next_back() {
            Some(Component::Normal(name)) => name,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "cache dir must end with a normal directory name",
                ));
            }
        };
        if crate::insecure_ancestor(parent)?.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "cache parent has an insecure ancestor",
            ));
        }
        let parent_fd = rustix::fs::open(parent, DIR_FLAGS, Mode::empty())?;
        let fd = match openat(&parent_fd, leaf, DIR_FLAGS, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) if create => {
                match mkdirat(&parent_fd, leaf, mode_0700()) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(e) => return Err(e.into()),
                }
                openat(&parent_fd, leaf, DIR_FLAGS, Mode::empty())?
            }
            Err(e) => return Err(e.into()),
        };
        let stat = fstat(&fd)?;
        verify_dir_stat(&stat)?;
        Ok(PrivateCacheDir { fd })
    }

    pub(super) fn read_file_checked(
        dir_fd: &OwnedFd,
        name: &str,
        max_bytes: u64,
    ) -> io::Result<CacheRead> {
        let flags =
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NOCTTY | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let fd = openat(dir_fd, name, flags, Mode::empty())?;
        let file = std::fs::File::from(fd);
        let meta = file.metadata()?;
        let euid = rustix::process::geteuid().as_raw();
        if crate::not_sole(&meta).is_some() || meta.uid() != euid || meta.mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid owner-only cache file",
            ));
        }
        let id = CacheEntryId {
            dev: meta.dev(),
            ino: meta.ino(),
        };
        if meta.len() == 0 || meta.len() > max_bytes {
            return Ok(CacheRead::InvalidSize(id));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(max_bytes.saturating_add(1))
            .read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() as u64 > max_bytes {
            return Ok(CacheRead::InvalidSize(id));
        }
        Ok(CacheRead::Hit(bytes, id))
    }

    fn publish_noreplace(dir_fd: &OwnedFd, tmp_name: &str, final_name: &str) -> io::Result<()> {
        #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
        {
            use rustix::fs::{RenameFlags, renameat_with};
            let unsupported = [Errno::INVAL, Errno::NOSYS, Errno::NOTSUP, Errno::OPNOTSUPP];
            match renameat_with(dir_fd, tmp_name, dir_fd, final_name, RenameFlags::NOREPLACE) {
                Ok(()) => return Ok(()),
                Err(e) if !unsupported.contains(&e) => return Err(e.into()),
                Err(_) => {}
            }
        }
        linkat(dir_fd, tmp_name, dir_fd, final_name, AtFlags::empty())?;
        if let Err(e) = unlinkat(dir_fd, tmp_name, AtFlags::empty()) {
            let _ = unlinkat(dir_fd, final_name, AtFlags::empty());
            return Err(e.into());
        }
        Ok(())
    }

    pub(super) fn write_new_exclusive(
        dir_fd: &OwnedFd,
        tmp_name: &str,
        final_name: &str,
        bytes: &[u8],
    ) -> io::Result<()> {
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = openat(dir_fd, tmp_name, flags, mode_0600())?;
        let mut file = std::fs::File::from(fd);
        let write_res = file.write_all(bytes).and_then(|()| file.flush());
        drop(file);
        if let Err(e) = write_res {
            let _ = unlinkat(dir_fd, tmp_name, AtFlags::empty());
            return Err(e);
        }
        if let Err(e) = publish_noreplace(dir_fd, tmp_name, final_name) {
            let _ = unlinkat(dir_fd, tmp_name, AtFlags::empty());
            return Err(e);
        }
        Ok(())
    }

    pub(super) fn list_regular_files(dir_fd: &OwnedFd) -> io::Result<Vec<(String, SystemTime)>> {
        let dup = openat(dir_fd, ".", DIR_FLAGS, Mode::empty())?;
        let dir = Dir::read_from(dup)?;
        let euid = rustix::process::geteuid().as_raw();
        let mut out = Vec::new();
        for entry in dir {
            let Ok(entry) = entry else { continue };
            let raw = entry.file_name().to_bytes();
            if raw == b"." || raw == b".." {
                continue;
            }
            let Ok(name) = std::str::from_utf8(raw) else {
                continue;
            };
            let Ok(stat) = statat(dir_fd, OsStr::from_bytes(raw), AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
                && stat.st_nlink == 1
                && stat.st_uid == euid
            {
                out.push((name.to_owned(), mtime_of(&stat)));
            }
        }
        Ok(out)
    }

    pub(super) fn unlink_regular(
        dir_fd: &OwnedFd,
        name: &str,
        expected: Option<CacheEntryId>,
    ) -> io::Result<()> {
        let euid = rustix::process::geteuid().as_raw();
        let stat = statat(dir_fd, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
            || stat.st_nlink != 1
            || stat.st_uid != euid
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "not a sole regular file owned by current user",
            ));
        }
        if let Some(id) = expected {
            #[allow(clippy::unnecessary_cast)]
            let dev = stat.st_dev as u64;
            #[allow(clippy::unnecessary_cast)]
            let ino = stat.st_ino as u64;
            if dev != id.dev || ino != id.ino {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    "cache entry was replaced",
                ));
            }
        }
        unlinkat(dir_fd, name, AtFlags::empty())?;
        Ok(())
    }
}
