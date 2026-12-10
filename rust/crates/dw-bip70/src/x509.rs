//! The merchant's certificate chain (BIP70 `x509+sha256` and `x509+sha1`):
//! the chain checked against the trust anchors at the wallet's time, the
//! request signature checked with the leaf's key, and the leaf's subject
//! read for the name the confirmation shows.

use std::time::Duration;

use rustls_pki_types::{
    AlgorithmIdentifier, CertificateDer, InvalidSignature, SignatureVerificationAlgorithm,
    TrustAnchor, UnixTime, alg_id,
};
use webpki::{EndEntityCert, KeyUsage};

use crate::{Bip70Error, CertificateProblem};

/// At most this many certificates in `pki_data`.
pub(crate) const MAX_CERTIFICATES: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PkiHash {
    Sha256,
    Sha1,
}

/// RSA PKCS#1 v1.5 with SHA-1, the signature `x509+sha1` names. Only the
/// request signature uses it; the chain itself is checked with webpki's
/// algorithms, which have no SHA-1.
#[derive(Debug)]
struct RsaPkcs1Sha1;

/// `sha1WithRSAEncryption` (1.2.840.113549.1.1.5) with NULL parameters,
/// without the outer SEQUENCE, as `AlgorithmIdentifier` holds it.
const RSA_PKCS1_SHA1: AlgorithmIdentifier = AlgorithmIdentifier::from_slice(&[
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x05, 0x05, 0x00,
]);

impl SignatureVerificationAlgorithm for RsaPkcs1Sha1 {
    fn verify_signature(
        &self,
        public_key: &[u8],
        message: &[u8],
        signature: &[u8],
    ) -> Result<(), InvalidSignature> {
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::RSA_PKCS1_2048_8192_SHA1_FOR_LEGACY_USE_ONLY,
            public_key,
        )
        .verify(message, signature)
        .map_err(|_| InvalidSignature)
    }

    fn public_key_alg_id(&self) -> AlgorithmIdentifier {
        alg_id::RSA_ENCRYPTION
    }

    fn signature_alg_id(&self) -> AlgorithmIdentifier {
        RSA_PKCS1_SHA1
    }
}

static RSA_PKCS1_SHA1_ALG: RsaPkcs1Sha1 = RsaPkcs1Sha1;

static SHA256_ALGS: [&dyn SignatureVerificationAlgorithm; 3] = [
    webpki::ring::RSA_PKCS1_2048_8192_SHA256,
    webpki::ring::ECDSA_P256_SHA256,
    webpki::ring::ECDSA_P384_SHA256,
];
static SHA1_ALGS: [&dyn SignatureVerificationAlgorithm; 1] = [&RSA_PKCS1_SHA1_ALG];

fn request_algorithms(hash: PkiHash) -> &'static [&'static dyn SignatureVerificationAlgorithm] {
    match hash {
        PkiHash::Sha256 => &SHA256_ALGS,
        PkiHash::Sha1 => &SHA1_ALGS,
    }
}

/// Checks the signature over `signed` with the leaf of `certificates`,
/// then the chain against `anchors` at `now` (UNIX seconds), and returns
/// the leaf's display name: its organization, else its common name.
pub(crate) fn verify(
    hash: PkiHash,
    certificates: &[Vec<u8>],
    anchors: &[TrustAnchor<'_>],
    now: u64,
    signed: &[u8],
    signature: &[u8],
) -> Result<String, Bip70Error> {
    let untrusted = |p| Bip70Error::UntrustedCertificate(p);
    if certificates.len() > MAX_CERTIFICATES {
        return Err(Bip70Error::Malformed);
    }
    let ders: Vec<CertificateDer<'_>> = certificates
        .iter()
        .map(|c| CertificateDer::from(c.as_slice()))
        .collect();
    let (leaf, intermediates) = ders
        .split_first()
        .ok_or(untrusted(CertificateProblem::Missing))?;
    let ee = EndEntityCert::try_from(leaf).map_err(|_| untrusted(CertificateProblem::Malformed))?;
    let signed_ok = !signature.is_empty()
        && request_algorithms(hash)
            .iter()
            .any(|alg| ee.verify_signature(*alg, signed, signature).is_ok());
    if !signed_ok {
        return Err(Bip70Error::BadSignature);
    }
    ee.verify_for_usage(
        webpki::ALL_VERIFICATION_ALGS,
        anchors,
        intermediates,
        UnixTime::since_unix_epoch(Duration::from_secs(now)),
        // webpki applies this to every certificate in the path, where many
        // issuing CAs carry no EKU: only "if present" there. The leaf's own
        // serverAuth is required below.
        KeyUsage::server_auth(),
        None,
        None,
    )
    .map_err(|e| {
        untrusted(match e {
            webpki::Error::CertExpired { .. } => CertificateProblem::Expired,
            webpki::Error::CertNotValidYet { .. } => CertificateProblem::NotYetValid,
            _ => CertificateProblem::NotTrusted,
        })
    })?;
    if !names_server_auth(leaf) {
        return Err(untrusted(CertificateProblem::NotTrusted));
    }
    subject_name(leaf).ok_or(untrusted(CertificateProblem::NoName))
}

/// One DER element: its tag, its contents and what follows it.
fn tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        let len = rest[..n]
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | usize::from(*b));
        (len, &rest[n..])
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

const SEQUENCE: u8 = 0x30;
const SET: u8 = 0x31;
const OID: u8 = 0x06;
const OCTET_STRING: u8 = 0x04;
const BOOLEAN: u8 = 0x01;
const EXTENSIONS: u8 = 0xa3;
const OID_COMMON_NAME: &[u8] = &[0x55, 0x04, 0x03];
/// id-ce-extKeyUsage, 2.5.29.37.
const OID_EXT_KEY_USAGE: &[u8] = &[0x55, 0x1d, 0x25];
/// id-kp-serverAuth, 1.3.6.1.5.5.7.3.1.
const OID_SERVER_AUTH: &[u8] = &[0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];
const OID_ORGANIZATION: &[u8] = &[0x55, 0x04, 0x0a];
/// Longest name the confirmation shows, in characters.
const MAX_NAME_CHARS: usize = 128;

/// The fields of a certificate's TBSCertificate after its version.
fn tbs_fields(cert: &[u8]) -> Option<&[u8]> {
    let (SEQUENCE, cert, _) = tlv(cert)? else {
        return None;
    };
    let (SEQUENCE, tbs, _) = tlv(cert)? else {
        return None;
    };
    // [0] version, if present.
    match tbs.first() {
        Some(0xa0) => Some(tlv(tbs)?.2),
        _ => Some(tbs),
    }
}

/// Whether the certificate has an extended key usage extension naming
/// serverAuth.
fn names_server_auth(cert: &[u8]) -> bool {
    server_auth_in(cert).unwrap_or(false)
}

fn server_auth_in(cert: &[u8]) -> Option<bool> {
    let mut rest = tbs_fields(cert)?;
    // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo.
    for _ in 0..6 {
        rest = tlv(rest)?.2;
    }
    // [1] issuerUniqueID, [2] subjectUniqueID, then [3] extensions.
    let mut extensions = None;
    while !rest.is_empty() {
        let (tag, value, next) = tlv(rest)?;
        rest = next;
        if tag == EXTENSIONS {
            extensions = Some(value);
        }
    }
    let (SEQUENCE, mut list, _) = tlv(extensions?)? else {
        return None;
    };
    while !list.is_empty() {
        let (SEQUENCE, extension, next) = tlv(list)? else {
            return None;
        };
        list = next;
        let (OID, oid, mut rest) = tlv(extension)? else {
            return None;
        };
        if oid != OID_EXT_KEY_USAGE {
            continue;
        }
        if rest.first() == Some(&BOOLEAN) {
            rest = tlv(rest)?.2;
        }
        let (OCTET_STRING, value, _) = tlv(rest)? else {
            return None;
        };
        let (SEQUENCE, mut purposes, _) = tlv(value)? else {
            return None;
        };
        while !purposes.is_empty() {
            let (OID, purpose, next) = tlv(purposes)? else {
                return None;
            };
            if purpose == OID_SERVER_AUTH {
                return Some(true);
            }
            purposes = next;
        }
        return Some(false);
    }
    Some(false)
}

/// The leaf's subject organization (O), else its common name (CN), as
/// Android's wallet names a verified merchant.
fn subject_name(cert: &[u8]) -> Option<String> {
    let mut rest = tbs_fields(cert)?;
    // serialNumber, signature, issuer, validity, then subject.
    for _ in 0..4 {
        rest = tlv(rest)?.2;
    }
    let (SEQUENCE, mut rdns, _) = tlv(rest)? else {
        return None;
    };
    let (mut org, mut cn) = (None, None);
    while !rdns.is_empty() {
        let (tag, mut set, next) = tlv(rdns)?;
        rdns = next;
        if tag != SET {
            return None;
        }
        while !set.is_empty() {
            let (tag, atv, next) = tlv(set)?;
            set = next;
            if tag != SEQUENCE {
                return None;
            }
            let (OID, oid, value) = tlv(atv)? else {
                return None;
            };
            let (vtag, value, _) = tlv(value)?;
            let slot = match oid {
                OID_ORGANIZATION => &mut org,
                OID_COMMON_NAME => &mut cn,
                _ => continue,
            };
            if let Some(text) = directory_string(vtag, value).and_then(clean_name) {
                *slot = Some(text);
            }
        }
    }
    org.or(cn)
}

fn directory_string(tag: u8, value: &[u8]) -> Option<String> {
    match tag {
        // UTF8String, PrintableString, IA5String
        0x0c | 0x13 | 0x16 => String::from_utf8(value.to_vec()).ok(),
        // TeletexString, read as Latin-1
        0x14 => Some(value.iter().map(|&b| char::from(b)).collect()),
        // BMPString
        0x1e if value.len().is_multiple_of(2) => char::decode_utf16(
            value
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&c| u16::from_be_bytes(c)),
        )
        .collect::<Result<String, _>>()
        .ok(),
        _ => None,
    }
}

/// The name without control or formatting characters, trimmed and capped.
fn clean_name(s: String) -> Option<String> {
    let cleaned: String = s
        .chars()
        .filter(|c| !c.is_control() && !crate::is_format_char(*c))
        .take(MAX_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn der_lengths_are_bounded() {
        assert_eq!(
            tlv(&[0x30, 0x02, 1, 2, 9]),
            Some((0x30, &[1u8, 2][..], &[9u8][..]))
        );
        assert_eq!(
            tlv(&[0x30, 0x81, 0x01, 7]),
            Some((0x30, &[7u8][..], &[][..]))
        );
        assert_eq!(tlv(&[0x30, 0x03, 1, 2]), None);
        assert_eq!(tlv(&[0x30, 0x85, 0, 0, 0, 0, 1]), None);
        assert_eq!(tlv(&[0x30]), None);
    }

    #[test]
    fn names_drop_control_and_direction_characters() {
        assert_eq!(
            clean_name(" Shop\u{202e}\u{0007} Inc ".into()),
            Some("Shop Inc".into())
        );
        assert_eq!(clean_name("\u{200b}".into()), None);
        assert_eq!(
            clean_name("x".repeat(200)).unwrap().chars().count(),
            MAX_NAME_CHARS
        );
        assert_eq!(
            directory_string(0x1e, &[0, b'A', 0, b'B']),
            Some("AB".into())
        );
        assert_eq!(directory_string(0x14, &[0xe9]), Some("é".into()));
        assert_eq!(directory_string(0x04, b"x"), None);
    }
}
