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

use super::fail;
use crate::error::AppError;

const PRODUCTION: &str = "https://spend.ctx.com/";
const STAGING: &str = "https://staging.spend.ctx.com/";
const MAX_RESPONSE: usize = 4 * 1024 * 1024;

const CLIENT_ID: &str = "dcg_desktop";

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
pub(super) struct MerchantDetails {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub denominations: Vec<f64>,
    #[serde(default)]
    pub min_cardvalue: Option<f64>,
    #[serde(default)]
    pub max_cardvalue: Option<f64>,
    #[serde(default)]
    pub percent_discount: Option<f64>,
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GiftCardResponse {
    pub id: String,
    pub status: String,
    #[serde(default)]
    pub payment_urls: HashMap<String, String>,
    #[serde(default)]
    pub merchant_name: Option<String>,
    #[serde(default)]
    pub card_number: Option<String>,
    #[serde(default)]
    pub card_pin: Option<String>,
    #[serde(default)]
    pub redeem_url: Option<String>,
    #[serde(default)]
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
        let base = Url::parse(base_str).expect("fixed CTX URL");
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| fail("Could not start the CTX connection."))?;
        Ok(Self { client, base })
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
                "fiatAmount": fiat_amount,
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
        self.get(&["gift-cards", order_id], access).await
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        access: &str,
    ) -> Result<T, AppError> {
        self.request(Method::GET, path, Some(access), None).await
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        access: Option<&str>,
        body: Value,
    ) -> Result<T, AppError> {
        self.request(Method::POST, &[path], access, Some(body))
            .await
    }

    async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &[&str],
        token: Option<&str>,
        body: Option<Value>,
    ) -> Result<T, AppError> {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("fixed CTX URL")
            .pop_if_empty()
            .extend(path);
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
                return Err(fail(
                    "CTX refused access. Sign in again.",
                ));
            }
            s if s.is_success() => {}
            _ => {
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
            payment_crypto_amount: Some("1.5".into()),
            merchant_name: Some("Test".into()),
            card_number: None,
            card_pin: None,
            barcode_url: None,
            redeem_url: None,
            payment_fiat_amount: Some(25.0),
            payment_fiat_currency: Some("USD".into()),
        };
        assert_eq!(
            resp.dash_payment_uri(),
            Some("dash:XtestAddr?amount=1.5")
        );
    }
}
