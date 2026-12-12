//! The app's HTTPS clients (reqwest 0.13, rustls).
//!
//! reqwest verifies servers through the OS (rustls-platform-verifier). On
//! Android that needs a JNI initialisation with the app's context and the
//! verifier's own Java classes in the APK; without them the first request
//! panics ("Expect rustls-platform-verifier to be initialized") and the call
//! never answers. Android takes the bundled Mozilla roots (webpki-roots)
//! instead; desktop and iOS keep the OS verifier.

use reqwest::ClientBuilder;

/// A client builder with the app's TLS.
pub(crate) fn client_builder() -> ClientBuilder {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let builder = reqwest::Client::builder();
    #[cfg(target_os = "android")]
    let builder = match bundled_roots() {
        Some(tls) => builder.tls_backend_preconfigured(tls),
        None => builder,
    };
    builder
}

#[cfg(target_os = "android")]
fn bundled_roots() -> Option<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .ok()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Some(config)
}
