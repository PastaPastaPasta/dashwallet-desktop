//! Avatar bytes to thumbnails (DP4-02 design, "Decoding and re-encoding"):
//! the format sniffed from the bytes, a bounded pure-Rust decode, the
//! library's hash, the mobile wallets' dHash (BL-190), and 128 / 256 px PNG
//! thumbnails. Everything here is synchronous and CPU-bound; `avatar.rs`
//! runs it on a blocking thread through [`ingest`], which also turns a
//! decoder panic into `avatar.unsupported`. Not part of the facade.

use std::io::Cursor;
use std::panic::{AssertUnwindSafe, catch_unwind};

use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageError, ImageFormat, ImageReader, Limits};
use platform_wallet::wallet::identity::calculate_avatar_hash;

use super::avatar_dhash::{library_dhash, mobile_dhash};
use super::errors::AvatarError;
use super::profile::{AvatarSize, CropRect, Profile};

/// The largest picture decoded, per side (design: "Decoding").
pub(super) const MAX_SIDE: u32 = 4096;
/// The decoder's allocation budget.
const MAX_ALLOC: u64 = 128 << 20;
/// The largest decoded picture, in bytes: 4096 x 4096 8-bit RGBA. A
/// 16-bit picture that large is refused; so the output of each decode stays
/// within this.
const MAX_DECODED: u64 = 64 << 20;
/// Pictures larger than this per side are shrunk (fast) before the
/// Lanczos3 resize, which is slow on large inputs.
const PRESHRINK: u32 = 1024;
/// The image a `File` candidate would upload, at most this per side (D18).
const UPLOAD_SIDE: u32 = 512;

impl AvatarSize {
    pub(super) fn px(self) -> u32 {
        match self {
            Self::Small => 128,
            Self::Large => 256,
        }
    }
}

/// What to cut from the picture before the square thumbnail.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Crop {
    /// A `File` source's rectangle, in pixels of the (oriented) picture.
    Pixels(CropRect),
    /// Android's `dashpay-profile-pic-zoom=l,t,r,b`, fractions (D15).
    Fractions([f64; 4]),
}

impl Crop {
    /// The canonical text of a crop, for the thumbnail's file stem.
    pub(super) fn key(&self) -> String {
        match self {
            Self::Pixels(r) => format!("px:{},{},{},{}", r.x, r.y, r.width, r.height),
            Self::Fractions(f) => format!("zoom:{},{},{},{}", f[0], f[1], f[2], f[3]),
        }
    }

    /// Android's zoom parameter, or `None` when it is malformed: four
    /// finite fractions with `0 <= l < r <= 1` and `0 <= t < b <= 1`.
    pub(super) fn from_zoom(value: &str) -> Option<Self> {
        let parts: Vec<f64> = (value.split(','))
            .map(|p| p.trim().parse::<f64>().ok().filter(|v| v.is_finite()))
            .collect::<Option<_>>()?;
        let [l, t, r, b] = <[f64; 4]>::try_from(parts).ok()?;
        let ok = |lo: f64, hi: f64| (0.0..=1.0).contains(&lo) && lo < hi && hi <= 1.0;
        (ok(l, r) && ok(t, b)).then_some(Self::Fractions([l, t, r, b]))
    }
}

/// The formats accepted (D8, F3): PNG, JPEG, GIF and WebP, from their first bytes.
pub(super) fn sniff(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(ImageFormat::Jpeg)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageFormat::WebP)
    } else {
        None
    }
}

fn image_error(e: ImageError) -> AvatarError {
    match e {
        ImageError::Limits(_) => AvatarError::TooLarge,
        _ => AvatarError::Unsupported,
    }
}

fn limits(side: u32) -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(side);
    limits.max_image_height = Some(side);
    limits.max_alloc = Some(MAX_ALLOC);
    limits
}

/// Decodes `bytes` within the limits: PNG, JPEG, GIF (its first frame,
/// D9) or WebP, with EXIF orientation applied.
pub(super) fn decode(bytes: &[u8]) -> Result<DynamicImage, AvatarError> {
    let (mut image, orientation) = decode_unoriented(bytes)?;
    image.apply_orientation(orientation);
    Ok(image)
}

/// A width and height a lossy frame is decoded into.
#[derive(Clone, Copy)]
struct Vp8Box {
    width: u32,
    height: u32,
}

fn u24(bytes: &[u8]) -> u32 {
    u32::from(bytes[0]) | (u32::from(bytes[1]) << 8) | (u32::from(bytes[2]) << 16)
}

/// VP8X canvas, from its 10-byte payload.
fn vp8x_canvas(payload: &[u8]) -> Result<Vp8Box, AvatarError> {
    if payload.len() < 10 {
        return Err(AvatarError::Unsupported);
    }
    let width = u24(&payload[4..7])
        .checked_add(1)
        .ok_or(AvatarError::TooLarge)?;
    let height = u24(&payload[7..10])
        .checked_add(1)
        .ok_or(AvatarError::TooLarge)?;
    if width > MAX_SIDE || height > MAX_SIDE {
        return Err(AvatarError::TooLarge);
    }
    Ok(Vp8Box { width, height })
}

/// ANMF frame, from its 16-byte header. It has to sit inside `canvas`.
fn anmf_frame(header: &[u8], canvas: Option<Vp8Box>) -> Result<Vp8Box, AvatarError> {
    if header.len() < 16 {
        return Err(AvatarError::Unsupported);
    }
    let x = u24(&header[0..3]).saturating_mul(2);
    let y = u24(&header[3..6]).saturating_mul(2);
    let width = u24(&header[6..9])
        .checked_add(1)
        .ok_or(AvatarError::TooLarge)?;
    let height = u24(&header[9..12])
        .checked_add(1)
        .ok_or(AvatarError::TooLarge)?;
    if width > MAX_SIDE || height > MAX_SIDE {
        return Err(AvatarError::TooLarge);
    }
    if let Some(canvas) = canvas
        && (x.saturating_add(width) > canvas.width || y.saturating_add(height) > canvas.height)
    {
        return Err(AvatarError::Unsupported);
    }
    Ok(Vp8Box { width, height })
}

/// Lossy `VP8 ` keyframe size.
///
/// `image_webp` 0.2 reads the 14-bit width and height and allocates the luma
/// and chroma planes from them (up to 16383×16383, about 410 MiB) before it
/// compares them with the VP8X canvas or the ANMF frame. A 1×1 canvas
/// therefore does not bound the allocation. Refuse a frame over [`MAX_SIDE`],
/// and one that is not exactly the canvas or frame it will be copied into.
fn check_vp8_bitstream(payload: &[u8], expect: Option<Vp8Box>) -> Result<(), AvatarError> {
    if payload.len() < 10 {
        return Err(AvatarError::Unsupported);
    }
    let tag = u32::from(payload[0]) | (u32::from(payload[1]) << 8) | (u32::from(payload[2]) << 16);
    // A non-keyframe is rejected by the decoder before it allocates.
    if tag & 1 != 0 || payload[3..6] != [0x9d, 0x01, 0x2a] {
        return Err(AvatarError::Unsupported);
    }
    let width = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3fff);
    let height = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3fff);
    if width == 0 || height == 0 {
        return Err(AvatarError::Unsupported);
    }
    if width > MAX_SIDE || height > MAX_SIDE {
        return Err(AvatarError::TooLarge);
    }
    if let Some(expect) = expect
        && (width != expect.width || height != expect.height)
    {
        return Err(AvatarError::Unsupported);
    }
    Ok(())
}

/// Validates a WebP RIFF container before handing `bytes` to `image_webp`,
/// returning the slice bounded to the RIFF container length.
///
/// `image` 0.25's `WebPDecoder` does not forward `Limits::max_alloc` into
/// `image_webp`, whose chunk reader allocates `vec![0; chunk_size]` directly
/// from the untrusted 32-bit chunk header before checking EOF (a 60-byte file
/// with an `EXIF` chunk claiming ~4 GiB aborts the process on OOM). Walk the
/// RIFF container, every top-level chunk header, and any `ANMF` sub-chunks so
/// no chunk size can overflow, exceed `MAX_ALLOC`, or run past `riff_end`,
/// and slice the reader to `&bytes[..riff_end]` because `image_webp` 0.2.5's
/// `VP8X` loop can otherwise scan up to 10 trailing bytes past `riff_end`.
/// Each lossy `VP8 ` chunk is bounded by [`check_vp8_bitstream`].
pub(super) fn check_webp_riff(bytes: &[u8]) -> Result<&[u8], AvatarError> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(AvatarError::Unsupported);
    }
    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let riff_end = 8usize
        .checked_add(riff_size)
        .ok_or(AvatarError::Unsupported)?;
    if riff_end < 12 || riff_end > bytes.len() {
        return Err(AvatarError::Unsupported);
    }
    check_webp_chunks(&bytes[12..riff_end], true, None, None)?;
    Ok(&bytes[..riff_end])
}

/// `expect` is the size a lossy `VP8 ` bitstream must declare: the VP8X
/// canvas once that chunk has been seen, or the ANMF frame inside one.
/// `canvas` is that VP8X canvas, so an ANMF frame outside it is refused.
fn check_webp_chunks(
    slice: &[u8],
    allow_anmf: bool,
    mut expect: Option<Vp8Box>,
    mut canvas: Option<Vp8Box>,
) -> Result<(), AvatarError> {
    let mut pos = 0usize;
    let mut chunks = 0usize;
    while pos < slice.len() {
        let header_end = pos.checked_add(8).ok_or(AvatarError::Unsupported)?;
        if header_end > slice.len() {
            return Err(AvatarError::Unsupported);
        }
        let id = &slice[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            slice[pos + 4],
            slice[pos + 5],
            slice[pos + 6],
            slice[pos + 7],
        ]) as usize;
        if chunk_size as u64 > MAX_ALLOC {
            return Err(AvatarError::Unsupported);
        }
        let data_end = header_end
            .checked_add(chunk_size)
            .ok_or(AvatarError::Unsupported)?;
        if data_end > slice.len() {
            return Err(AvatarError::Unsupported);
        }
        let payload = &slice[header_end..data_end];
        if allow_anmf && id == b"VP8X" {
            let box_ = vp8x_canvas(payload)?;
            expect = Some(box_);
            canvas = Some(box_);
        } else if id == b"VP8 " {
            check_vp8_bitstream(payload, expect)?;
        }
        if allow_anmf && id == b"ANMF" {
            // An ANMF chunk starts with a 16-byte frame header followed by
            // frame sub-chunks (`ALPH`, `VP8 `, `VP8L`). The lossy bitstream
            // has to match the frame, not the canvas: a frame may be smaller.
            if chunk_size < 16 {
                return Err(AvatarError::Unsupported);
            }
            let frame = anmf_frame(&payload[..16], canvas)?;
            let anmf_sub = &payload[16..];
            check_webp_chunks(anmf_sub, false, Some(frame), canvas)?;
            // `read_frame` feeds the chunk after `ALPH` to `Vp8Decoder` with
            // no FourCC check. A still image looks the bitstream up as
            // `VP8 `, so only an animation frame can allocate from a chunk
            // named something else.
            lossy_after_alph(anmf_sub, frame)?;
            // `image_webp` 0.2.5 reads up to two sub-chunk headers inside the
            // first `ANMF` without seeking past the first sub-chunk's payload,
            // so bytes `8..16` of the sub-chunk body can be misparsed as an
            // `EXIF`/`ICCP`/`XMP `/`ANIM` header if a second sub-chunk fits.
            if anmf_sub.len() >= 16 {
                let misread_id = &anmf_sub[8..12];
                let misread_size =
                    u32::from_le_bytes([anmf_sub[12], anmf_sub[13], anmf_sub[14], anmf_sub[15]])
                        as usize;
                if matches!(misread_id, b"EXIF" | b"ICCP" | b"XMP " | b"ANIM")
                    && misread_size > slice.len()
                {
                    return Err(AvatarError::Unsupported);
                }
            }
        }
        let padded = chunk_size
            .checked_add(chunk_size & 1)
            .ok_or(AvatarError::Unsupported)?;
        let next = header_end
            .checked_add(padded)
            .ok_or(AvatarError::Unsupported)?;
        // Allow the final odd-sized chunk to end cleanly at `slice.len()`,
        // while requiring any non-final chunk's pad byte to fit in bounds.
        pos = if next > slice.len() && data_end == slice.len() {
            data_end
        } else if next <= slice.len() {
            next
        } else {
            return Err(AvatarError::Unsupported);
        };
        chunks += 1;
    }
    if chunks == 0 {
        return Err(AvatarError::Unsupported);
    }
    Ok(())
}

/// One chunk at the front of a RIFF slice.
struct ChunkParts<'a> {
    id: &'a [u8],
    payload: &'a [u8],
    rest: &'a [u8],
}

/// The chunk at the front of `slice`: its id, payload, and the bytes after
/// its pad.
fn split_chunk(slice: &[u8]) -> Result<Option<ChunkParts<'_>>, AvatarError> {
    if slice.is_empty() {
        return Ok(None);
    }
    if slice.len() < 8 {
        return Err(AvatarError::Unsupported);
    }
    let size = u32::from_le_bytes([slice[4], slice[5], slice[6], slice[7]]) as usize;
    let data_end = 8usize.checked_add(size).ok_or(AvatarError::Unsupported)?;
    if data_end > slice.len() {
        return Err(AvatarError::Unsupported);
    }
    let padded = size.checked_add(size & 1).ok_or(AvatarError::Unsupported)?;
    let next = 8usize.checked_add(padded).ok_or(AvatarError::Unsupported)?;
    let rest = if next > slice.len() && data_end == slice.len() {
        data_end
    } else if next <= slice.len() {
        next
    } else {
        return Err(AvatarError::Unsupported);
    };
    Ok(Some(ChunkParts {
        id: &slice[..4],
        payload: &slice[8..data_end],
        rest: &slice[rest..],
    }))
}

/// When an ANMF frame starts with `ALPH`, `image_webp` 0.2.5 decodes the
/// following chunk as a lossy bitstream. That chunk has to be `VP8 ` and
/// match the frame. Anything else is refused before `decode_frame` allocates.
fn lossy_after_alph(sub: &[u8], frame: Vp8Box) -> Result<(), AvatarError> {
    let Some(first) = split_chunk(sub)? else {
        return Ok(());
    };
    if first.id != b"ALPH" {
        return Ok(());
    }
    let Some(next) = split_chunk(first.rest)? else {
        return Err(AvatarError::Unsupported);
    };
    if next.id != b"VP8 " {
        return Err(AvatarError::Unsupported);
    }
    check_vp8_bitstream(next.payload, Some(frame))
}

/// [`decode`] without applying the EXIF orientation, which it returns.
fn decode_unoriented(bytes: &[u8]) -> Result<(DynamicImage, Orientation), AvatarError> {
    let format = sniff(bytes).ok_or(AvatarError::Unsupported)?;
    let bounded = if format == ImageFormat::WebP {
        check_webp_riff(bytes)?
    } else {
        bytes
    };
    let mut reader = ImageReader::with_format(Cursor::new(bounded), format);
    reader.limits(limits(MAX_SIDE));
    let mut decoder = reader.into_decoder().map_err(image_error)?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 {
        return Err(AvatarError::Unsupported);
    }
    // `from_decoder` does not hold its output buffer to `max_alloc`.
    if decoder.total_bytes() > MAX_DECODED {
        return Err(AvatarError::TooLarge);
    }
    let orientation = decoder.orientation().map_err(image_error)?;
    let image = DynamicImage::from_decoder(decoder).map_err(image_error)?;
    Ok((image, orientation))
}

/// The square thumbnail of `image` at `px`, as 8-bit RGBA PNG.
fn thumbnail(image: &DynamicImage, px: u32) -> Result<Vec<u8>, AvatarError> {
    png(&image.resize_to_fill(px, px, FilterType::Lanczos3))
}

/// `image` as an 8-bit RGBA PNG.
fn png(image: &DynamicImage) -> Result<Vec<u8>, AvatarError> {
    let mut out = Vec::new();
    (image.to_rgba8())
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|_| AvatarError::Unsupported)?;
    Ok(out)
}

/// `image` cut to `crop`. A pixel rectangle outside the picture is
/// `invalid_argument`; fractions are clamped to at least one pixel.
fn cropped(image: DynamicImage, crop: Option<Crop>) -> Result<DynamicImage, AvatarError> {
    let (w, h) = (image.width(), image.height());
    let (x, y, cw, ch) = match crop {
        None => return Ok(image),
        Some(Crop::Pixels(r)) => {
            let inside = r.width > 0
                && r.height > 0
                && r.x.checked_add(r.width).is_some_and(|e| e <= w)
                && r.y.checked_add(r.height).is_some_and(|e| e <= h);
            if !inside {
                return Err(AvatarError::Platform(
                    super::errors::PlatformError::InvalidArgument {
                        detail: format!("the crop is outside the {w} x {h} picture"),
                    },
                ));
            }
            (r.x, r.y, r.width, r.height)
        }
        Some(Crop::Fractions([l, t, r, b])) => {
            let at = |f: f64, n: u32| ((f * f64::from(n)).round() as u32).min(n.saturating_sub(1));
            let (x, y) = (at(l, w), at(t, h));
            let cw = (((r - l) * f64::from(w)).round() as u32).clamp(1, w - x);
            let ch = (((b - t) * f64::from(h)).round() as u32).clamp(1, h - y);
            (x, y, cw, ch)
        }
    };
    Ok(image.crop_imm(x, y, cw, ch))
}

/// A large picture shrunk (box filter) to at most [`PRESHRINK`] per side.
fn preshrunk(image: DynamicImage) -> DynamicImage {
    if image.width() > PRESHRINK || image.height() > PRESHRINK {
        image.thumbnail(PRESHRINK, PRESHRINK)
    } else {
        image
    }
}

/// What the pipeline keeps of a picture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Ingested {
    /// SHA-256 of the bytes, as the library computes `avatarHash`.
    pub(super) sha: [u8; 32],
    /// The mobile wallets' dHash of the bytes (`avatarFingerprint`,
    /// BL-190): published for a candidate, compared by a read whose hash
    /// differs (D42).
    pub(super) dhash: Option<[u8; 8]>,
    /// The library's dHash of the bytes, the other algorithm publishers use,
    /// made with [`Self::dhash`] and compared with it (D42).
    pub(super) library_dhash: Option<[u8; 8]>,
    pub(super) small: Vec<u8>,
    pub(super) large: Vec<u8>,
}

impl Ingested {
    /// The dHashes a cache row keeps (`dp_avatar.dhash`), hex: the mobile
    /// wallets', then the library's (D42).
    pub(super) fn row_dhashes(&self) -> Option<String> {
        let library = self.library_dhash.map(hex::encode).unwrap_or_default();
        self.dhash.map(|mobile| hex::encode(mobile) + &library)
    }

    pub(super) fn thumbnail(&self, size: AvatarSize) -> &[u8] {
        match size {
            AvatarSize::Small => &self.small,
            AvatarSize::Large => &self.large,
        }
    }
}

/// Fetched (or file) bytes to their hash, thumbnails and, with
/// `fingerprint` (candidates and fetched bytes whose hash differs from the
/// published hash; only tests seed rows without), the mobile wallets' and the
/// library's dHash of the whole picture as decoded, before its EXIF
/// orientation and any crop (as Android computes it, BL-190; D42). The bytes
/// are decoded once, within the limits. A panic anywhere is
/// `avatar.unsupported`.
pub(super) fn ingest(
    bytes: &[u8],
    crop: Option<Crop>,
    fingerprint: bool,
) -> Result<Ingested, AvatarError> {
    guarded(|| {
        let sha = calculate_avatar_hash(bytes);
        ingest_decoded(bytes, crop, fingerprint, sha)
    })
}

/// Ingests fetched bytes, skipping the dHashes when their SHA-256 is the
/// published hash. Exact-hash reads never compare a fingerprint (D32).
pub(super) fn ingest_for_hash(
    bytes: &[u8],
    crop: Option<Crop>,
    expected_hash: Option<&str>,
) -> Result<Ingested, AvatarError> {
    guarded(|| {
        let sha = calculate_avatar_hash(bytes);
        let fingerprint =
            expected_hash.is_none_or(|expected| !expected.eq_ignore_ascii_case(&hex::encode(sha)));
        ingest_decoded(bytes, crop, fingerprint, sha)
    })
}

fn ingest_decoded(
    bytes: &[u8],
    crop: Option<Crop>,
    fingerprint: bool,
    sha: [u8; 32],
) -> Result<Ingested, AvatarError> {
    #[cfg(test)]
    if PANIC_IN_INGEST.load(std::sync::atomic::Ordering::SeqCst) {
        panic!("test: the avatar decode panicked");
    }
    let (mut image, orientation) = decode_unoriented(bytes)?;
    let dhashes = fingerprint.then(|| (mobile_dhash(&image), library_dhash(&image)));
    image.apply_orientation(orientation);
    let image = preshrunk(cropped(image, crop)?);
    Ok(Ingested {
        sha,
        dhash: dhashes.map(|(mobile, _)| mobile),
        library_dhash: dhashes.map(|(_, library)| library),
        small: thumbnail(&image, AvatarSize::Small.px())?,
        large: thumbnail(&image, AvatarSize::Large.px())?,
    })
}

/// A `File` source: the PNG to upload (D18) and what [`ingest`] makes of
/// it, so the candidate's hash and fingerprint are those of the upload.
pub(super) fn ingest_file(
    bytes: &[u8],
    crop: Option<CropRect>,
) -> Result<(Vec<u8>, Ingested), AvatarError> {
    let upload = guarded(|| {
        let image = cropped(decode(bytes)?, crop.map(Crop::Pixels))?;
        let image = if image.width() > UPLOAD_SIDE || image.height() > UPLOAD_SIDE {
            image.resize(UPLOAD_SIDE, UPLOAD_SIDE, FilterType::Lanczos3)
        } else {
            image
        };
        png(&image)
    })?;
    let ingested = ingest(&upload, None, true)?;
    Ok((upload, ingested))
}

/// Tests: every ingest panics inside its guard.
#[cfg(test)]
pub(super) static PANIC_IN_INGEST: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn guarded<T>(body: impl FnOnce() -> Result<T, AvatarError>) -> Result<T, AvatarError> {
    catch_unwind(AssertUnwindSafe(body)).unwrap_or(Err(AvatarError::Unsupported))
}

#[cfg(test)]
pub(super) static PANIC_IN_THUMBNAIL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Whether `png` is a PNG thumbnail of `px` × `px` (a file read back from
/// the cache, D10).
pub(super) fn is_thumbnail(png: &[u8], px: u32) -> bool {
    guarded(|| {
        #[cfg(test)]
        assert!(
            !PANIC_IN_THUMBNAIL.load(std::sync::atomic::Ordering::SeqCst),
            "test: thumbnail decoder panic"
        );
        let mut reader = ImageReader::with_format(Cursor::new(png), ImageFormat::Png);
        reader.limits(limits(px));
        let image = reader.decode().map_err(image_error)?;
        Ok(image.width() == px && image.height() == px)
    })
    .unwrap_or(false)
}

/// Whether `profile` publishes a hash and a fingerprint that could match
/// anything: 64 and 16 hex digits. Without them no fetch can verify.
pub(super) fn verifiable(profile: &Profile) -> bool {
    let hex = |s: &Option<String>, n: usize| {
        s.as_ref()
            .is_some_and(|s| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    hex(&profile.avatar_hash, 64) && hex(&profile.avatar_fingerprint, 16)
}

/// The most bits a dHash of a picture whose SHA-256 is not `avatarHash` may
/// differ from `avatarFingerprint` by and still be the published picture,
/// re-encoded or resized by its host (D42).
pub(super) const NEAR_BITS: u32 = 4;

/// The fewest bits set, and clear, in an `avatarFingerprint` that can vouch
/// for other bytes (D42): one of a near-flat picture is a few bits from any
/// other near-flat picture, a host's "removed" placeholder among them.
pub(super) const INFORMATIVE_BITS: u32 = 8;

/// The verdict on content fetched for `profile` (design step 5): its
/// SHA-256 is the profile's `avatarHash` (the fingerprint not compared:
/// D6, D32), or else one of its dHashes `dhashes` (a row's, as
/// [`Ingested::row_dhashes`] writes them) is within [`NEAR_BITS`] of an
/// informative `avatarFingerprint`: the host's copy of the picture
/// published (D42). A row without dHashes verifies by its hash alone.
pub(super) fn matches(content_sha: &str, dhashes: Option<&str>, profile: &Profile) -> bool {
    let exact = (profile.avatar_hash.as_ref())
        .is_some_and(|hash| hash.len() == 64 && hash.eq_ignore_ascii_case(content_sha));
    exact || dhashes.is_some_and(|d| near(d, profile))
}

/// 16 hex digits as a number, or `None`.
fn bits(s: &str) -> Option<u64> {
    (s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| u64::from_str_radix(s, 16).ok())
        .flatten()
}

/// Whether the mobile or the library dHash in `dhashes` is within
/// [`NEAR_BITS`] of the profile's `avatarFingerprint`, which has at least
/// [`INFORMATIVE_BITS`] bits of each kind.
fn near(dhashes: &str, profile: &Profile) -> bool {
    let Some(published) = profile.avatar_fingerprint.as_deref().and_then(bits) else {
        return false;
    };
    let set = published.count_ones();
    if set.min(64 - set) < INFORMATIVE_BITS || !matches!(dhashes.len(), 16 | 32) {
        return false;
    }
    [0, 16]
        .into_iter()
        .filter_map(|at| dhashes.get(at..at + 16).and_then(bits))
        .any(|ours| (ours ^ published).count_ones() <= NEAR_BITS)
}
