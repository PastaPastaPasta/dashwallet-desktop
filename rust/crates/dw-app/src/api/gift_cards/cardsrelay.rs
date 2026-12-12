//! CardsRelay gift card client (client API v1). Its orders carry a `dash:`
//! payment URI, so callers verify the address and amount as the other
//! providers do. No API key: every request names the app with a public
//! `X-Client-Id`, and a user signs in with a code sent to their email.

use std::collections::HashMap;
use std::time::Duration;

use reqwest::{Client, Method, StatusCode, Url};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::logo;
use crate::error::AppError;

pub(super) const STAGING: &str = "https://api-staging1.cardsrelay.com/";
pub(super) const PRODUCTION: &str = "https://api.cardsrelay.com/";
const CLIENT_ID: &str = "dcg_desktop";
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_ERROR_RESPONSE: usize = 64 * 1024;
/// The most cents one card may cost, as CTX's limit.
pub(super) const MAX_CENTS: u32 = 250_000;

pub(super) const ACCESS_REFUSED: &str = "CardsRelay refused access. Sign in again.";

/// Why a CardsRelay call failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CrError {
    /// No answer, a dropped connection or a timeout: the request may or may
    /// not have reached CardsRelay.
    Unreachable,
    /// 401: CardsRelay refused the token. Only a real refusal is a 401.
    Refused,
    /// 503: a failure on CardsRelay's side; safe to retry.
    Unavailable,
    /// 429, with the seconds to wait.
    RateLimited(u64),
    /// Any other refusal, by its stable code.
    Declined {
        code: String,
        fields: Box<Value>,
        attempts_left: Option<u64>,
        retry_after: Option<u64>,
    },
    /// A body that doesn't parse as the documented shape.
    Malformed,
}

impl CrError {
    pub fn into_app(self) -> AppError {
        let fail = |m: &'static str| AppError::invalid_argument(m);
        match self {
            Self::Unreachable => fail("Could not reach CardsRelay. Try again."),
            Self::Refused => fail(ACCESS_REFUSED),
            Self::Unavailable => fail("CardsRelay is unavailable right now. Try again in a moment."),
            Self::RateLimited(secs) => AppError::invalid_argument(format!(
                "CardsRelay is busy. Try again in {} seconds.",
                secs.clamp(1, 3600)
            )),
            Self::Malformed => fail("CardsRelay returned an unexpected response."),
            Self::Declined { code, fields, attempts_left, .. } => declined(&code, &fields, attempts_left),
        }
    }
}

fn declined(code: &str, fields: &Value, attempts_left: Option<u64>) -> AppError {
    let fail = |m: &'static str| AppError::invalid_argument(m);
    let field = |name: &str| fields.get(name).and_then(Value::as_str).and_then(fiat_cents);
    match code {
        "CODE_INVALID" => match attempts_left {
            Some(left) => AppError::invalid_argument(format!(
                "That code is not right. {left} {} left.",
                if left == 1 { "try" } else { "tries" }
            )),
            None => fail("That code is not right."),
        },
        "CODE_EXPIRED" => fail("That code expired. Ask for a new code."),
        "TOO_MANY_ATTEMPTS" => fail("Too many wrong codes. Ask for a new code."),
        "VALIDATION_ERROR" if fields.get("email").is_some() => fail("Enter a valid email address."),
        "VALIDATION_ERROR" if fields.get("code").is_some() => fail("Enter the 6-digit code from the email."),
        "VALIDATION_ERROR" if fields.get("refundAddress").is_some() => {
            fail("CardsRelay refused this wallet's refund address.")
        }
        "VALIDATION_ERROR" => fail("CardsRelay refused the order details."),
        "AMOUNT_BELOW_LIMIT" => match field("min") {
            Some(min) => AppError::invalid_argument(format!(
                "The amount is below this card's minimum of ${}.",
                super::cents_text(min)
            )),
            None => fail("The amount is below this card's minimum."),
        },
        "AMOUNT_ABOVE_LIMIT" => match field("max") {
            Some(max) => AppError::invalid_argument(format!(
                "The amount is above this card's maximum of ${}.",
                super::cents_text(max)
            )),
            None => fail("The amount is above this card's maximum."),
        },
        "OUT_OF_STOCK" => fail("This card is sold out. Choose another amount."),
        "DENOMINATION_NOT_OFFERED" => fail("This merchant doesn't sell that amount. Choose another amount."),
        "QUANTITY_ABOVE_LIMIT" | "MIXED_CART_NOT_SUPPORTED" => fail("CardsRelay refused the order details."),
        "DAILY_LIMIT_REACHED" => fail("The daily CardsRelay spending limit is reached. Try again tomorrow."),
        "CRYPTO_UNAVAILABLE" => fail("CardsRelay can't take Dash payments right now. Try again later."),
        "MERCHANT_DISABLED" | "MERCHANT_NOT_FOUND" => fail("This CardsRelay merchant is currently unavailable."),
        "ORDER_REFUSED" => fail("CardsRelay declined the order."),
        "ORDER_NOT_FOUND" => fail("CardsRelay has no such order for this account."),
        "IDEMPOTENCY_CONFLICT" => fail("CardsRelay refused a repeated order. Try again."),
        "REQUEST_IN_PROGRESS" => fail("CardsRelay is still creating the order. Try again in a moment."),
        "SERVICE_UNAVAILABLE" => fail("CardsRelay is unavailable right now. Try again in a moment."),
        _ => fail("CardsRelay declined the request. Check the details and try again."),
    }
}

/// Exact cents of a decimal money string ("10", "47.5", "47.50").
pub(super) fn fiat_cents(text: &str) -> Option<u32> {
    u32::try_from(decimal_units(text, 7, 2)?).ok()
}

/// Exact duffs of a DASH amount string with at most 8 decimals.
pub(super) fn dash_duffs(text: &str) -> Option<u64> {
    decimal_units(text, 8, 8)
}

fn decimal_units(text: &str, max_whole: usize, decimals: usize) -> Option<u64> {
    let text = text.trim();
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || whole.len() > max_whole
        || fraction.len() > decimals
        || !whole.bytes().chain(fraction.bytes()).all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let units = whole.parse::<u64>().ok()?.checked_mul(10u64.pow(decimals as u32))?;
    units.checked_add(format!("{fraction:0<decimals$}").parse::<u64>().ok()?)
}

/// A field CardsRelay may send as `null`: read as its default.
fn nullable<'de, D: serde::Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Option::<T>::deserialize(d).map(Option::unwrap_or_default)
}

pub(super) struct CardsRelay {
    client: Client,
    base: Url,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TokenPair {
    pub access_token: Zeroizing<String>,
    pub refresh_token: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Delivery {
    #[serde(rename = "type", default, deserialize_with = "nullable")]
    pub kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatalogEntry {
    pub id: String,
    #[serde(default, deserialize_with = "nullable")]
    pub name: String,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub enabled: bool,
    #[serde(default)]
    pub savings_percentage: Option<i64>,
    #[serde(default)]
    pub delivery: Option<Delivery>,
}

impl CatalogEntry {
    pub fn logo_url(&self) -> Option<Url> {
        self.logo_url.as_deref().and_then(|raw| {
            logo::CARDSRELAY.parse(raw)
        })
    }

    pub fn orderable(&self) -> bool {
        self.enabled
            && !self.name.trim().is_empty()
            && self.currency.as_deref().is_none_or(|c| c.eq_ignore_ascii_case("USD"))
    }

    pub fn delayed(&self) -> bool {
        self.delivery.as_ref().is_some_and(|d| d.kind.eq_ignore_ascii_case("delayed"))
    }
}

#[derive(Deserialize)]
pub(super) struct Band {
    pub bps: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MerchantDetails {
    pub id: String,
    #[serde(default, deserialize_with = "nullable")]
    pub enabled: bool,
    #[serde(default, deserialize_with = "nullable")]
    pub denominations_type: String,
    #[serde(default, deserialize_with = "nullable")]
    pub denominations: Vec<String>,
    #[serde(default)]
    pub savings_percentage: Option<i64>,
    #[serde(default, deserialize_with = "nullable")]
    pub savings_by_denomination: HashMap<String, i64>,
    #[serde(default, deserialize_with = "nullable")]
    pub savings_by_range: Vec<Band>,
    #[serde(default, deserialize_with = "nullable")]
    pub stock: HashMap<String, u32>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Card {
    #[serde(default)]
    pub number: Option<String>,
    #[serde(default)]
    pub pin: Option<String>,
    #[serde(default)]
    pub redeem_url: Option<String>,
    #[serde(default)]
    pub redeem_url_challenge: Option<String>,
    #[serde(default)]
    pub barcode_value: Option<String>,
    #[serde(default)]
    pub barcode_format: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Refund {
    #[serde(default)]
    pub tx_id: Option<String>,
    #[serde(default)]
    pub crypto_amount: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PartialRefund {
    #[serde(default, deserialize_with = "nullable")]
    pub cards_refunded: u32,
    #[serde(default, deserialize_with = "nullable")]
    pub status: String,
    #[serde(default)]
    pub tx_id: Option<String>,
    #[serde(default)]
    pub crypto_amount: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OrderResponse {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub payment_fiat_amount: Option<String>,
    #[serde(default)]
    pub payment_fiat_currency: Option<String>,
    #[serde(default)]
    pub savings: Option<i64>,
    #[serde(default, deserialize_with = "nullable")]
    pub payment_urls: HashMap<String, String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub refund_address: Option<String>,
    #[serde(default)]
    pub cards: Option<Vec<Card>>,
    #[serde(default)]
    pub refund: Option<Refund>,
    #[serde(default)]
    pub partial_refund: Option<PartialRefund>,
}

impl OrderResponse {
    pub fn dash_payment_uri(&self) -> Option<&str> {
        self.payment_urls.get("DASH.DASH").map(String::as_str)
    }

    /// The UNIX second `expiresAt` names, when it parses.
    pub fn expires_at_secs(&self) -> Option<u64> {
        let raw = self.expires_at.as_deref()?;
        let at = time::OffsetDateTime::parse(raw.trim(), &time::format_description::well_known::Rfc3339).ok()?;
        u64::try_from(at.unix_timestamp()).ok()
    }
}

impl CardsRelay {
    pub fn at(base: Url) -> Result<Self, AppError> {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| AppError::invalid_argument("Could not start the CardsRelay connection."))?;
        Ok(Self { client, base })
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub async fn login(&self, email: &str) -> Result<(), CrError> {
        let _: Value = self.send(Method::POST, &["login"], None, None, Some(json!({ "email": email }))).await?;
        Ok(())
    }

    pub async fn verify_email(&self, email: &str, code: &str) -> Result<TokenPair, CrError> {
        self.send(Method::POST, &["verify-email"], None, None, Some(json!({ "email": email, "code": code })))
            .await
    }

    pub async fn refresh_token(&self, refresh: &str) -> Result<TokenPair, CrError> {
        self.send(Method::POST, &["refresh-token"], None, None, Some(json!({ "refreshToken": refresh })))
            .await
    }

    /// The catalogue's entries that parse; one malformed entry is skipped.
    pub async fn catalog(&self) -> Result<Vec<CatalogEntry>, CrError> {
        let entries: Vec<Value> = self.send(Method::GET, &["catalog"], None, None, None).await?;
        Ok(entries.into_iter().filter_map(|e| serde_json::from_value(e).ok()).collect())
    }

    pub async fn merchant(&self, id: &str) -> Result<MerchantDetails, CrError> {
        let details: MerchantDetails = self.send(Method::GET, &["merchants", id], None, None, None).await?;
        if details.id != id {
            return Err(CrError::Malformed);
        }
        Ok(details)
    }

    pub async fn create_order(
        &self,
        access: &str,
        idempotency_key: &str,
        merchant_id: &str,
        cents: u32,
        refund_address: &str,
    ) -> Result<OrderResponse, CrError> {
        let body = json!({
            "merchantId": merchant_id,
            "fiatCurrency": "USD",
            "cryptoCurrency": "DASH",
            "fiatAmount": super::cents_text(cents),
            "refundAddress": refund_address,
        });
        self.send(Method::POST, &["gift-cards"], Some(access), Some(idempotency_key), Some(body))
            .await
    }

    pub async fn order(&self, access: &str, id: &str) -> Result<OrderResponse, CrError> {
        let order: OrderResponse = self.send(Method::GET, &["gift-cards", id], Some(access), None, None).await?;
        if order.id != id {
            return Err(CrError::Malformed);
        }
        Ok(order)
    }

    async fn send<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &[&str],
        token: Option<&str>,
        idempotency_key: Option<&str>,
        body: Option<Value>,
    ) -> Result<T, CrError> {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|_| CrError::Malformed)?
            .pop_if_empty()
            .extend(path);
        let mut req = self
            .client
            .request(method, url)
            .header("X-Client-Id", CLIENT_ID)
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if let Some(key) = idempotency_key {
            req = req.header("Idempotency-Key", key);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let mut resp = req.send().await.map_err(|_| CrError::Unreachable)?;
        let status = resp.status();
        let limit = if status.is_success() { MAX_RESPONSE } else { MAX_ERROR_RESPONSE };
        let mut bytes = Zeroizing::new(Vec::new());
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if bytes.len().saturating_add(chunk.len()) > limit {
                        if status.is_success() {
                            return Err(CrError::Malformed);
                        }
                        break;
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(_) if status.is_success() => return Err(CrError::Unreachable),
                Err(_) => break,
            }
        }
        if status.is_success() {
            return serde_json::from_slice(&bytes).map_err(|_| CrError::Malformed);
        }
        Err(error_of(status, &bytes))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    #[serde(default)]
    code: String,
    #[serde(default)]
    fields: Value,
    #[serde(default)]
    retry_after: Option<u64>,
    #[serde(default)]
    attempts_left: Option<u64>,
}

fn error_of(status: StatusCode, bytes: &[u8]) -> CrError {
    let body: Option<ErrorBody> = serde_json::from_slice(bytes).ok();
    match status {
        StatusCode::UNAUTHORIZED => CrError::Refused,
        StatusCode::SERVICE_UNAVAILABLE => CrError::Unavailable,
        StatusCode::TOO_MANY_REQUESTS => {
            CrError::RateLimited(body.and_then(|b| b.retry_after).unwrap_or(5))
        }
        s if s.is_server_error() => CrError::Unavailable,
        _ => match body.filter(|b| !b.code.is_empty()) {
            Some(b) => CrError::Declined {
                code: b.code.chars().filter(|c| c.is_ascii_uppercase() || *c == '_').take(64).collect(),
                fields: Box::new(b.fields),
                attempts_left: b.attempts_left,
                retry_after: b.retry_after,
            },
            None if status == StatusCode::NOT_FOUND => CrError::Declined {
                code: "NOT_FOUND".into(),
                fields: Box::default(),
                attempts_left: None,
                retry_after: None,
            },
            None => CrError::Malformed,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_strings_parse_exactly() {
        assert_eq!(fiat_cents("10"), Some(1000));
        assert_eq!(fiat_cents("47.5"), Some(4750));
        assert_eq!(fiat_cents("52.50"), Some(5250));
        assert_eq!(fiat_cents("0.01"), Some(1));
        assert_eq!(fiat_cents("1.234"), None);
        assert_eq!(fiat_cents("-1"), None);
        assert_eq!(fiat_cents(""), None);
        assert_eq!(dash_duffs("1.2345"), Some(123_450_000));
        assert_eq!(dash_duffs("0.4999"), Some(49_990_000));
        assert_eq!(dash_duffs("0.123456789"), None);
        assert_eq!(dash_duffs("1e3"), None);
    }

    #[test]
    fn errors_follow_the_status_and_code() {
        assert_eq!(error_of(StatusCode::UNAUTHORIZED, br#"{"code":"AUTH_INVALID"}"#), CrError::Refused);
        assert_eq!(error_of(StatusCode::SERVICE_UNAVAILABLE, b""), CrError::Unavailable);
        assert_eq!(
            error_of(StatusCode::TOO_MANY_REQUESTS, br#"{"code":"RATE_LIMITED","retryAfter":12}"#),
            CrError::RateLimited(12)
        );
        let invalid = error_of(StatusCode::BAD_REQUEST, br#"{"code":"CODE_INVALID","attemptsLeft":2}"#);
        assert!(matches!(&invalid, CrError::Declined { code, .. } if code == "CODE_INVALID"));
        assert_eq!(invalid.into_app().message, "That code is not right. 2 tries left.");
        let low = error_of(
            StatusCode::UNPROCESSABLE_ENTITY,
            br#"{"code":"AMOUNT_BELOW_LIMIT","fields":{"fiatAmount":"1.00","min":"5.00","max":"200.00"}}"#,
        );
        assert_eq!(low.into_app().message, "The amount is below this card's minimum of $5.00.");
        assert_eq!(error_of(StatusCode::NOT_FOUND, b"<html></html>"), CrError::Declined {
            code: "NOT_FOUND".into(),
            fields: Box::default(),
            attempts_left: None,
            retry_after: None,
        });
        assert_eq!(error_of(StatusCode::BAD_REQUEST, b"oops"), CrError::Malformed);
    }

    #[test]
    fn an_order_reads_its_expiry_and_invoice() {
        let order: OrderResponse = serde_json::from_str(
            r#"{"id":"0b8f","status":"unpaid","paymentCryptoAmount":"1.2345","paymentFiatAmount":"47.50",
            "savings":500,"paymentUrls":{"DASH.DASH":"dash:yXXX?amount=1.2345"},
            "expiresAt":"2026-11-18T15:30:00Z","refundAddress":"yXXX"}"#,
        )
        .unwrap();
        assert_eq!(order.dash_payment_uri(), Some("dash:yXXX?amount=1.2345"));
        assert_eq!(order.expires_at_secs(), Some(1_795_015_800));
        assert_eq!(order.savings, Some(500));
    }

    #[test]
    fn catalog_logos_come_only_from_cardsrelay_hosts() {
        let entry = |url: &str| CatalogEntry {
            id: "x-fixed".into(),
            name: "X".into(),
            mode: None,
            logo_url: Some(url.into()),
            currency: Some("USD".into()),
            enabled: true,
            savings_percentage: None,
            delivery: None,
        };
        assert!(entry("https://ops.cardsrelay.com/files/a.png").logo_url().is_some());
        assert!(entry("https://cdn.reloadly.com/giftcards/a.jpeg").logo_url().is_none());
        assert!(entry("https://evil.example/files/a.png").logo_url().is_none());
        assert!(entry("http://ops.cardsrelay.com/files/a.png").logo_url().is_none());
        assert!(entry("https://assets.cardsrelay.com/files/brand-images/a.jpg").logo_url().is_some());
        assert!(entry("https://assets.cardsrelay.com/a.png").logo_url().is_some());
        assert!(entry("http://assets.cardsrelay.com/a.png").logo_url().is_none());
        assert!(entry("https://assets.cardsrelay.com:8443/a.png").logo_url().is_none());
        assert!(entry("https://ops.cardsrelay.com/a.png").logo_url().is_none());
        assert!(entry("https://cdn.cardsrelay.com/files/a.png").logo_url().is_none());
    }
}
