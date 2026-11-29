//! CTX DashSpend transport primitives.
//!
//! CTX is deliberately kept separate from PiggyCards. Its orders return a
//! BIP70 request, so callers must pass that request through the wallet's
//! payment-protocol verifier before signing or broadcasting.

use reqwest::Url;

/// Production and staging CTX hosts.
pub const PRODUCTION: &str = "https://spend.ctx.com/";
pub const STAGING: &str = "https://staging.spend.ctx.com/";

/// The desktop client identifier is supplied by the integration owner. An
/// empty value keeps the integration unavailable until credentials are issued.
pub const CLIENT_ID: &str = "";

pub fn endpoint(staging: bool, path: &str) -> Result<Url, url::ParseError> {
    let base = if staging { STAGING } else { PRODUCTION };
    let mut url = Url::parse(base)?;
    url.path_segments_mut().expect("fixed CTX URL").extend(path.split('/').filter(|s| !s.is_empty()));
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_are_https_and_under_ctx_hosts() {
        for staging in [false, true] {
            let url = endpoint(staging, "gift-cards").unwrap();
            assert_eq!(url.scheme(), "https");
            assert!(url.domain().unwrap().ends_with("ctx.com"));
            assert_eq!(url.path(), "/gift-cards");
        }
    }
}
