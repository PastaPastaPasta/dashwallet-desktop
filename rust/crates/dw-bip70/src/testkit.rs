//! Test certificate chains and requests, made at test time: an ECDSA P-256
//! root and a merchant leaf it signs, and `PaymentRequest`s signed with the
//! leaf (`x509+sha256`) or unsigned. Tests only (`test-support`).

use prost::Message;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    date_time_ymd,
};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair};
use rustls_pki_types::{CertificateDer, TrustAnchor};

use crate::{Output, PaymentDetails, PaymentRequest, X509Certificates};
use dashcore::Address;

/// 2026-12-06T00:00:00Z: the clock the test chains are valid at.
pub const NOW: u64 = 1_796_515_200;

pub struct TestPki {
    root: CertificateDer<'static>,
    leaf: Vec<u8>,
    /// Sent after the leaf in `pki_data`.
    intermediates: Vec<Vec<u8>>,
    leaf_key: Vec<u8>,
}

const SERVER_AUTH: &[ExtendedKeyUsagePurpose] = &[ExtendedKeyUsagePurpose::ServerAuth];

impl TestPki {
    /// A root and a merchant leaf with organization `org`, both valid from
    /// 2020 to 2040.
    pub fn new(org: &str) -> TestPki {
        TestPki::with_leaf(org, (2020, 1, 1), (2040, 1, 1), SERVER_AUTH, false)
    }

    /// A leaf whose validity ended in 2021.
    pub fn expired(org: &str) -> TestPki {
        TestPki::with_leaf(org, (2019, 1, 1), (2021, 1, 1), SERVER_AUTH, false)
    }

    /// A leaf valid only from 2039.
    pub fn not_yet_valid(org: &str) -> TestPki {
        TestPki::with_leaf(org, (2039, 1, 1), (2040, 1, 1), SERVER_AUTH, false)
    }

    /// A leaf with the extended key usages `ekus` (none: no extension).
    pub fn with_ekus(org: &str, ekus: &[ExtendedKeyUsagePurpose]) -> TestPki {
        TestPki::with_leaf(org, (2020, 1, 1), (2040, 1, 1), ekus, false)
    }

    /// A serverAuth leaf issued by an intermediate CA that has no extended
    /// key usage extension, as many issuing CAs in use have.
    pub fn with_intermediate(org: &str) -> TestPki {
        TestPki::with_leaf(org, (2020, 1, 1), (2040, 1, 1), SERVER_AUTH, true)
    }

    fn with_leaf(
        org: &str,
        from: (i32, u8, u8),
        to: (i32, u8, u8),
        ekus: &[ExtendedKeyUsagePurpose],
        intermediate: bool,
    ) -> TestPki {
        let root_key = KeyPair::generate().unwrap();
        let mut root = CertificateParams::new(Vec::<String>::new()).unwrap();
        root.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        root.distinguished_name
            .push(DnType::CommonName, "DashPay Test Root");
        root.not_before = date_time_ymd(2020, 1, 1);
        root.not_after = date_time_ymd(2040, 1, 1);
        let root_cert = root.self_signed(&root_key).unwrap();
        let mut intermediates = Vec::new();
        let issuer = if intermediate {
            let key = KeyPair::generate().unwrap();
            let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
            ca.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
            ca.distinguished_name
                .push(DnType::CommonName, "DashPay Test Issuing CA");
            ca.not_before = date_time_ymd(2020, 1, 1);
            ca.not_after = date_time_ymd(2040, 1, 1);
            let cert = ca.signed_by(&key, &root_cert, &root_key).unwrap();
            intermediates.push(cert.der().to_vec());
            Some((cert, key))
        } else {
            None
        };
        let (issuer_cert, issuer_key) = match &issuer {
            Some((cert, key)) => (cert, key),
            None => (&root_cert, &root_key),
        };

        let leaf_key = KeyPair::generate().unwrap();
        let mut leaf = CertificateParams::new(vec!["merchant.example".to_owned()]).unwrap();
        leaf.distinguished_name.push(DnType::OrganizationName, org);
        leaf.distinguished_name
            .push(DnType::CommonName, "merchant.example");
        leaf.not_before = date_time_ymd(from.0, from.1, from.2);
        leaf.not_after = date_time_ymd(to.0, to.1, to.2);
        leaf.extended_key_usages = ekus.to_vec();
        let leaf_cert = leaf.signed_by(&leaf_key, issuer_cert, issuer_key).unwrap();
        TestPki {
            root: root_cert.der().clone().into_owned(),
            leaf: leaf_cert.der().to_vec(),
            intermediates,
            leaf_key: leaf_key.serialize_der(),
        }
    }

    /// The root as the only trust anchor.
    pub fn anchors(&self) -> Vec<TrustAnchor<'_>> {
        vec![webpki::anchor_from_trusted_cert(&self.root).unwrap()]
    }

    /// The root certificate, DER.
    pub fn root_der(&self) -> &[u8] {
        self.root.as_ref()
    }

    /// `details` as an `x509+sha256` request signed with the leaf.
    pub fn sign(&self, details: &PaymentDetails) -> Vec<u8> {
        let mut request = PaymentRequest {
            payment_details_version: Some(1),
            pki_type: Some("x509+sha256".into()),
            pki_data: Some(
                X509Certificates {
                    certificate: [vec![self.leaf.clone()], self.intermediates.clone()].concat(),
                }
                .encode_to_vec(),
            ),
            serialized_payment_details: details.encode_to_vec(),
            signature: Some(Vec::new()),
        };
        let rng = SystemRandom::new();
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &self.leaf_key, &rng)
            .unwrap();
        let signature = key.sign(&rng, &request.encode_to_vec()).unwrap();
        request.signature = Some(signature.as_ref().to_vec());
        request.encode_to_vec()
    }
}

/// `details` as an unsigned (`none`) request.
pub fn unsigned(details: &PaymentDetails) -> Vec<u8> {
    PaymentRequest {
        payment_details_version: Some(1),
        pki_type: Some("none".into()),
        pki_data: None,
        serialized_payment_details: details.encode_to_vec(),
        signature: None,
    }
    .encode_to_vec()
}

/// Payment details on `network` ("main" or "test") paying `outputs`.
pub fn details(
    network: &str,
    outputs: &[(&Address, u64)],
    expires: Option<u64>,
    payment_url: Option<&str>,
) -> PaymentDetails {
    PaymentDetails {
        network: Some(network.into()),
        outputs: outputs
            .iter()
            .map(|(a, amount)| Output {
                amount: Some(*amount),
                script: a.script_pubkey().to_bytes(),
            })
            .collect(),
        time: NOW - 60,
        expires,
        memo: Some("Order #42 for 2 stickers".into()),
        payment_url: payment_url.map(str::to_owned),
        merchant_data: Some(b"order-42".to_vec()),
    }
}
