//! The payment protocol's HTTP: GET the `PaymentRequest`, POST the
//! `Payment`, read the `PaymentACK` (BIP71 media types). Both directions
//! use the URL policy (https), a 30-second timeout and BIP70's 50,000-byte
//! limit on the answer, counted as it streams in. The GET follows at most
//! three redirects, each to a URL the policy allows; the POST follows none,
//! so the `Payment` (and its refund address) goes to the payment URL only.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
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
    /// A URL the policy refuses.
    Insecure,
    /// No answer: no connection, TLS failed, or no response in time.
    Unreachable,
    /// The server answered with a redirect: one not followed (to a URL the
    /// policy refuses, one too many, or any on the POST), or one followed
    /// to a server that did not answer.
    Redirect,
    /// An HTTP status outside 2xx.
    Status(u16),
    /// An answer of another media type.
    WrongType,
    TooLarge,
    /// A 2xx answer whose body broke off.
    Interrupted,
}

impl FetchFailure {
    /// The server never answered: the only failure after which a link's
    /// own address may be offered.
    pub(crate) fn unanswered(&self) -> bool {
        *self == FetchFailure::Unreachable
    }

    fn of_send(e: &reqwest::Error, redirected: bool) -> FetchFailure {
        match e.is_redirect() || redirected {
            true => FetchFailure::Redirect,
            false => FetchFailure::Unreachable,
        }
    }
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

    /// A client following redirects only when given `redirected`, which it
    /// sets on the first redirect it is answered with.
    fn client(&self, redirected: Option<Arc<AtomicBool>>) -> Result<Client, FetchFailure> {
        let policy = self.policy;
        crate::updates::install_crypto_provider();
        let redirects = match redirected {
            Some(redirected) => redirect::Policy::custom(move |attempt| {
                redirected.store(true, Ordering::Relaxed);
                // `previous` holds the first URL too.
                if attempt.previous().len() > MAX_REDIRECTS {
                    attempt.error("too many redirects")
                } else if policy.check(attempt.url().as_str()).is_err() {
                    attempt.error("a redirect to a URL that is not https")
                } else {
                    attempt.follow()
                }
            }),
            None => redirect::Policy::none(),
        };
        crate::https::client_builder()
            .user_agent(USER_AGENT)
            .timeout(TIMEOUT)
            // One request each: a Payment is never posted twice by the client.
            .retry(reqwest::retry::never())
            .redirect(redirects)
            .build()
            .map_err(|_| FetchFailure::Unreachable)
    }

    /// GETs a `PaymentRequest`, with the URL that answered after any
    /// redirects.
    pub(crate) async fn fetch_request(&self, url: &Url) -> Result<(Vec<u8>, Url), FetchFailure> {
        self.policy.check(url.as_str()).map_err(|_| FetchFailure::Insecure)?;
        let redirected = Arc::new(AtomicBool::new(false));
        let response = self
            .client(Some(Arc::clone(&redirected)))?
            .get(url.clone())
            .header(ACCEPT, REQUEST_MEDIA_TYPE)
            .send()
            .await
            .map_err(|e| FetchFailure::of_send(&e, redirected.load(Ordering::Relaxed)))?;
        let served_by = response.url().clone();
        Ok((read(response, REQUEST_MEDIA_TYPE).await?, served_by))
    }

    /// POSTs a `Payment` and returns the `PaymentACK`'s bytes. A redirect
    /// is not followed (it reads as `Redirect`): the `Payment` is not sent
    /// on to a URL the request did not name.
    pub(crate) async fn post_payment(&self, url: &Url, payment: Vec<u8>) -> Result<Vec<u8>, FetchFailure> {
        self.policy.check(url.as_str()).map_err(|_| FetchFailure::Insecure)?;
        let response = self
            .client(None)?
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
        return Err(match status.is_redirection() {
            true => FetchFailure::Redirect,
            false => FetchFailure::Status(status.as_u16()),
        });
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
    while let Some(chunk) = response.chunk().await.map_err(|_| FetchFailure::Interrupted)? {
        if body.len() + chunk.len() > MAX_MESSAGE_BYTES {
            return Err(FetchFailure::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
