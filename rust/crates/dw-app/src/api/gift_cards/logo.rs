//! Merchant logos for the gift card catalogs. The webview loads no remote
//! content (DASHPAY §3.8), so the backend fetches each logo with the
//! provider's HTTP client, checks the source against the provider's logo
//! host, decodes it and hands the renderer a re-encoded PNG `data:` URL.

use std::collections::HashMap;
use std::future::Future;
use std::io::Cursor;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use image::imageops::FilterType;
use image::{ImageFormat, ImageReader, Limits};
use reqwest::{Client, StatusCode, Url, header};

pub(crate) const MAX_BYTES: usize = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SIDE: u32 = 1024;
const MAX_ALLOC: u64 = 32 << 20;
const SIDE: u32 = 96;
const MAX_CACHED: usize = 2048;
const PARALLEL: usize = 4;
const SOURCES_RETRY: Duration = Duration::from_secs(60);
const PREFIX: &str = "data:image/png;base64,";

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

/// Fetches `url` with `client` and re-encodes it. `client` must not follow
/// redirects; a redirected answer is refused, but a following client would
/// still have requested its target.
pub(crate) async fn fetch(client: &Client, host: &LogoHost, url: &Url) -> Result<String, LogoError> {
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
    tauri::async_runtime::spawn_blocking(move || reencode(&bytes))
        .await
        .map_err(|_| LogoError::NotImage)?
}

fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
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
pub(crate) fn reencode(bytes: &[u8]) -> Result<String, LogoError> {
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
    Ok(format!("{PREFIX}{}", STANDARD.encode(png)))
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Sources {
    Stale,
    Loaded,
    Failed(tokio::time::Instant),
}

/// The logos of one provider's catalog: the source of each brand's logo,
/// kept from the last catalog, and the re-encoded logos of this process.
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
    /// that loads and decodes. `still_allowed` is asked again once the
    /// fetch may start, since waiting for a turn can take a while.
    pub(crate) async fn logo(
        &self,
        client: &Client,
        brand: &str,
        still_allowed: impl Fn() -> bool,
    ) -> Option<String> {
        let url = (self.sources.lock().unwrap_or_else(|p| p.into_inner()))
            .get(brand)
            .cloned()?;
        if let Some(cached) = self.cached(&url) {
            return cached;
        }
        let _permit = self.parallel.acquire().await.ok()?;
        if let Some(cached) = self.cached(&url) {
            return cached;
        }
        if !still_allowed() {
            return None;
        }
        let result = fetch(client, &self.host, &url).await;
        let logo = result.as_ref().ok().cloned();
        if !matches!(result, Err(LogoError::Unreachable | LogoError::Busy)) {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if cache.len() >= MAX_CACHED {
                cache.clear();
            }
            cache.insert(url, logo.clone());
        }
        logo
    }

    fn cached(&self, url: &Url) -> Option<Option<String>> {
        (self.cache.lock().unwrap_or_else(|p| p.into_inner()))
            .get(url)
            .cloned()
    }
}

#[cfg(test)]
mod tests;
