//! Merchant logos for the gift card catalogs. The webview loads no remote
//! content (DASHPAY §3.8), so the backend fetches each logo with the
//! provider's HTTP client, checks the source against the provider's logo
//! host, decodes it and hands the renderer a re-encoded PNG `data:` URL.

use std::collections::HashMap;
use std::future::Future;
use std::io::Cursor;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use dashcore::hashes::sha256;
use image::imageops::FilterType;
use image::{ImageFormat, ImageReader, Limits};
use reqwest::{Client, StatusCode, Url, header};

pub(crate) const MAX_BYTES: usize = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SIDE: u32 = 1024;
const MAX_ALLOC: u64 = 32 << 20;
const SIDE: u32 = 96;
const MAX_CACHED: usize = 2048;
const MAX_DISK_PNG_BYTES: u64 = 64 * 1024;
const PARALLEL: usize = 6;
const SOURCES_RETRY: Duration = Duration::from_secs(60);
const PREFIX: &str = "data:image/png;base64,";
const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";

/// Where a provider serves its logos.
#[derive(Clone, Copy, Debug)]
pub(crate) struct LogoHost {
    pub scheme: &'static str,
    pub host: &'static str,
    pub port: Option<u16>,
    pub path: &'static str,
}

pub(crate) const PIGGY: LogoHost = LogoHost {
    scheme: "https",
    host: "piggy.cards",
    port: None,
    path: "/image/",
};

pub(crate) const CTX: LogoHost = LogoHost {
    scheme: "https",
    host: "ctx-spend.s3.us-west-2.amazonaws.com",
    port: None,
    path: "/",
};

impl LogoHost {
    pub(crate) fn allows(&self, url: &Url) -> bool {
        url.scheme() == self.scheme
            && url.host_str() == Some(self.host)
            && url.port() == self.port
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.path().starts_with(self.path)
    }

    pub(crate) fn parse(&self, raw: &str) -> Option<Url> {
        Url::parse(raw.trim()).ok().filter(|url| self.allows(url))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LogoError {
    Refused,
    Unreachable,
    Status,
    /// A rate limit or a server error: worth asking again later.
    Busy,
    Oversize,
    NotImage,
}

/// Fetches `url` with `client` and re-encodes it as PNG bytes. `client` must
/// not follow redirects; a redirected answer is refused, but a following
/// client would still have requested its target.
pub(crate) async fn fetch_png(
    client: &Client,
    host: &LogoHost,
    url: &Url,
) -> Result<Vec<u8>, LogoError> {
    if !host.allows(url) {
        return Err(LogoError::Refused);
    }
    let mut response = client
        .get(url.clone())
        .timeout(TIMEOUT)
        .header(header::ACCEPT, "image/png, image/jpeg, image/gif")
        .send()
        .await
        .map_err(|_| LogoError::Unreachable)?;
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        return Err(LogoError::Busy);
    }
    if status != StatusCode::OK || response.url() != url {
        return Err(LogoError::Status);
    }
    if response.content_length().is_some_and(|n| n > MAX_BYTES as u64) {
        return Err(LogoError::Oversize);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| LogoError::Unreachable)? {
        if bytes.len().saturating_add(chunk.len()) > MAX_BYTES {
            return Err(LogoError::Oversize);
        }
        bytes.extend_from_slice(&chunk);
    }
    tauri::async_runtime::spawn_blocking(move || reencode_png(&bytes))
        .await
        .map_err(|_| LogoError::NotImage)?
}

#[cfg(test)]
pub(crate) async fn fetch(client: &Client, host: &LogoHost, url: &Url) -> Result<String, LogoError> {
    fetch_png(client, host, url).await.map(|png| to_data_url(&png))
}

fn to_data_url(png: &[u8]) -> String {
    format!("{PREFIX}{}", STANDARD.encode(png))
}

fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(PNG_MAGIC) {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else {
        None
    }
}

/// Decodes a PNG, JPEG or GIF (its first frame) and writes it again as a
/// PNG of at most `SIDE` pixels a side.
pub(crate) fn reencode_png(bytes: &[u8]) -> Result<Vec<u8>, LogoError> {
    let format = sniff(bytes).ok_or(LogoError::NotImage)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_ALLOC);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let decoded = catch_unwind(AssertUnwindSafe(|| reader.decode()))
        .map_err(|_| LogoError::NotImage)?
        .map_err(|_| LogoError::NotImage)?;
    let image = if decoded.width() > SIDE || decoded.height() > SIDE {
        decoded.resize(SIDE, SIDE, FilterType::Triangle)
    } else {
        decoded
    };
    let mut png = Vec::new();
    image
        .to_rgba8()
        .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        .map_err(|_| LogoError::NotImage)?;
    Ok(png)
}

#[cfg(test)]
pub(crate) fn reencode(bytes: &[u8]) -> Result<String, LogoError> {
    reencode_png(bytes).map(|png| to_data_url(&png))
}

const CACHE_FILE_PREFIX: &str = "logo-";
const CACHE_FILE_SUFFIX: &str = ".png";

fn is_cache_filename(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(CACHE_FILE_PREFIX) else {
        return false;
    };
    let Some(hex_part) = rest.strip_suffix(CACHE_FILE_SUFFIX) else {
        return false;
    };
    hex_part.len() == 64 && hex_part.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn disk_path(dir: &Path, url: &Url) -> PathBuf {
    let digest = sha256::Hash::hash(url.as_str().as_bytes());
    dir.join(format!("{CACHE_FILE_PREFIX}{digest}{CACHE_FILE_SUFFIX}"))
}

#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(not(unix))]
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity;

fn identity_of(meta: &std::fs::Metadata) -> FileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        FileIdentity
    }
}

fn verify_dir_entry(dir: &Path) -> Option<FileIdentity> {
    let meta = std::fs::symlink_metadata(dir).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 {
            return None;
        }
        if dw_fs::insecure_ancestor(dir).ok()?.is_some() {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    Some(identity_of(&meta))
}

fn verify_cache_dir(dir: &Path, create: bool) -> Option<FileIdentity> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() => return None,
        Ok(_) => return verify_dir_entry(dir),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && create => {}
        Err(_) => return None,
    }
    let parent = dir.parent()?;
    let parent_meta = std::fs::symlink_metadata(parent).ok()?;
    if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    if dw_fs::insecure_ancestor(parent).ok()?.is_some() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if parent_meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    verify_dir_entry(dir)
}

fn read_disk_cache(dir: &Path, url: &Url) -> Option<String> {
    use std::io::Read;
    verify_cache_dir(dir, false)?;
    let path = disk_path(dir, url);
    let file = dw_fs::open_owner_only(&path).ok()?;
    let meta = file.metadata().ok()?;
    if dw_fs::not_sole(&meta).is_some() || meta.len() == 0 || meta.len() > MAX_DISK_PNG_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_DISK_PNG_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty()
        || bytes.len() as u64 > MAX_DISK_PNG_BYTES
        || !bytes.starts_with(PNG_MAGIC)
    {
        return None;
    }
    Some(to_data_url(&bytes))
}

fn remove_verified_file(dir: &Path, dir_id: FileIdentity, path: &Path, file_id: FileIdentity) {
    if verify_cache_dir(dir, false) != Some(dir_id) {
        return;
    }
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if dw_fs::not_sole(&meta).is_some() || identity_of(&meta) != file_id {
        return;
    }
    let _ = std::fs::remove_file(path);
}

fn prune_disk_cache(dir: &Path, dir_id: FileIdentity) {
    if verify_cache_dir(dir, false) != Some(dir_id) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf, FileIdentity)> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|ft| ft.is_file()))
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(is_cache_filename)
        })
        .filter_map(|e| {
            let meta = std::fs::symlink_metadata(e.path()).ok()?;
            if dw_fs::not_sole(&meta).is_some() {
                return None;
            }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((mtime, e.path(), identity_of(&meta)))
        })
        .collect();
    if files.len() <= MAX_CACHED {
        return;
    }
    files.sort_by_key(|(mtime, _, _)| *mtime);
    for (_, path, file_id) in files.iter().take(files.len() - MAX_CACHED) {
        remove_verified_file(dir, dir_id, path, *file_id);
    }
}

fn write_disk_cache(dir: &Path, url: &Url, png: &[u8]) {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    if png.is_empty() || png.len() as u64 > MAX_DISK_PNG_BYTES || !png.starts_with(PNG_MAGIC) {
        return;
    }
    let Some(dir_id) = verify_cache_dir(dir, true) else {
        return;
    };
    let target = disk_path(dir, url);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!("logo-tmp.{}.{seq}", std::process::id()));
    let Ok(mut file) = dw_fs::create_new_owner_only(&tmp) else {
        return;
    };
    let Ok(tmp_meta) = file.metadata() else {
        return;
    };
    let tmp_id = identity_of(&tmp_meta);
    let write_ok = file.write_all(png).and_then(|()| file.flush()).is_ok();
    drop(file);
    if !write_ok || verify_cache_dir(dir, false) != Some(dir_id) {
        remove_verified_file(dir, dir_id, &tmp, tmp_id);
        return;
    }
    match dw_fs::rename_noreplace(&tmp, &target) {
        Ok(()) => {
            if seq.is_multiple_of(64) {
                prune_disk_cache(dir, dir_id);
            }
        }
        Err(_) => {
            remove_verified_file(dir, dir_id, &tmp, tmp_id);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Sources {
    Stale,
    Loaded,
    Failed(tokio::time::Instant),
}

/// The logos of one provider's catalog: the source of each brand's logo,
/// kept from the last catalog, with an in-memory and persistent disk cache
/// of re-encoded PNGs so icons survive restarts without re-downloading.
pub(crate) struct Logos {
    host: LogoHost,
    loaded: tokio::sync::Mutex<Sources>,
    sources: Mutex<HashMap<String, Url>>,
    cache: Mutex<HashMap<Url, Option<String>>>,
    parallel: tokio::sync::Semaphore,
}

impl Logos {
    pub(crate) fn new(host: LogoHost) -> Self {
        Self {
            host,
            loaded: tokio::sync::Mutex::new(Sources::Stale),
            sources: Mutex::new(HashMap::new()),
            cache: Mutex::new(HashMap::new()),
            parallel: tokio::sync::Semaphore::new(PARALLEL),
        }
    }

    /// The merchant list was loaded again: the next logo reloads the sources.
    pub(crate) fn catalog_changed(&self) {
        if let Ok(mut loaded) = self.loaded.try_lock() {
            *loaded = Sources::Stale;
        }
    }

    /// Marks sources loaded with `sources` directly (e.g. when a catalog call
    /// already returned them).
    pub(crate) async fn set_sources(&self, sources: HashMap<String, Url>) {
        let mut loaded = self.loaded.lock().await;
        self.remember(sources);
        *loaded = Sources::Loaded;
    }

    /// Loads the logo sources with `load` unless they are loaded, or their
    /// last load failed less than a minute ago. One load runs at a time;
    /// the logos asked for meanwhile wait for it.
    pub(crate) async fn load_sources<F, Fut>(&self, load: F)
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<HashMap<String, Url>>>,
    {
        let mut loaded = self.loaded.lock().await;
        let now = tokio::time::Instant::now();
        match *loaded {
            Sources::Loaded => return,
            Sources::Failed(at) if now < at + SOURCES_RETRY => return,
            _ => {}
        }
        *loaded = match load().await {
            Some(sources) => {
                self.remember(sources);
                Sources::Loaded
            }
            None => Sources::Failed(now),
        };
    }

    /// Replaces the brands' logo sources with a new catalog's.
    pub(crate) fn remember(&self, mut sources: HashMap<String, Url>) {
        sources.retain(|_, url| self.host.allows(url));
        *self.sources.lock().unwrap_or_else(|p| p.into_inner()) = sources;
    }

    /// The brand's logo as a PNG `data:` URL, or `None` when it has none
    /// that loads and decodes. Checks memory cache, then optional persistent
    /// `cache_dir` on disk, before fetching over the network.
    pub(crate) async fn logo_cached(
        &self,
        client: &Client,
        brand: &str,
        cache_dir: Option<&Path>,
        still_allowed: impl Fn() -> bool,
    ) -> Option<String> {
        let url = (self.sources.lock().unwrap_or_else(|p| p.into_inner()))
            .get(brand)
            .cloned()?;
        if let Some(cached) = self.cached(&url) {
            return cached;
        }
        if let Some(dir) = cache_dir {
            let dir_owned = dir.to_path_buf();
            let url_owned = url.clone();
            if let Ok(Some(from_disk)) =
                tauri::async_runtime::spawn_blocking(move || read_disk_cache(&dir_owned, &url_owned))
                    .await
            {
                self.insert_cache(url, Some(from_disk.clone()));
                return Some(from_disk);
            }
        }
        let _permit = self.parallel.acquire().await.ok()?;
        if let Some(cached) = self.cached(&url) {
            return cached;
        }
        if !still_allowed() {
            return None;
        }
        let result = fetch_png(client, &self.host, &url).await;
        let logo = match &result {
            Ok(png) => {
                if let Some(dir) = cache_dir {
                    let dir_owned = dir.to_path_buf();
                    let url_owned = url.clone();
                    let png_owned = png.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        write_disk_cache(&dir_owned, &url_owned, &png_owned);
                    })
                    .await;
                }
                Some(to_data_url(png))
            }
            Err(_) => None,
        };
        if !matches!(result, Err(LogoError::Unreachable | LogoError::Busy)) {
            self.insert_cache(url, logo.clone());
        }
        logo
    }

    #[cfg(test)]
    pub(crate) async fn logo(
        &self,
        client: &Client,
        brand: &str,
        still_allowed: impl Fn() -> bool,
    ) -> Option<String> {
        self.logo_cached(client, brand, None, still_allowed).await
    }

    fn insert_cache(&self, url: Url, value: Option<String>) {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if cache.len() >= MAX_CACHED {
            cache.clear();
        }
        cache.insert(url, value);
    }

    fn cached(&self, url: &Url) -> Option<Option<String>> {
        (self.cache.lock().unwrap_or_else(|p| p.into_inner()))
            .get(url)
            .cloned()
    }
}

#[cfg(test)]
mod tests;
