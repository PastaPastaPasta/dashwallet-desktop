//! WalletConnect v2 cryptographic primitives: X25519 key agreement,
//! HKDF-SHA256 symmetric key derivation, Type-0 and Type-1 ChaCha20-Poly1305
//! envelopes, and Ed25519 `did:key` JWT relay authentication.

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use getrandom::getrandom;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use crate::Error;

pub const ENVELOPE_TYPE_0: u8 = 0;
pub const ENVELOPE_TYPE_1: u8 = 1;
const IV_LEN: usize = 12;
const PUBKEY_LEN: usize = 32;
const TAG_LEN: usize = 16;
const MULTICODEC_ED25519_PUB: [u8; 2] = [0xed, 0x01];
const JWT_TTL_SECS: u64 = 86_400;

pub fn random_bytes<const N: usize>() -> Result<Zeroizing<[u8; N]>, Error> {
    let mut buf = Zeroizing::new([0u8; N]);
    getrandom(&mut buf[..]).map_err(|e| Error::Protocol(format!("OS random failed: {e}")))?;
    Ok(buf)
}

/// Generates a fresh X25519 key pair `(secret_bytes, public_bytes)`.
pub fn generate_x25519_keypair() -> Result<(Zeroizing<[u8; 32]>, [u8; 32]), Error> {
    let raw = random_bytes::<32>()?;
    let secret = StaticSecret::from(*raw);
    let public = PublicKey::from(&secret);
    Ok((Zeroizing::new(secret.to_bytes()), public.to_bytes()))
}

pub fn x25519_public_from_secret(secret_bytes: &[u8; 32]) -> [u8; 32] {
    let secret = StaticSecret::from(*secret_bytes);
    PublicKey::from(&secret).to_bytes()
}

/// WalletConnect v2 `deriveSymKey`: X25519 ECDH followed by HKDF-SHA256 with
/// empty salt and empty info. Rejects low-order / all-zero shared secrets.
pub fn derive_sym_key(
    self_secret: &[u8; 32],
    peer_public: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, Error> {
    let secret = StaticSecret::from(*self_secret);
    let peer = PublicKey::from(*peer_public);
    let shared = secret.diffie_hellman(&peer);
    if !shared.was_contributory() {
        return Err(Error::TamperedEnvelope);
    }
    let hk = Hkdf::<Sha256>::new(None, shared.as_bytes());
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(&[], &mut out[..])
        .map_err(|_| Error::Protocol("HKDF expansion failed".into()))?;
    Ok(out)
}

/// Derives a WalletConnect v2 topic: lowercase hex SHA-256 of the 32-byte key.
pub fn topic_from_sym_key(sym_key: &[u8; 32]) -> String {
    hex::encode(Sha256::digest(sym_key))
}

/// Encrypts `plaintext` as a WalletConnect v2 Type-0 symmetric envelope:
/// `base64(0x00 || iv(12) || ChaCha20Poly1305(sym_key, iv, plaintext))`.
pub fn encrypt_type0(sym_key: &[u8; 32], plaintext: &[u8]) -> Result<String, Error> {
    let iv = random_bytes::<IV_LEN>()?;
    let cipher = ChaCha20Poly1305::new(sym_key.into());
    let sealed = cipher
        .encrypt(Nonce::from_slice(&iv[..]), plaintext)
        .map_err(|_| Error::Protocol("envelope encryption failed".into()))?;
    let mut raw = Vec::with_capacity(1 + IV_LEN + sealed.len());
    raw.push(ENVELOPE_TYPE_0);
    raw.extend_from_slice(&iv[..]);
    raw.extend_from_slice(&sealed);
    Ok(STANDARD.encode(raw))
}

/// Decrypts a WalletConnect v2 Type-0 symmetric envelope.
pub fn decrypt_type0(sym_key: &[u8; 32], encoded: &str) -> Result<Vec<u8>, Error> {
    let raw = STANDARD
        .decode(encoded.trim())
        .map_err(|_| Error::TamperedEnvelope)?;
    if raw.len() < 1 + IV_LEN + TAG_LEN || raw[0] != ENVELOPE_TYPE_0 {
        return Err(Error::TamperedEnvelope);
    }
    let iv = &raw[1..1 + IV_LEN];
    let ciphertext = &raw[1 + IV_LEN..];
    ChaCha20Poly1305::new(sym_key.into())
        .decrypt(Nonce::from_slice(iv), ciphertext)
        .map_err(|_| Error::TamperedEnvelope)
}

/// Encrypts `plaintext` as a WalletConnect v2 Type-1 asymmetric envelope:
/// `base64(0x01 || sender_pub(32) || iv(12) || ChaCha20Poly1305(derived, iv, plaintext))`.
pub fn encrypt_type1(
    sender_secret: &[u8; 32],
    recipient_public: &[u8; 32],
    plaintext: &[u8],
) -> Result<String, Error> {
    let derived = derive_sym_key(sender_secret, recipient_public)?;
    let sender_pub = x25519_public_from_secret(sender_secret);
    let iv = random_bytes::<IV_LEN>()?;
    let cipher = ChaCha20Poly1305::new((&*derived).into());
    let sealed = cipher
        .encrypt(Nonce::from_slice(&iv[..]), plaintext)
        .map_err(|_| Error::Protocol("envelope encryption failed".into()))?;
    let mut raw = Vec::with_capacity(1 + PUBKEY_LEN + IV_LEN + sealed.len());
    raw.push(ENVELOPE_TYPE_1);
    raw.extend_from_slice(&sender_pub);
    raw.extend_from_slice(&iv[..]);
    raw.extend_from_slice(&sealed);
    Ok(STANDARD.encode(raw))
}

/// Decrypts a WalletConnect v2 Type-1 asymmetric envelope using the recipient's
/// X25519 secret key.
pub fn decrypt_type1(recipient_secret: &[u8; 32], encoded: &str) -> Result<Vec<u8>, Error> {
    let raw = STANDARD
        .decode(encoded.trim())
        .map_err(|_| Error::TamperedEnvelope)?;
    let header_len = 1 + PUBKEY_LEN + IV_LEN;
    if raw.len() < header_len + TAG_LEN || raw[0] != ENVELOPE_TYPE_1 {
        return Err(Error::TamperedEnvelope);
    }
    let mut sender_pub = [0u8; PUBKEY_LEN];
    sender_pub.copy_from_slice(&raw[1..1 + PUBKEY_LEN]);
    let iv = &raw[1 + PUBKEY_LEN..header_len];
    let ciphertext = &raw[header_len..];
    let derived = derive_sym_key(recipient_secret, &sender_pub)?;
    ChaCha20Poly1305::new((&*derived).into())
        .decrypt(Nonce::from_slice(iv), ciphertext)
        .map_err(|_| Error::TamperedEnvelope)
}

/// Decodes either a Type-0 envelope (using `sym_key`) or a Type-1 envelope
/// (using `self_secret`, if available).
pub fn decrypt_envelope(
    sym_key: &[u8; 32],
    self_secret: Option<&[u8; 32]>,
    encoded: &str,
) -> Result<Vec<u8>, Error> {
    let raw = STANDARD
        .decode(encoded.trim())
        .map_err(|_| Error::TamperedEnvelope)?;
    let &kind = raw.first().ok_or(Error::TamperedEnvelope)?;
    match kind {
        ENVELOPE_TYPE_0 => decrypt_type0(sym_key, encoded),
        ENVELOPE_TYPE_1 => {
            let secret = self_secret.ok_or(Error::TamperedEnvelope)?;
            decrypt_type1(secret, encoded)
        }
        _ => Err(Error::TamperedEnvelope),
    }
}

/// Ed25519 key used to sign WalletConnect v2 Relay Auth JWTs (`did:key`).
#[derive(Clone)]
pub struct RelayAuthKey {
    seed: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for RelayAuthKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayAuthKey")
            .field("did", &self.did_key())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct JwtHeader {
    alg: String,
    typ: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct JwtClaims {
    iss: String,
    sub: String,
    aud: String,
    iat: u64,
    exp: u64,
}

impl RelayAuthKey {
    pub fn generate() -> Result<Self, Error> {
        Ok(Self {
            seed: random_bytes::<32>()?,
        })
    }

    pub fn from_seed(seed: [u8; 32]) -> Self {
        Self {
            seed: Zeroizing::new(seed),
        }
    }

    pub fn seed(&self) -> &[u8; 32] {
        &self.seed
    }

    fn signing_key(&self) -> SigningKey {
        SigningKey::from_bytes(&self.seed)
    }

    /// `did:key:z<base58btc(0xed01 || ed25519_pubkey)>`.
    pub fn did_key(&self) -> String {
        let pubkey = self.signing_key().verifying_key().to_bytes();
        let mut prefixed = [0u8; 2 + 32];
        prefixed[..2].copy_from_slice(&MULTICODEC_ED25519_PUB);
        prefixed[2..].copy_from_slice(&pubkey);
        format!("did:key:z{}", bs58::encode(prefixed).into_string())
    }

    /// Builds an EdDSA JWT authorizing a connection to `relay_url`.
    pub fn sign_jwt(&self, relay_url: &str, now_secs: u64) -> Result<String, Error> {
        let sub_bytes = random_bytes::<32>()?;
        let header = JwtHeader {
            alg: "EdDSA".into(),
            typ: "JWT".into(),
        };
        let claims = JwtClaims {
            iss: self.did_key(),
            sub: hex::encode(&sub_bytes[..]),
            aud: relay_url.to_owned(),
            iat: now_secs,
            exp: now_secs.saturating_add(JWT_TTL_SECS),
        };
        let header_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&header).map_err(|e| Error::Protocol(e.to_string()))?);
        let claims_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&claims).map_err(|e| Error::Protocol(e.to_string()))?);
        let signing_input = format!("{header_b64}.{claims_b64}");
        let sig = self.signing_key().sign(signing_input.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
        Ok(format!("{signing_input}.{sig_b64}"))
    }
}

/// Verifies an Ed25519 `did:key` Relay Auth JWT and returns its `iss` DID.
pub fn verify_relay_jwt(
    token: &str,
    expected_aud: Option<&str>,
    now_secs: u64,
) -> Result<String, Error> {
    let mut parts = token.split('.');
    let header_b64 = parts
        .next()
        .ok_or_else(|| Error::Protocol("malformed JWT".into()))?;
    let claims_b64 = parts
        .next()
        .ok_or_else(|| Error::Protocol("malformed JWT".into()))?;
    let sig_b64 = parts
        .next()
        .ok_or_else(|| Error::Protocol("malformed JWT".into()))?;
    if parts.next().is_some() {
        return Err(Error::Protocol("malformed JWT".into()));
    }
    let header: JwtHeader = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(header_b64)
            .map_err(|_| Error::Protocol("invalid JWT header".into()))?,
    )
    .map_err(|_| Error::Protocol("invalid JWT header JSON".into()))?;
    if header.alg != "EdDSA" || header.typ != "JWT" {
        return Err(Error::Protocol("unsupported JWT alg/typ".into()));
    }
    let claims: JwtClaims = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(claims_b64)
            .map_err(|_| Error::Protocol("invalid JWT claims".into()))?,
    )
    .map_err(|_| Error::Protocol("invalid JWT claims JSON".into()))?;
    if claims.exp <= now_secs {
        return Err(Error::Expired);
    }
    if let Some(aud) = expected_aud
        && claims.aud != aud
    {
        return Err(Error::Protocol("JWT audience mismatch".into()));
    }
    let encoded_key = claims
        .iss
        .strip_prefix("did:key:z")
        .ok_or_else(|| Error::Protocol("invalid did:key issuer".into()))?;
    let decoded = bs58::decode(encoded_key)
        .into_vec()
        .map_err(|_| Error::Protocol("invalid did:key base58".into()))?;
    if decoded.len() != 34 || decoded[..2] != MULTICODEC_ED25519_PUB {
        return Err(Error::Protocol("invalid ed25519 multicodec".into()));
    }
    let mut pub_bytes = [0u8; 32];
    pub_bytes.copy_from_slice(&decoded[2..]);
    let verifying_key = VerifyingKey::from_bytes(&pub_bytes)
        .map_err(|_| Error::Protocol("invalid ed25519 public key".into()))?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(sig_b64)
        .map_err(|_| Error::Protocol("invalid JWT signature".into()))?;
    let sig_arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| Error::Protocol("invalid JWT signature length".into()))?;
    let signature = Signature::from_bytes(&sig_arr);
    let signing_input = format!("{header_b64}.{claims_b64}");
    verifying_key
        .verify(signing_input.as_bytes(), &signature)
        .map_err(|_| Error::TamperedEnvelope)?;
    Ok(claims.iss)
}

pub fn decode_hex_32(s: &str) -> Result<[u8; 32], Error> {
    if s.len() != 64 {
        return Err(Error::Protocol("expected 32-byte hex string".into()));
    }
    let bytes = hex::decode(s).map_err(|_| Error::Protocol("invalid hex".into()))?;
    bytes
        .try_into()
        .map_err(|_| Error::Protocol("expected 32 bytes".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type0_round_trip_and_tamper_detection() {
        let key = [0x42u8; 32];
        let env = encrypt_type0(&key, b"hello walletconnect").unwrap();
        assert_eq!(decrypt_type0(&key, &env).unwrap(), b"hello walletconnect");

        let mut bytes = STANDARD.decode(&env).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        let tampered = STANDARD.encode(bytes);
        assert_eq!(decrypt_type0(&key, &tampered), Err(Error::TamperedEnvelope));
    }

    #[test]
    fn type1_round_trip_and_tamper_detection() {
        let (alice_sk, alice_pk) = generate_x25519_keypair().unwrap();
        let (bob_sk, bob_pk) = generate_x25519_keypair().unwrap();
        assert_eq!(
            derive_sym_key(&alice_sk, &bob_pk).unwrap().as_slice(),
            derive_sym_key(&bob_sk, &alice_pk).unwrap().as_slice()
        );
        let env = encrypt_type1(&alice_sk, &bob_pk, b"asymmetric payload").unwrap();
        assert_eq!(decrypt_type1(&bob_sk, &env).unwrap(), b"asymmetric payload");
        assert_eq!(
            decrypt_envelope(&[0u8; 32], Some(&bob_sk), &env).unwrap(),
            b"asymmetric payload"
        );
        // Wrong recipient secret must fail.
        let (eve_sk, _) = generate_x25519_keypair().unwrap();
        assert_eq!(decrypt_type1(&eve_sk, &env), Err(Error::TamperedEnvelope));
    }

    #[test]
    fn relay_jwt_sign_and_verify() {
        let key = RelayAuthKey::generate().unwrap();
        assert!(key.did_key().starts_with("did:key:z6Mk"));
        let jwt = key
            .sign_jwt("wss://relay.walletconnect.org", 1_700_000_000)
            .unwrap();
        let iss =
            verify_relay_jwt(&jwt, Some("wss://relay.walletconnect.org"), 1_700_000_100).unwrap();
        assert_eq!(iss, key.did_key());
        assert_eq!(
            verify_relay_jwt(&jwt, Some("wss://relay.walletconnect.org"), 1_700_100_000),
            Err(Error::Expired)
        );
    }
}
