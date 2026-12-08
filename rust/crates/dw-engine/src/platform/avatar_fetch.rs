//! The avatar fetch guard (DASHPAY §3.8; DP4-02 design, "The fetch
//! guard"). Avatar URLs come from other users' Platform documents, so every
//! hop is checked before anything connects to it: `https` on the default
//! port without user info, and every address the name resolves to public.
//! The HTTP client gets only the addresses that were checked (its resolver
//! is [`Checked`]), so it never resolves a name itself and a rebinding DNS
//! server cannot move a connection. Redirects are followed here, through
//! the same checks; the body is capped in size and the whole fetch in time.
//! Not part of the facade.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{ACCEPT, CONTENT_LENGTH, LOCATION, RETRY_AFTER};
use reqwest::redirect::Policy as RedirectPolicy;
use reqwest::{StatusCode, Url};
use tokio::sync::Mutex as AsyncMutex;
use tokio::sync::OwnedMutexGuard;

use super::avatar::Admission;

/// The largest avatar fetched or accepted from a file (§3.8).
pub(super) const MAX_BYTES: usize = 5 << 20;
/// The longest avatar URL (the contract's `maxLength`; the library drops
/// longer ones).
pub(super) const MAX_URL_LEN: usize = 2048;
/// The whole fetch, every hop included (§3.8).
const FETCH_TIME: Duration = Duration::from_secs(10);
const CONNECT_TIME: Duration = Duration::from_secs(5);
/// Redirects followed after the first request.
const MAX_REDIRECTS: usize = 3;
/// A 429 or 503 waits at least this long, and at most this long, whatever
/// `Retry-After` says (issue #1938).
pub(super) const RATE_LIMIT_MIN: Duration = Duration::from_secs(30);
pub(super) const RATE_LIMIT_MAX: Duration = Duration::from_secs(10 * 60);
/// Hosts remembered for a 429 or 503. Expired non-429 entries are dropped
/// immediately; an expired 429 stays one-at-a-time for [`RATE_LIMIT_MAX`]
/// more before it is dropped. What remains is capped, evicting expired 429s
/// and non-429s ahead of live 429s.
pub(super) const HOST_BACKOFFS: usize = 256;

/// Why a fetch failed. All but `TooLarge` are `avatar.fetch_failed` to a
/// host; the variant is kept for logs and tests.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(super) enum FetchError {
    /// The URL breaks a rule of its form (scheme, port, user info, length).
    #[error("refused URL: {0}")]
    Form(String),
    /// A host's address is not public (a literal, or a name's answer).
    #[error("refused address: {0}")]
    Address(String),
    #[error("over {MAX_BYTES} bytes")]
    TooLarge,
    #[error("HTTP status {0}")]
    Status(u16),
    /// The host answered 429 or 503. `after` is how long fetches of that
    /// host wait (already clamped). `repeat` is the remembered back-off:
    /// no request was made, and the failure was already logged.
    #[error("HTTP status {status}, retry after {after:?}")]
    RateLimited {
        status: u16,
        after: Duration,
        repeat: bool,
    },
    #[error("more than {MAX_REDIRECTS} redirects")]
    Redirects,
    #[error("timed out")]
    Timeout,
    #[error("{0}")]
    Network(String),
}

/// What counts as public, and which URLs are fetched. Production uses
/// [`FetchPolicy::STRICT`]; tests may also reach a local server (D20).
#[derive(Debug, Clone)]
pub(super) struct FetchPolicy {
    /// `https` on port 443 only (production).
    pub(super) https_only: bool,
    /// Addresses treated as public although they are not (tests only).
    pub(super) also_public: Vec<IpAddr>,
}

impl FetchPolicy {
    pub(super) const STRICT: Self = Self {
        https_only: true,
        also_public: Vec::new(),
    };

    /// The URL rules that need no network: scheme, port, user info and
    /// length, and an IP-literal host's address.
    pub(super) fn check_url(&self, url: &Url) -> Result<(), FetchError> {
        let form = |why: &str| Err(FetchError::Form(why.into()));
        if url.as_str().len() > MAX_URL_LEN {
            return form("longer than 2048 bytes");
        }
        match (url.scheme(), self.https_only) {
            ("https", _) | ("http", false) => {}
            _ => return form("not https"),
        }
        if !url.username().is_empty() || url.password().is_some() {
            return form("carries a user name or password");
        }
        if self.https_only && url.port().is_some_and(|p| p != 443) {
            return form("not the default port");
        }
        match url.host() {
            None => form("no host"),
            Some(url::Host::Domain(_)) => Ok(()),
            Some(url::Host::Ipv4(ip)) => self.check_ip(IpAddr::V4(ip)),
            Some(url::Host::Ipv6(ip)) => self.check_ip(IpAddr::V6(ip)),
        }
    }

    fn check_ip(&self, ip: IpAddr) -> Result<(), FetchError> {
        if is_public(ip) || self.also_public.contains(&ip) {
            Ok(())
        } else {
            Err(FetchError::Address(ip.to_string()))
        }
    }
}

/// Whether `ip` is a public unicast address (design: "Addresses").
fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || (a == 100 && (64..128).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // Forms that carry an IPv4 address: judge that address.
    let embedded = |hi: u16, lo: u16| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo));
    if s[..5] == [0; 5] && (s[5] == 0xffff || s[5] == 0) {
        // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible); `::` and `::1`
        // fall here too and are not public.
        return is_public_v4(embedded(s[6], s[7]));
    }
    if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
        return is_public_v4(embedded(s[6], s[7]));
    }
    // Global unicast only, without the special ranges inside it.
    (s[0] & 0xe000) == 0x2000
        && (s[0] != 0x2001 || s[1] >= 0x0200)
        && !(s[0] == 0x2001 && s[1] == 0x0db8)
        && s[0] != 0x2002
        // 3fff::/20, documentation (RFC 9637).
        && !(s[0] == 0x3fff && s[1] < 0x1000)
}

tokio::task_local! {
    /// What the fetch being made admits its name lookups under (D39).
    static ADMISSION: Admission;
}

/// Resolves a host name to addresses, the lookup admitted under
/// `admission` (D39): not made once that refuses it. The system resolver
/// in production; a script in tests.
pub(super) trait NameResolver: Send + Sync + 'static {
    fn lookup(
        &self,
        host: String,
        admission: Admission,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>;
}

type BlockingLookup = dyn Fn(&str) -> std::io::Result<Vec<IpAddr>> + Send + Sync;

/// A resolver that looks names up on a blocking thread: the system's
/// (`getaddrinfo`) in production. The thread admits the lookup and holds
/// the admission until it returns, so an off waits for a lookup running
/// (bounded by the system resolver's own timeout: DP4-02 D39) and one that
/// begins after an off is not made. A lookup given up on before a thread
/// takes it is not made either (D36).
pub(super) struct BlockingResolver {
    lookup: Arc<BlockingLookup>,
}

impl BlockingResolver {
    /// The operating system's resolver.
    pub(super) fn system() -> Self {
        Self::new(|host| {
            use std::net::ToSocketAddrs;
            Ok(((host, 0).to_socket_addrs()?).map(|a| a.ip()).collect())
        })
    }

    pub(super) fn new(
        lookup: impl Fn(&str) -> std::io::Result<Vec<IpAddr>> + Send + Sync + 'static,
    ) -> Self {
        Self {
            lookup: Arc::new(lookup),
        }
    }
}

impl NameResolver for BlockingResolver {
    fn lookup(
        &self,
        host: String,
        admission: Admission,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>> {
        let lookup = Arc::clone(&self.lookup);
        Box::pin(async move {
            // Dropped with this future, which is when the lookup is given up.
            let wanted = Arc::new(());
            let still = Arc::downgrade(&wanted);
            let worker = tokio::task::spawn_blocking(move || {
                let Some(_admitted) = admission.admit() else {
                    return Err(std::io::Error::other("contact pictures are off"));
                };
                let Some(_wanted) = still.upgrade() else {
                    return Err(std::io::Error::other("lookup given up"));
                };
                lookup(&host)
            });
            worker.await.map_err(std::io::Error::other)?
        })
    }
}

/// The client's resolver: one lookup, admitted under the fetch's
/// admission (D39), and every address must be public (D4), else the
/// connection is refused before it is made.
struct Checked {
    inner: Arc<dyn NameResolver>,
    policy: FetchPolicy,
}

impl Resolve for Checked {
    fn resolve(&self, name: Name) -> Resolving {
        // Outside a fetch (none is), nothing is looked up.
        let Ok(admission) = ADMISSION.try_with(Admission::clone) else {
            return Box::pin(async { Err("a lookup outside an avatar fetch".into()) });
        };
        let lookup = self.inner.lookup(name.as_str().to_owned(), admission);
        let policy = self.policy.clone();
        Box::pin(async move {
            let ips = lookup.await?;
            if ips.is_empty() {
                return Err("no address".into());
            }
            for ip in &ips {
                policy.check_ip(*ip)?;
            }
            // Port 0: the client puts the URL's port in.
            let addrs: Addrs = Box::new(ips.into_iter().map(|ip| SocketAddr::new(ip, 0)));
            Ok(addrs)
        })
    }
}

/// One host's rate-limit back-off (issue #1938).
struct HostLimit {
    /// No fetch of this host starts before this.
    until: std::time::Instant,
    status: u16,
    /// After a 429, later fetches of this host run one at a time.
    serial: bool,
}

/// Held across one fetch of a host that is fetched one at a time.
pub(super) struct HostTurn {
    _guard: Option<OwnedMutexGuard<()>>,
}

/// The guarded fetcher a session keeps.
pub(super) struct Fetcher {
    /// `None` when the guarded client could not be built (no TLS backend):
    /// every fetch then fails. Never an unconfigured client.
    client: Option<reqwest::Client>,
    policy: FetchPolicy,
    /// 429 and 503 back-off, keyed by lowercase host.
    hosts: Mutex<HashMap<String, HostLimit>>,
    /// The one-at-a-time lock for a host that has answered 429.
    turns: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl Fetcher {
    pub(super) fn new(policy: FetchPolicy, resolver: Arc<dyn NameResolver>) -> Self {
        let client = reqwest::Client::builder()
            .redirect(RedirectPolicy::none())
            // The environment's proxy variables must not route around the
            // address check (D5).
            .no_proxy()
            // No pool: a connect is then made inside the fetch, never
            // finished in a task of its own after the fetch was dropped (an
            // off: D39).
            .pool_max_idle_per_host(0)
            .dns_resolver(Arc::new(Checked {
                inner: resolver,
                policy: policy.clone(),
            }))
            .https_only(policy.https_only)
            .connect_timeout(CONNECT_TIME)
            .timeout(FETCH_TIME)
            .referer(false)
            .user_agent("dashpay-desktop")
            .build()
            .inspect_err(|e| tracing::warn!(error = %e, "avatar HTTP client unavailable"))
            .ok();
        Self {
            client,
            policy,
            hosts: Mutex::default(),
            turns: Mutex::default(),
        }
    }

    /// The URL rules that need no network (the policy's).
    pub(super) fn check_url(&self, url: &Url) -> Result<(), FetchError> {
        self.policy.check_url(url)
    }

    /// The bytes at `url`, following at most [`MAX_REDIRECTS`] redirects,
    /// every hop checked first, within [`FETCH_TIME`] and [`MAX_BYTES`];
    /// its name lookups under `admission` (D39). A host in its 429/503
    /// back-off fails here without a request. Tests call this directly;
    /// the pipeline takes its fetch permit between [`Self::reserve`] and
    /// [`Self::perform`].
    #[cfg(test)]
    pub(super) async fn fetch(
        &self,
        url: &Url,
        admission: Admission,
    ) -> Result<Vec<u8>, FetchError> {
        let turn = self.reserve(url).await?;
        let result = self.perform(url, admission).await;
        drop(turn);
        result
    }

    /// The host lock, or the remembered back-off when the host is still
    /// waiting. The caller holds the lock across [`Self::perform`] and
    /// takes the session's fetch permit only after this returns, so a
    /// queue for one host does not occupy every fetch slot.
    pub(super) async fn reserve(&self, url: &Url) -> Result<HostTurn, FetchError> {
        loop {
            if let Some(err) = self.repeat(url) {
                return Err(err);
            }
            let mutex = self.serial_lock(url);
            let guard = match mutex {
                Some(mutex) => Some(mutex.lock_owned().await),
                None => None,
            };
            if self.repeat(url).is_some() {
                continue;
            }
            // A 429 landed after we decided this host was not serial.
            if guard.is_none() && self.is_serial(url) {
                continue;
            }
            return Ok(HostTurn { _guard: guard });
        }
    }

    /// The request itself. The caller holds the [`HostTurn`] from
    /// [`Self::reserve`].
    pub(super) async fn perform(
        &self,
        url: &Url,
        admission: Admission,
    ) -> Result<Vec<u8>, FetchError> {
        let follow = ADMISSION.scope(admission, self.follow(url.clone()));
        tokio::time::timeout(FETCH_TIME, follow)
            .await
            .unwrap_or(Err(FetchError::Timeout))
    }

    fn host_key(url: &Url) -> Option<String> {
        url.host_str().map(str::to_ascii_lowercase)
    }

    fn repeat(&self, url: &Url) -> Option<FetchError> {
        let host = Self::host_key(url)?;
        let hosts = self.hosts.lock().unwrap();
        let state = hosts.get(&host)?;
        let left = state
            .until
            .saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return None;
        }
        Some(FetchError::RateLimited {
            status: state.status,
            after: left,
            repeat: true,
        })
    }

    fn is_serial(&self, url: &Url) -> bool {
        let Some(host) = Self::host_key(url) else {
            return false;
        };
        self.hosts
            .lock()
            .unwrap()
            .get(&host)
            .is_some_and(|state| state.serial)
    }

    fn serial_lock(&self, url: &Url) -> Option<Arc<AsyncMutex<()>>> {
        let host = Self::host_key(url)?;
        let hosts = self.hosts.lock().unwrap();
        if !hosts.get(&host).is_some_and(|state| state.serial) {
            return None;
        }
        let mut turns = self.turns.lock().unwrap();
        Some(Arc::clone(
            turns
                .entry(host)
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        ))
    }

    /// Records `after` against every host in `chain`. A shorter `Retry-After`
    /// does not shorten a wait already set. Only the host that answered 429
    /// (the last in `chain`) is fetched one at a time afterwards.
    fn note_chain(&self, chain: &[Url], status: u16, after: Duration) {
        let answering = chain.last().and_then(Self::host_key);
        let until = std::time::Instant::now() + after;
        let mut hosts = self.hosts.lock().unwrap();
        let mut turns = self.turns.lock().unwrap();
        for url in chain {
            let Some(host) = Self::host_key(url) else {
                continue;
            };
            let make_serial = status == 429 && answering.as_ref() == Some(&host);
            if make_serial {
                turns
                    .entry(host.clone())
                    .or_insert_with(|| Arc::new(AsyncMutex::new(())));
            }
            let state = hosts.entry(host).or_insert(HostLimit {
                until,
                status,
                serial: false,
            });
            if state.until < until {
                state.until = until;
                state.status = status;
            }
            if make_serial {
                state.serial = true;
            }
        }
        let protected: std::collections::HashSet<String> =
            chain.iter().filter_map(Self::host_key).collect();
        let now = std::time::Instant::now();
        // Expired non-429 waits go first; an expired 429 keeps its one-at-a-time
        // lock for RATE_LIMIT_MAX past its wait. A host just written for this
        // chain stays, so a full map cannot drop the back-off or the
        // one-at-a-time lock this answer created.
        hosts.retain(|host, state| {
            protected.contains(host)
                || state.until > now
                || (state.serial && now.saturating_duration_since(state.until) < RATE_LIMIT_MAX)
        });
        if hosts.len() > HOST_BACKOFFS {
            let mut ranked: Vec<((bool, bool, std::time::Instant), String)> = hosts
                .iter()
                .filter(|(host, _)| !protected.contains(*host))
                .map(|(host, state)| ((state.until > now, state.serial, state.until), host.clone()))
                .collect();
            ranked.sort_by_key(|(rank, _)| *rank);
            let drop_n = hosts.len() - HOST_BACKOFFS;
            for (_, host) in ranked.into_iter().take(drop_n) {
                hosts.remove(&host);
            }
        }
        turns.retain(|host, _| hosts.get(host).is_some_and(|state| state.serial));
    }

    #[cfg(test)]
    pub(super) fn seed_limit(&self, host: &str, after: Duration, serial: bool) {
        let url = Url::parse(&format!("http://{host}/x")).unwrap();
        let status = if serial { 429 } else { 503 };
        self.note_chain(std::slice::from_ref(&url), status, after);
    }

    #[cfg(test)]
    fn limited_hosts(&self) -> usize {
        self.hosts.lock().unwrap().len()
    }

    #[cfg(test)]
    fn turn_count(&self) -> usize {
        self.turns.lock().unwrap().len()
    }

    /// How long `host` still waits, for tests.
    #[cfg(test)]
    pub(super) fn backoff_left(&self, host: &str) -> Option<Duration> {
        let hosts = self.hosts.lock().unwrap();
        let state = hosts.get(host)?;
        let left = state
            .until
            .saturating_duration_since(std::time::Instant::now());
        (!left.is_zero()).then_some(left)
    }

    /// Drops the wait but keeps the one-at-a-time lock, for tests.
    #[cfg(test)]
    pub(super) fn expire_backoff(&self, host: &str) {
        if let Some(state) = self.hosts.lock().unwrap().get_mut(host) {
            state.until = std::time::Instant::now() - Duration::from_secs(1);
        }
    }

    /// Ages `host`'s wait past [`RATE_LIMIT_MAX`] so its one-at-a-time lock
    /// is pruned on the next write, for tests.
    #[cfg(test)]
    fn expire_serial(&self, host: &str) {
        if let Some(state) = self.hosts.lock().unwrap().get_mut(host) {
            state.until = std::time::Instant::now() - RATE_LIMIT_MAX - Duration::from_secs(1);
        }
    }

    /// Whether a 429 has put `host` on one-at-a-time fetches, for tests.
    #[cfg(test)]
    pub(super) fn fetches_one_at_a_time(&self, host: &str) -> bool {
        self.hosts
            .lock()
            .unwrap()
            .get(host)
            .is_some_and(|state| state.serial)
    }

    async fn follow(&self, mut url: Url) -> Result<Vec<u8>, FetchError> {
        let client = (self.client.as_ref())
            .ok_or_else(|| FetchError::Network("the HTTP client is unavailable".into()))?;
        // Hosts asked on the way to the answer. A 429 from a later hop also
        // backs off the published URL, so the next read does not connect again.
        let mut chain = Vec::new();
        for _ in 0..=MAX_REDIRECTS {
            if let Some(err) = self.repeat(&url) {
                if let FetchError::RateLimited { status, after, .. } = &err {
                    let mut seen = chain.clone();
                    seen.push(url);
                    self.note_chain(&seen, *status, *after);
                }
                return Err(err);
            }
            self.policy.check_url(&url)?;
            chain.push(url.clone());
            let response = (client.get(url.clone()))
                .header(ACCEPT, "image/png, image/jpeg, image/gif, image/webp;q=0.8")
                .send()
                .await
                .map_err(network)?;
            let status = response.status();
            if status == StatusCode::OK {
                return body(response).await;
            }
            if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::SERVICE_UNAVAILABLE
            {
                let after = retry_after_delay(
                    response
                        .headers()
                        .get(RETRY_AFTER)
                        .and_then(|v| v.to_str().ok()),
                    SystemTime::now(),
                );
                self.note_chain(&chain, status.as_u16(), after);
                return Err(FetchError::RateLimited {
                    status: status.as_u16(),
                    after,
                    repeat: false,
                });
            }
            if !status.is_redirection() {
                return Err(FetchError::Status(status.as_u16()));
            }
            let location = (response.headers().get(LOCATION))
                .and_then(|l| l.to_str().ok())
                .ok_or(FetchError::Status(status.as_u16()))?;
            url = url
                .join(location)
                .map_err(|e| FetchError::Form(format!("redirect: {e}")))?;
        }
        Err(FetchError::Redirects)
    }
}

/// The body, refused past [`MAX_BYTES`] (by its length first, then as read).
async fn body(mut response: reqwest::Response) -> Result<Vec<u8>, FetchError> {
    let declared =
        (response.headers().get(CONTENT_LENGTH)).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    if declared.is_some_and(|n| n > MAX_BYTES as u64) {
        return Err(FetchError::TooLarge);
    }
    let mut out = Vec::with_capacity(declared.map_or(64 << 10, |n| n as usize));
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if out.len() + chunk.len() > MAX_BYTES {
            return Err(FetchError::TooLarge);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// `Retry-After` as a delay, clamped to [`RATE_LIMIT_MIN`]..=[`RATE_LIMIT_MAX`].
/// Missing, unreadable, or already past means the floor: the host is tried
/// again sooner than the old ten-minute failure cache, and not immediately.
fn retry_after_delay(raw: Option<&str>, now: SystemTime) -> Duration {
    let delay = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| parse_retry_after(value, now))
        .unwrap_or(RATE_LIMIT_MIN);
    delay.clamp(RATE_LIMIT_MIN, RATE_LIMIT_MAX)
}

/// A delay-seconds value, or an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`).
fn parse_retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    if let Ok(secs) = value.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    let when = SystemTime::UNIX_EPOCH + Duration::from_secs(imf_unix(value)?);
    Some(when.duration_since(now).unwrap_or(Duration::ZERO))
}

/// Seconds since the Unix epoch of an IMF-fixdate, or `None`.
fn imf_unix(value: &str) -> Option<u64> {
    let mut parts = value.split_whitespace();
    let _day_name = parts.next()?.trim_end_matches(',');
    let day: u32 = parts.next()?.parse().ok()?;
    let month = month_index(parts.next()?)?;
    let year: i32 = parts.next()?.parse().ok()?;
    let time = parts.next()?;
    if parts.next() != Some("GMT") || parts.next().is_some() {
        return None;
    }
    let mut hms = time.split(':');
    let hour: u32 = hms.next()?.parse().ok()?;
    let minute: u32 = hms.next()?.parse().ok()?;
    let second: u32 = hms.next()?.parse().ok()?;
    if hms.next().is_some() || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let days = days_from_civil(year, month, day)?;
    let secs = days * 86400 + i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    u64::try_from(secs).ok()
}

fn month_index(name: &str) -> Option<u32> {
    Some(match name {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    })
}

/// Days since 1970-01-01 (Howard Hinnant). `None` outside 1970..=9999.
fn days_from_civil(mut year: i32, month: u32, day: u32) -> Option<i64> {
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let month_i = i32::try_from(month).ok()?;
    year -= i32::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = u32::try_from(year - era * 400).ok()?;
    let day_of_year =
        (153 * (month_i + if month_i > 2 { -3 } else { 9 }) + 2) / 5 + i32::try_from(day).ok()? - 1;
    if day_of_year < 0 {
        return None;
    }
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100
        + u32::try_from(day_of_year).ok()?;
    Some(i64::from(era) * 146097 + i64::from(day_of_era) - 719468)
}

/// A client error, with the guard's refusal recovered from its sources.
fn network(e: reqwest::Error) -> FetchError {
    if e.is_timeout() {
        return FetchError::Timeout;
    }
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&e);
    while let Some(s) = source {
        if let Some(refused) = s.downcast_ref::<FetchError>() {
            return refused.clone();
        }
        source = s.source();
    }
    FetchError::Network(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn public(text: &str) -> bool {
        is_public(text.parse().unwrap())
    }

    #[test]
    fn private_and_special_addresses_are_not_public() {
        for ip in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.7",
            "203.0.113.9",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:10.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::10.0.0.1",
            "64:ff9b::10.0.0.1",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:10::1",
            "2001:db8::1",
            "2002:a00:1::1",
            "fc00::1",
            "fd00:ec2::254",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "3fff::1",
            "3fff:fff::1",
        ] {
            assert!(!public(ip), "{ip} counted as public");
        }
    }

    #[test]
    fn global_unicast_is_public() {
        for ip in [
            "1.1.1.1",
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.255.255",
            "172.32.0.1",
            "192.0.1.1",
            "198.20.0.1",
            "223.255.255.255",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
            "2001:4860:4860::8888",
            "2606:4700:4700::1111",
            "2a00:1450::1",
            "3fff:1000::1",
        ] {
            assert!(public(ip), "{ip} counted as private");
        }
    }

    #[test]
    fn the_url_rules() {
        let p = FetchPolicy::STRICT;
        let check = |u: &str| p.check_url(&Url::parse(u).unwrap());
        assert_eq!(check("https://example.com/a.png"), Ok(()));
        assert_eq!(check("https://example.com:443/a.png"), Ok(()));
        assert!(matches!(
            check("http://example.com/a.png"),
            Err(FetchError::Form(_))
        ));
        assert!(matches!(
            check("ftp://example.com/a.png"),
            Err(FetchError::Form(_))
        ));
        assert!(matches!(
            check("https://example.com:8443/a"),
            Err(FetchError::Form(_))
        ));
        assert!(matches!(
            check("https://u:p@example.com/a"),
            Err(FetchError::Form(_))
        ));
        assert!(matches!(
            check("https://u@example.com/a"),
            Err(FetchError::Form(_))
        ));
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN));
        assert!(matches!(check(&long), Err(FetchError::Form(_))));
        // IP literals, in every spelling the URL parser accepts.
        for u in [
            "https://10.0.0.1/a",
            "https://0x0a.0.0.1/a",
            "https://167772161/a",
            "https://012.0.0.1/a",
            "https://127.1/a",
            "https://[::1]/a",
            "https://[::ffff:a00:1]/a",
            "https://[fd00:ec2::254]/a",
        ] {
            assert!(matches!(check(u), Err(FetchError::Address(_))), "{u}");
        }
        assert_eq!(check("https://8.8.8.8/a"), Ok(()));
    }

    /// What a redirect's `Location` becomes once joined onto an `https` hop:
    /// the production rules refuse each before any request.
    #[test]
    fn redirect_targets_meet_the_same_rules() {
        let p = FetchPolicy::STRICT;
        let base = Url::parse("https://good.example/start").unwrap();
        let hop = |location: &str| p.check_url(&base.join(location).unwrap());
        for (location, form) in [
            ("http://good.example/a.png", true),
            ("https://a@good.example/a.png", true),
            ("https://good.example:444/a.png", true),
            ("//10.0.0.1/x", false),
            ("https://[::ffff:10.0.0.1]/x", false),
            ("https://0x7f000001/x", false),
            ("https://169.254.169.254/latest/meta-data", false),
        ] {
            let refused = hop(location).unwrap_err();
            assert_eq!(
                matches!(refused, FetchError::Form(_)),
                form,
                "{location}: {refused:?}"
            );
        }
        assert_eq!(hop("/next.png"), Ok(()));
    }

    #[test]
    fn retry_after_is_clamped() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let delay = |raw: Option<&str>| retry_after_delay(raw, now);
        assert_eq!(delay(None), RATE_LIMIT_MIN);
        assert_eq!(delay(Some("")), RATE_LIMIT_MIN);
        assert_eq!(delay(Some("1")), RATE_LIMIT_MIN);
        assert_eq!(delay(Some("30")), Duration::from_secs(30));
        assert_eq!(delay(Some("120")), Duration::from_secs(120));
        assert_eq!(delay(Some("7200")), RATE_LIMIT_MAX);
        assert_eq!(delay(Some("not-a-date")), RATE_LIMIT_MIN);
        // RFC 9110's example, in the past relative to `now`.
        assert_eq!(imf_unix("Sun, 06 Nov 1994 08:49:37 GMT"), Some(784111777));
        assert_eq!(delay(Some("Sun, 06 Nov 1994 08:49:37 GMT")), RATE_LIMIT_MIN);
        // 90s ahead of `now`: 2023-11-14 22:14:50 UTC.
        assert_eq!(
            imf_unix("Tue, 14 Nov 2023 22:14:50 GMT"),
            Some(1_700_000_090)
        );
        assert_eq!(
            delay(Some("Tue, 14 Nov 2023 22:14:50 GMT")),
            Duration::from_secs(90)
        );
    }

    #[test]
    fn a_shorter_retry_after_does_not_shorten_the_wait() {
        let fetcher = Fetcher::new(
            FetchPolicy::STRICT,
            Arc::new(BlockingResolver::new(|_| Ok(vec![]))),
        );
        fetcher.seed_limit("hold.test", Duration::from_secs(500), false);
        let long = fetcher.backoff_left("hold.test").unwrap();
        fetcher.seed_limit("hold.test", Duration::from_secs(40), false);
        let still = fetcher.backoff_left("hold.test").unwrap();
        assert!(
            still + Duration::from_secs(2) >= long,
            "wait shrank from {long:?} to {still:?}"
        );
    }

    #[test]
    fn host_backoffs_drop_expired_entries_and_stay_capped() {
        let fetcher = Fetcher::new(
            FetchPolicy::STRICT,
            Arc::new(BlockingResolver::new(|_| Ok(vec![]))),
        );
        fetcher.seed_limit("gone.test", Duration::ZERO, false);
        fetcher.seed_limit("stay.test", Duration::from_secs(120), false);
        assert_eq!(fetcher.limited_hosts(), 1);
        assert!(fetcher.backoff_left("gone.test").is_none());
        assert!(fetcher.backoff_left("stay.test").is_some());

        // An expired 429 drops its wait immediately, keeps its one-at-a-time
        // lock for RATE_LIMIT_MAX past its wait, and is pruned once that
        // window has passed.
        fetcher.seed_limit("old429.test", Duration::ZERO, true);
        fetcher.seed_limit("later.test", Duration::from_secs(120), false);
        assert!(fetcher.backoff_left("old429.test").is_none());
        assert!(fetcher.fetches_one_at_a_time("old429.test"));
        assert_eq!(fetcher.turn_count(), 1);
        assert!(fetcher.backoff_left("later.test").is_some());
        fetcher.expire_serial("old429.test");
        fetcher.seed_limit("later2.test", Duration::from_secs(120), false);
        assert!(!fetcher.fetches_one_at_a_time("old429.test"));
        assert_eq!(fetcher.turn_count(), 0);

        // An expired 429 keeps its one-at-a-time lock across writes until
        // RATE_LIMIT_MAX has elapsed past its wait, then loses it.
        fetcher.seed_limit("was.test", Duration::from_secs(120), true);
        fetcher.expire_backoff("was.test");
        fetcher.seed_limit("now.test", Duration::from_secs(400), false);
        assert!(fetcher.backoff_left("was.test").is_none());
        assert!(fetcher.backoff_left("now.test").is_some());
        assert!(fetcher.fetches_one_at_a_time("was.test"));
        fetcher.expire_serial("was.test");
        fetcher.seed_limit("now2.test", Duration::from_secs(400), false);
        assert!(!fetcher.fetches_one_at_a_time("was.test"));

        for i in 0..HOST_BACKOFFS + 40 {
            fetcher.seed_limit(&format!("n{i}.test"), Duration::from_secs(500), true);
        }
        assert_eq!(fetcher.limited_hosts(), HOST_BACKOFFS);
        assert_eq!(fetcher.turn_count(), HOST_BACKOFFS);
    }

    #[test]
    fn non_429_hosts_are_evicted_before_429_hosts_and_expired_429_keeps_serial_lock() {
        let fetcher = Fetcher::new(
            FetchPolicy::STRICT,
            Arc::new(BlockingResolver::new(|_| Ok(vec![]))),
        );
        // A 429 host with a shorter wait survives eviction when non-429 (503) hosts exist.
        fetcher.seed_limit("serial.test", Duration::from_secs(60), true);
        for i in 0..HOST_BACKOFFS - 1 {
            fetcher.seed_limit(&format!("s503-{i}.test"), Duration::from_secs(500), false);
        }
        fetcher.seed_limit("overflow.test", Duration::from_secs(600), false);
        assert_eq!(fetcher.limited_hosts(), HOST_BACKOFFS);
        assert!(
            fetcher.fetches_one_at_a_time("serial.test"),
            "429 host should not be evicted ahead of 503 hosts"
        );
        assert!(fetcher.backoff_left("serial.test").is_some());

        // An expired 429 host keeps its one-at-a-time lock across writes for other hosts
        // until RATE_LIMIT_MAX has elapsed past its wait.
        let fresh = Fetcher::new(
            FetchPolicy::STRICT,
            Arc::new(BlockingResolver::new(|_| Ok(vec![]))),
        );
        fresh.seed_limit("was429.test", Duration::from_secs(60), true);
        fresh.expire_backoff("was429.test");
        fresh.seed_limit("other.test", Duration::from_secs(120), false);
        assert!(
            fresh.fetches_one_at_a_time("was429.test"),
            "expired 429 host should retain its serial lock within RATE_LIMIT_MAX"
        );
        assert!(fresh.backoff_left("was429.test").is_none());
        fresh.expire_serial("was429.test");
        fresh.seed_limit("another.test", Duration::from_secs(120), false);
        assert!(!fresh.fetches_one_at_a_time("was429.test"));
        assert_eq!(fresh.turn_count(), 0);
    }
}
