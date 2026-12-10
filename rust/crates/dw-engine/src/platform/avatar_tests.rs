//! Tests of the avatar pipeline (DP4-02): a local HTTP server and a
//! scripted resolver behind the production guard, with the test policy of
//! D20 (plain `http`, and `127.0.0.1` counted as public). The acceptance's
//! fixtures: an oversize image, a wrong hash, a redirect to 10.0.0.1 and a
//! GIF; plus DNS rebinding, a private listener that must never see a
//! connection, the cache's descriptor writes, and the decoder's seed corpus.

use std::collections::HashMap;
use std::io::Cursor;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dw_appdb::AppDb;
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, Frame, ImageFormat, Rgba, RgbaImage};
use platform_wallet::wallet::identity::{calculate_avatar_hash, calculate_dhash_fingerprint};
use reqwest::Url;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::avatar::{
    Admission, AvatarRuntime, CANDIDATE_WITHOUT_URL, Pictures, Pipeline, Target, UNKNOWN_CANDIDATE,
    Whose,
};
use super::avatar_cache::ThumbDir;
use super::avatar_dhash::mobile_dhash;
use super::avatar_fetch::{FetchError, FetchPolicy, Fetcher, MAX_BYTES, NameResolver};
use super::avatar_image::{self, Crop, INFORMATIVE_BITS, MAX_SIDE, NEAR_BITS};
use super::errors::{AvatarError, PlatformError};
use super::profile::{AvatarSize, CropRect, Profile};

pub(super) const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const PRIVATE: IpAddr = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2));

// ---- pictures ----

fn solid(w: u32, h: u32, rgba: [u8; 4]) -> RgbaImage {
    RgbaImage::from_pixel(w, h, Rgba(rgba))
}

/// A picture with structure, so its dHash is not all zeros: quadrants of
/// four colours over a gradient.
fn picture(w: u32, h: u32) -> RgbaImage {
    RgbaImage::from_fn(w, h, |x, y| {
        let q = [[255u8, 0, 0], [0, 200, 0], [0, 0, 255], [240, 240, 0]]
            [usize::from(x >= w / 2) + 2 * usize::from(y >= h / 2)];
        let g = (((x * 255) / w.max(1)) / 3) as u8;
        Rgba([q[0] / 2 + g, q[1] / 2 + g, q[2] / 2 + g, 255])
    })
}

/// A photograph-like picture: two triangle waves across and down, so its
/// dHash has bits of both kinds; `seed` moves the waves. Integer-only, so
/// every platform draws the same pixels.
fn photo(w: u32, h: u32, seed: u32) -> RgbaImage {
    let tri = |t: u32, period: u32| {
        let (p, half) = (t % period, period / 2);
        if p < half {
            p * 255 / half
        } else {
            (period - p) * 255 / half
        }
    };
    RgbaImage::from_fn(w, h, |x, y| {
        let level = |k: u32| {
            let across = tri(x * (3 + k + seed) + y * (1 + seed), w);
            let down = tri(x * (1 + seed) + y * (4 + k) + seed * 37, h);
            ((across * 6 + down * 5) / 11) as u8
        };
        Rgba([level(0), level(1), level(2), 255])
    })
}

/// `image` as a baseline JPEG at `quality`, as a host re-encodes.
fn jpeg(image: &DynamicImage, quality: u8) -> Vec<u8> {
    let mut out = Vec::new();
    (JpegEncoder::new_with_quality(&mut out, quality))
        .encode_image(&image.to_rgb8())
        .unwrap();
    out
}

/// The engine's mobile dHash of `bytes`, as it publishes it (DP4-03 D27).
fn dhash(bytes: &[u8]) -> [u8; 8] {
    avatar_image::ingest(bytes, None, true)
        .unwrap()
        .dhash
        .unwrap()
}

fn bits_apart(a: [u8; 8], b: [u8; 8]) -> u32 {
    (u64::from_be_bytes(a) ^ u64::from_be_bytes(b)).count_ones()
}

/// The library's dHash of `bytes`, as other clients publish it.
fn library(bytes: &[u8]) -> [u8; 8] {
    calculate_dhash_fingerprint(bytes).unwrap()
}

/// A 90 × 90 picture whose mobile dHash is `bits`: 9 bands a row of 10 px
/// cells, each band 12 levels darker than the last where its bit is set.
fn banded(bits: u64) -> Vec<u8> {
    let bytes = bits.to_be_bytes();
    let image = image::RgbImage::from_fn(90, 90, |x, y| {
        let (column, row) = ((x / 10) as usize, ((y / 10) as usize).min(7));
        let level = (0..column).fold(128i32, |level, c| {
            level + if bytes[row] >> c & 1 == 1 { -12 } else { 12 }
        });
        image::Rgb([level as u8; 3])
    });
    let mut out = Vec::new();
    (DynamicImage::ImageRgb8(image))
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .unwrap();
    out
}

fn encode(image: &RgbaImage, format: ImageFormat) -> Vec<u8> {
    let image = DynamicImage::ImageRgba8(image.clone());
    let image = match format {
        ImageFormat::Jpeg => DynamicImage::ImageRgb8(image.to_rgb8()),
        _ => image,
    };
    let mut out = Vec::new();
    image.write_to(&mut Cursor::new(&mut out), format).unwrap();
    out
}

pub(super) fn png(w: u32, h: u32) -> Vec<u8> {
    encode(&picture(w, h), ImageFormat::Png)
}

/// An animated GIF: a red frame, then a blue one.
fn animated_gif() -> Vec<u8> {
    let mut out = Vec::new();
    {
        let mut enc = GifEncoder::new(&mut out);
        for colour in [[255, 0, 0, 255], [0, 0, 255, 255]] {
            enc.encode_frame(Frame::new(solid(32, 32, colour))).unwrap();
        }
    }
    out
}

/// The profile that publishes `bytes` at `url`, as this wallet would: the
/// library's hash and the mobile wallets' dHash (DP4-03 D27). Bytes the
/// engine does not decode publish a well-formed fingerprint all the same.
pub(super) fn profile_for(url: &str, bytes: &[u8]) -> Profile {
    let fingerprint = (avatar_image::ingest(bytes, None, true).ok())
        .and_then(|i| i.dhash)
        .unwrap_or([0x5a; 8]);
    Profile {
        display_name: None,
        public_message: None,
        avatar_url: Some(url.to_owned()),
        avatar_hash: Some(hex::encode(calculate_avatar_hash(bytes))),
        avatar_fingerprint: Some(hex::encode(fingerprint)),
        updated_at: None,
    }
}

fn centre(png: &[u8]) -> [u8; 4] {
    let image = image::load_from_memory(png).unwrap().to_rgba8();
    image.get_pixel(image.width() / 2, image.height() / 2).0
}

// ---- the server ----

#[derive(Clone)]
pub(super) struct Route {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    /// Send `Content-Length` (else the body ends at the close).
    length: bool,
    /// Answer only after a minute: a fetch still running.
    stall: bool,
    /// Wait while the server is paused, after the request is counted.
    hold: bool,
}

impl Route {
    pub(super) fn ok(body: Vec<u8>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".into(), "image/png".into())],
            body,
            length: true,
            stall: false,
            hold: false,
        }
    }

    fn stalled(body: Vec<u8>) -> Self {
        Self {
            stall: true,
            ..Self::ok(body)
        }
    }

    /// A response that waits until [`Server::resume`] after it is counted.
    fn held(body: Vec<u8>) -> Self {
        Self {
            hold: true,
            ..Self::ok(body)
        }
    }

    fn status(status: u16, headers: &[(&str, &str)]) -> Self {
        Self {
            status,
            headers: headers
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
            body: Vec::new(),
            length: true,
            stall: false,
            hold: false,
        }
    }

    fn redirect(to: &str) -> Self {
        Self {
            status: 302,
            headers: vec![("Location".into(), to.into())],
            body: Vec::new(),
            length: true,
            stall: false,
            hold: false,
        }
    }

    fn missing() -> Self {
        Self {
            status: 404,
            headers: Vec::new(),
            body: Vec::new(),
            length: true,
            stall: false,
            hold: false,
        }
    }
}

/// A one-request-per-connection HTTP/1.1 server.
pub(super) struct Server {
    addr: SocketAddr,
    routes: Arc<Mutex<HashMap<String, Route>>>,
    /// Request targets, in order.
    hits: Arc<Mutex<Vec<String>>>,
    connections: Arc<AtomicUsize>,
    /// When `true`, a [`Route`] with `hold` waits.
    paused: tokio::sync::watch::Sender<bool>,
    paused_rx: tokio::sync::watch::Receiver<bool>,
}

async fn serve(
    mut stream: tokio::net::TcpStream,
    routes: Arc<Mutex<HashMap<String, Route>>>,
    hits: Arc<Mutex<Vec<String>>>,
    mut paused: tokio::sync::watch::Receiver<bool>,
) {
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 16 << 10 {
        match stream.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&head);
    let target = (text.lines().next().unwrap_or("").split(' ').nth(1))
        .unwrap_or("")
        .to_owned();
    hits.lock().unwrap().push(target.clone());
    let route = (routes.lock().unwrap().get(&target).cloned()).unwrap_or_else(Route::missing);
    if route.hold {
        while *paused.borrow() {
            if paused.changed().await.is_err() {
                return;
            }
        }
    }
    if route.stall {
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
    let mut out = format!("HTTP/1.1 {} X\r\nConnection: close\r\n", route.status);
    for (k, v) in &route.headers {
        out += &format!("{k}: {v}\r\n");
    }
    if route.length {
        out += &format!("Content-Length: {}\r\n", route.body.len());
    }
    out += "\r\n";
    let _ = stream.write_all(out.as_bytes()).await;
    let _ = stream.write_all(&route.body).await;
    let _ = stream.shutdown().await;
}

impl Server {
    pub(super) async fn start(addr: SocketAddr) -> std::io::Result<Self> {
        let listener = TcpListener::bind(addr).await?;
        let (paused, paused_rx) = tokio::sync::watch::channel(false);
        let server = Self {
            addr: listener.local_addr()?,
            routes: Arc::default(),
            hits: Arc::default(),
            connections: Arc::default(),
            paused,
            paused_rx,
        };
        let (routes, hits, connections, paused_rx) = (
            Arc::clone(&server.routes),
            Arc::clone(&server.hits),
            Arc::clone(&server.connections),
            server.paused_rx.clone(),
        );
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                connections.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(serve(
                    stream,
                    Arc::clone(&routes),
                    Arc::clone(&hits),
                    paused_rx.clone(),
                ));
            }
        });
        Ok(server)
    }

    fn pause(&self) {
        let _ = self.paused.send(true);
    }

    pub(super) fn route(&self, path: &str, route: Route) {
        self.routes.lock().unwrap().insert(path.into(), route);
    }

    pub(super) fn url(&self, host: &str, path: &str) -> String {
        format!("http://{host}:{}{path}", self.addr.port())
    }

    /// Connections accepted, whatever was sent on them.
    pub(super) fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    pub(super) fn hits(&self) -> Vec<String> {
        self.hits.lock().unwrap().clone()
    }
}

// ---- the resolver ----

/// Names to answers; a name with several answers gives them in turn (the
/// last one repeats). Records lookups.
#[derive(Default)]
pub(super) struct Script {
    answers: Mutex<HashMap<String, Vec<Vec<IpAddr>>>>,
    lookups: Mutex<Vec<String>>,
}

impl Script {
    pub(super) fn answer(&self, host: &str, answers: Vec<Vec<IpAddr>>) {
        self.answers.lock().unwrap().insert(host.into(), answers);
    }

    fn lookups(&self, host: &str) -> usize {
        self.lookups
            .lock()
            .unwrap()
            .iter()
            .filter(|h| *h == host)
            .count()
    }
}

impl NameResolver for Script {
    fn lookup(
        &self,
        host: String,
        admission: Admission,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>> {
        if admission.admit().is_none() {
            let off = std::io::Error::other("contact pictures are off");
            return Box::pin(async move { Err(off) });
        }
        self.lookups.lock().unwrap().push(host.clone());
        let mut answers = self.answers.lock().unwrap();
        let answer = match answers.get_mut(&host) {
            Some(list) if list.len() > 1 => Ok(list.remove(0)),
            Some(list) => Ok(list[0].clone()),
            None => Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no such name",
            )),
        };
        Box::pin(async move { answer })
    }
}

pub(super) fn test_policy() -> FetchPolicy {
    FetchPolicy {
        https_only: false,
        also_public: vec![LOCAL],
    }
}

struct Rig {
    server: Server,
    script: Arc<Script>,
    pipeline: Pipeline,
    pictures: Arc<Pictures>,
    db: Arc<AppDb>,
    // Read only by the Unix tests (file modes, symlinks); `tmp` keeps the directory alive.
    #[cfg_attr(not(unix), allow(dead_code))]
    dir: PathBuf,
    #[cfg_attr(not(unix), allow(dead_code))]
    tmp: tempfile::TempDir,
}

impl Rig {
    async fn new() -> Self {
        let server = Server::start(SocketAddr::new(LOCAL, 0)).await.unwrap();
        let script = Arc::new(Script::default());
        script.answer("good.test", vec![vec![LOCAL]]);
        let tmp = dw_testutil::private_tempdir();
        let dir = tmp.path().join("avatars");
        std::fs::create_dir(&dir).unwrap();
        set_mode(&dir, 0o700);
        let db = Arc::new(AppDb::open_in_memory().unwrap());
        let pictures = Arc::new(Pictures::new(true));
        let pipeline = Pipeline::new(
            test_policy(),
            Arc::clone(&script) as Arc<dyn NameResolver>,
            Some(ThumbDir::open(&dir).unwrap()),
            Arc::clone(&db),
        );
        Self {
            server,
            script,
            pipeline,
            pictures,
            db,
            dir,
            tmp,
        }
    }

    /// A fresh client, so no pooled connection hides a lookup.
    fn fetcher(&self) -> Fetcher {
        Fetcher::new(
            test_policy(),
            Arc::clone(&self.script) as Arc<dyn NameResolver>,
        )
    }

    async fn fetch(&self, url: &str) -> Result<Vec<u8>, FetchError> {
        let url = Url::parse(url).unwrap();
        self.fetcher().fetch(&url, Admission::any()).await
    }

    fn ticket(&self) -> super::avatar::Ticket {
        self.pictures.ticket()
    }

    async fn read(&self, profile: &Profile) -> Result<Option<Vec<u8>>, AvatarError> {
        (self.pipeline)
            .for_profile(profile, AvatarSize::Small, Whose::Other, self.ticket())
            .await
    }
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(not(unix))]
fn set_mode(_: &Path, _: u32) {}

// ---- acceptance fixtures ----

/// A picture whose hash matches is shown, as 128 and 256 px
/// PNGs, and served from the cache next time (one request, one lookup).
#[tokio::test(flavor = "multi_thread")]
async fn a_matching_avatar_is_shown_and_cached() {
    let rig = Rig::new().await;
    let bytes = png(300, 200);
    rig.server.route("/me.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/me.png"), &bytes);
    let thumb = rig.read(&profile).await.unwrap().unwrap();
    assert!(avatar_image::is_thumbnail(&thumb, 128));
    let large = (rig.pipeline)
        .for_profile(&profile, AvatarSize::Large, Whose::Other, rig.ticket())
        .await
        .unwrap()
        .unwrap();
    assert!(avatar_image::is_thumbnail(&large, 256));
    assert_eq!(rig.read(&profile).await.unwrap().unwrap(), thumb);
    assert_eq!(rig.server.hits(), vec!["/me.png".to_string()]);
    // The name went through the script: `good.test` exists nowhere else.
    assert_eq!(rig.script.lookups("good.test"), 1);
}

/// Wrong hash: the picture is fetched, but the profile's hash is not its
/// hash nor its fingerprint near the picture's dHash, so the read is
/// `avatar.hash_mismatch` (initials) and the URL is not fetched again
/// within the recheck time.
#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_hash_shows_initials() {
    let rig = Rig::new().await;
    let bytes = jpeg(&photo(64, 64, 1).into(), 90);
    rig.server.route("/a.png", Route::ok(bytes.clone()));
    let url = rig.server.url("good.test", "/a.png");
    let mut profile = profile_for(&url, &bytes);
    profile.avatar_hash = Some("00".repeat(32));
    profile.avatar_fingerprint = Some(hex::encode(dhash(&bytes).map(|b| !b)));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
    assert_eq!(rig.server.hits().len(), 1);
    // A profile citing the same URL with the right hash is shown from the
    // cache: the row is the URL's, the verdict each profile's.
    assert!(
        rig.read(&profile_for(&url, &bytes))
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(rig.server.hits().len(), 1);
}

/// The fingerprint does not veto an exact hash (D6, D32): publishers use
/// two algorithms, so even one with every bit off verifies when the
/// SHA-256 is the profile's; a malformed one still does not (D26).
#[tokio::test(flavor = "multi_thread")]
async fn the_fingerprint_does_not_veto_an_exact_hash() {
    let rig = Rig::new().await;
    let bytes = png(64, 64);
    rig.server.route("/f.png", Route::ok(bytes.clone()));
    let mut profile = profile_for(&rig.server.url("good.test", "/f.png"), &bytes);
    profile.avatar_fingerprint = Some(hex::encode(dhash(&bytes).map(|b| !b)));
    assert!(rig.read(&profile).await.unwrap().is_some());
    profile.avatar_fingerprint = Some("zz".repeat(8));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
}

/// The published photo, and two copies a host could serve for it: the
/// same pixels re-encoded at another quality, and shrunk and re-encoded.
fn reserved_copies() -> (Vec<u8>, [Vec<u8>; 2]) {
    let original = jpeg(&photo(640, 480, 1).into(), 95);
    let decoded = image::load_from_memory(&original).unwrap();
    let requality = jpeg(&decoded, 60);
    let shrunk = jpeg(&decoded.resize(480, 360, FilterType::Triangle), 75);
    (original, [requality, shrunk])
}

/// A copy the host re-encoded is the published picture (DIP-15's
/// fingerprint case, D42): its SHA-256 is not `avatarHash`, its mobile
/// dHash is within N bits of `avatarFingerprint`, so it is shown, and
/// from the cache next time.
#[tokio::test(flavor = "multi_thread")]
async fn a_picture_the_host_re_encoded_is_shown() {
    let rig = Rig::new().await;
    let (original, copies) = reserved_copies();
    for (path, served) in ["/q60.jpg", "/shrunk.jpg"].into_iter().zip(copies) {
        assert_ne!(
            calculate_avatar_hash(&served),
            calculate_avatar_hash(&original)
        );
        assert!(bits_apart(dhash(&served), dhash(&original)) <= NEAR_BITS);
        rig.server.route(path, Route::ok(served));
        let profile = profile_for(&rig.server.url("good.test", path), &original);
        let thumb = rig.read(&profile).await.unwrap().unwrap();
        assert!(avatar_image::is_thumbnail(&thumb, 128));
        assert_eq!(rig.read(&profile).await.unwrap().unwrap(), thumb);
    }
    assert_eq!(rig.server.hits().len(), 2);
}

/// What a host serves that is not the published picture keeps the
/// initials (D42): another photo, and a placeholder such as a host's
/// "removed" image (flat grey), are far from the fingerprint.
#[tokio::test(flavor = "multi_thread")]
async fn an_unrelated_picture_shows_initials() {
    let rig = Rig::new().await;
    let (original, _) = reserved_copies();
    let mut placeholder = solid(161, 81, [0xd0, 0xd0, 0xd0, 255]);
    for x in 40..120 {
        placeholder.put_pixel(x, 40, Rgba([0x40, 0x40, 0x40, 255]));
    }
    let unrelated = [
        jpeg(&photo(640, 480, 2).into(), 80),
        encode(&placeholder, ImageFormat::Png),
    ];
    for (i, served) in unrelated.into_iter().enumerate() {
        assert!(bits_apart(dhash(&served), dhash(&original)) > 2 * NEAR_BITS);
        assert!(bits_apart(library(&served), dhash(&original)) > 2 * NEAR_BITS);
        let path = format!("/other{i}.jpg");
        rig.server.route(&path, Route::ok(served));
        let profile = profile_for(&rig.server.url("good.test", &path), &original);
        assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
        assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
    }
    assert_eq!(rig.server.hits().len(), 2);
}

/// N is the bound (D42): a fingerprint N bits from the served picture's
/// dHash, with another hash, is shown; N + 1 bits is not, fetched or from
/// the URL's cached row.
#[tokio::test(flavor = "multi_thread")]
async fn a_fingerprint_n_bits_away_is_the_bound() {
    let rig = Rig::new().await;
    let served = jpeg(&photo(320, 240, 3).into(), 80);
    let ours = u64::from_be_bytes(dhash(&served));
    let fingerprint = |k: u32| (ours ^ ((1u64 << k) - 1)).to_be_bytes();
    for k in [0, NEAR_BITS, NEAR_BITS + 1] {
        let set = u64::from_be_bytes(fingerprint(k)).count_ones();
        assert!(set.min(64 - set) >= INFORMATIVE_BITS);
        // Only the mobile dHash is that near: the library's is far.
        assert!(bits_apart(library(&served), fingerprint(k)) > NEAR_BITS + 1);
    }
    let away = |path: &str, k: u32| Profile {
        avatar_hash: Some(hex::encode([7u8; 32])),
        avatar_fingerprint: Some(hex::encode(fingerprint(k))),
        ..profile_for(&rig.server.url("good.test", path), &served)
    };
    for path in ["/n.jpg", "/n1.jpg"] {
        rig.server.route(path, Route::ok(served.clone()));
    }
    assert!(
        rig.read(&away("/n.jpg", NEAR_BITS))
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        rig.read(&away("/n.jpg", NEAR_BITS + 1)).await,
        Err(AvatarError::HashMismatch)
    );
    assert_eq!(
        rig.read(&away("/n1.jpg", NEAR_BITS + 1)).await,
        Err(AvatarError::HashMismatch)
    );
    assert!(rig.read(&away("/n1.jpg", 0)).await.unwrap().is_some());
    assert_eq!(
        rig.server.hits(),
        vec!["/n.jpg".to_string(), "/n1.jpg".into()]
    );
}

/// A publisher that wrote the library's dHash (iOS 9.x through
/// platform-wallet; the Imgur profile of issue #1576) vouches for a host's
/// copy too: the library's dHash of the copy is within N bits of it, the
/// mobile one is not (D42).
#[tokio::test(flavor = "multi_thread")]
async fn a_library_fingerprint_vouches_for_a_re_encoded_copy() {
    let rig = Rig::new().await;
    let (original, [served, _]) = reserved_copies();
    assert!(bits_apart(library(&served), library(&original)) <= NEAR_BITS);
    assert!(bits_apart(dhash(&served), library(&original)) > NEAR_BITS);
    rig.server.route("/lib.jpg", Route::ok(served));
    let profile = Profile {
        avatar_fingerprint: Some(hex::encode(library(&original))),
        ..profile_for(&rig.server.url("good.test", "/lib.jpg"), &original)
    };
    assert!(rig.read(&profile).await.unwrap().is_some());
    // And from the URL's cached row.
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 1);
}

/// The row is the URL's (D42): one an exact-hash read left without
/// dHashes does not refuse another profile at that URL whose fingerprint
/// vouches for the bytes. The read fetches again and records both dHashes.
#[tokio::test(flavor = "multi_thread")]
async fn an_exact_hash_row_does_not_refuse_a_vouching_profile() {
    let rig = Rig::new().await;
    let (original, [served, _]) = reserved_copies();
    rig.server.route("/shared.jpg", Route::ok(served.clone()));
    let url = rig.server.url("good.test", "/shared.jpg");
    let exact = profile_for(&url, &served);
    let reencoded = profile_for(&url, &original);
    assert!(rig.read(&exact).await.unwrap().is_some());
    assert!(rig.read(&reencoded).await.unwrap().is_some());
    assert!(rig.read(&exact).await.unwrap().is_some());
    assert!(rig.read(&reencoded).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 2);
}

/// A fingerprint with fewer than 8 bits set, or clear, vouches for no
/// other bytes (D42): a near-flat picture's, a few bits from any other
/// near-flat picture such as a host's placeholder. At 8 it does. An exact
/// hash still verifies whatever the fingerprint.
#[tokio::test(flavor = "multi_thread")]
async fn an_uninformative_fingerprint_vouches_for_nothing() {
    let rig = Rig::new().await;
    let set = |n: u32| if n == 0 { 0 } else { u64::MAX >> (64 - n) };
    let cases = [
        (set(INFORMATIVE_BITS - 1), false),
        (set(INFORMATIVE_BITS), true),
        (!set(INFORMATIVE_BITS), true),
        (!set(INFORMATIVE_BITS - 1), false),
        (0, false),
    ];
    for (i, (bits, shown)) in cases.into_iter().enumerate() {
        let served = banded(bits);
        assert_eq!(u64::from_be_bytes(dhash(&served)), bits, "{bits:016x}");
        let path = format!("/flat{i}.png");
        rig.server.route(&path, Route::ok(served.clone()));
        let url = rig.server.url("good.test", &path);
        let near = Profile {
            avatar_hash: Some(hex::encode([7u8; 32])),
            ..profile_for(&url, &served)
        };
        let read = rig.read(&near).await;
        if shown {
            assert!(read.unwrap().is_some(), "{bits:016x}");
        } else {
            assert_eq!(read, Err(AvatarError::HashMismatch), "{bits:016x}");
        }
        assert!(
            rig.read(&profile_for(&url, &served))
                .await
                .unwrap()
                .is_some()
        );
    }
}

/// A fingerprint that is not 16 hex digits gives a re-encoded copy no
/// second chance: a mismatch without a fetch (D26). A cached row without
/// dHashes (an exact-hash fetch's, or one written before D42) refuses
/// nothing: the read fetches again and records them.
#[tokio::test(flavor = "multi_thread")]
async fn a_near_picture_needs_a_well_formed_fingerprint_and_a_dhash() {
    let rig = Rig::new().await;
    let (original, [served, _]) = reserved_copies();
    rig.server.route("/m.jpg", Route::ok(served.clone()));
    let good = profile_for(&rig.server.url("good.test", "/m.jpg"), &original);
    let fingerprint = good.avatar_fingerprint.clone().unwrap();
    for broken in [
        format!("+{}", &fingerprint[1..]),
        fingerprint[..14].to_owned(),
        format!("{fingerprint}00"),
        "zz".repeat(8),
    ] {
        let profile = Profile {
            avatar_fingerprint: Some(broken),
            ..good.clone()
        };
        assert_eq!(rig.read(&profile).await, Err(AvatarError::HashMismatch));
    }
    assert!(rig.server.hits().is_empty());
    let upper = Profile {
        avatar_fingerprint: Some(fingerprint.to_uppercase()),
        ..good.clone()
    };
    assert!(rig.read(&upper).await.unwrap().is_some());

    let old = rig.server.url("good.test", "/old.jpg");
    rig.server.route("/old.jpg", Route::ok(served.clone()));
    rig.pipeline.seed(&old, &served);
    let profile = profile_for(&old, &original);
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(
        rig.server.hits(),
        vec!["/m.jpg".to_string(), "/old.jpg".into()]
    );
}

/// Oversize: a declared length over 5 MiB is refused before reading, and
/// a body without a length is cut off as it passes 5 MiB. A picture over
/// 4096 px a side is refused by the decoder.
#[tokio::test(flavor = "multi_thread")]
async fn oversize_avatars_are_refused() {
    let rig = Rig::new().await;
    let big = vec![0u8; MAX_BYTES + 1];
    rig.server.route("/declared.png", Route::ok(big.clone()));
    rig.server.route(
        "/streamed.png",
        Route {
            length: false,
            ..Route::ok(big)
        },
    );
    rig.server
        .route("/edge.png", Route::ok(vec![0u8; MAX_BYTES]));
    let url = |p: &str| rig.server.url("good.test", p);
    assert_eq!(
        rig.fetch(&url("/declared.png")).await,
        Err(FetchError::TooLarge)
    );
    assert_eq!(
        rig.fetch(&url("/streamed.png")).await,
        Err(FetchError::TooLarge)
    );
    assert_eq!(
        rig.fetch(&url("/edge.png")).await.map(|b| b.len()),
        Ok(MAX_BYTES)
    );
    let profile = profile_for(&url("/declared.png"), &png(8, 8));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::TooLarge));
    // Cached as too large: not fetched again.
    assert_eq!(rig.read(&profile).await, Err(AvatarError::TooLarge));
    assert_eq!(
        rig.server
            .hits()
            .iter()
            .filter(|h| *h == "/declared.png")
            .count(),
        2
    );

    let wide = encode(&solid(MAX_SIDE + 1, 1, [1, 2, 3, 255]), ImageFormat::Png);
    assert_eq!(
        avatar_image::decode(&wide).map(|_| ()),
        Err(AvatarError::TooLarge)
    );
    rig.server.route("/wide.png", Route::ok(wide.clone()));
    let profile = profile_for(&url("/wide.png"), &wide);
    assert_eq!(rig.read(&profile).await, Err(AvatarError::TooLarge));
    let edge = encode(&solid(MAX_SIDE, 1, [0; 4]), ImageFormat::Png);
    assert!(avatar_image::decode(&edge).is_ok());
}

/// A redirect to 10.0.0.1, written as an address, in hex, or behind a name,
/// fails at the guard: nothing connects to it.
#[tokio::test(flavor = "multi_thread")]
async fn a_redirect_to_a_private_address_is_refused() {
    let rig = Rig::new().await;
    rig.script
        .answer("intranet.test", vec![vec!["10.0.0.1".parse().unwrap()]]);
    rig.server
        .route("/lit", Route::redirect("http://10.0.0.1/avatar.png"));
    rig.server
        .route("/name", Route::redirect("http://intranet.test/avatar.png"));
    rig.server
        .route("/hex", Route::redirect("http://0x0a000001/avatar.png"));
    for path in ["/lit", "/name", "/hex"] {
        assert_eq!(
            rig.fetch(&rig.server.url("good.test", path)).await,
            Err(FetchError::Address("10.0.0.1".into())),
            "{path}"
        );
    }
    let profile = profile_for(&rig.server.url("good.test", "/lit"), &png(8, 8));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    // The production policy refuses a private literal before any request.
    let strict = FetchPolicy::STRICT;
    let refused = strict.check_url(&Url::parse("https://10.0.0.1/a.png").unwrap());
    assert_eq!(refused, Err(FetchError::Address("10.0.0.1".into())));
}

/// GIF: an animated GIF is accepted and its first frame (red) is the
/// thumbnail (D9).
#[tokio::test(flavor = "multi_thread")]
async fn a_gif_shows_its_first_frame() {
    let rig = Rig::new().await;
    let gif = animated_gif();
    rig.server.route("/anim.gif", Route::ok(gif.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/anim.gif"), &gif);
    let thumb = rig.read(&profile).await.unwrap().unwrap();
    let [r, g, b, a] = centre(&thumb);
    assert!(
        r > 200 && g < 50 && b < 50 && a == 255,
        "first frame: {:?}",
        [r, g, b, a]
    );
}

// ---- the guard beyond the fixtures ----

/// A rebinding name: public at the first lookup, private at the next. The
/// fetch that got the public answer connected there; the one that got the
/// private answer was refused, and a name with mixed answers is refused
/// whole (D4). A listener on the private address, same port, never sees a
/// connection (Linux, where all of 127/8 is local).
#[tokio::test(flavor = "multi_thread")]
async fn dns_rebinding_never_reaches_a_private_address() {
    let rig = Rig::new().await;
    let bytes = png(16, 16);
    let port = rig.server.addr.port();
    let private = Server::start(SocketAddr::new(PRIVATE, port)).await.ok();
    #[cfg(target_os = "linux")]
    assert!(private.is_some(), "127.0.0.2 must be bindable on Linux");
    rig.server.route("/r.png", Route::ok(bytes.clone()));
    if let Some(p) = &private {
        p.route("/r.png", Route::ok(bytes.clone()));
    }
    rig.script
        .answer("flip.test", vec![vec![LOCAL], vec![PRIVATE]]);
    rig.script
        .answer("mixed.test", vec![vec![LOCAL, "10.1.2.3".parse().unwrap()]]);
    let flip = format!("http://flip.test:{port}/r.png");
    assert_eq!(rig.fetch(&flip).await.map(|b| b.len()), Ok(bytes.len()));
    assert_eq!(
        rig.fetch(&flip).await,
        Err(FetchError::Address(PRIVATE.to_string()))
    );
    assert_eq!(rig.script.lookups("flip.test"), 2);
    assert_eq!(
        rig.fetch(&format!("http://mixed.test:{port}/r.png")).await,
        Err(FetchError::Address("10.1.2.3".into()))
    );
    // Redirects to the private listener, by address and by name.
    rig.script.answer("inside.test", vec![vec![PRIVATE]]);
    rig.server.route(
        "/to-ip",
        Route::redirect(&format!("http://127.0.0.2:{port}/r.png")),
    );
    rig.server.route(
        "/to-name",
        Route::redirect(&format!("http://inside.test:{port}/r.png")),
    );
    for path in ["/to-ip", "/to-name"] {
        let fetched = rig.fetch(&rig.server.url("good.test", path)).await;
        assert_eq!(
            fetched,
            Err(FetchError::Address(PRIVATE.to_string())),
            "{path}"
        );
    }
    if let Some(p) = &private {
        assert_eq!(
            p.connections.load(Ordering::SeqCst),
            0,
            "a private address was reached"
        );
    }
}

/// Redirects: at most 3 are followed, each checked; a fourth fails. A
/// status other than 200 fails and is cached as a failure.
#[tokio::test(flavor = "multi_thread")]
async fn redirects_are_followed_three_times_at_most() {
    let rig = Rig::new().await;
    let bytes = png(8, 8);
    rig.server.route("/end.png", Route::ok(bytes.clone()));
    for (from, to) in [
        ("/r0", "/r1"),
        ("/r1", "/r2"),
        ("/r2", "/r3"),
        ("/r3", "/end.png"),
    ] {
        rig.server
            .route(from, Route::redirect(&rig.server.url("good.test", to)));
    }
    let three = rig.fetch(&rig.server.url("good.test", "/r1")).await;
    assert_eq!(three.map(|b| b.len()), Ok(bytes.len()));
    let four = rig.fetch(&rig.server.url("good.test", "/r0")).await;
    assert_eq!(four, Err(FetchError::Redirects));
    // A relative redirect resolves against the hop.
    rig.server.route("/rel", Route::redirect("/end.png"));
    let relative = rig.fetch(&rig.server.url("good.test", "/rel")).await;
    assert_eq!(relative.map(|b| b.len()), Ok(bytes.len()));
    let missing = profile_for(&rig.server.url("good.test", "/missing.png"), &bytes);
    assert_eq!(rig.read(&missing).await, Err(AvatarError::FetchFailed));
    assert_eq!(rig.read(&missing).await, Err(AvatarError::FetchFailed));
    assert_eq!(
        rig.server
            .hits()
            .iter()
            .filter(|h| *h == "/missing.png")
            .count(),
        1
    );
}

/// What is not PNG, JPEG, GIF or WebP is `avatar.unsupported`, whatever the
/// server calls it (D8, F3); JPEG and WebP decode, verify their SHA-256
/// `avatarHash`, and produce valid 128/256 px PNG thumbnails.
#[tokio::test(flavor = "multi_thread")]
async fn only_png_jpeg_gif_and_webp_are_decoded() {
    let rig = Rig::new().await;
    let jpeg = encode(&picture(40, 30), ImageFormat::Jpeg);
    rig.server.route("/p.jpg", Route::ok(jpeg.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/p.jpg"), &jpeg);
    assert!(rig.read(&profile).await.unwrap().is_some());

    let webp = encode(&picture(48, 36), ImageFormat::WebP);
    assert_eq!(avatar_image::sniff(&webp), Some(ImageFormat::WebP));
    rig.server.route("/p.webp", Route::ok(webp.clone()));
    let webp_url = rig.server.url("good.test", "/p.webp");
    let webp_profile = profile_for(&webp_url, &webp);
    let thumb = rig.read(&webp_profile).await.unwrap().unwrap();
    assert!(avatar_image::is_thumbnail(&thumb, 128));
    let large = (rig.pipeline)
        .for_profile(&webp_profile, AvatarSize::Large, Whose::Other, rig.ticket())
        .await
        .unwrap()
        .unwrap();
    assert!(avatar_image::is_thumbnail(&large, 256));

    // A WebP whose SHA-256 does not match `avatarHash` (and whose fingerprint
    // is far) is refused with `avatar.hash_mismatch`.
    let mut wrong_hash = webp_profile.clone();
    wrong_hash.avatar_hash = Some("00".repeat(32));
    wrong_hash.avatar_fingerprint = Some(hex::encode(dhash(&webp).map(|b| !b)));
    assert_eq!(rig.read(&wrong_hash).await, Err(AvatarError::HashMismatch));

    let mut corrupt_webp = b"RIFF\0\0\0\0WEBPVP8 ".to_vec();
    corrupt_webp.extend_from_slice(&[0; 64]);
    let svg = b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec();
    let bmp = b"BM\x36\0\0\0\0\0\0\0\x36\0\0\0".to_vec();
    for body in [corrupt_webp, svg, bmp, b"hello".to_vec(), Vec::new()] {
        assert_eq!(
            avatar_image::ingest(&body, None, false),
            Err(AvatarError::Unsupported)
        );
    }
}

/// Android's crop parameter is not sent, and is applied (D15): the
/// top-left quarter of the quadrant picture is red.
#[tokio::test(flavor = "multi_thread")]
async fn androids_zoom_parameter_crops_the_picture() {
    let rig = Rig::new().await;
    let bytes = png(200, 200);
    rig.server
        .route("/z.png?a=b%20c&k", Route::ok(bytes.clone()));
    let url = (rig.server).url(
        "good.test",
        "/z.png?a=b%20c&dashpay-profile-pic-zoom=0.0,0.0,0.5,0.5&k",
    );
    let thumb = rig.read(&profile_for(&url, &bytes)).await.unwrap().unwrap();
    // The rest of the query is kept as it was written.
    assert_eq!(rig.server.hits(), vec!["/z.png?a=b%20c&k".to_string()]);
    let alone = rig
        .server
        .url("good.test", "/z.png?dashpay-profile-pic-zoom=0,0,1,1");
    assert_eq!(Target::parse(&alone).unwrap().fetch.query(), None);
    let [r, g, b, _] = centre(&thumb);
    assert!(
        r > 120 && g < 90 && b < 90,
        "top-left quadrant: {:?}",
        [r, g, b]
    );
    // Uncropped, the centre is where the four quadrants meet: not red.
    let whole = avatar_image::ingest(&bytes, None, false).unwrap();
    assert_ne!(whole.small, thumb);
    assert_eq!(Crop::from_zoom("0,0,1"), None);
    assert_eq!(Crop::from_zoom("0.5,0,0.5,1"), None);
    assert_eq!(Crop::from_zoom("NaN,0,1,1"), None);
    assert_eq!(Crop::from_zoom("0,0,1.5,1"), None);
    assert!(Crop::from_zoom("0, 0.1, 1, 0.9").is_some());
}

/// The verdict on a row's text as it is stored (D42): the mobile dHash,
/// then the library's; a row of another length, or a half that is not hex,
/// vouches for nothing it does not hold; an exact hash needs no fingerprint.
#[test]
fn the_verdict_reads_each_dhash_a_row_holds() {
    let fingerprint = "0f0f0f0f0f0f0f0f";
    let near = "0f0f0f0f0f0f0f00";
    let far = "f0f0f0f0f0f0f0f0";
    let profile = Profile {
        avatar_hash: Some("ab".repeat(32)),
        avatar_fingerprint: Some(fingerprint.into()),
        ..profile_for("https://example.org/a.png", b"")
    };
    let other = "cd".repeat(32);
    let verdict = |dhashes: Option<&str>| avatar_image::matches(&other, dhashes, &profile);
    assert!(verdict(Some(near)));
    assert!(verdict(Some(&near.to_uppercase())));
    assert!(verdict(Some(&format!("{near}{far}"))));
    assert!(verdict(Some(&format!("{far}{near}"))));
    assert!(verdict(Some(&format!("{near}zzzzzzzzzzzzzzzz"))));
    assert!(verdict(Some(&format!("zzzzzzzzzzzzzzzz{near}"))));
    assert!(!verdict(Some(far)));
    assert!(!verdict(Some(&format!("{far}{far}"))));
    assert!(!verdict(Some(&near[..12])));
    assert!(!verdict(Some(&format!("{near}{}", &far[..8]))));
    assert!(!verdict(Some(&format!("{near}{far}{near}"))));
    assert!(!verdict(None));
    let uninformative = Profile {
        avatar_fingerprint: Some("0".repeat(16)),
        ..profile.clone()
    };
    assert!(!avatar_image::matches(
        &other,
        Some(&"0".repeat(32)),
        &uninformative
    ));
    assert!(avatar_image::matches(
        &"AB".repeat(32),
        None,
        &uninformative
    ));
}

// ---- the hash is the library's, the dHash the mobile wallets' (BL-190) ----

#[test]
fn hash_is_the_librarys_and_dhash_the_mobile_wallets() {
    use sha2::Digest as _;
    let fixtures = [
        png(300, 200),
        png(9, 8),
        encode(&picture(50, 70), ImageFormat::Jpeg),
        animated_gif(),
    ];
    let mut checked = 0;
    for bytes in fixtures.iter().chain(corpus().iter().map(|(_, b)| b)) {
        let Ok(ingested) = avatar_image::ingest(bytes, None, true) else {
            continue;
        };
        assert_eq!(ingested.sha, calculate_avatar_hash(bytes));
        assert_eq!(ingested.sha.to_vec(), sha2::Sha256::digest(bytes).to_vec());
        // The whole picture as decoded (a GIF's first frame), as Android does.
        let decoded = image::load_from_memory(bytes).unwrap();
        assert_eq!(ingested.dhash, Some(mobile_dhash(&decoded)));
        // The library's own dHash, from the engine's bounded decode (D42).
        assert_eq!(ingested.library_dhash, Some(library(bytes)));
        // Without the flag (a seeded row) neither is made.
        let unflagged = avatar_image::ingest(bytes, None, false).unwrap();
        assert_eq!((unflagged.dhash, unflagged.library_dhash), (None, None));
        // A fetched picture whose bytes already have the published hash also
        // skips both fingerprints, while a mismatch still computes them.
        let exact = avatar_image::ingest_for_hash(
            bytes,
            None,
            Some(&hex::encode(calculate_avatar_hash(bytes))),
        )
        .unwrap();
        assert_eq!((exact.dhash, exact.library_dhash), (None, None));
        let mismatch = avatar_image::ingest_for_hash(bytes, None, Some(&"00".repeat(32))).unwrap();
        assert_eq!(
            (mismatch.dhash, mismatch.library_dhash),
            (ingested.dhash, ingested.library_dhash)
        );
        checked += 1;
    }
    assert!(checked >= 8, "{checked}");
}

#[test]
fn avatar_fingerprint_limits_are_literal() {
    let profile = |fingerprint: u64| Profile {
        display_name: None,
        public_message: None,
        avatar_url: None,
        avatar_hash: Some("00".repeat(32)),
        avatar_fingerprint: Some(hex::encode(fingerprint.to_be_bytes())),
        updated_at: None,
    };
    let published = 0x0000_0000_0000_ff00_u64;
    let distance = |bits: u32| published ^ ((1_u64 << bits) - 1);
    let far = hex::encode((!published).to_be_bytes());
    for k in [4, 5] {
        let near = hex::encode(distance(k).to_be_bytes());
        for dhashes in [near.clone(), far.clone() + &near] {
            assert_eq!(
                avatar_image::matches(&"11".repeat(32), Some(&dhashes), &profile(published)),
                k == 4,
                "{dhashes}"
            );
        }
    }

    for (set_bits, accepted) in [
        (0x0000_0000_0000_007f_u64, false),
        (0x0000_0000_0000_00ff_u64, true),
        (0xffff_ffff_ffff_ff00_u64, true),
        (0xffff_ffff_ffff_ff80_u64, false),
    ] {
        assert_eq!(
            avatar_image::matches(
                &"11".repeat(32),
                Some(&hex::encode(set_bits.to_be_bytes())),
                &profile(set_bits),
            ),
            accepted,
            "{set_bits:016x}"
        );
    }
}

/// `BitmapFactory` does not apply EXIF orientation, so neither does the
/// fingerprint, while the thumbnails do (review r2 Minor 2).
#[test]
fn the_dhash_is_of_the_picture_before_its_exif_orientation() {
    // Bright left, dark right: every horizontal difference is set.
    let sides = RgbaImage::from_fn(90, 60, |x, _| {
        let v = 255 - (x * 2) as u8;
        Rgba([v, v, v, 255])
    });
    let plain = encode(&sides, ImageFormat::Jpeg);
    let rotated = with_exif_orientation(&plain, 6);
    let ingested = avatar_image::ingest(&rotated, None, true).unwrap();
    assert_eq!(ingested.dhash, Some([0xff; 8]));
    assert_eq!(
        ingested.dhash,
        Some(mobile_dhash(&image::load_from_memory(&plain).unwrap()))
    );
    // Turned a quarter the gradient runs down the picture: no difference is set.
    let turned = DynamicImage::ImageRgba8(image::imageops::rotate90(&sides));
    assert_eq!(mobile_dhash(&turned), [0; 8]);
    assert_eq!(avatar_image::decode(&rotated).unwrap().width(), 60);
    // The thumbnail is turned: bright at the top, even across.
    let large = image::load_from_memory(&ingested.large).unwrap().to_luma8();
    let (side, mid) = (large.width() - 1, large.width() / 2);
    let grey = |x, y| i32::from(large.get_pixel(x, y).0[0]);
    assert!(grey(mid, 0) > grey(mid, side) + 30, "not turned");
    assert!((grey(0, mid) - grey(side, mid)).abs() < 10, "not turned");
}

/// The fingerprint is of the whole picture fetched, not of the crop a URL's
/// zoom parameter makes for the thumbnails (Android hashes the file).
#[test]
fn the_dhash_is_of_the_whole_picture_not_its_crop() {
    let bytes = png(300, 200);
    let crop = Crop::Fractions([0.1, 0.2, 0.6, 0.9]);
    let whole = avatar_image::ingest(&bytes, None, true).unwrap();
    let cropped = avatar_image::ingest(&bytes, Some(crop), true).unwrap();
    assert_eq!(cropped.dhash, whole.dhash);
    assert_ne!(cropped.large, whole.large);
    let part = image::load_from_memory(&bytes)
        .unwrap()
        .crop_imm(30, 40, 150, 140);
    assert_ne!(
        Some(mobile_dhash(&part)),
        whole.dhash,
        "the crop must hash otherwise"
    );
}

/// D26 of DP4-03: Edit Profile tells a candidate no longer held ready from
/// other `invalid_argument`s by the end of the error's text, kept in
/// `CANDIDATE_GONE`; both sides must say the same (review r2 Minor 1).
#[test]
fn edit_profile_knows_the_candidate_refusals_by_their_text() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../apps/desktop/src/dashpay/editProfile.ts");
    let source = std::fs::read_to_string(path).unwrap();
    let gone = (source.lines())
        .find(|l| l.starts_with("export const CANDIDATE_GONE"))
        .expect("CANDIDATE_GONE in editProfile.ts");
    for text in [UNKNOWN_CANDIDATE, CANDIDATE_WITHOUT_URL] {
        assert!(
            gone.contains(&format!("\"{text}\"")),
            "{text:?} not in {gone}"
        );
        let refusal = AvatarError::from(PlatformError::InvalidArgument {
            detail: text.into(),
        });
        assert_eq!(refusal.code(), "invalid_argument");
        assert!(refusal.to_string().ends_with(text), "{refusal}");
    }
}

/// `jpeg` with an EXIF APP1 segment giving `orientation`.
fn with_exif_orientation(jpeg: &[u8], orientation: u8) -> Vec<u8> {
    let mut tiff = b"MM\0*\0\0\0\x08\0\x01".to_vec();
    // Tag 0x0112 (Orientation), SHORT, count 1, the value; no next IFD.
    tiff.extend(b"\x01\x12\0\x03\0\0\0\x01\0");
    tiff.push(orientation);
    tiff.extend([0; 6]);
    let mut body = b"Exif\0\0".to_vec();
    body.extend(tiff);
    let len = u16::try_from(body.len() + 2).unwrap().to_be_bytes();
    let mut out = jpeg[..2].to_vec();
    out.extend([0xff, 0xe1, len[0], len[1]]);
    out.extend(body);
    out.extend(&jpeg[2..]);
    out
}

// ---- the cache ----

/// Thumbnails are files the cache wrote through its descriptor: 0600, no
/// temporaries left, a symlink planted at a thumbnail's name replaced (not
/// followed), and a thumbnail replaced by a symlink or by garbage fetched
/// again rather than read.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn thumbnails_are_written_through_the_directory_descriptor() {
    use std::os::unix::fs::{MetadataExt, symlink};
    let rig = Rig::new().await;
    let bytes = png(64, 64);
    rig.server.route("/c.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/c.png"), &bytes);
    let ingested = avatar_image::ingest(&bytes, None, false).unwrap();
    let stem = super::avatar_cache::stem(&ingested.sha, None);
    let small = rig.dir.join(format!("{stem}-128.png"));
    // A symlink where the small thumbnail goes, pointing outside.
    let outside = rig.tmp.path().join("outside.png");
    std::fs::write(&outside, b"keep").unwrap();
    symlink(&outside, &small).unwrap();
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(std::fs::read(&outside).unwrap(), b"keep");
    for px in [128, 256] {
        let meta = std::fs::symlink_metadata(rig.dir.join(format!("{stem}-{px}.png"))).unwrap();
        assert!(meta.is_file(), "{px}: a regular file, not the symlink");
        assert_eq!(meta.mode() & 0o777, 0o600);
    }
    let names: Vec<String> = (std::fs::read_dir(&rig.dir).unwrap())
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    // Replaced by a symlink to a valid thumbnail elsewhere: not followed;
    // the URL is fetched again and the thumbnail rewritten.
    let elsewhere = rig.tmp.path().join("elsewhere.png");
    std::fs::copy(&small, &elsewhere).unwrap();
    std::fs::remove_file(&small).unwrap();
    symlink(&elsewhere, &small).unwrap();
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 2);
    assert!(std::fs::symlink_metadata(&small).unwrap().is_file());
    // Garbage in place of a thumbnail: fetched again too.
    std::fs::write(&small, b"not a png").unwrap();
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 3);
    let url_sha = Target::parse(profile.avatar_url.as_deref().unwrap())
        .unwrap()
        .url_sha;
    let row = rig.db.avatar_row(&url_sha).unwrap().unwrap();
    assert_eq!(row.file.as_deref(), Some(stem.as_str()));
}

/// A directory others may write is refused (D10); leftover temporary
/// files are removed at open; a symlink standing in for the directory is
/// the user's choice and followed.
#[cfg(unix)]
#[test]
fn the_cache_directory_must_be_private() {
    let tmp = dw_testutil::private_tempdir();
    let dir = tmp.path().join("avatars");
    std::fs::create_dir(&dir).unwrap();
    set_mode(&dir, 0o770);
    assert!(ThumbDir::open(&dir).is_err());
    set_mode(&dir, 0o702);
    assert!(ThumbDir::open(&dir).is_err());
    set_mode(&dir, 0o700);
    std::fs::write(dir.join(".tmp-0123"), b"x").unwrap();
    std::fs::write(dir.join("keep"), b"x").unwrap();
    ThumbDir::open(&dir).unwrap();
    assert!(!dir.join(".tmp-0123").exists());
    assert!(dir.join("keep").exists());
    let link = tmp.path().join("link");
    std::os::unix::fs::symlink(&dir, &link).unwrap();
    assert!(ThumbDir::open(&link).is_ok());
}

#[test]
fn thumbnails_no_row_names_are_removed_when_the_store_opens() {
    use super::avatar_cache::AvatarStore;
    use dw_appdb::AvatarRow;
    let tmp = dw_testutil::private_tempdir();
    let dir = tmp.path().join("avatars");
    std::fs::create_dir(&dir).unwrap();
    set_mode(&dir, 0o700);
    let named = "a".repeat(64);
    let orphan = "b".repeat(64);
    for stem in [&named, &orphan] {
        for size in [128, 256] {
            std::fs::write(dir.join(format!("{stem}-{size}.png")), b"x").unwrap();
        }
    }
    std::fs::write(dir.join("keep"), b"x").unwrap();
    std::fs::write(dir.join("short-128.png"), b"x").unwrap();
    let db = AppDb::open_in_memory().unwrap();
    db.put_avatar_row(&AvatarRow {
        url_sha: "u".into(),
        content_sha: Some("c".into()),
        dhash: None,
        status: "ok".into(),
        file: Some(named.clone()),
        fetched_at: 1,
        bytes: Some(2),
    })
    .unwrap();
    let _store = AvatarStore::new(Some(ThumbDir::open(&dir).unwrap()), Arc::new(db));
    for size in [128, 256] {
        assert!(dir.join(format!("{named}-{size}.png")).exists());
        assert!(!dir.join(format!("{orphan}-{size}.png")).exists());
    }
    assert!(dir.join("keep").exists());
    assert!(dir.join("short-128.png").exists());
}

/// The toggle off (D17): another user's avatar is not read at all, an own
/// identity's comes from the cache only (shown if verified there); nothing
/// is fetched.
#[tokio::test(flavor = "multi_thread")]
async fn with_pictures_off_nothing_is_fetched() {
    let rig = Rig::new().await;
    let bytes = png(32, 32);
    rig.server.route("/o.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/o.png"), &bytes);
    let (pipeline, pictures) = (&rig.pipeline, &rig.pictures);
    let read = |p: Profile, whose| async move {
        let ticket = pictures.ticket();
        pipeline
            .for_profile(&p, AvatarSize::Small, whose, ticket)
            .await
    };
    rig.pictures.set(false);
    assert_eq!(read(profile.clone(), Whose::Own).await, Ok(None));
    assert_eq!(read(profile.clone(), Whose::Other).await, Ok(None));
    assert!(rig.server.hits().is_empty());
    rig.pictures.set(true);
    assert!(read(profile.clone(), Whose::Own).await.unwrap().is_some());
    rig.pictures.set(false);
    assert!(read(profile.clone(), Whose::Own).await.unwrap().is_some());
    assert_eq!(read(profile.clone(), Whose::Other).await, Ok(None));
    let mut wrong = profile.clone();
    wrong.avatar_hash = Some("11".repeat(32));
    assert_eq!(read(wrong, Whose::Own).await, Ok(None));
    assert_eq!(rig.server.hits().len(), 1);
}

/// Pauses the first read reaching `at` until released: `(reached,
/// release)`. Reads past it, and other points, go on.
pub(super) fn pause_at(
    pictures: &Pictures,
    at: &'static str,
) -> (
    tokio::sync::oneshot::Receiver<()>,
    tokio::sync::oneshot::Sender<()>,
) {
    let (reached, reached_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release) = tokio::sync::oneshot::channel::<()>();
    let once = Mutex::new(Some((reached, release)));
    pictures.set_hook(Box::new(move |point| {
        if point != at {
            return None;
        }
        let (reached, release) = once.lock().unwrap().take()?;
        let _ = reached.send(());
        Some(Box::pin(async move {
            let _ = release.await;
        }))
    }));
    (reached_rx, release_tx)
}

/// `read` (of `/slow.png`), with the toggle turned off once its fetch has
/// reached the server.
async fn off_mid_fetch<T: std::fmt::Debug>(rig: &Rig, read: impl Future<Output = T>) -> T {
    let hits = || {
        rig.server
            .hits()
            .iter()
            .filter(|h| *h == "/slow.png")
            .count()
    };
    let mut read = std::pin::pin!(read);
    let (before, deadline) = (hits(), Instant::now() + Duration::from_secs(30));
    while hits() == before {
        assert!(Instant::now() < deadline, "the fetch never started");
        tokio::select! {
            read = &mut read => panic!("the read ended before its fetch: {read:?}"),
            () = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
    }
    rig.pictures.set(false);
    read.await
}

/// An off holds for reads already running (D33): one that began with the
/// toggle on and was paused at the cache lookup (no row) does not fetch;
/// one paused at a verified cache hit answers `None` for another user
/// (an own identity's still shows: the cache is allowed while off); one
/// whose fetch is running has it abandoned, and nothing is recorded.
#[tokio::test(flavor = "multi_thread")]
async fn an_off_holds_for_reads_already_running() {
    let rig = Rig::new().await;
    let bytes = png(24, 24);
    rig.server.route("/a.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/a.png"), &bytes);
    let pictures = &rig.pictures;
    let off_while_paused = |at| {
        let (reached, release) = pause_at(pictures, at);
        async move {
            reached.await.unwrap();
            pictures.set(false);
            release.send(()).unwrap();
        }
    };
    // Paused at the lookup, nothing cached: no fetch.
    let (read, ()) = tokio::join!(rig.read(&profile), off_while_paused("row"));
    assert_eq!(read, Ok(None));
    assert!(rig.server.hits().is_empty());
    // Cached (on), then paused at the hit.
    rig.pictures.set(true);
    assert!(rig.read(&profile).await.unwrap().is_some());
    let (read, ()) = tokio::join!(rig.read(&profile), off_while_paused("thumbnail"));
    assert_eq!(read, Ok(None));
    rig.pictures.set(true);
    let own = async {
        let ticket = rig.ticket();
        (rig.pipeline)
            .for_profile(&profile, AvatarSize::Small, Whose::Own, ticket)
            .await
    };
    let (read, ()) = tokio::join!(own, off_while_paused("thumbnail"));
    assert!(read.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 1);
    // A fetch running when the toggle goes off is abandoned at once.
    rig.pictures.set(true);
    let slow = png(25, 25);
    rig.server.route("/slow.png", Route::stalled(slow.clone()));
    let stalled = profile_for(&rig.server.url("good.test", "/slow.png"), &slow);
    let started = Instant::now();
    assert_eq!(off_mid_fetch(&rig, rig.read(&stalled)).await, Ok(None));
    // Not the stall's 60 s: the fetch was abandoned.
    assert!(started.elapsed() < Duration::from_secs(45));
    let key = Target::parse(&stalled.avatar_url.clone().unwrap())
        .unwrap()
        .url_sha;
    assert_eq!(rig.db.avatar_row(&key).unwrap(), None, "nothing recorded");
    // An own identity's fetch is abandoned the same way (off: cache only).
    rig.pictures.set(true);
    let own = async {
        let ticket = rig.ticket();
        (rig.pipeline)
            .for_profile(&stalled, AvatarSize::Small, Whose::Own, ticket)
            .await
    };
    assert_eq!(off_mid_fetch(&rig, own).await, Ok(None));
    assert_eq!(rig.db.avatar_row(&key).unwrap(), None);
}

/// An off returns only once every read that began before it has ended
/// (D36). A read paused inside a fetch step, after its revocation was
/// first polled and before the fetch was, makes no request, and the off
/// waits for it to end; so does a read paused where it cannot be revoked
/// (an own identity's at a cache hit).
#[tokio::test(flavor = "multi_thread")]
async fn an_off_returns_once_the_reads_before_it_ended() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let rig = Rig::new().await;
    let pictures = &rig.pictures;
    let off = || async {
        let turn = pictures.begin_transition().await;
        turn.apply(false, async { Ok::<_, ()>(()) }).await
    };
    for (path, whose) in [("/o.png", Whose::Other), ("/w.png", Whose::Own)] {
        pictures.set(true);
        let bytes = png(26, 26);
        rig.server.route(path, Route::ok(bytes.clone()));
        let profile = profile_for(&rig.server.url("good.test", path), &bytes);
        let (reached, release) = pause_at(pictures, "fetch");
        let ended = AtomicBool::new(false);
        let read = async {
            let ticket = rig.ticket();
            let read = (rig.pipeline)
                .for_profile(&profile, AvatarSize::Small, whose, ticket)
                .await;
            ended.store(true, Ordering::SeqCst);
            read
        };
        let off = async {
            reached.await.unwrap();
            off().await.unwrap();
            assert!(
                ended.load(Ordering::SeqCst),
                "{whose:?}: off returned first"
            );
            let _ = release.send(());
        };
        let (read, ()) = tokio::join!(read, off);
        assert_eq!(read, Ok(None), "{whose:?}");
        assert!(
            rig.server.hits().is_empty(),
            "{whose:?}: a request was made"
        );
    }
    // Cached, an own identity's read paused at the hit holds the off.
    pictures.set(true);
    let bytes = png(27, 27);
    rig.server.route("/c.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/c.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());
    let (reached, release) = pause_at(pictures, "thumbnail");
    let own = async {
        let ticket = rig.ticket();
        (rig.pipeline)
            .for_profile(&profile, AvatarSize::Small, Whose::Own, ticket)
            .await
    };
    let held = async {
        reached.await.unwrap();
        let mut off = std::pin::pin!(off());
        let early = tokio::time::timeout(Duration::from_millis(300), &mut off);
        assert!(early.await.is_err(), "off returned while a read ran");
        release.send(()).unwrap();
        off.await.unwrap();
    };
    let (read, ()) = tokio::join!(own, held);
    assert!(read.unwrap().is_some());
    assert!(!pictures.on());
}

/// Transitions at once apply in turn (D34): one paused between its durable
/// write and memory holds the next back, so memory ends as the last value
/// written, not as the slower call's.
#[tokio::test(flavor = "multi_thread")]
async fn overlapping_transitions_end_at_the_last_durable_write() {
    let pictures = Arc::new(Pictures::new(false));
    let durable = Mutex::new(Vec::new());
    let (go, wait) = tokio::sync::oneshot::channel::<()>();
    let slow_on = async {
        let write = async {
            durable.lock().unwrap().push(true);
            let _ = wait.await;
            Ok::<_, ()>(())
        };
        pictures.begin_transition().await.apply(true, write).await
    };
    let off = async {
        tokio::task::yield_now().await;
        let write = async {
            durable.lock().unwrap().push(false);
            Ok::<_, ()>(())
        };
        pictures.begin_transition().await.apply(false, write).await
    };
    let release = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        go.send(()).unwrap();
    };
    let (a, b, ()) = tokio::join!(slow_on, off, release);
    assert_eq!((a, b), (Ok(()), Ok(())));
    assert_eq!(*durable.lock().unwrap(), [true, false]);
    assert!(!pictures.on());
    // A failed write leaves memory as it was.
    let failed = (pictures.begin_transition().await).apply(true, async { Err::<(), _>("disk") });
    assert_eq!(failed.await, Err("disk"));
    assert!(!pictures.on());
}

/// One fetch per URL at a time (D12): reads of one avatar at once make one
/// request, and every one of them is answered.
#[tokio::test(flavor = "multi_thread")]
async fn concurrent_reads_of_one_url_fetch_it_once() {
    let rig = Rig::new().await;
    let bytes = png(48, 48);
    rig.server.route("/same.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/same.png"), &bytes);
    let reads = (0..8).map(|_| rig.read(&profile));
    for read in futures_util::future::join_all(reads).await {
        assert!(read.unwrap().is_some());
    }
    assert_eq!(rig.server.hits().len(), 1);
}

/// A profile whose hash or fingerprint could match nothing is a mismatch
/// without a request.
#[tokio::test(flavor = "multi_thread")]
async fn an_unverifiable_profile_is_not_fetched() {
    let rig = Rig::new().await;
    let bytes = png(16, 16);
    rig.server.route("/n.png", Route::ok(bytes.clone()));
    let good = profile_for(&rig.server.url("good.test", "/n.png"), &bytes);
    for broken in [
        Profile {
            avatar_hash: None,
            ..good.clone()
        },
        Profile {
            avatar_fingerprint: Some("zz".repeat(8)),
            ..good.clone()
        },
        Profile {
            avatar_hash: Some("ab".repeat(31)),
            ..good.clone()
        },
    ] {
        assert_eq!(rig.read(&broken).await, Err(AvatarError::HashMismatch));
    }
    assert!(rig.server.hits().is_empty());
}

/// Without a cache directory the thumbnails are kept in memory, so a
/// verified picture is not fetched on every read.
#[tokio::test(flavor = "multi_thread")]
async fn without_a_directory_thumbnails_stay_in_memory() {
    let rig = Rig::new().await;
    let bytes = png(20, 20);
    rig.server.route("/m.png", Route::ok(bytes.clone()));
    let pipeline = Pipeline::new(
        test_policy(),
        Arc::clone(&rig.script) as Arc<dyn NameResolver>,
        None,
        Arc::new(AppDb::open_in_memory().unwrap()),
    );
    let profile = profile_for(&rig.server.url("good.test", "/m.png"), &bytes);
    for size in [AvatarSize::Small, AvatarSize::Small, AvatarSize::Large] {
        let png = pipeline
            .for_profile(&profile, size, Whose::Other, rig.ticket())
            .await
            .unwrap()
            .unwrap();
        assert!(avatar_image::is_thumbnail(&png, size.px()));
    }
    assert_eq!(rig.server.hits().len(), 1);
}

/// Rotation unlinks the files of the rows it drops: an old row whose
/// thumbnails fill the budget goes when a new picture is cached.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn rotation_unlinks_the_dropped_rows_files() {
    let rig = Rig::new().await;
    let old_stem = "0".repeat(64);
    for px in [128, 256] {
        std::fs::write(rig.dir.join(format!("{old_stem}-{px}.png")), b"old").unwrap();
    }
    rig.db
        .put_avatar_row(&dw_appdb::AvatarRow {
            url_sha: "1".repeat(64),
            content_sha: Some("2".repeat(64)),
            dhash: Some("3".repeat(16)),
            status: "ok".into(),
            file: Some(old_stem.clone()),
            fetched_at: 1,
            bytes: Some(200_000_000),
        })
        .unwrap();
    let bytes = png(24, 24);
    rig.server.route("/new.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/new.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert!(rig.db.avatar_row(&"1".repeat(64)).unwrap().is_none());
    for px in [128, 256] {
        assert!(
            !rig.dir.join(format!("{old_stem}-{px}.png")).exists(),
            "{px}"
        );
    }
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 1);
}

// ---- sources ----

#[tokio::test(flavor = "multi_thread")]
async fn a_url_source_is_fetched_now() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/u.png", Route::ok(bytes.clone()));
    let url = rig.server.url("good.test", "/u.png");
    let (published, ingested) = rig.pipeline.prepare_url(&format!(" {url} ")).await.unwrap();
    assert_eq!(published, url);
    assert_eq!(ingested.sha, calculate_avatar_hash(&bytes));
    // The read that follows publishing it is a cache hit.
    assert!(
        rig.read(&profile_for(&url, &bytes))
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(rig.server.hits().len(), 1);
    // The strict policy refuses what is not https on 443 as an argument
    // error, and a private address as a failed fetch.
    let strict = Pipeline::new(
        FetchPolicy::STRICT,
        Arc::clone(&rig.script) as Arc<dyn NameResolver>,
        None,
        Arc::clone(&rig.db),
    );
    for bad in [
        "http://example.com/a.png",
        "https://example.com:8080/a.png",
        "https://user@example.com/a.png",
        "not a url",
    ] {
        let code = strict.prepare_url(bad).await.unwrap_err().code();
        assert_eq!(code, "invalid_argument", "{bad}");
    }
    let long = format!("https://example.com/{}", "a".repeat(2048));
    assert_eq!(
        strict.prepare_url(&long).await.unwrap_err().code(),
        "invalid_argument"
    );
    assert_eq!(
        strict.prepare_url("https://10.0.0.1/a.png").await.map(drop),
        Err(AvatarError::FetchFailed)
    );
}

#[test]
fn a_file_source_is_cropped_and_reencoded() {
    // The upload is a PNG of the crop, at most 512 px a side, and the
    // candidate's hash is the upload's (D18).
    let jpeg = encode(&picture(1200, 800), ImageFormat::Jpeg);
    let crop = CropRect {
        x: 0,
        y: 0,
        width: 600,
        height: 400,
    };
    let (upload, ingested) = avatar_image::ingest_file(&jpeg, Some(crop)).unwrap();
    assert_eq!(avatar_image::sniff(&upload), Some(ImageFormat::Png));
    let decoded = image::load_from_memory(&upload).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (512, 341));
    assert_eq!(ingested.sha, calculate_avatar_hash(&upload));
    let outside = CropRect { x: 1000, ..crop };
    let refused = avatar_image::ingest_file(&jpeg, Some(outside)).unwrap_err();
    assert_eq!(refused.code(), "invalid_argument");
    let small = encode(&picture(100, 60), ImageFormat::Png);
    let (upload, _) = avatar_image::ingest_file(&small, None).unwrap();
    let decoded = image::load_from_memory(&upload).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (100, 60));
}

#[test]
fn gravatar_urls_are_androids_of_the_normalised_address() {
    use super::avatar::gravatar_url as gravatar;
    let url =
        "https://www.gravatar.com/avatar/55502f40dc8b7c769880b10874abc9d0?s=200&d=404&rating=g";
    assert_eq!(gravatar("test@example.com").unwrap(), url);
    assert_eq!(gravatar("  Test@Example.COM \n").unwrap(), url);
    for bad in ["", "no-at", "a@b", "a b@c.de", "@c.de", "a@.de", "a@c.de."] {
        assert_eq!(
            gravatar(bad).unwrap_err().code(),
            "invalid_argument",
            "{bad:?}"
        );
    }
}

// ---- the decoder's seed corpus ----

fn corpus_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/avatar-corpus")
}

fn corpus() -> Vec<(String, Vec<u8>)> {
    let mut seeds: Vec<_> = (std::fs::read_dir(corpus_dir()).unwrap())
        .map(|e| {
            let e = e.unwrap();
            (
                e.file_name().into_string().unwrap(),
                std::fs::read(e.path()).unwrap(),
            )
        })
        .collect();
    seeds.sort();
    seeds
}

/// Every seed, and deterministic mutations of it (bit flips, truncations,
/// runs of 0xff over size fields), decodes or fails cleanly: no panic (the
/// decoder is called unguarded here) and no picture past the limits.
#[test]
fn the_decoder_survives_its_seed_corpus() {
    let seeds = corpus();
    assert!(seeds.len() >= 10, "seeds: {}", seeds.len());
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state as usize
    };
    let mut decoded = 0;
    for (name, seed) in &seeds {
        let mut cases = vec![seed.clone()];
        for _ in 0..40 {
            if seed.is_empty() {
                break;
            }
            let mut m = seed.clone();
            let at = next() % m.len();
            match next() % 3 {
                0 => m[at] ^= 1 << (next() % 8),
                1 => m.truncate(at),
                _ => m.iter_mut().skip(at).take(4).for_each(|b| *b = 0xff),
            }
            cases.push(m);
        }
        for case in cases {
            if let Ok(image) = avatar_image::decode(&case) {
                assert!(
                    image.width() <= MAX_SIDE && image.height() <= MAX_SIDE,
                    "{name}"
                );
                decoded += 1;
            }
        }
    }
    assert!(decoded >= 8, "the valid seeds decode ({decoded})");
}

/// Regenerates the seed corpus (`DW_AVATAR_CORPUS=1`); the files are
/// committed, so this does nothing unless asked.
#[test]
fn write_the_seed_corpus() {
    if std::env::var_os("DW_AVATAR_CORPUS").is_none() {
        return;
    }
    let dir = corpus_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let gray16 = DynamicImage::ImageLuma16(image::ImageBuffer::from_fn(8, 8, |x, y| {
        image::Luma([(x * y * 1000) as u16])
    }));
    let mut gray16_png = Vec::new();
    gray16
        .write_to(&mut Cursor::new(&mut gray16_png), ImageFormat::Png)
        .unwrap();
    // A PNG whose header claims 65535 x 65535 (CRC fixed up), and a GIF
    // whose screen claims the same.
    let mut huge = png(2, 2);
    huge[16..20].copy_from_slice(&65535u32.to_be_bytes());
    huge[20..24].copy_from_slice(&65535u32.to_be_bytes());
    let crc = crc32(&huge[12..29]);
    huge[29..33].copy_from_slice(&crc.to_be_bytes());
    // A JPEG whose frame header (SOF0) claims 65535 x 65535.
    let mut huge_jpeg = encode(&picture(8, 8), ImageFormat::Jpeg);
    let sof = huge_jpeg
        .windows(2)
        .position(|w| w == [0xFF, 0xC0])
        .unwrap();
    huge_jpeg[sof + 5..sof + 9].copy_from_slice(&[0xff; 4]);
    let mut huge_gif = encode(&picture(4, 4), ImageFormat::Gif);
    huge_gif[6..10].copy_from_slice(&[0xff; 4]);
    let seeds: Vec<(&str, Vec<u8>)> = vec![
        ("png-rgba-16x12.png", png(16, 12)),
        ("png-1x1.png", png(1, 1)),
        ("png-gray16-8x8.png", gray16_png),
        (
            "png-wide-4097x1.png",
            encode(&solid(MAX_SIDE + 1, 1, [9, 9, 9, 255]), ImageFormat::Png),
        ),
        ("png-claims-65535.png", huge),
        ("png-truncated.png", png(16, 16)[..40].to_vec()),
        (
            "jpeg-24x16.jpg",
            encode(&picture(24, 16), ImageFormat::Jpeg),
        ),
        ("jpeg-9x8.jpg", encode(&picture(9, 8), ImageFormat::Jpeg)),
        ("jpeg-claims-65535.jpg", huge_jpeg),
        ("gif-animated.gif", animated_gif()),
        (
            "gif-static-10x10.gif",
            encode(&picture(10, 10), ImageFormat::Gif),
        ),
        ("gif-claims-65535.gif", huge_gif),
        (
            "webp-16x12.webp",
            encode(&picture(16, 12), ImageFormat::WebP),
        ),
        ("webp-exif-4gib.webp", webp_oversize_exif()),
        ("webp-vp8-16383.webp", webp_vp8x_vp8((1, 1), (16383, 16383))),
        ("webp-alph-junk.webp", webp_anmf_alph_junk()),
        ("not-an-image.bin", b"GIF89a but not really".to_vec()),
    ];
    for (name, bytes) in seeds {
        std::fs::write(dir.join(name), bytes).unwrap();
    }
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// The system resolver answers a name, on a blocking thread (D36: one
/// given up on before a thread takes it is not made).
#[tokio::test(flavor = "multi_thread")]
async fn the_system_resolver_resolves_a_name() {
    let ips = super::avatar_fetch::BlockingResolver::system()
        .lookup("localhost".into(), Admission::any())
        .await
        .unwrap();
    assert!(ips.iter().any(IpAddr::is_loopback), "{ips:?}");
}

/// A read's name lookup is a registered read (D39): one running when the
/// toggle goes off holds the off until it returns, and one whose worker
/// starts after the off is not made.
#[tokio::test(flavor = "multi_thread")]
async fn an_off_waits_for_a_running_lookup_and_stops_a_later_one() {
    use super::avatar_fetch::BlockingResolver;
    use std::sync::mpsc;
    let pictures = Arc::new(Pictures::new(true));
    let admission = || pictures.ticket().admission();
    let made = Arc::new(Mutex::new(Vec::<String>::new()));
    let (reached_tx, reached) = mpsc::channel::<()>();
    let (release, release_rx) = mpsc::channel::<()>();
    let (release_rx, recorded) = (Mutex::new(release_rx), Arc::clone(&made));
    // The worker pauses after it was admitted, before the lookup.
    let held = BlockingResolver::new(move |host| {
        reached_tx.send(()).unwrap();
        release_rx.lock().unwrap().recv().unwrap();
        recorded.lock().unwrap().push(host.to_owned());
        Ok(vec![LOCAL])
    });
    let lookup = tokio::spawn(held.lookup("held.test".into(), admission()));
    let reached = tokio::task::spawn_blocking(move || reached.recv());
    reached.await.unwrap().unwrap();
    let mut off = std::pin::pin!(async {
        let turn = pictures.begin_transition().await;
        turn.apply(false, async { Ok::<_, ()>(()) }).await
    });
    let early = tokio::time::timeout(Duration::from_millis(300), &mut off);
    assert!(early.await.is_err(), "off returned while a lookup ran");
    release.send(()).unwrap();
    off.await.unwrap();
    assert_eq!(lookup.await.unwrap().unwrap(), [LOCAL]);
    assert_eq!(*made.lock().unwrap(), ["held.test"]);
    // Admitted under a read that began on, the worker starting after an
    // off: no lookup.
    pictures.set(true);
    let late = admission();
    pictures.set(false);
    let recorded = Arc::clone(&made);
    let quiet = BlockingResolver::new(move |host| {
        recorded.lock().unwrap().push(host.to_owned());
        Ok(vec![LOCAL])
    });
    assert!(quiet.lookup("late.test".into(), late).await.is_err());
    assert_eq!(
        *made.lock().unwrap(),
        ["held.test"],
        "no lookup after the off"
    );
}

/// A store call a revoked read left running holds the app database; the
/// close returns only once it has ended (issue #190).
#[tokio::test(flavor = "multi_thread")]
async fn the_close_waits_for_a_store_call_left_running() {
    let db = Arc::new(AppDb::open_in_memory().unwrap());
    let held = Arc::downgrade(&db);
    let avatars = AvatarRuntime::default();
    let resolver = Arc::new(Script::default()) as Arc<dyn NameResolver>;
    avatars.install(Pipeline::new(test_policy(), resolver, None, db));
    let (started, running) = std::sync::mpsc::channel();
    let (finish, finished) = std::sync::mpsc::channel::<()>();
    let pipeline = avatars.pipeline().unwrap();
    let call = tokio::spawn(async move {
        (pipeline.blocking(move |_| {
            started.send(()).unwrap();
            let _ = finished.recv();
        }))
        .await
    });
    tokio::task::spawn_blocking(move || running.recv().unwrap())
        .await
        .unwrap();
    call.abort();
    assert!(call.await.unwrap_err().is_cancelled());
    let close = avatars.close();
    tokio::pin!(close);
    let early = tokio::time::timeout(Duration::from_millis(100), &mut close).await;
    assert!(early.is_err(), "the close returned while a store call ran");
    finish.send(()).unwrap();
    close.await;
    assert!(
        held.upgrade().is_none(),
        "the closed pipeline still holds the app database"
    );
}

/// Runs test `name` again in a child process, where `child` is set, and
/// asserts it passed: the poison flag is process-wide and never cleared.
/// Whether this is that child.
pub(crate) fn in_child(name: &str, child: &str) -> bool {
    if std::env::var_os(child).is_some() {
        return true;
    }
    let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", name, "--nocapture", "--test-threads=1"])
        .env(child, "1");
    let (status, stdout, stderr) =
        run_with_deadline(cmd, Duration::from_secs(120)).unwrap_or_else(|e| panic!("{name}: {e}"));
    assert!(
        status.success() && stdout.contains("1 passed"),
        "{stdout}\n{stderr}"
    );
    false
}

/// `cmd`'s exit status and output; past `deadline` it is killed and reaped
/// and the error carries what it printed (dw-app's `upgrade_path_tests`).
fn run_with_deadline(
    mut cmd: std::process::Command,
    deadline: Duration,
) -> Result<(std::process::ExitStatus, String, String), String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start: {e}"))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let stdout = drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() < deadline => {
                std::thread::sleep(Duration::from_millis(100))
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Err(e) => return Err(format!("could not wait: {e}")),
        }
    };
    let (stdout, stderr) = (stdout.join().unwrap(), stderr.join().unwrap());
    match status {
        Some(status) => Ok((status, stdout, stderr)),
        None => Err(format!(
            "killed after {deadline:?} without finishing\n{stdout}\n{stderr}"
        )),
    }
}

/// An engine with the poison hook installed and its runtime's threads
/// named `dw-engine`.
fn poisonable_engine(tmp: &Path) -> crate::Engine {
    struct NoEvents;
    impl crate::EventSink for NoEvents {
        fn emit(&self, _event: crate::EngineEvent) {}
    }
    crate::Engine::new(
        crate::EngineConfig {
            data_root: tmp.join("data"),
            worker_threads: Some(2),
            vault: dw_vault::VaultConfig::default(),
        },
        Arc::new(NoEvents),
    )
    .unwrap()
}

/// `body` as a task on the engine's runtime, as `on_wallet` runs a read,
/// so a decode left on the read's thread runs on a `dw-engine` thread.
async fn on_an_engine_worker(body: impl Future<Output = ()> + Send + 'static) {
    tokio::spawn(body).await.unwrap();
}

/// #211: an avatar decode that panics on the engine's runtime is refused
/// and leaves the engine unpoisoned, and the next read decodes.
#[test]
fn an_avatar_decode_that_panics_leaves_the_engine_unpoisoned() {
    let name = "platform::avatar_tests::an_avatar_decode_that_panics_leaves_the_engine_unpoisoned";
    if !in_child(name, "DW_AVATAR_PANIC_CHILD") {
        return;
    }
    let tmp = dw_testutil::private_tempdir();
    let engine = poisonable_engine(tmp.path());
    engine.block_on(on_an_engine_worker(async {
        let rig = Rig::new().await;
        let bytes = png(300, 200);
        rig.server.route("/me.png", Route::ok(bytes.clone()));
        let profile = profile_for(&rig.server.url("good.test", "/me.png"), &bytes);
        avatar_image::PANIC_IN_INGEST.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(rig.read(&profile).await, Err(AvatarError::Unsupported));
        avatar_image::PANIC_IN_INGEST.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(!crate::engine_poisoned());
        let bytes = png(200, 100);
        rig.server.route("/next.png", Route::ok(bytes.clone()));
        let profile = profile_for(&rig.server.url("good.test", "/next.png"), &bytes);
        assert!(rig.read(&profile).await.unwrap().is_some());
    }));
    assert!(!crate::engine_poisoned());
}

#[test]
fn a_thumbnail_check_that_panics_leaves_the_engine_unpoisoned() {
    use std::sync::atomic::Ordering::SeqCst;

    let name = "platform::avatar_tests::a_thumbnail_check_that_panics_leaves_the_engine_unpoisoned";
    if !in_child(name, "DW_THUMBNAIL_PANIC_CHILD") {
        return;
    }
    let tmp = dw_testutil::private_tempdir();
    let engine = poisonable_engine(tmp.path());
    engine.block_on(on_an_engine_worker(async {
        let rig = Rig::new().await;
        let bytes = png(300, 200);
        rig.server.route("/me.png", Route::ok(bytes.clone()));
        let profile = profile_for(&rig.server.url("good.test", "/me.png"), &bytes);
        assert!(rig.read(&profile).await.unwrap().is_some());

        avatar_image::PANIC_IN_THUMBNAIL.store(true, SeqCst);
        let retried = rig.read(&profile).await;
        avatar_image::PANIC_IN_THUMBNAIL.store(false, SeqCst);
        assert!(retried.unwrap().is_some());
        assert_eq!(rig.server.hits().len(), 2);
        assert!(!crate::engine_poisoned());
        assert!(rig.read(&profile).await.unwrap().is_some());
        assert_eq!(rig.server.hits().len(), 2);
    }));
    assert!(!crate::engine_poisoned());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_own_thumbnail_check_has_a_reserved_worker() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/own.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/own.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());
    let pool = Arc::clone(rig.pipeline.contact_checks());
    let available = u32::try_from(pool.available_permits()).unwrap();
    let _occupied = pool.acquire_many_owned(available).await.unwrap();
    let own = rig
        .pipeline
        .for_profile(&profile, AvatarSize::Small, Whose::Own, rig.ticket());
    assert!(
        tokio::time::timeout(Duration::from_secs(30), own)
            .await
            .unwrap()
            .unwrap()
            .is_some()
    );
    assert_eq!(rig.server.hits().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_turning_pictures_off_cancels_an_own_thumbnail_check() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/own.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/own.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());
    let pictures = &rig.pictures;
    let own = || async {
        rig.pipeline
            .for_profile(&profile, AvatarSize::Small, Whose::Own, rig.ticket())
            .await
    };
    let toggle = |on| async move {
        pictures
            .begin_transition()
            .await
            .apply(on, async { Ok::<_, ()>(()) })
            .await
            .unwrap();
    };

    for cancel in [false, true] {
        toggle(false).await;
        let (reached, release) = pause_at(pictures, "thumbnail check");
        let changes = async {
            reached.await.unwrap();
            toggle(true).await;
            if cancel {
                let turn = pictures.begin_transition().await;
                let off = turn.apply(false, async { Ok::<_, ()>(()) });
                let next_on = async {
                    let turn = pictures.begin_transition().await;
                    assert!(release.send(()).is_err(), "off has drained the paused read");
                    turn.apply(true, async { Ok::<_, ()>(()) }).await.unwrap();
                };
                let (result, ()) = tokio::join!(off, next_on);
                result.unwrap();
            } else {
                release.send(()).expect("turning on left the read running");
            }
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(30), async {
            tokio::join!(own(), changes)
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap().is_some(), !cancel);
    }
    assert_eq!(rig.server.hits().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turning_pictures_off_as_an_own_thumbnail_worker_finishes_discards_it() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/race.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/race.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());

    let pictures = Arc::clone(&rig.pictures);
    rig.pictures.set_hook(Box::new(move |point| {
        if point == "thumbnail check done" {
            pictures.set(false);
        }
        None
    }));

    let result = rig
        .pipeline
        .for_profile(&profile, AvatarSize::Small, Whose::Own, rig.ticket())
        .await
        .unwrap();
    assert_eq!(result, None);
    assert_eq!(rig.server.hits().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shared_url_thumbnail_checks_do_not_block_across_pools() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server
        .route("/shared-pool.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/shared-pool.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());

    {
        let contact_pool = Arc::clone(rig.pipeline.contact_checks());
        let available = u32::try_from(contact_pool.available_permits()).unwrap();
        let occupied = contact_pool.acquire_many_owned(available).await.unwrap();
        let (reached, release) = pause_at(&rig.pictures, "thumbnail check");
        let contact =
            rig.pipeline
                .for_profile(&profile, AvatarSize::Small, Whose::Other, rig.ticket());
        let own_while_contact_waits = async {
            reached.await.unwrap();
            release.send(()).unwrap();
            tokio::task::yield_now().await;
            let own =
                rig.pipeline
                    .for_profile(&profile, AvatarSize::Small, Whose::Own, rig.ticket());
            let own_result = tokio::time::timeout(Duration::from_secs(5), own)
                .await
                .expect("own read of shared URL was blocked by contact read")
                .unwrap();
            assert!(own_result.is_some());
            drop(occupied);
        };
        let (contact_result, ()) = tokio::join!(contact, own_while_contact_waits);
        assert!(contact_result.unwrap().is_some());
    }

    {
        let own_pool = Arc::clone(rig.pipeline.own_checks());
        let available = u32::try_from(own_pool.available_permits()).unwrap();
        let occupied = own_pool.acquire_many_owned(available).await.unwrap();
        let (reached, release) = pause_at(&rig.pictures, "thumbnail check");
        let own = rig
            .pipeline
            .for_profile(&profile, AvatarSize::Small, Whose::Own, rig.ticket());
        let contact_while_own_waits = async {
            reached.await.unwrap();
            release.send(()).unwrap();
            tokio::task::yield_now().await;
            let contact =
                rig.pipeline
                    .for_profile(&profile, AvatarSize::Small, Whose::Other, rig.ticket());
            let contact_result = tokio::time::timeout(Duration::from_secs(5), contact)
                .await
                .expect("contact read of shared URL was blocked by own read")
                .unwrap();
            assert!(contact_result.is_some());
            drop(occupied);
        };
        let (own_result, ()) = tokio::join!(own, contact_while_own_waits);
        assert!(own_result.unwrap().is_some());
    }

    assert_eq!(rig.server.hits().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn corrupt_thumbnail_recheck_uses_repaired_cache_without_overwriting() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/repair.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/repair.png"), &bytes);
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 1);

    let ingested = avatar_image::ingest(&bytes, None, false).unwrap();
    let stem = super::avatar_cache::stem(&ingested.sha, None);
    let small = rig.dir.join(format!("{stem}-128.png"));
    std::fs::write(&small, b"corrupt-png").unwrap();

    let (r1_reached_tx, r1_reached) = tokio::sync::oneshot::channel();
    let (r1_release_tx, r1_release) = tokio::sync::oneshot::channel();
    let (r2_reached_tx, r2_reached) = tokio::sync::oneshot::channel();
    let (r2_release_tx, r2_release) = tokio::sync::oneshot::channel();
    let slots = Mutex::new(vec![
        (r2_reached_tx, r2_release),
        (r1_reached_tx, r1_release),
    ]);
    rig.pictures.set_hook(Box::new(move |point| {
        if point != "thumbnail check" {
            return None;
        }
        let (reached, release) = slots.lock().unwrap().pop()?;
        Some(Box::pin(async move {
            let _ = reached.send(());
            let _ = release.await;
        }))
    }));

    let (done_tx, mut done_rx) = tokio::sync::mpsc::unbounded_channel();
    let run_reader = || {
        let done_tx = done_tx.clone();
        let profile = &profile;
        let rig = &rig;
        async move {
            let out = rig.read(profile).await;
            let _ = done_tx.send(());
            out
        }
    };
    let drive = async {
        r1_reached.await.unwrap();
        r2_reached.await.unwrap();
        r1_release_tx.send(()).unwrap();
        done_rx.recv().await.unwrap();
        rig.server.route("/repair.png", Route::status(500, &[]));
        r2_release_tx.send(()).unwrap();
    };
    let (r1, r2, ()) = tokio::join!(run_reader(), run_reader(), drive);
    assert!(r1.unwrap().is_some());
    assert!(r2.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 2);
    assert!(rig.read(&profile).await.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn second_corrupt_thumbnail_recheck_uses_repaired_cache_without_overwriting() {
    let rig = Rig::new().await;
    let bytes = png(40, 40);
    rig.server.route("/repair2.png", Route::ok(bytes.clone()));
    let profile = profile_for(&rig.server.url("good.test", "/repair2.png"), &bytes);
    let expected = rig.read(&profile).await.unwrap().unwrap();
    assert_eq!(rig.server.hits().len(), 1);

    let ingested = avatar_image::ingest(&bytes, None, false).unwrap();
    let stem = super::avatar_cache::stem(&ingested.sha, None);
    let small = rig.dir.join(format!("{stem}-128.png"));
    std::fs::write(&small, b"corrupt-png-x").unwrap();

    let (r1_x_reached_tx, r1_x_reached) = tokio::sync::oneshot::channel();
    let (r1_x_release_tx, r1_x_release) = tokio::sync::oneshot::channel();
    let (r2_x_reached_tx, r2_x_reached) = tokio::sync::oneshot::channel();
    let (r2_x_release_tx, r2_x_release) = tokio::sync::oneshot::channel();
    let (r2_y_reached_tx, r2_y_reached) = tokio::sync::oneshot::channel();
    let (r2_y_release_tx, r2_y_release) = tokio::sync::oneshot::channel();
    let slots = Mutex::new(vec![
        (r2_y_reached_tx, r2_y_release),
        (r2_x_reached_tx, r2_x_release),
        (r1_x_reached_tx, r1_x_release),
    ]);
    rig.pictures.set_hook(Box::new(move |point| {
        if point != "thumbnail check" {
            return None;
        }
        let (reached, release) = slots.lock().unwrap().pop()?;
        Some(Box::pin(async move {
            let _ = reached.send(());
            let _ = release.await;
        }))
    }));

    let (done_tx, mut done_rx) = tokio::sync::mpsc::unbounded_channel();
    let run_reader = || {
        let done_tx = done_tx.clone();
        let profile = &profile;
        let rig = &rig;
        async move {
            let out = rig.read(profile).await;
            let _ = done_tx.send(());
            out
        }
    };
    let drive = async {
        // Both readers have dropped the URL lock to check corrupt bytes X.
        r1_x_reached.await.unwrap();
        r2_x_reached.await.unwrap();
        // Change the corrupt bytes on disk from X to Y before reader 2 re-reads.
        std::fs::write(&small, b"corrupt-png-y").unwrap();
        r2_x_release_tx.send(()).unwrap();
        // Reader 2 re-read Y and dropped the URL lock again to check Y.
        r2_y_reached.await.unwrap();
        // Release reader 1 so it finishes checking X and Y and repairs the cache.
        r1_x_release_tx.send(()).unwrap();
        done_rx.recv().await.unwrap();
        // Any subsequent fetch must fail; reader 2 must reuse the repaired cache.
        rig.server.route("/repair2.png", Route::status(500, &[]));
        r2_y_release_tx.send(()).unwrap();
    };
    let (r1, r2, ()) = tokio::join!(run_reader(), run_reader(), drive);
    assert_eq!(r1.unwrap(), Some(expected.clone()));
    assert_eq!(r2.unwrap(), Some(expected.clone()));
    assert_eq!(rig.server.hits().len(), 2);
    assert_eq!(rig.read(&profile).await.unwrap(), Some(expected));
    assert_eq!(rig.server.hits().len(), 2);
}

#[cfg(unix)]
mod kill9;

/// Minimal WebP (`RIFF`, 1×1 `VP8X` with EXIF flag, 1×1 `VP8L`, and an `EXIF`
/// chunk claiming `0xFFFF_FF00` bytes). Without RIFF chunk bounds validation
/// before decoding, `image` 0.25's `WebPDecoder::orientation()` calls
/// `image_webp::WebPDecoder::exif_metadata()`, which allocates `vec![0; 0xFFFF_FF00]`
/// (~4 GiB) and aborts the process under a 2 GiB address-space limit.
fn webp_oversize_exif() -> Vec<u8> {
    let one_px = encode(&solid(1, 1, [0, 0, 0, 255]), ImageFormat::WebP);
    let vp8l_chunk = &one_px[12..];
    let mut out = Vec::new();
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&0u32.to_le_bytes()); // patched below
    out.extend_from_slice(b"WEBP");
    // VP8X: 10-byte payload, bit 3 (0x08) = EXIF metadata present, 1x1 canvas.
    out.extend_from_slice(b"VP8X");
    out.extend_from_slice(&10u32.to_le_bytes());
    out.extend_from_slice(&[0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    out.extend_from_slice(vp8l_chunk);
    if !vp8l_chunk.len().is_multiple_of(2) {
        out.push(0);
    }
    // EXIF chunk claiming 0xFFFF_FF00 bytes (4,294,967,040 bytes).
    out.extend_from_slice(b"EXIF");
    out.extend_from_slice(&0xFFFF_FF00u32.to_le_bytes());
    let riff_size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&riff_size.to_le_bytes());
    out
}

/// A WebP whose EXIF chunk header claims ~4 GiB must be refused by the RIFF
/// walk itself. `ingest` is not the assertion: on Linux the decoder's lazy
/// allocation succeeds, and the call still returns `unsupported` after the
/// guard is removed.
#[test]
fn webp_oversize_exif_chunk_is_refused() {
    let bytes = webp_oversize_exif();
    assert!(bytes.len() <= 128, "minimal repro length: {}", bytes.len());
    assert_eq!(avatar_image::sniff(&bytes), Some(ImageFormat::WebP));
    assert_eq!(
        avatar_image::check_webp_riff(&bytes),
        Err(AvatarError::Unsupported)
    );
}

/// WebP RIFF sizes running past EOF and `ANMF` sub-chunks claiming more bytes
/// than the enclosing frame chunk are refused by [`avatar_image::check_webp_riff`].
/// The ANMF fixture's VP8X flags leave EXIF clear, so the refusal is the
/// sub-chunk walk and not a missing EXIF chunk.
#[test]
fn webp_malformed_riff_and_anmf_chunks_are_refused() {
    let mut riff_past_eof = encode(&picture(16, 12), ImageFormat::WebP);
    riff_past_eof[4..8].copy_from_slice(&0xFFFF_FF00u32.to_le_bytes());
    assert_eq!(
        avatar_image::check_webp_riff(&riff_past_eof),
        Err(AvatarError::Unsupported)
    );

    // Valid outer RIFF + VP8X + ANMF chunk (24 bytes), whose inner VP8L sub-chunk
    // claims 0xFFFF_FF00 bytes. Flags are ANIM only (0x02): EXIF (0x08) is clear.
    let mut anmf_bomb = Vec::new();
    anmf_bomb.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    anmf_bomb.extend_from_slice(b"VP8X");
    anmf_bomb.extend_from_slice(&10u32.to_le_bytes());
    let anim_only = 0x02u8 & !0x08;
    anmf_bomb.extend_from_slice(&[anim_only, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    anmf_bomb.extend_from_slice(b"ANMF");
    anmf_bomb.extend_from_slice(&24u32.to_le_bytes());
    anmf_bomb.extend_from_slice(&[0u8; 16]); // 16-byte ANMF frame header
    anmf_bomb.extend_from_slice(b"VP8L");
    anmf_bomb.extend_from_slice(&0xFFFF_FF00u32.to_le_bytes());
    let riff_size = (anmf_bomb.len() - 8) as u32;
    anmf_bomb[4..8].copy_from_slice(&riff_size.to_le_bytes());
    assert_eq!(anim_only & 0x08, 0, "EXIF flag must be clear");
    assert_eq!(
        avatar_image::check_webp_riff(&anmf_bomb),
        Err(AvatarError::Unsupported)
    );

    // Trailing EXIF header sitting in the 10-byte window past `riff_end` that
    // `image_webp` 0.2.5's `VP8X` loop otherwise scans if given the full slice.
    let one_px = encode(&solid(1, 1, [0, 0, 0, 255]), ImageFormat::WebP);
    let vp8l_chunk = &one_px[12..];
    let mut trailing_exif = Vec::new();
    trailing_exif.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    trailing_exif.extend_from_slice(b"VP8X");
    trailing_exif.extend_from_slice(&10u32.to_le_bytes());
    trailing_exif.extend_from_slice(&[0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // EXIF flag, 1x1
    trailing_exif.extend_from_slice(vp8l_chunk);
    if !vp8l_chunk.len().is_multiple_of(2) {
        trailing_exif.push(0);
    }
    let inner_riff_size = (trailing_exif.len() - 8) as u32;
    trailing_exif[4..8].copy_from_slice(&inner_riff_size.to_le_bytes());
    // Append an EXIF chunk claiming ~4 GiB strictly after `riff_end`.
    trailing_exif.extend_from_slice(b"EXIF");
    trailing_exif.extend_from_slice(&0xFFFF_FF00u32.to_le_bytes());
    let bounded = avatar_image::check_webp_riff(&trailing_exif).expect("inner riff is in bounds");
    assert!(bounded.len() < trailing_exif.len());
    assert!(!bounded.windows(4).any(|w| w == b"EXIF"));

    // Valid ANMF with two sub-chunks (`ALPH` + `VP8L`) whose first sub-chunk's
    // payload starts with `EXIF` + `0xFFFF_FF00`: `image_webp` 0.2.5's second
    // sub-chunk header read does not seek past the first sub-chunk's payload.
    // VP8X flags are ALPHA|ANIM, with EXIF clear, so this is the misread check.
    let mut anmf_misread = Vec::new();
    anmf_misread.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    anmf_misread.extend_from_slice(b"VP8X");
    anmf_misread.extend_from_slice(&10u32.to_le_bytes());
    anmf_misread.extend_from_slice(&[0x12, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // ALPHA|ANIM, no EXIF, 1x1
    anmf_misread.extend_from_slice(b"ANIM");
    anmf_misread.extend_from_slice(&6u32.to_le_bytes());
    anmf_misread.extend_from_slice(&[0u8; 6]);
    let mut anmf_payload = vec![0u8; 16]; // 16-byte ANMF frame header
    anmf_payload.extend_from_slice(b"ALPH");
    anmf_payload.extend_from_slice(&8u32.to_le_bytes());
    anmf_payload.extend_from_slice(b"EXIF");
    anmf_payload.extend_from_slice(&0xFFFF_FF00u32.to_le_bytes());
    anmf_payload.extend_from_slice(vp8l_chunk);
    if !vp8l_chunk.len().is_multiple_of(2) {
        anmf_payload.push(0);
    }
    anmf_misread.extend_from_slice(b"ANMF");
    anmf_misread.extend_from_slice(&(anmf_payload.len() as u32).to_le_bytes());
    anmf_misread.extend_from_slice(&anmf_payload);
    let anmf_riff_size = (anmf_misread.len() - 8) as u32;
    anmf_misread[4..8].copy_from_slice(&anmf_riff_size.to_le_bytes());
    assert_eq!(
        avatar_image::check_webp_riff(&anmf_misread),
        Err(AvatarError::Unsupported)
    );
}

fn riff_webp(chunks: &[(&[u8], &[u8])]) -> Vec<u8> {
    let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
    for (id, payload) in chunks {
        out.extend_from_slice(id);
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(payload);
        if !payload.len().is_multiple_of(2) {
            out.push(0);
        }
    }
    let size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&size.to_le_bytes());
    out
}

fn vp8x_payload(flags: u8, width: u32, height: u32) -> Vec<u8> {
    let mut payload = vec![0u8; 10];
    payload[0] = flags;
    let (w, h) = (width - 1, height - 1);
    payload[4] = w as u8;
    payload[5] = (w >> 8) as u8;
    payload[6] = (w >> 16) as u8;
    payload[7] = h as u8;
    payload[8] = (h >> 8) as u8;
    payload[9] = (h >> 16) as u8;
    payload
}

/// A lossy keyframe header declaring `width`×`height` and nothing else.
fn vp8_payload(width: u32, height: u32) -> Vec<u8> {
    let mut payload = vec![0u8; 10];
    payload[3] = 0x9d;
    payload[4] = 0x01;
    payload[5] = 0x2a;
    payload[6..8].copy_from_slice(&(width as u16).to_le_bytes());
    payload[8..10].copy_from_slice(&(height as u16).to_le_bytes());
    payload
}

fn webp_vp8x_vp8(canvas: (u32, u32), frame: (u32, u32)) -> Vec<u8> {
    riff_webp(&[
        (b"VP8X", &vp8x_payload(0, canvas.0, canvas.1)),
        (b"VP8 ", &vp8_payload(frame.0, frame.1)),
    ])
}

fn webp_bare_vp8(width: u32, height: u32) -> Vec<u8> {
    riff_webp(&[(b"VP8 ", &vp8_payload(width, height))])
}

/// ANIM flag only: EXIF (0x08) stays clear, so an ANMF refusal is the frame check.
fn webp_anmf_vp8(canvas: (u32, u32), frame: (u32, u32), bitstream: (u32, u32)) -> Vec<u8> {
    let mut anmf = vec![0u8; 16];
    let (w, h) = (frame.0 - 1, frame.1 - 1);
    anmf[6] = w as u8;
    anmf[7] = (w >> 8) as u8;
    anmf[8] = (w >> 16) as u8;
    anmf[9] = h as u8;
    anmf[10] = (h >> 8) as u8;
    anmf[11] = (h >> 16) as u8;
    let vp8 = vp8_payload(bitstream.0, bitstream.1);
    anmf.extend_from_slice(b"VP8 ");
    anmf.extend_from_slice(&(vp8.len() as u32).to_le_bytes());
    anmf.extend_from_slice(&vp8);
    riff_webp(&[
        (b"VP8X", &vp8x_payload(0x02, canvas.0, canvas.1)),
        (b"ANMF", &anmf),
    ])
}

/// A `VP8 ` bitstream is refused before decode when it is over 4096 or does
/// not match the VP8X canvas or the ANMF frame. The 16383×16383 header is the
/// corpus seed: the decoder would allocate about 410 MiB from those 10 bytes.
#[test]
fn webp_vp8_bitstream_is_bounded_before_decode() {
    let bomb = webp_vp8x_vp8((1, 1), (16383, 16383));
    assert!(bomb.len() < 64, "bomb is {} bytes", bomb.len());
    assert_eq!(
        avatar_image::check_webp_riff(&bomb),
        Err(AvatarError::TooLarge)
    );
    assert_eq!(
        std::fs::read(corpus_dir().join("webp-vp8-16383.webp")).unwrap(),
        bomb
    );
    // Under 4096, but not the canvas.
    assert_eq!(
        avatar_image::check_webp_riff(&webp_vp8x_vp8((1, 1), (100, 80))),
        Err(AvatarError::Unsupported)
    );
    assert!(avatar_image::check_webp_riff(&webp_vp8x_vp8((1, 1), (1, 1))).is_ok());
    assert!(avatar_image::check_webp_riff(&webp_vp8x_vp8((4096, 8), (4096, 8))).is_ok());
    // No canvas: only the side limit applies.
    assert_eq!(
        avatar_image::check_webp_riff(&webp_bare_vp8(4097, 1)),
        Err(AvatarError::TooLarge)
    );
    assert!(avatar_image::check_webp_riff(&webp_bare_vp8(16, 12)).is_ok());
    // The frame, with the EXIF flag clear. A smaller bitstream does not match it.
    assert_eq!(webp_anmf_vp8((8, 8), (8, 8), (8, 8))[20] & 0x08, 0);
    assert_eq!(
        avatar_image::check_webp_riff(&webp_anmf_vp8((8, 8), (8, 8), (4, 4))),
        Err(AvatarError::Unsupported)
    );
    assert_eq!(
        avatar_image::check_webp_riff(&webp_anmf_vp8((1, 1), (1, 1), (16383, 16383))),
        Err(AvatarError::TooLarge)
    );
    assert!(avatar_image::check_webp_riff(&webp_anmf_vp8((8, 8), (8, 8), (8, 8))).is_ok());
}

/// `image_webp` 0.2.5's `read_frame`, after an `ALPH` sub-chunk, feeds the
/// next chunk to the lossy decoder with no FourCC check. A `JUNK` chunk
/// whose header says 16383×16383 must be refused before that allocation.
fn webp_anmf_alph_junk() -> Vec<u8> {
    let mut anmf = vec![0u8; 16];
    anmf.extend_from_slice(b"ALPH");
    anmf.extend_from_slice(&2u32.to_le_bytes());
    anmf.extend_from_slice(&[0, 0]);
    let junk = vp8_payload(16383, 16383);
    anmf.extend_from_slice(b"JUNK");
    anmf.extend_from_slice(&(junk.len() as u32).to_le_bytes());
    anmf.extend_from_slice(&junk);
    riff_webp(&[
        (b"VP8X", &vp8x_payload(0x02, 1, 1)),
        (b"ANIM", &[0u8; 6]),
        (b"ANMF", &anmf),
    ])
}

#[test]
fn webp_alph_then_non_vp8_is_refused() {
    let bytes = webp_anmf_alph_junk();
    assert_eq!(bytes.len(), 96, "the allocating probe is 96 bytes");
    assert_eq!(
        avatar_image::check_webp_riff(&bytes),
        Err(AvatarError::Unsupported)
    );
    assert_eq!(
        std::fs::read(corpus_dir().join("webp-alph-junk.webp")).unwrap(),
        bytes
    );
    // ALPH followed by a matching `VP8 ` is the decoder's real alpha frame.
    let mut anmf = vec![0u8; 16];
    let vp8 = vp8_payload(1, 1);
    anmf.extend_from_slice(b"ALPH");
    anmf.extend_from_slice(&2u32.to_le_bytes());
    anmf.extend_from_slice(&[0, 0]);
    anmf.extend_from_slice(b"VP8 ");
    anmf.extend_from_slice(&(vp8.len() as u32).to_le_bytes());
    anmf.extend_from_slice(&vp8);
    let ok = riff_webp(&[
        (b"VP8X", &vp8x_payload(0x02, 1, 1)),
        (b"ANIM", &[0u8; 6]),
        (b"ANMF", &anmf),
    ]);
    assert!(avatar_image::check_webp_riff(&ok).is_ok());
}

/// Failed avatar reads log at `warn` level with the error `code` and `host`,
/// never logging an identity ID or URL path. Runs in a child process so global
/// `tracing` callsite interest caching from parallel tests cannot suppress it.
#[test]
fn failed_avatar_read_logs_warn_with_code_and_host_only() {
    let name = "platform::avatar_tests::failed_avatar_read_logs_warn_with_code_and_host_only";
    if !in_child(name, "DW_AVATAR_WARN_CHILD") {
        return;
    }
    use std::sync::atomic::{AtomicU64, Ordering};
    use tracing::field::{Field, Visit};
    use tracing::{Event, Id, Level, Metadata, Subscriber};

    struct Capture(Arc<Mutex<Vec<(Level, String)>>>);
    struct Collect(String);
    impl Visit for Collect {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value:?}", field.name()));
        }
        fn record_str(&mut self, field: &Field, value: &str) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value}", field.name()));
        }
    }
    impl Subscriber for Capture {
        fn enabled(&self, meta: &Metadata<'_>) -> bool {
            *meta.level() <= Level::WARN
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> Id {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            Id::from_u64(NEXT.fetch_add(1, Ordering::Relaxed))
        }
        fn record(&self, _: &Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &Id, _: &Id) {}
        fn event(&self, event: &Event<'_>) {
            let mut c = Collect(String::new());
            event.record(&mut c);
            self.0
                .lock()
                .unwrap()
                .push((*event.metadata().level(), c.0));
        }
        fn enter(&self, _: &Id) {}
        fn exit(&self, _: &Id) {}
    }

    let events = Arc::new(Mutex::new(Vec::new()));
    tracing::subscriber::set_global_default(Capture(Arc::clone(&events))).unwrap();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let rig = Rig::new().await;
        let bytes = png(16, 16);
        let secret_path = "/private/user-token-xyz/pic.png";
        rig.server.route(secret_path, Route::ok(bytes.clone()));
        let mut wrong = profile_for(&rig.server.url("good.test", secret_path), &bytes);
        wrong.avatar_hash = Some("00".repeat(32));
        wrong.avatar_fingerprint = Some(hex::encode(dhash(&bytes).map(|b| !b)));

        assert_eq!(rig.read(&wrong).await, Err(AvatarError::HashMismatch));

        let missing_path = "/private/other-secret/missing.png";
        let missing = profile_for(&rig.server.url("good.test", missing_path), &bytes);
        assert_eq!(rig.read(&missing).await, Err(AvatarError::FetchFailed));
    });

    let logged = events.lock().unwrap().clone();
    let warns: Vec<&str> = logged
        .iter()
        .filter(|(lvl, _)| *lvl == Level::WARN)
        .map(|(_, s)| s.as_str())
        .collect();
    assert!(
        warns.iter().any(|s| {
            s.contains("code=avatar.hash_mismatch")
                && s.contains("host=good.test")
                && !s.contains("status=")
        }),
        "missing hash_mismatch warn in {warns:?}"
    );
    assert!(
        warns.iter().any(|s| {
            s.contains("code=avatar.fetch_failed")
                && s.contains("host=good.test")
                && s.contains("status=404")
        }),
        "missing fetch_failed warn in {warns:?}"
    );
    for s in &warns {
        assert!(!s.contains("user-token-xyz"), "URL path leaked: {s}");
        assert!(!s.contains("other-secret"), "URL path leaked: {s}");
    }
}

fn within(left: Option<Duration>, secs: u64) -> bool {
    left.is_some_and(|left| {
        left <= Duration::from_secs(secs)
            && left + Duration::from_secs(5) >= Duration::from_secs(secs)
    })
}

/// A 429 or 503 backs off per host for `Retry-After`, clamped to 30s–10min.
/// Other hosts are fetched, and the same host is not fetched again until the
/// back-off ends. No live network: the stub server answers.
#[tokio::test(flavor = "multi_thread")]
async fn a_rate_limited_host_backs_off_for_retry_after() {
    let rig = Rig::new().await;
    let bytes = png(8, 8);
    rig.server
        .route("/a.png", Route::status(429, &[("Retry-After", "1")]));
    let profile = profile_for(&rig.server.url("good.test", "/a.png"), &bytes);
    assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    assert!(
        within(rig.pipeline.backoff_left("good.test"), 30),
        "1s Retry-After was not clamped to 30s: {:?}",
        rig.pipeline.backoff_left("good.test")
    );
    assert!(rig.pipeline.fetches_one_at_a_time("good.test"));

    let other = profile_for(&rig.server.url("good.test", "/b.png"), &bytes);
    rig.server.route("/b.png", Route::ok(bytes.clone()));
    assert_eq!(rig.read(&other).await, Err(AvatarError::FetchFailed));
    assert_eq!(
        rig.server.hits().iter().filter(|h| *h == "/b.png").count(),
        0,
        "a second URL was fetched during the host back-off: {:?}",
        rig.server.hits()
    );

    rig.script.answer("other.test", vec![vec![LOCAL]]);
    rig.server.route("/c.png", Route::ok(bytes.clone()));
    let elsewhere = profile_for(&rig.server.url("other.test", "/c.png"), &bytes);
    assert!(rig.read(&elsewhere).await.unwrap().is_some());

    rig.server
        .route("/long.png", Route::status(429, &[("Retry-After", "120")]));
    rig.script.answer("minutes.test", vec![vec![LOCAL]]);
    let minutes = profile_for(&rig.server.url("minutes.test", "/long.png"), &bytes);
    assert_eq!(rig.read(&minutes).await, Err(AvatarError::FetchFailed));
    assert!(
        within(rig.pipeline.backoff_left("minutes.test"), 120),
        "{:?}",
        rig.pipeline.backoff_left("minutes.test")
    );

    rig.server
        .route("/huge.png", Route::status(429, &[("Retry-After", "7200")]));
    rig.script.answer("hour.test", vec![vec![LOCAL]]);
    let hour = profile_for(&rig.server.url("hour.test", "/huge.png"), &bytes);
    assert_eq!(rig.read(&hour).await, Err(AvatarError::FetchFailed));
    assert!(
        within(rig.pipeline.backoff_left("hour.test"), 600),
        "{:?}",
        rig.pipeline.backoff_left("hour.test")
    );

    rig.server.route(
        "/down.png",
        Route::status(503, &[("Retry-After", "Sun, 01 Jan 2099 00:00:00 GMT")]),
    );
    rig.script.answer("down.test", vec![vec![LOCAL]]);
    let down = profile_for(&rig.server.url("down.test", "/down.png"), &bytes);
    assert_eq!(rig.read(&down).await, Err(AvatarError::FetchFailed));
    assert!(
        within(rig.pipeline.backoff_left("down.test"), 600),
        "HTTP-date Retry-After was not clamped: {:?}",
        rig.pipeline.backoff_left("down.test")
    );
    assert!(!rig.pipeline.fetches_one_at_a_time("down.test"));

    rig.pipeline.expire_backoff("good.test");
    rig.pipeline.age_failure(
        &rig.server.url("good.test", "/a.png"),
        Duration::from_secs(600),
    );
    rig.server.route("/a.png", Route::ok(bytes.clone()));
    assert!(
        rig.read(&profile).await.unwrap().is_some(),
        "the host was not fetched again after the back-off"
    );
}

/// A published URL that redirects to a 429 is not fetched again until that
/// hop's back-off ends. Five reads send one request to the redirecting host
/// and one to the limited host (`imgur.com` → `i.imgur.com`).
#[tokio::test(flavor = "multi_thread")]
async fn a_redirect_to_a_rate_limited_host_is_not_refetched() {
    let rig = Rig::new().await;
    rig.script.answer("lim.test", vec![vec![LOCAL]]);
    let bytes = png(8, 8);
    rig.server.route(
        "/hop",
        Route::redirect(&rig.server.url("lim.test", "/limited.png")),
    );
    rig.server.route(
        "/limited.png",
        Route::status(429, &[("Retry-After", "600")]),
    );
    let profile = profile_for(&rig.server.url("good.test", "/hop"), &bytes);
    for _ in 0..5 {
        assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    }
    let hits = rig.server.hits();
    let count = |path: &str| hits.iter().filter(|hit| hit.as_str() == path).count();
    assert_eq!(count("/hop"), 1, "{hits:?}");
    assert_eq!(count("/limited.png"), 1, "{hits:?}");
    assert!(
        within(rig.pipeline.backoff_left("good.test"), 600),
        "the published host was not backed off: {:?}",
        rig.pipeline.backoff_left("good.test")
    );
    assert!(
        within(rig.pipeline.backoff_left("lim.test"), 600),
        "{:?}",
        rig.pipeline.backoff_left("lim.test")
    );
    assert!(rig.pipeline.fetches_one_at_a_time("lim.test"));
    assert!(!rig.pipeline.fetches_one_at_a_time("good.test"));
}

/// Plants [`HOST_BACKOFFS`] expired 429 entries. `expire_backoff` does not
/// prune, so the map stays full of dead rows until the next real fetch.
fn fill_expired_rate_limits(pipeline: &super::avatar::Pipeline) {
    use super::avatar_fetch::HOST_BACKOFFS;
    for i in 0..HOST_BACKOFFS {
        let host = format!("expired{i}.test");
        pipeline.seed_host_limit(&host, Duration::from_secs(120), true);
        pipeline.expire_backoff(&host);
    }
}

fn hit_count(hits: &[String], path: &str) -> usize {
    hits.iter().filter(|hit| hit.as_str() == path).count()
}

/// A full map of expired 429s must not let a redirect to a 429 host be
/// fetched again on every read.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_map_of_expired_limits_still_backs_off_a_redirect() {
    let rig = Rig::new().await;
    fill_expired_rate_limits(&rig.pipeline);
    rig.script.answer("lim.test", vec![vec![LOCAL]]);
    let bytes = png(8, 8);
    rig.server.route(
        "/hop",
        Route::redirect(&rig.server.url("lim.test", "/limited.png")),
    );
    rig.server.route(
        "/limited.png",
        Route::status(429, &[("Retry-After", "600")]),
    );
    let profile = profile_for(&rig.server.url("good.test", "/hop"), &bytes);
    for _ in 0..5 {
        assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    }
    let hits = rig.server.hits();
    assert_eq!(hit_count(&hits, "/hop"), 1, "{hits:?}");
    assert_eq!(hit_count(&hits, "/limited.png"), 1, "{hits:?}");
}

/// A full map of expired 429s must not let a direct 503 be fetched again
/// on every read.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_map_of_expired_limits_still_backs_off_a_503() {
    let rig = Rig::new().await;
    fill_expired_rate_limits(&rig.pipeline);
    rig.script.answer("svc.test", vec![vec![LOCAL]]);
    let bytes = png(8, 8);
    rig.server
        .route("/down.png", Route::status(503, &[("Retry-After", "90")]));
    let profile = profile_for(&rig.server.url("svc.test", "/down.png"), &bytes);
    for _ in 0..5 {
        assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    }
    let hits = rig.server.hits();
    assert_eq!(hit_count(&hits, "/down.png"), 1, "{hits:?}");
}

/// 256 live 429s that expire later than a new 429 evict that host. The
/// published URL's own row still stops the next read.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_map_of_live_limits_still_keeps_the_url_row() {
    use super::avatar_fetch::HOST_BACKOFFS;
    let rig = Rig::new().await;
    for i in 0..HOST_BACKOFFS {
        rig.pipeline
            .seed_host_limit(&format!("live{i}.test"), Duration::from_secs(600), true);
    }
    rig.script.answer("short.test", vec![vec![LOCAL]]);
    let bytes = png(8, 8);
    rig.server
        .route("/new.png", Route::status(429, &[("Retry-After", "60")]));
    let profile = profile_for(&rig.server.url("short.test", "/new.png"), &bytes);
    for _ in 0..5 {
        assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    }
    let hits = rig.server.hits();
    assert_eq!(hit_count(&hits, "/new.png"), 1, "{hits:?}");
    assert!(
        within(rig.pipeline.backoff_left("short.test"), 60),
        "the new 429 was evicted: {:?}",
        rig.pipeline.backoff_left("short.test")
    );
    assert!(rig.pipeline.fetches_one_at_a_time("short.test"));
}

/// 256 longer-lived 429s must not drop a new redirect chain's back-off or
/// its one-at-a-time lock.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_chain_keeps_its_backoff_on_a_full_map() {
    use super::avatar_fetch::HOST_BACKOFFS;
    let rig = Rig::new().await;
    for i in 0..HOST_BACKOFFS {
        rig.pipeline
            .seed_host_limit(&format!("live{i}.test"), Duration::from_secs(600), true);
    }
    rig.script.answer("lim.test", vec![vec![LOCAL]]);
    let bytes = png(8, 8);
    rig.server.route(
        "/hop",
        Route::redirect(&rig.server.url("lim.test", "/limited.png")),
    );
    rig.server
        .route("/limited.png", Route::status(429, &[("Retry-After", "60")]));
    let profile = profile_for(&rig.server.url("good.test", "/hop"), &bytes);
    for _ in 0..5 {
        assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    }
    let hits = rig.server.hits();
    assert_eq!(hit_count(&hits, "/hop"), 1, "{hits:?}");
    assert_eq!(hit_count(&hits, "/limited.png"), 1, "{hits:?}");
    assert!(
        within(rig.pipeline.backoff_left("good.test"), 60),
        "{:?}",
        rig.pipeline.backoff_left("good.test")
    );
    assert!(
        within(rig.pipeline.backoff_left("lim.test"), 60),
        "{:?}",
        rig.pipeline.backoff_left("lim.test")
    );
    assert!(rig.pipeline.fetches_one_at_a_time("lim.test"));
    assert!(!rig.pipeline.fetches_one_at_a_time("good.test"));
}

/// The per-URL row lasts the clamped Retry-After, not the ten-minute
/// failure window. The host wait is cleared so only the row can stop the
/// middle read.
#[tokio::test(flavor = "multi_thread")]
async fn a_rate_limit_row_lasts_the_backoff() {
    let rig = Rig::new().await;
    let bytes = png(8, 8);
    let url = rig.server.url("good.test", "/a.png");
    rig.server
        .route("/a.png", Route::status(429, &[("Retry-After", "60")]));
    let profile = profile_for(&url, &bytes);
    assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    rig.pipeline.expire_backoff("good.test");
    rig.pipeline.age_failure(&url, Duration::from_secs(50));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    assert_eq!(hit_count(&rig.server.hits(), "/a.png"), 1);
    rig.pipeline.age_failure(&url, Duration::from_secs(120));
    assert_eq!(rig.read(&profile).await, Err(AvatarError::FetchFailed));
    assert_eq!(hit_count(&rig.server.hits(), "/a.png"), 2);
}

/// A failure row left by an earlier session is warned once, then quiet.
#[test]
fn a_remembered_fetch_failure_is_warned_once_per_session() {
    let name = "platform::avatar_tests::a_remembered_fetch_failure_is_warned_once_per_session";
    if !in_child(name, "DW_AVATAR_REMEMBER_CHILD") {
        return;
    }
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use tracing::field::{Field, Visit};
    use tracing::{Event, Id, Level, Metadata, Subscriber};

    struct Capture(Arc<Mutex<Vec<String>>>);
    struct Collect(String);
    impl Visit for Collect {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value:?}", field.name()));
        }
        fn record_str(&mut self, field: &Field, value: &str) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value}", field.name()));
        }
    }
    impl Subscriber for Capture {
        fn enabled(&self, meta: &Metadata<'_>) -> bool {
            *meta.level() <= Level::WARN
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> Id {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            Id::from_u64(NEXT.fetch_add(1, AtomicOrdering::Relaxed))
        }
        fn record(&self, _: &Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &Id, _: &Id) {}
        fn event(&self, event: &Event<'_>) {
            let mut collected = Collect(String::new());
            event.record(&mut collected);
            self.0.lock().unwrap().push(collected.0);
        }
        fn enter(&self, _: &Id) {}
        fn exit(&self, _: &Id) {}
    }

    let events = Arc::new(Mutex::new(Vec::new()));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let failed = |log: &[String]| {
        log.iter()
            .filter(|line| line.contains("code=avatar.fetch_failed"))
            .count()
    };
    tracing::subscriber::set_global_default(Capture(Arc::clone(&events))).unwrap();
    rt.block_on(async {
        let rig = Rig::new().await;
        let bytes = png(8, 8);
        let missing = profile_for(&rig.server.url("good.test", "/missing.png"), &bytes);
        assert_eq!(rig.read(&missing).await, Err(AvatarError::FetchFailed));
        assert_eq!(failed(&events.lock().unwrap()), 1);
        assert_eq!(rig.read(&missing).await, Err(AvatarError::FetchFailed));
        assert_eq!(
            failed(&events.lock().unwrap()),
            1,
            "a repeat read warned again"
        );

        let restarted = Pipeline::new(
            test_policy(),
            Arc::clone(&rig.script) as Arc<dyn NameResolver>,
            None,
            Arc::clone(&rig.db),
        );
        assert_eq!(
            restarted
                .for_profile(&missing, AvatarSize::Small, Whose::Other, rig.ticket())
                .await,
            Err(AvatarError::FetchFailed)
        );
        assert_eq!(
            failed(&events.lock().unwrap()),
            2,
            "the first read after a restart did not warn"
        );
        assert_eq!(
            restarted
                .for_profile(&missing, AvatarSize::Small, Whose::Other, rig.ticket())
                .await,
            Err(AvatarError::FetchFailed)
        );
        assert_eq!(
            failed(&events.lock().unwrap()),
            2,
            "a later read warned again"
        );
    });
}

/// After a 429, one fetch of that host runs at a time. The second request
/// stays unsent while the first is held.
#[tokio::test(flavor = "multi_thread")]
async fn a_rate_limited_host_is_fetched_one_at_a_time() {
    let rig = Rig::new().await;
    let bytes = png(8, 8);
    rig.server
        .route("/a.png", Route::status(429, &[("Retry-After", "30")]));
    let first = profile_for(&rig.server.url("good.test", "/a.png"), &bytes);
    assert_eq!(rig.read(&first).await, Err(AvatarError::FetchFailed));
    rig.pipeline.expire_backoff("good.test");
    rig.pipeline.age_failure(
        &rig.server.url("good.test", "/a.png"),
        Duration::from_secs(600),
    );
    assert!(rig.pipeline.fetches_one_at_a_time("good.test"));

    rig.server.pause();
    rig.server.route("/a.png", Route::held(bytes.clone()));
    rig.server.route("/b.png", Route::held(bytes.clone()));
    let second = profile_for(&rig.server.url("good.test", "/b.png"), &bytes);
    let before = rig.server.hits().len();
    let hits = Arc::clone(&rig.server.hits);
    let resume = rig.server.paused.clone();
    let checker = tokio::spawn(async move {
        let started = Instant::now();
        loop {
            if hits.lock().unwrap().len() > before {
                break;
            }
            if started.elapsed() > Duration::from_secs(3) {
                panic!("the first serial fetch never started");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            hits.lock().unwrap().len(),
            before + 1,
            "a second fetch was sent while the host was held: {:?}",
            hits.lock().unwrap()
        );
        let _ = resume.send(false);
    });
    let done = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(rig.read(&first), rig.read(&second))
    })
    .await
    .expect("serial fetches did not finish");
    checker.await.unwrap();
    assert!(done.0.unwrap().is_some());
    assert!(done.1.unwrap().is_some());
    assert_eq!(rig.server.hits().len(), before + 2);
}

/// The warn line carries the HTTP status once per failure, not again while
/// the host is still backing off.
#[test]
fn a_rate_limited_host_is_warned_once() {
    let name = "platform::avatar_tests::a_rate_limited_host_is_warned_once";
    if !in_child(name, "DW_AVATAR_RATELIMIT_CHILD") {
        return;
    }
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use tracing::field::{Field, Visit};
    use tracing::{Event, Id, Level, Metadata, Subscriber};

    struct Capture(Arc<Mutex<Vec<String>>>);
    struct Collect(String);
    impl Visit for Collect {
        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value:?}", field.name()));
        }
        fn record_str(&mut self, field: &Field, value: &str) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&format!("{}={value}", field.name()));
        }
    }
    impl Subscriber for Capture {
        fn enabled(&self, meta: &Metadata<'_>) -> bool {
            *meta.level() <= Level::WARN
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> Id {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            Id::from_u64(NEXT.fetch_add(1, AtomicOrdering::Relaxed))
        }
        fn record(&self, _: &Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &Id, _: &Id) {}
        fn event(&self, event: &Event<'_>) {
            let mut c = Collect(String::new());
            event.record(&mut c);
            self.0.lock().unwrap().push(c.0);
        }
        fn enter(&self, _: &Id) {}
        fn exit(&self, _: &Id) {}
    }

    let events = Arc::new(Mutex::new(Vec::new()));
    tracing::subscriber::set_global_default(Capture(Arc::clone(&events))).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let rig = Rig::new().await;
        let bytes = png(8, 8);
        rig.server
            .route("/a.png", Route::status(429, &[("Retry-After", "60")]));
        let first = profile_for(&rig.server.url("good.test", "/a.png"), &bytes);
        let second = profile_for(&rig.server.url("good.test", "/b.png"), &bytes);
        assert_eq!(rig.read(&first).await, Err(AvatarError::FetchFailed));
        assert_eq!(rig.read(&second).await, Err(AvatarError::FetchFailed));
        assert_eq!(rig.read(&first).await, Err(AvatarError::FetchFailed));
    });
    let warns: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("avatar read failed") || s.contains("code=avatar.fetch_failed"))
        .cloned()
        .collect();
    // The message is the event name's target fields; the static message is
    // not in the visitor. Match the fields the warn! macro records.
    let rate = events
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.contains("code=avatar.fetch_failed") && s.contains("status=429"))
        .count();
    assert_eq!(
        rate,
        1,
        "warn lines: {warns:?} all: {:?}",
        events.lock().unwrap()
    );
}

/// Read-only survey of every public DashPay `profile` document with an avatar
/// on mainnet and testnet, run through `dw-engine`'s own `Fetcher`, `sniff`,
/// `ingest_for_hash`, and `matches` checks (DP4-02 T2). Prints aggregate counts,
/// failing hosts, and failure patterns only — no usernames or identity IDs.
#[ignore = "hits live Dash Platform mainnet/testnet and public avatar hosts"]
#[tokio::test(flavor = "multi_thread")]
async fn survey_public_dashpay_avatars() {
    use dash_sdk::SdkBuilder;
    use dash_sdk::dapi_grpc::platform::v0::get_documents_request::get_documents_request_v0::Start;
    use dash_sdk::platform::{DocumentQuery, FetchMany};
    use dpp::dashcore::Network as CoreNetwork;
    use dpp::document::{Document, DocumentV0Getters};
    use rs_sdk_trusted_context_provider::TrustedHttpContextProvider;
    use std::collections::BTreeMap;
    use std::num::NonZeroUsize;

    let contract = super::registration_flow::dashpay_contract().unwrap();

    for (net_name, core_net) in [
        ("mainnet", CoreNetwork::Mainnet),
        ("testnet", CoreNetwork::Testnet),
    ] {
        let provider =
            TrustedHttpContextProvider::new(core_net, None, NonZeroUsize::new(256).unwrap())
                .expect("trusted context provider");
        let builder = match core_net {
            CoreNetwork::Mainnet => SdkBuilder::new_mainnet(),
            CoreNetwork::Testnet => SdkBuilder::new_testnet(),
            _ => unreachable!(),
        };
        let sdk = builder
            .with_context_provider(provider)
            .build()
            .expect("sdk build");

        let mut profiles: Vec<Profile> = Vec::new();
        let mut total_docs = 0usize;
        let mut start = None;
        let mut platform_err: Option<String> = None;

        loop {
            let mut query = DocumentQuery::new(Arc::clone(&contract), "profile").unwrap();
            query.limit = 100;
            query.start = start.take();
            match Document::fetch_many(&sdk, query).await {
                Ok(page) => {
                    let len = page.len();
                    let last = page.keys().last().copied();
                    total_docs += len;
                    for doc in page.into_values().flatten() {
                        if let Some(p) = super::profiles::shown(doc.properties()) {
                            profiles.push(p);
                        }
                    }
                    match last {
                        Some(id) if len >= 100 => {
                            start = Some(Start::StartAfter(id.to_buffer().to_vec()));
                        }
                        _ => break,
                    }
                }
                Err(e) => {
                    platform_err = Some(e.to_string());
                    break;
                }
            }
        }

        let with_avatar: Vec<Profile> = profiles
            .into_iter()
            .filter(|p| p.avatar_url.is_some())
            .collect();
        println!(
            "=== SURVEY {net_name}: total_docs={total_docs} with_avatar={} platform_err={platform_err:?} ===",
            with_avatar.len()
        );
        if let Ok(dump_dir) = std::env::var("DW_SURVEY_DUMP_DIR") {
            let rows: Vec<serde_json::Value> = with_avatar
                .iter()
                .map(|p| {
                    serde_json::json!({
                        "url": p.avatar_url,
                        "hash": p.avatar_hash,
                        "fingerprint": p.avatar_fingerprint,
                    })
                })
                .collect();
            std::fs::create_dir_all(&dump_dir).unwrap();
            std::fs::write(
                format!("{dump_dir}/{net_name}.json"),
                serde_json::to_string(&rows).unwrap(),
            )
            .unwrap();
        }
        type PrefetchedResponses = std::collections::HashMap<String, (u16, Option<Vec<u8>>)>;
        let prefetched: Arc<PrefetchedResponses> = if let Ok(path) =
            std::env::var("DW_SURVEY_PREFETCH")
        {
            let raw: std::collections::HashMap<String, serde_json::Value> =
                serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            let map = raw
                .into_iter()
                .map(|(url, v)| {
                    let status = v["status"].as_u64().unwrap_or(0) as u16;
                    let bytes = v["b64"].as_str().and_then(|s| {
                        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, s).ok()
                    });
                    (url, (status, bytes))
                })
                .collect();
            Arc::new(map)
        } else {
            Arc::new(std::collections::HashMap::new())
        };

        let fetcher = Arc::new(Fetcher::new(
            FetchPolicy::STRICT,
            Arc::new(super::avatar_fetch::BlockingResolver::system()),
        ));
        let sem = Arc::new(tokio::sync::Semaphore::new(12));
        let mut handles = Vec::with_capacity(with_avatar.len());

        for profile in with_avatar {
            let fetcher = Arc::clone(&fetcher);
            let sem = Arc::clone(&sem);
            let prefetched = Arc::clone(&prefetched);
            handles.push(tokio::spawn(async move {
                let _permit = sem.acquire_owned().await.unwrap();
                let published = profile.avatar_url.as_deref().unwrap_or("");
                let host = reqwest::Url::parse(published)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
                    .unwrap_or_else(|| "<invalid-url>".into());
                if !avatar_image::verifiable(&profile) {
                    return ("hash_mismatch:unverifiable".to_string(), host, String::new());
                }
                let target = match Target::parse(published) {
                    Ok(t) => t,
                    Err(e) => return (format!("fetch_failed:parse:{e}"), host, String::new()),
                };
                let fetched = if let Some((status, bytes)) = prefetched.get(published) {
                    match (*status, bytes) {
                        (200, Some(b)) => Ok(b.clone()),
                        (s, _) if s > 0 => Err(FetchError::Status(s)),
                        _ => Err(FetchError::Network("prefetch failed".into())),
                    }
                } else {
                    fetcher.fetch(&target.fetch, Admission::any()).await
                };
                match fetched {
                    Err(FetchError::TooLarge) => ("too_large:download".into(), host, String::new()),
                    Err(FetchError::Status(code) | FetchError::RateLimited { status: code, .. }) => {
                        (format!("fetch_failed:http_{code}"), host, String::new())
                    }
                    Err(FetchError::Timeout) => ("fetch_failed:timeout".into(), host, String::new()),
                    Err(FetchError::Form(why)) => (format!("fetch_failed:form:{why}"), host, String::new()),
                    Err(FetchError::Address(_)) => {
                        ("fetch_failed:private_addr".into(), host, String::new())
                    }
                    Err(FetchError::Redirects) => {
                        ("fetch_failed:redirects".into(), host, String::new())
                    }
                    Err(FetchError::Network(why)) => {
                        let tag = if why.contains("dns") || why.contains("resolve") {
                            "dns"
                        } else if why.contains("tls") || why.contains("cert") || why.contains("ssl")
                        {
                            "tls"
                        } else if why.contains("connect") {
                            "connect"
                        } else {
                            "network"
                        };
                        (format!("fetch_failed:{tag}"), host, why)
                    }
                    Ok(bytes) => {
                        let sniffed = avatar_image::sniff(&bytes);
                        let fmt_tag = match sniffed {
                            Some(ImageFormat::Png) => "png",
                            Some(ImageFormat::Jpeg) => "jpeg",
                            Some(ImageFormat::Gif) => "gif",
                            Some(ImageFormat::WebP) => "webp",
                            _ => "other",
                        };
                        let expected_hash = profile.avatar_hash.clone();
                        let crop = target.crop;
                        let len = bytes.len();
                        let head_hex = hex::encode(&bytes[..bytes.len().min(12)]);
                        let ingested = tokio::task::spawn_blocking(move || {
                            avatar_image::ingest_for_hash(&bytes, crop, expected_hash.as_deref())
                        })
                        .await
                        .unwrap_or(Err(AvatarError::Unsupported));
                        match ingested {
                            Ok(ing) => {
                                let sha_hex = hex::encode(ing.sha);
                                let exact = profile
                                    .avatar_hash
                                    .as_deref()
                                    .is_some_and(|h| h.eq_ignore_ascii_case(&sha_hex));
                                let dhashes = ing.row_dhashes();
                                if exact {
                                    (format!("ok_exact:{fmt_tag}"), host, String::new())
                                } else if avatar_image::matches(&sha_hex, dhashes.as_deref(), &profile)
                                {
                                    (format!("ok_fingerprint:{fmt_tag}"), host, String::new())
                                } else {
                                    let fp_info = profile.avatar_fingerprint.as_deref().unwrap_or("");
                                    let fp_u64 = u64::from_str_radix(fp_info, 16).ok();
                                    let dist_m = fp_u64.zip(ing.dhash).map(|(a, b)| {
                                        (a ^ u64::from_be_bytes(b)).count_ones()
                                    });
                                    let dist_l = fp_u64.zip(ing.library_dhash).map(|(a, b)| {
                                        (a ^ u64::from_be_bytes(b)).count_ones()
                                    });
                                    let ones = fp_u64.map(|v| v.count_ones());
                                    (
                                        format!("hash_mismatch:{fmt_tag}"),
                                        host,
                                        format!("len={len} ones={ones:?} dist_m={dist_m:?} dist_l={dist_l:?}"),
                                    )
                                }
                            }
                            Err(AvatarError::TooLarge) => {
                                (format!("too_large:decode:{fmt_tag}"), host, format!("len={len}"))
                            }
                            Err(AvatarError::Unsupported) => (
                                format!("unsupported:{fmt_tag}"),
                                host,
                                format!("len={len} head={head_hex}"),
                            ),
                            Err(e) => (format!("other_err:{}", e.code()), host, e.to_string()),
                        }
                    }
                }
            }));
        }

        let mut by_outcome: BTreeMap<String, usize> = BTreeMap::new();
        let mut by_outcome_host: BTreeMap<(String, String), usize> = BTreeMap::new();
        let mut detail_samples: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();

        for h in handles {
            let (outcome, host, detail) = h.await.unwrap();
            *by_outcome.entry(outcome.clone()).or_default() += 1;
            if !outcome.starts_with("ok_") {
                *by_outcome_host
                    .entry((outcome.clone(), host.clone()))
                    .or_default() += 1;
                if !detail.is_empty() {
                    let v = detail_samples.entry((outcome, host)).or_default();
                    if v.len() < 5 {
                        v.push(detail);
                    }
                }
            }
        }

        println!("--- {net_name} outcome counts ---");
        for (k, v) in &by_outcome {
            println!("  {k:36} {v}");
        }
        println!("--- {net_name} failing (outcome, host) ---");
        for ((outcome, host), v) in &by_outcome_host {
            let extra = detail_samples
                .get(&(outcome.clone(), host.clone()))
                .map(|s| format!(" samples={s:?}"))
                .unwrap_or_default();
            println!("  {outcome:32} {host:34} {v}{extra}");
        }
    }
}
