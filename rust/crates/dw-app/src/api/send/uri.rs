//! `dash:` URIs, address classification and QR matrices (dw-uri; QT-054,
//! QT-084/085, QT-149, IOS-042, IOS-048).
//!
//! A string that is not a payment URI is an answer, not a failure, so
//! `parse_payment_uri` returns it as data (`UriParse::Rejected`) and the
//! renderer picks its copy by the reason.

use std::collections::BTreeSet;

use dashcore::Network;
use dw_units::MAX_MONEY;
use dw_uri::core::{SendCoinsRecipient, UriRejection, format_request_uri, handle_uri};
use dw_uri::keyio::{self, AddressKind, Destination, DestinationError};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::dto::parse_network;
use crate::error::{AppError, UriCode};

/// Why a string is not a Dash Core address on the network (Core's
/// `DecodeDestination` error cases).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AddressProblem {
    InvalidBase58Length,
    InvalidBase58Prefix,
    NotBech32mOrBase58,
    InvalidBase58ChecksumOrLength,
    /// A valid Platform (DIP-18) address: not payable on L1 (QT-067).
    PlatformAddress,
    /// A bech32 problem; `detail` is Core's diagnostic text.
    Bech32 { detail: String },
}

impl From<DestinationError> for AddressProblem {
    fn from(e: DestinationError) -> Self {
        match e {
            DestinationError::InvalidBase58Length => Self::InvalidBase58Length,
            DestinationError::InvalidBase58Prefix => Self::InvalidBase58Prefix,
            DestinationError::NotBech32mOrBase58 => Self::NotBech32mOrBase58,
            DestinationError::InvalidBase58ChecksumOrLength => Self::InvalidBase58ChecksumOrLength,
            DestinationError::PlatformAddress => Self::PlatformAddress,
            DestinationError::Bech32(msg) => Self::Bech32 {
                detail: msg.to_string(),
            },
        }
    }
}

/// What a pasted or scanned destination is (IOS-042).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AddressClass {
    /// A Base58 L1 address; `scriptHash` for P2SH.
    Core { script_hash: bool },
    /// A DIP-18 Platform address.
    Platform,
    /// An Orchard shielded address.
    Shielded,
    Invalid { problem: AddressProblem },
}

/// A `dash:` URI as dash-qt reads it (`GUIUtil::parseBitcoinURI`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PaymentUri {
    /// A valid L1 address on the network.
    pub address: String,
    /// Duffs; `null` when absent or zero.
    pub amount: Option<u64>,
    pub label: Option<String>,
    pub message: Option<String>,
}

/// Why dash-qt's URI handler did not accept a string.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UriRejected {
    /// `dash://...`, which dash-qt refuses.
    DoubleSlash,
    /// Does not start with `dash:`.
    NotDashUri,
    /// Malformed parameters or an unknown required (`req-`) key.
    Unparsable,
    InvalidAddress { problem: AddressProblem },
    /// Negative or above the maximum supply.
    InvalidAmount,
}

/// The answer of `parse_payment_uri`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UriParse {
    Accepted { uri: PaymentUri },
    /// A BIP70/BIP72 payment request (`r=`): it wins over the URI's address
    /// (BIP72), and is fetched only when the user chooses to pay it.
    PaymentRequest { request: PaymentRequestLink },
    Rejected { reason: UriRejected },
}

/// A `dash:`/`pay:` URI that names a payment request (`r=`), before the
/// request is fetched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequestLink {
    /// The URI, for `bip70Open`.
    pub uri: String,
    /// The host the request would be fetched from, when the URL has one.
    pub host: Option<String>,
}

impl PaymentRequestLink {
    /// `text` as a payment request link on `network`; see [`request_uri`].
    pub(crate) fn of(network: Network, text: &str) -> Option<PaymentRequestLink> {
        let (r, _) = request_uri(network, text)?;
        Some(PaymentRequestLink {
            uri: text.to_owned(),
            host: crate::api::bip70::request_host(&r),
        })
    }
}

/// `text` as a `dash:`/`pay:` URI with a payment request URL (`r=`): that
/// URL, and the plain payment the URI makes, if any. `pay:` reads as `dash:`,
/// as the link handler reads it.
///
/// The plain handler ([`parse_plain_payment_uri`]) decides first. A URI it
/// refuses is no request: the caller gets the same refusal, with nothing
/// fetched and no address to pay. The one exception is its own BIP70 case,
/// an `r` beside an address that is not valid on `network`: that URI is a
/// request with no fallback. A URI it accepts is a request whose fallback is
/// exactly what it accepted.
///
/// Both readings must then agree: the iOS-style parser (which ends the
/// address at the first `&` and keeps undecodable keys raw) and dash-qt's
/// (whose query runs from the first `?` to the first `#`) must see the same
/// `req-` keys and the same `r` URL. Otherwise the URI is no request and
/// reads as the plain handler reads it.
pub(crate) fn request_uri(network: Network, text: &str) -> Option<(String, Option<PaymentUri>)> {
    let (scheme, rest) = text.split_once(':')?;
    if !scheme.eq_ignore_ascii_case("dash") && !scheme.eq_ignore_ascii_case("pay") {
        return None;
    }
    let text = format!("dash:{rest}");
    let fallback = match plain_uri(network, &text) {
        Ok(uri) => Some(uri),
        Err(Some(UriRejection::Bip70Unsupported)) => None,
        Err(_) => return None,
    };
    let ios = dw_uri::ext::parse_payment_uri(&text)?;
    let qt = dw_uri::core::query_items(&text)?;
    let qt_required: BTreeSet<String> = (qt.iter())
        .filter_map(|(k, _)| k.strip_prefix("req-").map(str::to_owned))
        .collect();
    if qt_required != ios.required_fields {
        return None;
    }
    let r = ios.r?;
    let (_, qt_r) = qt.iter().rev().find(|(k, _)| k == "r")?;
    let qt_r = dw_uri::ext::remove_percent_encoding(qt_r).unwrap_or_else(|| qt_r.clone());
    (qt_r == r).then_some((r, fallback))
}

/// QR code modules, row-major: `modules[y * size + x]`, `true` = dark.
/// Error correction level L; no quiet zone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QrMatrix {
    pub size: u32,
    pub modules: Vec<bool>,
}

fn non_empty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}

/// Parses `text` for `network` (a directory name) as dash-qt's URI handler
/// does (QT-054, QT-149), except that a URI with a payment request (`r=`)
/// is that request (BIP72), whatever its address.
pub fn parse_payment_uri(network: &str, text: &str) -> Result<UriParse, AppError> {
    let core = parse_network(network)?.core_network();
    if let Some(request) = PaymentRequestLink::of(core, text) {
        return Ok(UriParse::PaymentRequest { request });
    }
    parse_plain_payment_uri(core, text)
}

/// [`parse_payment_uri`] without the payment request: dash-qt's handler.
pub(crate) fn parse_plain_payment_uri(network: Network, text: &str) -> Result<UriParse, AppError> {
    Ok(match plain_uri(network, text) {
        Ok(uri) => UriParse::Accepted { uri },
        Err(e) => UriParse::Rejected {
            reason: match e {
                None => UriRejected::InvalidAmount,
                Some(UriRejection::DoubleSlash) => UriRejected::DoubleSlash,
                Some(UriRejection::NotDashUri) => UriRejected::NotDashUri,
                // An `r=` that is no request (empty, or the readings differ).
                Some(UriRejection::Unparsable | UriRejection::Bip70Unsupported) => {
                    UriRejected::Unparsable
                }
                Some(UriRejection::InvalidAddress(p)) => {
                    UriRejected::InvalidAddress { problem: p.into() }
                }
            },
        },
    })
}

/// dash-qt's handler and then the supply check; `Err(None)` for an amount
/// that is negative or above the maximum supply.
fn plain_uri(network: Network, text: &str) -> Result<PaymentUri, Option<UriRejection>> {
    let r = handle_uri(text, network).map_err(Some)?;
    // dash-qt accepts a negative amount and fails later, at send.
    let amount = u64::try_from(r.amount)
        .ok()
        .filter(|_| r.amount <= MAX_MONEY)
        .ok_or(None)?;
    Ok(PaymentUri {
        address: r.address,
        amount: (amount > 0).then_some(amount),
        label: non_empty(r.label),
        message: non_empty(r.message),
    })
}

/// Writes a `dash:` URI as dash-qt's `formatBitcoinURI` (QT-085). The
/// address is not validated.
pub fn build_payment_uri(
    address: String,
    amount: Option<u64>,
    label: Option<String>,
    message: Option<String>,
    user: Option<String>,
) -> Result<String, AppError> {
    let amount = amount.unwrap_or(0);
    let Some(amount) = i64::try_from(amount).ok().filter(|a| *a <= MAX_MONEY) else {
        return Err(AppError::invalid_argument(format!(
            "amount {amount} is above the maximum supply"
        )));
    };
    let info = SendCoinsRecipient {
        address,
        label: label.unwrap_or_default(),
        message: message.unwrap_or_default(),
        amount,
    };
    Ok(format_request_uri(&info, user.as_deref()))
}

/// Classifies a pasted or scanned destination for `network` (whitespace
/// trimmed; mixed-case bech32 rejected as Core does).
pub fn classify_address(network: &str, text: &str) -> Result<AddressClass, AppError> {
    let network = parse_network(network)?.core_network();
    Ok(match keyio::classify_address(text, network) {
        AddressKind::Core(Destination::PubKeyHash(_)) => AddressClass::Core { script_hash: false },
        AddressKind::Core(Destination::ScriptHash(_)) => AddressClass::Core { script_hash: true },
        AddressKind::Platform(_) => AddressClass::Platform,
        AddressKind::Shielded(_) => AddressClass::Shielded,
        AddressKind::Invalid(e) => AddressClass::Invalid { problem: e.into() },
    })
}

/// The QR module matrix for `text`, as dash-qt encodes it (QT-084: byte
/// mode, ECC L, at most 255 characters).
pub fn qr_matrix(text: &str) -> Result<QrMatrix, AppError> {
    let m = dw_uri::qr::qr_matrix(text).map_err(|e| match e {
        dw_uri::qr::QrError::TooLong { len } => AppError {
            code: UriCode::TooLongForQr.into(),
            message: format!("text is {len} characters; a QR code holds at most 255"),
            data: None,
        },
    })?;
    Ok(QrMatrix {
        size: m.size,
        modules: m.modules,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDR: &str = "XwnLY9Tf7Zsef8gMGL2fhWA9ZmMjt4KPwg";

    #[test]
    fn a_uri_round_trips_and_rejections_are_data() {
        let build = |user: Option<&str>| {
            let (label, user) = (Some("a b".into()), user.map(str::to_owned));
            build_payment_uri(ADDR.into(), Some(150_000_000), label, None, user).unwrap()
        };
        assert_eq!(build(None), format!("dash:{ADDR}?amount=1.50000000&label=a%20b"));
        // The username goes last, and dash-qt's parse ignores it.
        let uri = build(Some("al1ce"));
        assert_eq!(uri, format!("dash:{ADDR}?amount=1.50000000&label=a%20b&user=al1ce"));
        let UriParse::Accepted { uri: parsed } = parse_payment_uri("mainnet", &uri).unwrap()
        else {
            panic!("accepted");
        };
        assert_eq!(parsed.address, ADDR);
        assert_eq!(parsed.amount, Some(150_000_000));
        assert_eq!(parsed.label.as_deref(), Some("a b"));
        assert_eq!(parsed.message, None);

        let reason = |text: String| match parse_payment_uri("mainnet", &text).unwrap() {
            UriParse::Rejected { reason } => reason,
            other => panic!("{other:?}"),
        };
        assert_eq!(reason(format!("dash://{ADDR}")), UriRejected::DoubleSlash);
        assert_eq!(reason(ADDR.into()), UriRejected::NotDashUri);
        assert_eq!(
            reason(format!("dash:{ADDR}?amount=-1")),
            UriRejected::InvalidAmount
        );
        assert_eq!(
            reason(format!("dash:{ADDR}?amount=21000000.00000001")),
            UriRejected::InvalidAmount
        );
    }

    #[test]
    fn the_address_is_checked_against_the_network() {
        match parse_payment_uri("testnet", &format!("dash:{ADDR}")).unwrap() {
            UriParse::Rejected {
                reason: UriRejected::InvalidAddress { .. },
            } => {}
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            classify_address("mainnet", ADDR).unwrap(),
            AddressClass::Core { script_hash: false }
        ));
        assert!(matches!(
            classify_address("testnet", ADDR).unwrap(),
            AddressClass::Invalid { .. }
        ));
        assert_eq!(
            parse_payment_uri("moon", ADDR).unwrap_err().code_str(),
            "invalid_argument"
        );
    }

    #[test]
    fn amounts_above_the_supply_cannot_be_built() {
        let max = MAX_MONEY.unsigned_abs();
        assert!(build_payment_uri(ADDR.into(), Some(max), None, None, None).is_ok());
        assert_eq!(
            build_payment_uri(ADDR.into(), Some(max + 1), None, None, None)
                .unwrap_err()
                .code_str(),
            "invalid_argument"
        );
    }

    #[test]
    fn the_qr_matrix_is_square_and_length_limited() {
        let m = qr_matrix(&format!("dash:{ADDR}")).unwrap();
        assert_eq!(m.modules.len(), (m.size * m.size) as usize);
        assert_eq!(
            qr_matrix(&"x".repeat(256)).unwrap_err().code_str(),
            "uri.too_long_for_qr"
        );
    }

    #[test]
    fn rejections_serialise_with_a_kind() {
        let json = serde_json::to_value(UriParse::Rejected {
            reason: UriRejected::InvalidAddress {
                problem: AddressProblem::Bech32 { detail: "x".into() },
            },
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "rejected",
                "reason": { "kind": "invalidAddress", "problem": { "kind": "bech32", "detail": "x" } }
            })
        );
    }
}
