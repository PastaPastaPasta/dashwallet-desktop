//! CTX DashSpend gift card client.
//!
//! CTX is deliberately kept separate from PiggyCards. Its orders carry a
//! `dash:` payment URI, so callers verify the address and amount the same
//! way the PiggyCards flow does.

use std::collections::HashMap;
use std::time::Duration;

use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{CtxMerchant, fail, logo};
use crate::error::AppError;

const PRODUCTION: &str = "https://spend.ctx.com/";
const STAGING: &str = "https://staging.spend.ctx.com/";
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_ERROR_RESPONSE: usize = 64 * 1024;
const MAX_ERROR_LEN: usize = 160;
const MAX_MERCHANT_PAGES: usize = 5;

const CLIENT_ID: &str = "dcg_ios";
pub(super) const ACCESS_REFUSED: &str = "CTX refused access. Sign in again.";

fn default_true() -> bool {
    true
}

fn opt_f64_or_string<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val: Option<Value> = Option::deserialize(deserializer)?;
    Ok(val.and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }))
}

pub(super) fn f64_to_exact_cents(f: f64) -> Option<u32> {
    if !f.is_finite() || f <= 0.0 {
        return None;
    }
    let cents = (f * 100.0).round();
    ((1.0..=250_000.0).contains(&cents) && (cents / 100.0 - f).abs() < 0.000_001)
        .then_some(cents as u32)
}

fn value_to_cents(v: &Value) -> Option<u32> {
    let f = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    f64_to_exact_cents(f)
}

pub(in crate::api) struct Ctx {
    client: Client,
    base: Url,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct TokenPair {
    pub access_token: Zeroizing<String>,
    pub refresh_token: Zeroizing<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MerchantsPage {
    #[serde(default)]
    pagination: Option<Pagination>,
    #[serde(default)]
    result: Vec<MerchantDetails>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pagination {
    #[serde(default)]
    pages: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct MerchantDetails {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub currency: String,
    #[serde(default)]
    pub denominations: Vec<Value>,
    #[serde(default)]
    pub denomination_values: Vec<Value>,
    #[serde(default)]
    pub denominations_type: Option<String>,
    #[serde(default)]
    pub denomination_type: Option<String>,
    #[serde(default)]
    pub min_cardvalue: Option<f64>,
    #[serde(default)]
    pub max_cardvalue: Option<f64>,
    #[serde(default)]
    pub savings_percentage: Option<i64>,
    #[serde(default)]
    pub user_discount: Option<i64>,
    #[serde(default)]
    pub percent_discount: Option<f64>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub logo_tile_url: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl MerchantDetails {
    pub fn to_ctx_merchant(&self) -> (CtxMerchant, Option<Url>) {
        let raw_denoms = if !self.denominations.is_empty() {
            &self.denominations
        } else {
            &self.denomination_values
        };
        let parsed: Vec<u32> = raw_denoms.iter().filter_map(value_to_cents).collect();
        let dtype = self
            .denominations_type
            .as_deref()
            .or(self.denomination_type.as_deref())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        let (values, min, max, whole_dollars_only) = if dtype == "min-max" || dtype == "min-max-major" {
            let whole = dtype == "min-max-major";
            let min = parsed.first().copied();
            let max = parsed.get(1).copied();
            if let Some((lo, hi)) = min.zip(max).filter(|(lo, hi)| lo <= hi) {
                (Vec::new(), Some(lo), Some(hi), whole)
            } else {
                (Vec::new(), None, None, whole)
            }
        } else if let Some((lo, hi)) = self
            .min_cardvalue
            .and_then(|v| value_to_cents(&Value::from(v)))
            .zip(self.max_cardvalue.and_then(|v| value_to_cents(&Value::from(v))))
            .filter(|(lo, hi)| lo <= hi)
        {
            (Vec::new(), Some(lo), Some(hi), false)
        } else {
            let mut vals = parsed;
            vals.sort_unstable();
            vals.dedup();
            (vals, None, None, false)
        };

        let discount_bps = self
            .savings_percentage
            .or(self.user_discount)
            .map(|bps| bps.clamp(0, 9_999) as u32)
            .or_else(|| {
                self.percent_discount
                    .filter(|d| d.is_finite() && *d > 0.0)
                    .map(|d| (d * 100.0).round().clamp(0.0, 9_999.0) as u32)
            })
            .unwrap_or(0);

        // Prefer `logoUrl` (live S3 returns 200 PNG; `logoTileUrl` /320 returns 403).
        let logo_url = self
            .logo_url
            .as_deref()
            .and_then(|u| logo::CTX.parse(u))
            .or_else(|| self.logo_tile_url.as_deref().and_then(|u| logo::CTX.parse(u)));

        let merchant = CtxMerchant {
            id: self.id.clone(),
            name: self.name.clone(),
            values,
            min,
            max,
            whole_dollars_only,
            discount_bps,
            has_logo: logo_url.is_some(),
        };
        (merchant, logo_url)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::api) struct GiftCardResponse {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub payment_urls: HashMap<String, String>,
    #[serde(default)]
    pub merchant_name: Option<String>,
    #[serde(default, alias = "number")]
    pub card_number: Option<String>,
    #[serde(default, alias = "pin")]
    pub card_pin: Option<String>,
    #[serde(default)]
    pub redeem_url: Option<String>,
    #[serde(default, deserialize_with = "super::lenient_barcode_field")]
    pub barcode_type: Option<String>,
    #[serde(default, deserialize_with = "super::lenient_barcode_field")]
    pub barcode_content: Option<String>,
    /// The code CTX's redeem page asks for, beside `redeem_url`.
    #[serde(default, deserialize_with = "super::lenient_barcode_field")]
    pub redeem_url_challenge: Option<String>,
    #[serde(default, deserialize_with = "opt_f64_or_string")]
    pub payment_fiat_amount: Option<f64>,
}

impl GiftCardResponse {
    pub fn dash_payment_uri(&self) -> Option<&str> {
        self.payment_urls.get("DASH.DASH").map(|s| s.as_str())
    }
}

impl Ctx {
    pub fn new(staging: bool) -> Result<Self, AppError> {
        let base_str = if staging { STAGING } else { PRODUCTION };
        Self::at(Url::parse(base_str).expect("fixed CTX URL"))
    }

    pub(super) fn at(base: Url) -> Result<Self, AppError> {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| fail("Could not start the CTX connection."))?;
        Ok(Self { client, base })
    }

    pub fn client(&self) -> &Client {
        &self.client
    }

    pub async fn login(&self, email: &str) -> Result<(), AppError> {
        let _: Value = self
            .post("login", None, json!({ "email": email }))
            .await?;
        Ok(())
    }

    pub async fn verify_email(
        &self,
        email: &str,
        code: &str,
    ) -> Result<TokenPair, AppError> {
        self.post(
            "verify-email",
            None,
            json!({ "email": email, "code": code }),
        )
        .await
    }

    pub async fn refresh_token(
        &self,
        refresh: &str,
    ) -> Result<TokenPair, AppError> {
        self.post(
            "refresh-token",
            None,
            json!({ "refreshToken": refresh }),
        )
        .await
    }

    pub async fn merchants(&self) -> Result<Vec<MerchantDetails>, AppError> {
        let mut all = Vec::new();
        for page in 1..=MAX_MERCHANT_PAGES {
            let page_str = page.to_string();
            let resp: MerchantsPage = self
                .request(
                    Method::GET,
                    &["merchants"],
                    &[
                        ("country", "US"),
                        ("status", "enabled"),
                        ("perPage", "1000"),
                        ("page", &page_str),
                    ],
                    None,
                    None,
                )
                .await?;
            let total_pages = resp.pagination.map(|p| p.pages).unwrap_or(1);
            all.extend(resp.result.into_iter().filter(|m| {
                m.enabled
                    && !m.name.trim().is_empty()
                    && (m.currency.is_empty() || m.currency.eq_ignore_ascii_case("USD"))
            }));
            if page >= total_pages {
                break;
            }
        }
        Ok(all)
    }

    pub async fn merchant(
        &self,
        merchant_id: &str,
        access: &str,
    ) -> Result<MerchantDetails, AppError> {
        self.get(&["merchants", merchant_id], access).await
    }

    pub async fn purchase(
        &self,
        access: &str,
        merchant_id: &str,
        fiat_amount: f64,
        fiat_currency: &str,
    ) -> Result<GiftCardResponse, AppError> {
        self.post(
            "gift-cards",
            Some(access),
            json!({
                "cryptoCurrency": "DASH",
                "fiatCurrency": fiat_currency,
                "fiatAmount": format!("{fiat_amount:.2}"),
                "merchantId": merchant_id,
            }),
        )
        .await
    }

    pub async fn order_status(
        &self,
        order_id: &str,
        access: &str,
    ) -> Result<GiftCardResponse, AppError> {
        let data: GiftCardResponse = self.get(&["gift-cards", order_id], access).await?;
        if data.id != order_id {
            return Err(fail("CTX returned details for a different gift card order."));
        }
        Ok(data)
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        access: &str,
    ) -> Result<T, AppError> {
        self.request(Method::GET, path, &[], Some(access), None).await
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        access: Option<&str>,
        body: Value,
    ) -> Result<T, AppError> {
        self.request(Method::POST, &[path], &[], access, Some(body))
            .await
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, &str)],
        token: Option<&str>,
        body: Option<Value>,
    ) -> Result<T, AppError> {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("fixed CTX URL")
            .pop_if_empty()
            .extend(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let unreachable = || fail("Could not reach CTX. Try again.");
        let mut req = self
            .client
            .request(method, url)
            .header("X-Client-Id", CLIENT_ID)
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let mut resp = req.send().await.map_err(|_| unreachable())?;
        match resp.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(fail(ACCESS_REFUSED));
            }
            s if s.is_success() => {}
            _ if matches!(path, ["login"] | ["verify-email"] | ["refresh-token"]) => {
                return Err(fail(
                    "CTX could not sign in. Check the details and try again.",
                ));
            }
            _ => {
                let mut err_bytes = Vec::new();
                while let Ok(Some(chunk)) = resp.chunk().await {
                    let room = MAX_ERROR_RESPONSE.saturating_sub(err_bytes.len());
                    if room == 0 {
                        break;
                    }
                    err_bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
                }
                if let Some(detail) = extract_ctx_error(&err_bytes) {
                    return Err(AppError::invalid_argument(format!(
                        "CTX declined the request ({detail})."
                    )));
                }
                return Err(fail(
                    "CTX declined the request. Check the details and try again.",
                ));
            }
        }
        let mut bytes = Zeroizing::new(Vec::new());
        while let Some(chunk) = resp.chunk().await.map_err(|_| unreachable())? {
            if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE {
                return Err(fail("CTX returned an oversized response."));
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes)
            .map_err(|_| fail("CTX returned an unexpected response."))
    }
}

fn sanitize_error_text(raw: &str) -> Option<String> {
    let collapsed: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_ERROR_LEN)
        .collect();
    let trimmed = collapsed.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn extract_ctx_error(bytes: &[u8]) -> Option<String> {
    let val: Value = serde_json::from_slice(bytes).ok()?;
    let obj = val.as_object()?;
    let code = obj
        .get("error")
        .and_then(Value::as_str)
        .and_then(sanitize_error_text);
    let message = obj
        .get("message")
        .and_then(Value::as_str)
        .and_then(sanitize_error_text);
    if let Some(detail) = match (code, message) {
        (Some(c), Some(m)) if !m.eq_ignore_ascii_case(&c) => Some(format!("{c}: {m}")),
        (Some(c), _) => Some(c),
        (None, Some(m)) => Some(m),
        (None, None) => None,
    } {
        return sanitize_error_text(&detail);
    }
    let first = obj.get("errors")?.as_array()?.first()?.as_object()?;
    let err_id = first
        .get("id")
        .and_then(Value::as_str)
        .and_then(sanitize_error_text);
    let err_msg = first
        .get("message")
        .and_then(Value::as_str)
        .and_then(sanitize_error_text);
    match (err_id, err_msg) {
        (Some(id), Some(m)) if !m.eq_ignore_ascii_case(&id) => {
            sanitize_error_text(&format!("{id}: {m}"))
        }
        (Some(id), _) => Some(id),
        (None, Some(m)) => Some(m),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_are_https_and_under_ctx_hosts() {
        for staging in [false, true] {
            let base_str = if staging { STAGING } else { PRODUCTION };
            let base = Url::parse(base_str).unwrap();
            let mut url = base.clone();
            url.path_segments_mut()
                .unwrap()
                .pop_if_empty()
                .extend(&["gift-cards"]);
            assert_eq!(url.scheme(), "https");
            assert!(url.host_str().unwrap().ends_with("ctx.com"));
            assert!(url.path().ends_with("/gift-cards"));
        }
    }

    #[test]
    fn dash_payment_uri_from_payment_urls() {
        let resp = GiftCardResponse {
            id: "test-123".into(),
            status: "unpaid".into(),
            payment_urls: [("DASH.DASH".into(), "dash:XtestAddr?amount=1.5".into())]
                .into_iter()
                .collect(),
            merchant_name: Some("Test".into()),
            card_number: None,
            card_pin: None,
            barcode_type: None,
            barcode_content: None,
            redeem_url_challenge: None,
            redeem_url: None,
            payment_fiat_amount: Some(25.0),
        };
        assert_eq!(
            resp.dash_payment_uri(),
            Some("dash:XtestAddr?amount=1.5")
        );
    }

    #[test]
    fn merchant_details_parses_live_ctx_formats() {
        let range_json = r#"{
            "id": "m-1",
            "name": "Amazon",
            "enabled": true,
            "currency": "USD",
            "denominationsType": "min-max",
            "denominations": ["5.00", "2000.00"],
            "savingsPercentage": 678,
            "logoUrl": "https://ctx-spend.s3.us-west-2.amazonaws.com/0/abc",
            "logoTileUrl": "https://ctx-spend.s3.us-west-2.amazonaws.com/0/abc/320"
        }"#;
        let details: MerchantDetails = serde_json::from_str(range_json).unwrap();
        let (m, logo) = details.to_ctx_merchant();
        assert_eq!(m.min, Some(500));
        assert_eq!(m.max, Some(200_000));
        assert!(!m.whole_dollars_only);
        assert_eq!(m.discount_bps, 678);
        assert!(m.has_logo);
        assert_eq!(
            logo.unwrap().as_str(),
            "https://ctx-spend.s3.us-west-2.amazonaws.com/0/abc"
        );

        let major_json = r#"{
            "id": "m-2",
            "name": "76",
            "enabled": true,
            "denominationsType": "min-max-major",
            "denominations": ["5", "500"],
            "userDiscount": 50
        }"#;
        let details: MerchantDetails = serde_json::from_str(major_json).unwrap();
        let (m, _) = details.to_ctx_merchant();
        assert_eq!(m.min, Some(500));
        assert_eq!(m.max, Some(50_000));
        assert!(m.whole_dollars_only);
        assert_eq!(m.discount_bps, 50);

        let fixed_json = r#"{
            "id": "m-3",
            "name": "PetSupplies",
            "enabled": true,
            "denominationsType": "fixed",
            "denominations": ["25.00", "50.00"],
            "savingsPercentage": 790
        }"#;
        let details: MerchantDetails = serde_json::from_str(fixed_json).unwrap();
        let (m, _) = details.to_ctx_merchant();
        assert_eq!(m.values, vec![2500, 5000]);
        assert_eq!(m.min, None);
        assert_eq!(m.max, None);
        assert_eq!(m.discount_bps, 790);
    }

    #[test]
    fn gift_card_response_deserializes_live_ctx_aliases() {
        let live = r#"{
            "id": "ord-1",
            "status": "fulfilled",
            "number": "CARD-999",
            "pin": "4321",
            "paymentFiatAmount": "25.00",
            "paymentUrls": { "DASH.DASH": "dash:XtestAddr?amount=0.5" }
        }"#;
        let resp: GiftCardResponse = serde_json::from_str(live).unwrap();
        assert_eq!(resp.card_number.as_deref(), Some("CARD-999"));
        assert_eq!(resp.card_pin.as_deref(), Some("4321"));
        assert_eq!(resp.payment_fiat_amount, Some(25.0));
    }

    #[test]
    fn gift_card_response_reads_the_barcode() {
        let live = r#"{"id": "ord-2", "status": "fulfilled", "number": "6006", "barcodeType": "code128",
            "barcodeContent": "60064912", "barcodeUrl": "https://example.invalid/b.png"}"#;
        let resp: GiftCardResponse = serde_json::from_str(live).unwrap();
        assert_eq!(resp.barcode_type.as_deref(), Some("code128"));
        assert_eq!(resp.barcode_content.as_deref(), Some("60064912"));

        let odd = r#"{"id": "ord-3", "status": "fulfilled", "number": "6006", "barcodeType": {"kind": 1},
            "barcodeContent": 6006491234, "paymentUrls": {"DASH.DASH": "dash:Xabc?amount=0.1"}}"#;
        let resp: GiftCardResponse = serde_json::from_str(odd).unwrap();
        assert_eq!(resp.barcode_type, None);
        assert_eq!(resp.barcode_content.as_deref(), Some("6006491234"));
        assert_eq!(resp.dash_payment_uri(), Some("dash:Xabc?amount=0.1"));

        for inexact in ["60064912345678901234", "1000.0"] {
            let json = format!(r#"{{"id": "ord-4", "status": "fulfilled", "barcodeContent": {inexact}}}"#);
            let resp: GiftCardResponse = serde_json::from_str(&json).unwrap();
            assert_eq!(resp.barcode_content, None, "{inexact} is not drawn as a rounded number");
        }
    }

    #[test]
    fn extract_ctx_error_parses_live_and_list_formats() {
        let live = br#"{"error":"ErrClientIdInvalid","message":"client id invalid"}"#;
        assert_eq!(
            extract_ctx_error(live).as_deref(),
            Some("ErrClientIdInvalid: client id invalid")
        );

        let list = br#"{"errors":[{"id":"limit","message":"Daily limit reached"}]}"#;
        assert_eq!(
            extract_ctx_error(list).as_deref(),
            Some("limit: Daily limit reached")
        );

        assert_eq!(extract_ctx_error(b"<html>502 Bad Gateway</html>"), None);
    }
}
