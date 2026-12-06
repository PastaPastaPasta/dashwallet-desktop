//! The payment protocol's HTTP: GET the `PaymentRequest`, POST the
//! `Payment`, read the `PaymentACK` (BIP71 media types). Both directions
//! use the URL policy (https), a 30-second timeout, at most three
//! redirects (each to a URL the policy allows) and BIP70's 50,000-byte
//! limit on the answer, counted as it streams in.

use std::time::Duration;

use dw_bip70::{ACK_MEDIA_TYPE, MAX_MESSAGE_BYTES, PAYMENT_MEDIA_TYPE, REQUEST_MEDIA_TYPE, UrlPolicy};
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use reqwest::{Client, Response, Url, redirect};

/// The User-Agent the app's other HTTP clients send.
const USER_AGENT: &str = concat!("DashPayDesktop/", env!("CARGO_PKG_VERSION"));
const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FetchFailure {
    /// A URL (or a redirect) the policy refuses.
    Insecure,
    /// No answer: connection, TLS, timeout, too many redirects.
    Unreachable,
    /// An HTTP status outside 2xx.
    Status(u16),
    /// An answer of another media type.
    WrongType,
    TooLarge,
}

#[derive(Clone, Copy)]
pub(crate) struct Transport {
    policy: UrlPolicy,
}

impl Transport {
    pub(crate) fn new(policy: UrlPolicy) -> Transport {
        Transport { policy }
    }

    pub(crate) fn policy(&self) -> UrlPolicy {
        self.policy
    }

    fn client(&self) -> Result<Client, FetchFailure> {
        let policy = self.policy;
        crate::updates::install_crypto_provider();
        Client::builder()
            .user_agent(USER_AGENT)
            .timeout(TIMEOUT)
            // One request each: a Payment is never posted twice by the client.
            .retry(reqwest::retry::never())
            .redirect(redirect::Policy::custom(move |attempt| {
                // `previous` holds the first URL too.
                if attempt.previous().len() > MAX_REDIRECTS {
                    attempt.error("too many redirects")
                } else if policy.check(attempt.url().as_str()).is_err() {
                    attempt.error("a redirect to a URL that is not https")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|_| FetchFailure::Unreachable)
    }

    /// GETs a `PaymentRequest`, with the URL that answered after any
    /// redirects.
    pub(crate) async fn fetch_request(&self, url: &Url) -> Result<(Vec<u8>, Url), FetchFailure> {
        self.policy.check(url.as_str()).map_err(|_| FetchFailure::Insecure)?;
        let response = self
            .client()?
            .get(url.clone())
            .header(ACCEPT, REQUEST_MEDIA_TYPE)
            .send()
            .await
            .map_err(|_| FetchFailure::Unreachable)?;
        let served_by = response.url().clone();
        Ok((read(response, REQUEST_MEDIA_TYPE).await?, served_by))
    }

    /// POSTs a `Payment` and returns the `PaymentACK`'s bytes.
    pub(crate) async fn post_payment(&self, url: &Url, payment: Vec<u8>) -> Result<Vec<u8>, FetchFailure> {
        self.policy.check(url.as_str()).map_err(|_| FetchFailure::Insecure)?;
        let response = self
            .client()?
            .post(url.clone())
            .header(CONTENT_TYPE, PAYMENT_MEDIA_TYPE)
            .header(ACCEPT, ACK_MEDIA_TYPE)
            .body(payment)
            .send()
            .await
            .map_err(|_| FetchFailure::Unreachable)?;
        read(response, ACK_MEDIA_TYPE).await
    }
}

/// The body of a 2xx answer of media type `media_type`, at most
/// `MAX_MESSAGE_BYTES`.
async fn read(mut response: Response, media_type: &str) -> Result<Vec<u8>, FetchFailure> {
    let status = response.status();
    if !status.is_success() {
        return Err(FetchFailure::Status(status.as_u16()));
    }
    let content_type = (response.headers().get(CONTENT_TYPE))
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or_default().trim().to_ascii_lowercase());
    if content_type.as_deref() != Some(media_type) {
        return Err(FetchFailure::WrongType);
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_MESSAGE_BYTES as u64)
    {
        return Err(FetchFailure::TooLarge);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FetchFailure::Unreachable)? {
        if body.len() + chunk.len() > MAX_MESSAGE_BYTES {
            return Err(FetchFailure::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
