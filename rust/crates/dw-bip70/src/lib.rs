//! BIP70/BIP72 payment requests for the desktop wallet: a fetched
//! `PaymentRequest` decoded within BIP70's size limit, its merchant
//! certificate chain and signature verified, its details checked against
//! the wallet's network and clock, and the `Payment` and `PaymentACK` that
//! follow the payment.
//!
//! Nothing here touches the network or the wallet: dw-app fetches, posts,
//! builds and signs (through the normal send path), and keeps state.
//!
//! Choices, as the mobile wallets make them unless said otherwise:
//! - `x509+sha256` and `x509+sha1` are verified (both mobile wallets still
//!   accept SHA-1 request signatures); the chain itself must verify with
//!   webpki's algorithms, which have no SHA-1.
//! - `none` is an unverified request: payable, shown as unverified, never
//!   with a merchant name (iOS reads one from `pki_data`; this does not).
//! - An absent `network` is "main" (the proto default); "test" matches
//!   testnet, devnet and regtest.
//! - Each output must pay a P2PKH or P2SH address on the wallet's network,
//!   at least the dust threshold, and no address may repeat (the send
//!   builder takes each address once).

mod proto;
#[cfg(any(test, feature = "test-support"))]
pub mod testkit;
mod x509;

use dashcore::{Address, Network, ScriptBuf};
pub use prost::Message;
use ring::digest;
pub use rustls_pki_types::TrustAnchor;
use url::Url;

pub use proto::{Output, Payment, PaymentAck, PaymentDetails, PaymentRequest, X509Certificates};

/// BIP70's limit on a `PaymentRequest`, and the one this wallet applies to
/// a `PaymentACK` too.
pub const MAX_MESSAGE_BYTES: usize = 50_000;
/// BIP71 media types.
pub const REQUEST_MEDIA_TYPE: &str = "application/dash-paymentrequest";
pub const PAYMENT_MEDIA_TYPE: &str = "application/dash-payment";
pub const ACK_MEDIA_TYPE: &str = "application/dash-paymentack";
/// At most this many outputs in a request.
pub const MAX_OUTPUTS: usize = 64;
/// A request's `time` may be at most this far past the wallet's clock.
pub const MAX_CLOCK_AHEAD_SECS: u64 = 24 * 60 * 60;
/// A request's `expires` may be at most this far past the wallet's clock.
pub const MAX_EXPIRY_AHEAD_SECS: u64 = 366 * 24 * 60 * 60;
/// Longest memo kept, in characters.
pub const MAX_MEMO_CHARS: usize = 1_000;
/// Dash Core's `MAX_MONEY`.
const MAX_MONEY: u64 = 21_000_000 * 100_000_000;

/// Why a certificate chain was not accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CertificateProblem {
    Missing,
    Malformed,
    Expired,
    NotYetValid,
    /// It does not chain to a trusted root.
    NotTrusted,
    /// The leaf names no organization or common name.
    NoName,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Bip70Error {
    #[error("the payment request is larger than 50,000 bytes")]
    TooLarge,
    #[error("the payment request could not be read")]
    Malformed,
    #[error("the payment request uses an unsupported signature type")]
    UnsupportedPkiType,
    #[error("the payment request's signature does not verify")]
    BadSignature,
    #[error("the merchant's certificate is not trusted: {0:?}")]
    UntrustedCertificate(CertificateProblem),
    #[error("the payment request has expired")]
    Expired,
    #[error("the payment request is for another network ({requested})")]
    WrongNetwork { requested: String },
    #[error("the payment request pays a script this wallet cannot pay")]
    UnsupportedOutput,
    #[error("the payment request has a zero, dust or invalid amount")]
    InvalidAmount,
    #[error("the payment request's URL is not https")]
    InsecureUrl,
}

/// Who the request says it is from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Merchant {
    /// Signed with a certificate that chains to a trusted root: its
    /// organization, else its common name.
    Verified { name: String },
    /// `pki_type` "none".
    Unverified,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestOutput {
    pub address: Address,
    pub amount: u64,
}

/// A request that passed every check, as of the time it was verified at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRequest {
    pub merchant: Merchant,
    pub memo: Option<String>,
    pub outputs: Vec<RequestOutput>,
    /// Sum of the outputs, duffs.
    pub total: u64,
    /// UNIX seconds.
    pub time: u64,
    /// UNIX seconds; `None` for a request that does not expire.
    pub expires: Option<u64>,
    pub payment_url: Option<Url>,
    pub merchant_data: Option<Vec<u8>>,
}

/// The name BIP70 gives `network` ("main" or "test").
pub fn network_name(network: Network) -> &'static str {
    match network {
        Network::Mainnet => "main",
        _ => "test",
    }
}

/// Mozilla's root store (webpki-roots): the anchors a merchant chain must
/// reach.
pub fn mozilla_roots() -> &'static [TrustAnchor<'static>] {
    webpki_roots::TLS_SERVER_ROOTS
}

/// Characters that change how text around them renders (bidirectional
/// controls, zero-width characters): dropped from what a merchant writes.
pub(crate) fn is_format_char(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

/// URL policy for fetching a request and posting a payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UrlPolicy {
    /// `https` only: what the app uses.
    #[default]
    HttpsOnly,
    /// Also `http` to a loopback address, for tests against a local stub.
    #[cfg(any(test, feature = "test-support"))]
    AllowHttpLoopback,
}

impl UrlPolicy {
    /// `raw` as a URL this policy fetches from or posts to: an absolute
    /// `https` URL with a host and no user name or password.
    pub fn check(self, raw: &str) -> Result<Url, Bip70Error> {
        let url = Url::parse(raw.trim()).map_err(|_| Bip70Error::Malformed)?;
        if url.host_str().is_none_or(str::is_empty)
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(Bip70Error::Malformed);
        }
        match url.scheme() {
            "https" => Ok(url),
            #[cfg(any(test, feature = "test-support"))]
            "http" if self == UrlPolicy::AllowHttpLoopback && is_loopback(&url) => Ok(url),
            _ => Err(Bip70Error::InsecureUrl),
        }
    }
}

#[cfg(any(test, feature = "test-support"))]
fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(d)) => d == "localhost",
        None => false,
    }
}

/// What a request is checked against.
pub struct Checks<'a> {
    pub network: Network,
    /// The wallet's clock, UNIX seconds.
    pub now: u64,
    pub anchors: &'a [TrustAnchor<'a>],
    pub urls: UrlPolicy,
}

/// Dash Core's dust threshold for an output paying a script of
/// `script_len` bytes at the 3000 duff/kB dust relay fee (the engine's
/// `plan::dust_threshold`).
fn dust_threshold(script_len: usize) -> u64 {
    let varint = if script_len < 0xfd { 1 } else { 3 };
    3 * (8 + varint + script_len as u64 + 148)
}

fn clean_text(s: &str, max_chars: usize) -> Option<String> {
    let cleaned: String = s
        .chars()
        .filter(|c| (*c == '\n' || !c.is_control()) && !is_format_char(*c))
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Decodes and verifies a fetched `PaymentRequest`.
///
/// In order: the size limit; the request and its details decode (version
/// 1, a time, at least one output); the signature and certificate chain
/// for a signed request; the network; the time against the clock and the
/// expiry; each output; the payment URL.
pub fn verify_request(raw: &[u8], checks: &Checks<'_>) -> Result<VerifiedRequest, Bip70Error> {
    let request: PaymentRequest = proto::decode(raw, MAX_MESSAGE_BYTES)?;
    if request.payment_details_version.unwrap_or(1) != 1 {
        return Err(Bip70Error::Malformed);
    }
    let details: PaymentDetails =
        proto::decode(&request.serialized_payment_details, MAX_MESSAGE_BYTES)?;
    if details.time == 0 || details.outputs.is_empty() {
        return Err(Bip70Error::Malformed);
    }
    if details.outputs.len() > MAX_OUTPUTS {
        return Err(Bip70Error::TooLarge);
    }

    let merchant = match request.pki_type.as_deref().unwrap_or("none") {
        "none" => Merchant::Unverified,
        pki @ ("x509+sha256" | "x509+sha1") => {
            let hash = if pki == "x509+sha1" {
                x509::PkiHash::Sha1
            } else {
                x509::PkiHash::Sha256
            };
            let certs: X509Certificates = proto::decode(
                request.pki_data.as_deref().unwrap_or_default(),
                MAX_MESSAGE_BYTES,
            )?;
            let signed = proto::signed_bytes(raw)?;
            let signature = request.signature.as_deref().unwrap_or_default();
            let name = x509::verify(
                hash,
                &certs.certificate,
                checks.anchors,
                checks.now,
                &signed,
                signature,
            )?;
            Merchant::Verified { name }
        }
        _ => return Err(Bip70Error::UnsupportedPkiType),
    };

    let requested = details.network.as_deref().unwrap_or("main");
    if requested != network_name(checks.network) {
        return Err(Bip70Error::WrongNetwork {
            requested: clean_text(requested, 32).unwrap_or_default(),
        });
    }

    let expires = details.expires.filter(|e| *e != 0);
    if details.time > checks.now.saturating_add(MAX_CLOCK_AHEAD_SECS)
        || expires.is_some_and(|e| e <= details.time)
        || expires.is_some_and(|e| e > checks.now.saturating_add(MAX_EXPIRY_AHEAD_SECS))
    {
        return Err(Bip70Error::Malformed);
    }
    if expires.is_some_and(|e| checks.now >= e) {
        return Err(Bip70Error::Expired);
    }

    let mut outputs: Vec<RequestOutput> = Vec::with_capacity(details.outputs.len());
    let mut total: u64 = 0;
    for out in &details.outputs {
        let script = ScriptBuf::from_bytes(out.script.clone());
        if !(script.is_p2pkh() || script.is_p2sh()) {
            return Err(Bip70Error::UnsupportedOutput);
        }
        let address = Address::from_script(&script, checks.network)
            .map_err(|_| Bip70Error::UnsupportedOutput)?;
        if outputs.iter().any(|o| o.address == address) {
            return Err(Bip70Error::UnsupportedOutput);
        }
        let amount = out.amount.unwrap_or(0);
        if amount < dust_threshold(out.script.len()) || amount > MAX_MONEY {
            return Err(Bip70Error::InvalidAmount);
        }
        total = total
            .checked_add(amount)
            .filter(|t| *t <= MAX_MONEY)
            .ok_or(Bip70Error::InvalidAmount)?;
        outputs.push(RequestOutput { address, amount });
    }

    let payment_url = details
        .payment_url
        .as_deref()
        .filter(|u| !u.trim().is_empty())
        .map(|u| checks.urls.check(u))
        .transpose()?;

    Ok(VerifiedRequest {
        merchant,
        memo: details
            .memo
            .as_deref()
            .and_then(|m| clean_text(m, MAX_MEMO_CHARS)),
        outputs,
        total,
        time: details.time,
        expires,
        payment_url,
        merchant_data: details.merchant_data,
    })
}

/// [`verify_request`] against `roots` (DER certificates) instead of
/// Mozilla's; a root that does not parse is no anchor.
pub fn verify_request_with_roots(
    raw: &[u8],
    network: Network,
    now: u64,
    roots: &[Vec<u8>],
    urls: UrlPolicy,
) -> Result<VerifiedRequest, Bip70Error> {
    let ders: Vec<rustls_pki_types::CertificateDer<'_>> =
        roots.iter().map(|r| r.as_slice().into()).collect();
    let anchors: Vec<TrustAnchor<'_>> = (ders.iter())
        .filter_map(|d| webpki::anchor_from_trusted_cert(d).ok())
        .collect();
    verify_request(
        raw,
        &Checks {
            network,
            now,
            anchors: &anchors,
            urls,
        },
    )
}

impl VerifiedRequest {
    /// The key the wallet records this request's payment under, so it is
    /// paid at most once: the payment URL and merchant data (the order a
    /// merchant posts back to), else the request URL; and the outputs, in
    /// sorted order, when the merchant gave no (or empty) merchant data, so
    /// a fixed endpoint's separate invoices stay apart. URL fragments are
    /// not sent to the server, so they are left out.
    pub fn order_key(&self, request_url: &str) -> [u8; 32] {
        let url = self.payment_url.as_ref().map_or(request_url, Url::as_str);
        let url = url.split_once('#').map_or(url, |(u, _)| u);
        let mut outputs: Vec<(Vec<u8>, u64)> = (self.outputs.iter())
            .map(|o| (o.address.script_pubkey().to_bytes(), o.amount))
            .collect();
        outputs.sort_unstable();
        let mut ctx = digest::Context::new(&digest::SHA256);
        let mut field = |bytes: &[u8]| {
            ctx.update(&(bytes.len() as u64).to_be_bytes());
            ctx.update(bytes);
        };
        field(b"dw-bip70-order-v1");
        field(url.as_bytes());
        match self.merchant_data.as_deref().filter(|d| !d.is_empty()) {
            Some(data) => {
                field(b"merchant-data");
                field(data);
            }
            None => {
                field(b"outputs");
                for (script, amount) in &outputs {
                    field(script);
                    field(&amount.to_be_bytes());
                }
            }
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(ctx.finish().as_ref());
        key
    }

    /// Whether the request has expired at `now` (UNIX seconds).
    pub fn expired_at(&self, now: u64) -> bool {
        self.expires.is_some_and(|e| now >= e)
    }
}

/// The `Payment` message: `transaction` (consensus-encoded), the request's
/// merchant data, and `refund_to` as one output for `refund_amount`.
pub fn payment_message(
    merchant_data: Option<&[u8]>,
    transaction: Vec<u8>,
    refund_to: Option<&Address>,
    refund_amount: u64,
) -> Vec<u8> {
    Payment {
        merchant_data: merchant_data.map(<[u8]>::to_vec),
        transactions: vec![transaction],
        refund_to: refund_to
            .map(|a| Output {
                amount: Some(refund_amount),
                script: a.script_pubkey().to_bytes(),
            })
            .into_iter()
            .collect(),
        memo: None,
    }
    .encode_to_vec()
}

/// The memo of a `PaymentACK`, cleaned for display.
pub fn parse_ack(raw: &[u8]) -> Result<Option<String>, Bip70Error> {
    let ack: PaymentAck = proto::decode(raw, MAX_MESSAGE_BYTES)?;
    Ok(ack
        .memo
        .as_deref()
        .and_then(|m| clean_text(m, MAX_MEMO_CHARS)))
}

#[cfg(test)]
mod tests;
