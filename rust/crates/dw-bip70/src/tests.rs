use std::str::FromStr;

use dashcore::{Address, Network};
use prost::Message;
use rcgen::{
    CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, PKCS_RSA_SHA256, date_time_ymd,
};
use rsa::pkcs8::EncodePrivateKey;
use rsa::signature::{SignatureEncoding, Signer};
use rustls_pki_types::PrivatePkcs8KeyDer;

use super::*;
use crate::testkit::{NOW, TestPki, details, unsigned};

const MAIN_A: &str = "XwnLY9Tf7Zsef8gMGL2fhWA9ZmMjt4KPwg";
const MAIN_B: &str = "7gnwGHt17heGpG9Crfeh4KGpYNFugPhJdh";
const TEST_A: &str = "yeRZBWYfeNE4yVUHV4ZLs83Ppn9aMRH57A";

fn addr(s: &str, network: Network) -> Address {
    Address::from_str(s)
        .unwrap()
        .require_network(network)
        .unwrap()
}

fn checks<'a>(network: Network, anchors: &'a [TrustAnchor<'a>]) -> Checks<'a> {
    Checks {
        network,
        now: NOW,
        anchors,
        urls: UrlPolicy::HttpsOnly,
    }
}

fn two_outputs() -> PaymentDetails {
    let (a, b) = (
        addr(MAIN_A, Network::Mainnet),
        addr(MAIN_B, Network::Mainnet),
    );
    details(
        "main",
        &[(&a, 150_000), (&b, 2_000)],
        Some(NOW + 900),
        Some("https://pay.merchant.example/ack"),
    )
}

#[test]
fn a_signed_request_with_a_good_chain_verifies() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let v = verify_request(
        &pki.sign(&two_outputs()),
        &checks(Network::Mainnet, &anchors),
    )
    .unwrap();
    assert_eq!(
        v.merchant,
        Merchant::Verified {
            name: "Sticker Shop Ltd".into()
        }
    );
    assert_eq!(v.total, 152_000);
    assert_eq!(v.outputs.len(), 2);
    assert_eq!(v.outputs[0].address.to_string(), MAIN_A);
    assert_eq!(v.outputs[1].address.to_string(), MAIN_B);
    assert_eq!(v.memo.as_deref(), Some("Order #42 for 2 stickers"));
    assert_eq!(v.expires, Some(NOW + 900));
    assert_eq!(
        v.payment_url.as_ref().map(Url::as_str),
        Some("https://pay.merchant.example/ack")
    );
    assert_eq!(v.merchant_data.as_deref(), Some(&b"order-42"[..]));
    assert!(!v.expired_at(NOW + 899));
    assert!(v.expired_at(NOW + 900));
}

#[test]
fn a_tampered_request_has_a_bad_signature() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let raw = pki.sign(&two_outputs());
    let mut request = PaymentRequest::decode(raw.as_slice()).unwrap();
    // Redirect the first output to an address the merchant never signed.
    let mut d = PaymentDetails::decode(request.serialized_payment_details.as_slice()).unwrap();
    d.outputs[0].script = addr(MAIN_B, Network::Mainnet).script_pubkey().to_bytes();
    d.outputs[1].script = addr(MAIN_A, Network::Mainnet).script_pubkey().to_bytes();
    request.serialized_payment_details = d.encode_to_vec();
    let tampered = request.encode_to_vec();
    assert_eq!(
        verify_request(&tampered, &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::BadSignature)
    );

    // A flipped signature byte, and an empty signature, fail the same way.
    let mut request = PaymentRequest::decode(raw.as_slice()).unwrap();
    let sig = request.signature.as_mut().unwrap();
    let last = sig.len() - 1;
    sig[last] ^= 1;
    assert_eq!(
        verify_request(
            &request.encode_to_vec(),
            &checks(Network::Mainnet, &anchors)
        ),
        Err(Bip70Error::BadSignature)
    );
    request.signature = None;
    assert_eq!(
        verify_request(
            &request.encode_to_vec(),
            &checks(Network::Mainnet, &anchors)
        ),
        Err(Bip70Error::BadSignature)
    );
}

#[test]
fn a_chain_to_an_unknown_root_is_untrusted() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let other = TestPki::new("Someone Else");
    let anchors = other.anchors();
    assert_eq!(
        verify_request(
            &pki.sign(&two_outputs()),
            &checks(Network::Mainnet, &anchors)
        ),
        Err(Bip70Error::UntrustedCertificate(
            CertificateProblem::NotTrusted
        ))
    );
    // Mozilla's roots do not include the test root either.
    assert_eq!(
        verify_request(
            &pki.sign(&two_outputs()),
            &checks(Network::Mainnet, mozilla_roots())
        ),
        Err(Bip70Error::UntrustedCertificate(
            CertificateProblem::NotTrusted
        ))
    );
}

#[test]
fn an_expired_certificate_is_untrusted() {
    let pki = TestPki::expired("Sticker Shop Ltd");
    let anchors = pki.anchors();
    assert_eq!(
        verify_request(
            &pki.sign(&two_outputs()),
            &checks(Network::Mainnet, &anchors)
        ),
        Err(Bip70Error::UntrustedCertificate(
            CertificateProblem::Expired
        ))
    );
}

#[test]
fn a_certificate_not_valid_yet_is_untrusted_as_such() {
    let pki = TestPki::not_yet_valid("Sticker Shop Ltd");
    let anchors = pki.anchors();
    assert_eq!(
        verify_request(
            &pki.sign(&two_outputs()),
            &checks(Network::Mainnet, &anchors)
        ),
        Err(Bip70Error::UntrustedCertificate(
            CertificateProblem::NotYetValid
        ))
    );
}

/// A leaf must name serverAuth: one with no extended key usage at all, or
/// with only another usage, is not a merchant's TLS certificate.
#[test]
fn a_leaf_without_server_auth_is_untrusted() {
    for ekus in [&[][..], &[ExtendedKeyUsagePurpose::ClientAuth][..]] {
        let pki = TestPki::with_ekus("Sticker Shop Ltd", ekus);
        let anchors = pki.anchors();
        assert_eq!(
            verify_request(
                &pki.sign(&two_outputs()),
                &checks(Network::Mainnet, &anchors)
            ),
            Err(Bip70Error::UntrustedCertificate(
                CertificateProblem::NotTrusted
            )),
            "{ekus:?}"
        );
    }
}

/// The serverAuth requirement is the leaf's alone: an intermediate CA with
/// no extended key usage extension still issues a trusted merchant.
#[test]
fn an_intermediate_without_extended_key_usage_still_chains() {
    let pki = TestPki::with_intermediate("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let request = verify_request(
        &pki.sign(&two_outputs()),
        &checks(Network::Mainnet, &anchors),
    )
    .unwrap();
    assert_eq!(
        request.merchant,
        Merchant::Verified {
            name: "Sticker Shop Ltd".into()
        }
    );
}

#[test]
fn an_expired_request_is_refused() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let mut d = two_outputs();
    d.expires = Some(NOW);
    assert_eq!(
        verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::Expired)
    );
    // Expiry 0 is "never", as BIP70 reads an absent one.
    d.expires = Some(0);
    let v = verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)).unwrap();
    assert_eq!(v.expires, None);
    // An expiry at or before the request's own time is malformed.
    d.expires = Some(d.time);
    assert_eq!(
        verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::Malformed)
    );
    // An expiry more than a year past the wallet's clock is malformed,
    // up to the largest value the field holds.
    for far in [NOW + MAX_EXPIRY_AHEAD_SECS + 1, u64::MAX] {
        d.expires = Some(far);
        assert_eq!(
            verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)),
            Err(Bip70Error::Malformed),
            "{far}"
        );
    }
    d.expires = Some(NOW + MAX_EXPIRY_AHEAD_SECS);
    let v = verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)).unwrap();
    assert_eq!(v.expires, Some(NOW + MAX_EXPIRY_AHEAD_SECS));
    // A time more than a day past the wallet's clock is malformed.
    d.expires = None;
    d.time = NOW + MAX_CLOCK_AHEAD_SECS + 1;
    assert_eq!(
        verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::Malformed)
    );
}

#[test]
fn a_request_for_another_network_is_refused() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let mut d = two_outputs();
    d.network = Some("test".into());
    assert_eq!(
        verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::WrongNetwork {
            requested: "test".into()
        })
    );
    // Absent means "main".
    d.network = None;
    assert!(verify_request(&pki.sign(&d), &checks(Network::Mainnet, &anchors)).is_ok());
    assert_eq!(
        verify_request(&pki.sign(&d), &checks(Network::Testnet, &anchors)),
        Err(Bip70Error::WrongNetwork {
            requested: "main".into()
        })
    );
    // "test" on testnet with a testnet address.
    let t = addr(TEST_A, Network::Testnet);
    let d = details("test", &[(&t, 10_000)], None, None);
    let v = verify_request(&unsigned(&d), &checks(Network::Testnet, &anchors)).unwrap();
    assert_eq!(v.outputs[0].address.to_string(), TEST_A);
    // A mainnet address in a "test" request does not decode on testnet.
    let m = addr(MAIN_A, Network::Mainnet);
    let d = details("test", &[(&m, 10_000)], None, None);
    assert!(
        verify_request(&unsigned(&d), &checks(Network::Testnet, &anchors)).is_ok_and(|v| v.outputs
            [0]
        .address
        .to_string()
            != MAIN_A)
    );
}

#[test]
fn an_oversize_request_is_refused_before_decoding() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let mut d = two_outputs();
    d.memo = Some("x".repeat(MAX_MESSAGE_BYTES));
    let raw = pki.sign(&d);
    assert!(raw.len() > MAX_MESSAGE_BYTES);
    assert_eq!(
        verify_request(&raw, &checks(Network::Mainnet, &anchors)),
        Err(Bip70Error::TooLarge)
    );
    assert_eq!(
        parse_ack(&vec![0u8; MAX_MESSAGE_BYTES + 1]),
        Err(Bip70Error::TooLarge)
    );
}

#[test]
fn an_unsigned_request_is_unverified() {
    let raw = unsigned(&two_outputs());
    let v = verify_request(&raw, &checks(Network::Mainnet, &[])).unwrap();
    assert_eq!(v.merchant, Merchant::Unverified);
    assert_eq!(v.total, 152_000);
    // A signature on an unsigned request means nothing, and a name in its
    // pki_data is not shown.
    let mut request = PaymentRequest::decode(raw.as_slice()).unwrap();
    request.pki_data = Some(b"Trusted Bank".to_vec());
    request.signature = Some(vec![1, 2, 3]);
    let v = verify_request(&request.encode_to_vec(), &checks(Network::Mainnet, &[])).unwrap();
    assert_eq!(v.merchant, Merchant::Unverified);
    // An unknown pki_type is refused, not treated as unsigned.
    request.pki_type = Some("x509+sha512".into());
    assert_eq!(
        verify_request(&request.encode_to_vec(), &checks(Network::Mainnet, &[])),
        Err(Bip70Error::UnsupportedPkiType)
    );
}

#[test]
fn outputs_must_be_standard_and_above_dust() {
    let a = addr(MAIN_A, Network::Mainnet);
    let check = |d: &PaymentDetails| verify_request(&unsigned(d), &checks(Network::Mainnet, &[]));
    assert_eq!(
        check(&details("main", &[(&a, 0)], None, None)),
        Err(Bip70Error::InvalidAmount)
    );
    assert_eq!(
        check(&details("main", &[(&a, 545)], None, None)),
        Err(Bip70Error::InvalidAmount)
    );
    assert!(check(&details("main", &[(&a, 546)], None, None)).is_ok());
    assert_eq!(
        check(&details("main", &[(&a, MAX_MONEY + 1)], None, None)),
        Err(Bip70Error::InvalidAmount)
    );
    assert_eq!(
        check(&details("main", &[(&a, 1_000), (&a, 1_000)], None, None)),
        Err(Bip70Error::UnsupportedOutput)
    );
    assert_eq!(
        check(&details("main", &[], None, None)),
        Err(Bip70Error::Malformed)
    );
    let mut d = details("main", &[(&a, 1_000)], None, None);
    // OP_RETURN, and a bare P2PK script.
    d.outputs[0].script = vec![0x6a, 0x01, 0x00];
    assert_eq!(check(&d), Err(Bip70Error::UnsupportedOutput));
    d.outputs[0].script = [vec![0x21], vec![2; 33], vec![0xac]].concat();
    assert_eq!(check(&d), Err(Bip70Error::UnsupportedOutput));
    let mut d = details("main", &[(&a, 1_000)], None, None);
    d.outputs = vec![d.outputs[0].clone(); MAX_OUTPUTS + 1];
    assert_eq!(check(&d), Err(Bip70Error::TooLarge));
}

#[test]
fn payment_urls_must_be_https() {
    let a = addr(MAIN_A, Network::Mainnet);
    let check = |url: &str| {
        verify_request(
            &unsigned(&details("main", &[(&a, 1_000)], None, Some(url))),
            &checks(Network::Mainnet, &[]),
        )
        .map(|v| v.payment_url)
    };
    assert_eq!(
        check("http://pay.merchant.example/ack"),
        Err(Bip70Error::InsecureUrl)
    );
    assert_eq!(
        check("https://user:pw@pay.merchant.example/"),
        Err(Bip70Error::Malformed)
    );
    assert_eq!(check("not a url"), Err(Bip70Error::Malformed));
    assert!(check("https://pay.merchant.example/ack").unwrap().is_some());
    assert_eq!(check("  ").unwrap(), None);
    assert_eq!(
        UrlPolicy::HttpsOnly.check("http://127.0.0.1:1/x"),
        Err(Bip70Error::InsecureUrl)
    );
    assert!(
        UrlPolicy::AllowHttpLoopback
            .check("http://127.0.0.1:1/x")
            .is_ok()
    );
    assert_eq!(
        UrlPolicy::AllowHttpLoopback.check("http://10.0.0.1/x"),
        Err(Bip70Error::InsecureUrl)
    );
    assert_eq!(
        UrlPolicy::HttpsOnly.check("ftp://h/x"),
        Err(Bip70Error::InsecureUrl)
    );
}

#[test]
fn memos_lose_control_and_direction_characters() {
    let a = addr(MAIN_A, Network::Mainnet);
    let mut d = details("main", &[(&a, 1_000)], None, None);
    d.memo = Some("Pay\u{202e}lap\u{0}\nnow ".into());
    let v = verify_request(&unsigned(&d), &checks(Network::Mainnet, &[])).unwrap();
    assert_eq!(v.memo.as_deref(), Some("Paylap\nnow"));
}

#[test]
fn the_order_key_follows_the_order_not_the_fetch() {
    let pki = TestPki::new("Sticker Shop Ltd");
    let anchors = pki.anchors();
    let c = checks(Network::Mainnet, &anchors);
    let first = verify_request(&pki.sign(&two_outputs()), &c).unwrap();
    // The same order fetched again: a new time and expiry, a new signature.
    let mut again = two_outputs();
    again.time += 5;
    again.expires = Some(NOW + 1_000);
    let second = verify_request(&pki.sign(&again), &c).unwrap();
    assert_eq!(
        first.order_key("https://r/1"),
        second.order_key("https://r/2")
    );
    // Another order at the same payment URL.
    let mut other = two_outputs();
    other.merchant_data = Some(b"order-43".to_vec());
    let third = verify_request(&pki.sign(&other), &c).unwrap();
    assert_ne!(
        first.order_key("https://r/1"),
        third.order_key("https://r/1")
    );
    // Without merchant data or a payment URL: the request URL and outputs.
    let a = addr(MAIN_A, Network::Mainnet);
    let bare = |amount| {
        let mut d = details("main", &[(&a, amount)], None, None);
        d.merchant_data = None;
        verify_request(&unsigned(&d), &c).unwrap()
    };
    assert_eq!(
        bare(1_000).order_key("https://r/1"),
        bare(1_000).order_key("https://r/1")
    );
    assert_ne!(
        bare(1_000).order_key("https://r/1"),
        bare(2_000).order_key("https://r/1")
    );
    assert_ne!(
        bare(1_000).order_key("https://r/1"),
        bare(1_000).order_key("https://r/2")
    );
    // A fragment is not sent, so it names the same order.
    assert_eq!(
        bare(1_000).order_key("https://r/1#a"),
        bare(1_000).order_key("https://r/1")
    );
    let mut fragment = two_outputs();
    fragment.payment_url = fragment.payment_url.map(|u| format!("{u}#x"));
    assert_eq!(
        verify_request(&pki.sign(&fragment), &c)
            .unwrap()
            .order_key("https://r/1"),
        first.order_key("https://r/1")
    );
    // Without merchant data, the outputs in any order are one order; empty
    // merchant data is none, so its invoices stay apart by their outputs.
    let b = addr(MAIN_B, Network::Mainnet);
    let pair = |outputs: &[(&Address, u64)], data: Option<Vec<u8>>| {
        let mut d = details("main", outputs, None, None);
        d.merchant_data = data;
        verify_request(&unsigned(&d), &c)
            .unwrap()
            .order_key("https://r/1")
    };
    assert_eq!(
        pair(&[(&a, 1_000), (&b, 2_000)], None),
        pair(&[(&b, 2_000), (&a, 1_000)], None)
    );
    assert_eq!(
        pair(&[(&a, 1_000)], Some(Vec::new())),
        pair(&[(&a, 1_000)], None)
    );
    assert_ne!(
        pair(&[(&a, 1_000)], Some(Vec::new())),
        pair(&[(&a, 2_000)], Some(Vec::new()))
    );
}

#[test]
fn the_payment_carries_the_transaction_merchant_data_and_refund() {
    let refund = addr(MAIN_B, Network::Mainnet);
    let raw = payment_message(Some(b"order-42"), vec![1, 2, 3], Some(&refund), 152_000);
    let p = Payment::decode(raw.as_slice()).unwrap();
    assert_eq!(p.merchant_data.as_deref(), Some(&b"order-42"[..]));
    assert_eq!(p.transactions, vec![vec![1, 2, 3]]);
    assert_eq!(p.refund_to.len(), 1);
    assert_eq!(p.refund_to[0].amount, Some(152_000));
    assert_eq!(p.refund_to[0].script, refund.script_pubkey().to_bytes());
    let ack = PaymentAck {
        payment: p,
        memo: Some("Thanks!\u{202e}".into()),
    }
    .encode_to_vec();
    assert_eq!(parse_ack(&ack).unwrap().as_deref(), Some("Thanks!"));
    assert_eq!(parse_ack(&[0xff, 0xff]), Err(Bip70Error::Malformed));
}

/// An RSA root and leaf (rcgen signs with ring from the PKCS#8 key; ring
/// cannot make RSA keys, so the rsa crate does).
struct RsaPki {
    root: Vec<u8>,
    leaf: Vec<u8>,
    leaf_key: rsa::RsaPrivateKey,
}

fn rsa_pki() -> RsaPki {
    let mut rng = rand::thread_rng();
    let make = |key: &rsa::RsaPrivateKey| {
        let der = key.to_pkcs8_der().unwrap();
        KeyPair::from_pkcs8_der_and_sign_algo(
            &PrivatePkcs8KeyDer::from(der.as_bytes().to_vec()),
            &PKCS_RSA_SHA256,
        )
        .unwrap()
    };
    let root_rsa = rsa::RsaPrivateKey::new(&mut rng, 2048).unwrap();
    let leaf_rsa = rsa::RsaPrivateKey::new(&mut rng, 2048).unwrap();
    let (root_key, leaf_key) = (make(&root_rsa), make(&leaf_rsa));
    let mut root = CertificateParams::new(Vec::<String>::new()).unwrap();
    root.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    root.distinguished_name
        .push(DnType::CommonName, "RSA Test Root");
    root.not_before = date_time_ymd(2020, 1, 1);
    root.not_after = date_time_ymd(2040, 1, 1);
    let root_cert = root.self_signed(&root_key).unwrap();
    let mut leaf = CertificateParams::new(vec!["rsa.merchant.example".to_owned()]).unwrap();
    leaf.distinguished_name
        .push(DnType::CommonName, "rsa.merchant.example");
    leaf.not_before = date_time_ymd(2020, 1, 1);
    leaf.not_after = date_time_ymd(2040, 1, 1);
    leaf.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let leaf_cert = leaf.signed_by(&leaf_key, &root_cert, &root_key).unwrap();
    RsaPki {
        root: root_cert.der().to_vec(),
        leaf: leaf_cert.der().to_vec(),
        leaf_key: leaf_rsa,
    }
}

fn rsa_signed(pki: &RsaPki, pki_type: &str, d: &PaymentDetails) -> Vec<u8> {
    let mut request = PaymentRequest {
        payment_details_version: Some(1),
        pki_type: Some(pki_type.into()),
        pki_data: Some(
            X509Certificates {
                certificate: vec![pki.leaf.clone()],
            }
            .encode_to_vec(),
        ),
        serialized_payment_details: d.encode_to_vec(),
        signature: Some(Vec::new()),
    };
    let msg = request.encode_to_vec();
    let signature = if pki_type == "x509+sha1" {
        rsa::pkcs1v15::SigningKey::<sha1::Sha1>::new(pki.leaf_key.clone())
            .sign(&msg)
            .to_vec()
    } else {
        rsa::pkcs1v15::SigningKey::<sha2::Sha256>::new(pki.leaf_key.clone())
            .sign(&msg)
            .to_vec()
    };
    request.signature = Some(signature);
    request.encode_to_vec()
}

#[test]
fn rsa_requests_verify_with_sha256_and_sha1() {
    let pki = rsa_pki();
    let root = rustls_pki_types::CertificateDer::from(pki.root.as_slice());
    let anchors = vec![webpki::anchor_from_trusted_cert(&root).unwrap()];
    let c = checks(Network::Mainnet, &anchors);
    for pki_type in ["x509+sha256", "x509+sha1"] {
        let v = verify_request(&rsa_signed(&pki, pki_type, &two_outputs()), &c).unwrap();
        // No organization: the common name.
        assert_eq!(
            v.merchant,
            Merchant::Verified {
                name: "rsa.merchant.example".into()
            },
            "{pki_type}"
        );
    }
    // A SHA-1 signature does not pass as `x509+sha256`, nor the reverse.
    let mut sha1 =
        PaymentRequest::decode(rsa_signed(&pki, "x509+sha1", &two_outputs()).as_slice()).unwrap();
    sha1.pki_type = Some("x509+sha256".into());
    assert_eq!(
        verify_request(&sha1.encode_to_vec(), &c),
        Err(Bip70Error::BadSignature)
    );
    let mut sha256 =
        PaymentRequest::decode(rsa_signed(&pki, "x509+sha256", &two_outputs()).as_slice()).unwrap();
    sha256.pki_type = Some("x509+sha1".into());
    assert_eq!(
        verify_request(&sha256.encode_to_vec(), &c),
        Err(Bip70Error::BadSignature)
    );
}
