//! Descriptor-bound owner-only cache directory operations.
//!
//! On Unix, every open, write, publish, list, and unlink runs through an open
//! `O_DIRECTORY | O_NOFOLLOW` descriptor (`openat`, `mkdirat`, `renameat_with`,
//! `linkat`, `unlinkat`, `statat`, `Dir::read_from`), so a symlink swapped into
//! the path after verification is never followed. On Windows, reparse points
//! are refused and directory/file identities are verified via
//! `GetFileInformationByHandle` (`dwVolumeSerialNumber`, `nFileIndexHigh`,
//! `nFileIndexLow`).

use std::io;
use std::path::Path;
use std::time::SystemTime;

fn check_leaf(name: &str) -> io::Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid cache entry name",
        ));
    }
    Ok(())
}

/// An owner-only local cache directory bound to a verified directory handle.
pub struct PrivateCacheDir {
    #[cfg(unix)]
    fd: std::os::fd::OwnedFd,
    #[cfg(windows)]
    path: std::path::PathBuf,
    #[cfg(windows)]
    id: win::FileId,
    #[cfg(not(any(unix, windows)))]
    path: std::path::PathBuf,
}

impl PrivateCacheDir {
    /// Opens an existing owner-only cache directory (or creates the leaf
    /// directory with mode `0700` when `create` is true) without following a
    /// symlink at the leaf or accepting an insecure ancestor.
    pub fn open(dir: &Path, create: bool) -> io::Result<Self> {
        #[cfg(unix)]
        return unix_impl::open(dir, create);
        #[cfg(windows)]
        return win::open(dir, create);
        #[cfg(not(any(unix, windows)))]
        {
            if create {
                std::fs::create_dir(dir).or_else(|e| {
                    if e.kind() == io::ErrorKind::AlreadyExists {
                        Ok(())
                    } else {
                        Err(e)
                    }
                })?;
            }
            Ok(Self {
                path: dir.to_path_buf(),
            })
        }
    }

    /// Reads an owner-only regular file (single hard link, not a symlink)
    /// directly inside this directory, capped at `max_bytes`.
    pub fn read_file(&self, name: &str, max_bytes: u64) -> io::Result<Vec<u8>> {
        check_leaf(name)?;
        #[cfg(unix)]
        return unix_impl::read_file(&self.fd, name, max_bytes);
        #[cfg(windows)]
        return win::read_file(&self.path, self.id, name, max_bytes);
        #[cfg(not(any(unix, windows)))]
        {
            use std::io::Read;
            let file = crate::open_owner_only(&self.path.join(name))?;
            let meta = file.metadata()?;
            if crate::not_sole(&meta).is_some() || meta.len() > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "invalid cache file",
                ));
            }
            let mut out = Vec::with_capacity(meta.len() as usize);
            file.take(max_bytes + 1).read_to_end(&mut out)?;
            if out.len() as u64 > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "cache file too large",
                ));
            }
            Ok(out)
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
        #[cfg(windows)]
        return win::write_new_exclusive(&self.path, self.id, tmp_name, final_name, bytes);
        #[cfg(not(any(unix, windows)))]
        {
            use std::io::Write;
            let tmp = self.path.join(tmp_name);
            let target = self.path.join(final_name);
            let mut f = crate::create_new_owner_only(&tmp)?;
            let res = f.write_all(bytes).and_then(|()| f.flush());
            drop(f);
            if let Err(e) = res {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
            if let Err(e) = crate::rename_noreplace(&tmp, &target) {
                let _ = std::fs::remove_file(&tmp);
                return Err(e);
            }
            Ok(())
        }
    }

    /// Lists regular, sole-linked, owner-owned files directly inside this
    /// directory along with their modification times.
    pub fn list_regular_files(&self) -> io::Result<Vec<(String, SystemTime)>> {
        #[cfg(unix)]
        return unix_impl::list_regular_files(&self.fd);
        #[cfg(windows)]
        return win::list_regular_files(&self.path, self.id);
        #[cfg(not(any(unix, windows)))]
        {
            let mut out = Vec::new();
            for entry in std::fs::read_dir(&self.path)? {
                let Ok(entry) = entry else { continue };
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                    continue;
                };
                if crate::not_sole(&meta).is_none() {
                    out.push((name, meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
                }
            }
            Ok(out)
        }
    }

    /// Unlinks a regular, sole-linked file directly inside this directory.
    pub fn unlink_regular(&self, name: &str) -> io::Result<()> {
        check_leaf(name)?;
        #[cfg(unix)]
        return unix_impl::unlink_regular(&self.fd, name);
        #[cfg(windows)]
        return win::unlink_regular(&self.path, self.id, name);
        #[cfg(not(any(unix, windows)))]
        {
            let path = self.path.join(name);
            let meta = std::fs::symlink_metadata(&path)?;
            if crate::not_sole(&meta).is_some() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "not a sole regular file",
                ));
            }
            std::fs::remove_file(path)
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

    use super::PrivateCacheDir;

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
        let Some(parent) = dir.parent() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cache dir has no parent",
            ));
        };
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

    pub(super) fn read_file(dir_fd: &OwnedFd, name: &str, max_bytes: u64) -> io::Result<Vec<u8>> {
        let flags =
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NOCTTY | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let fd = openat(dir_fd, name, flags, Mode::empty())?;
        let file = std::fs::File::from(fd);
        let meta = file.metadata()?;
        let euid = rustix::process::geteuid().as_raw();
        if crate::not_sole(&meta).is_some()
            || meta.uid() != euid
            || meta.mode() & 0o077 != 0
            || meta.len() == 0
            || meta.len() > max_bytes
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid owner-only cache file",
            ));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(max_bytes + 1).read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() as u64 > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "cache file exceeds size limit",
            ));
        }
        Ok(bytes)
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
        let _ = unlinkat(dir_fd, tmp_name, AtFlags::empty());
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

    pub(super) fn unlink_regular(dir_fd: &OwnedFd, name: &str) -> io::Result<()> {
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
        unlinkat(dir_fd, name, AtFlags::empty())?;
        Ok(())
    }
}

#[cfg(windows)]
mod win {
    use std::io::{self, Read, Write};
    use std::mem::MaybeUninit;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use std::ptr::null_mut;
    use std::time::SystemTime;

    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_EXISTING,
    };

    use super::PrivateCacheDir;

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) struct FileId {
        volume: u32,
        index_high: u32,
        index_low: u32,
    }

    fn handle_id(handle: std::os::windows::io::RawHandle) -> io::Result<FileId> {
        let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: `handle` is an open file or directory handle and `info` is writable.
        if unsafe { GetFileInformationByHandle(handle, info.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let info = unsafe { info.assume_init() };
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "path is a reparse point",
            ));
        }
        Ok(FileId {
            volume: info.dwVolumeSerialNumber,
            index_high: info.nFileIndexHigh,
            index_low: info.nFileIndexLow,
        })
    }

    fn path_id(path: &Path, is_dir: bool) -> io::Result<FileId> {
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
        if is_dir {
            flags |= FILE_FLAG_BACKUP_SEMANTICS;
        }
        // SAFETY: `wide` is a NUL-terminated UTF-16 buffer live for the call.
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null_mut(),
                OPEN_EXISTING,
                flags,
                null_mut(),
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw) };
        handle_id(owned.as_raw_handle())
    }

    fn verify_dir(path: &Path, expected: FileId) -> io::Result<()> {
        let meta = std::fs::symlink_metadata(path)?;
        if meta.file_type().is_symlink()
            || !meta.is_dir()
            || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid cache directory",
            ));
        }
        if path_id(path, true)? != expected {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "cache directory identity changed",
            ));
        }
        Ok(())
    }

    pub(super) fn open(dir: &Path, create: bool) -> io::Result<PrivateCacheDir> {
        let Some(parent) = dir.parent() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cache dir has no parent",
            ));
        };
        let parent_meta = std::fs::symlink_metadata(parent)?;
        if parent_meta.file_type().is_symlink()
            || !parent_meta.is_dir()
            || parent_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid cache parent directory",
            ));
        }
        match std::fs::symlink_metadata(dir) {
            Ok(meta)
                if meta.file_type().is_symlink()
                    || !meta.is_dir()
                    || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 =>
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "cache directory is a link or non-directory",
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound && create => {
                match std::fs::DirBuilder::new().create(dir) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e),
                }
            }
            Err(e) => return Err(e),
        }
        let id = path_id(dir, true)?;
        verify_dir(dir, id)?;
        Ok(PrivateCacheDir {
            path: dir.to_path_buf(),
            id,
        })
    }

    pub(super) fn read_file(
        dir: &Path,
        dir_id: FileId,
        name: &str,
        max_bytes: u64,
    ) -> io::Result<Vec<u8>> {
        verify_dir(dir, dir_id)?;
        let file = crate::open_owner_only(&dir.join(name))?;
        let meta = file.metadata()?;
        if crate::not_sole(&meta).is_some() || meta.len() == 0 || meta.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid cache file",
            ));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(max_bytes + 1).read_to_end(&mut bytes)?;
        if bytes.is_empty() || bytes.len() as u64 > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "cache file exceeds size limit",
            ));
        }
        Ok(bytes)
    }

    fn remove_matching_file(dir: &Path, dir_id: FileId, path: &Path, expected_file: FileId) {
        if verify_dir(dir, dir_id).is_err() {
            return;
        }
        if path_id(path, false).ok() != Some(expected_file) {
            return;
        }
        let _ = std::fs::remove_file(path);
    }

    pub(super) fn write_new_exclusive(
        dir: &Path,
        dir_id: FileId,
        tmp_name: &str,
        final_name: &str,
        bytes: &[u8],
    ) -> io::Result<()> {
        verify_dir(dir, dir_id)?;
        let tmp = dir.join(tmp_name);
        let target = dir.join(final_name);
        let mut file = crate::create_new_owner_only(&tmp)?;
        let tmp_id = handle_id(file.as_raw_handle())?;
        let write_res = file.write_all(bytes).and_then(|()| file.flush());
        drop(file);
        if let Err(e) = write_res {
            remove_matching_file(dir, dir_id, &tmp, tmp_id);
            return Err(e);
        }
        if let Err(e) = verify_dir(dir, dir_id) {
            remove_matching_file(dir, dir_id, &tmp, tmp_id);
            return Err(e);
        }
        if let Err(e) = crate::rename_noreplace(&tmp, &target) {
            remove_matching_file(dir, dir_id, &tmp, tmp_id);
            return Err(e);
        }
        Ok(())
    }

    pub(super) fn list_regular_files(
        dir: &Path,
        dir_id: FileId,
    ) -> io::Result<Vec<(String, SystemTime)>> {
        verify_dir(dir, dir_id)?;
        let mut out = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let Ok(entry) = entry else { continue };
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if crate::not_sole(&meta).is_none()
                && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            {
                out.push((name, meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
            }
        }
        Ok(out)
    }

    pub(super) fn unlink_regular(dir: &Path, dir_id: FileId, name: &str) -> io::Result<()> {
        verify_dir(dir, dir_id)?;
        let path = dir.join(name);
        let meta = std::fs::symlink_metadata(&path)?;
        if crate::not_sole(&meta).is_some()
            || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "not a regular cache file",
            ));
        }
        let file_id = path_id(&path, false)?;
        remove_matching_file(dir, dir_id, &path, file_id);
        Ok(())
    }
}
