use std::path::Path;
use windows::Security::Credentials::{
    KeyCredential, KeyCredentialAttestationStatus, KeyCredentialCreationOption,
    KeyCredentialManager, KeyCredentialStatus,
};
use windows::Security::Cryptography::Core::{
    AsymmetricAlgorithmNames, AsymmetricKeyAlgorithmProvider, CryptographicEngine,
    CryptographicPublicKeyBlobType,
};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::Storage::Streams::DataReader;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::core::HSTRING;
use zeroize::Zeroizing;

struct Apartment;

impl Apartment {
    fn enter() -> Option<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.ok()?;
        Some(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

pub fn available() -> bool {
    let Some(_apartment) = Apartment::enter() else {
        return false;
    };
    KeyCredentialManager::IsSupportedAsync()
        .and_then(|operation| operation.join())
        .unwrap_or(false)
}

fn name(label: &str) -> HSTRING {
    HSTRING::from(format!("DashPay Desktop {label}"))
}

fn attested(status: KeyCredentialAttestationStatus, bytes: u32) -> bool {
    status == KeyCredentialAttestationStatus::Success && bytes > 0
}

fn sign(credential: &KeyCredential, label: &str) -> Option<Zeroizing<[u8; 32]>> {
    let challenge = format!("DashPay Desktop/slot-b/v1/{label}");
    let message = CryptographicBuffer::CreateFromByteArray(challenge.as_bytes()).ok()?;
    let response = credential.RequestSignAsync(&message).ok()?.join().ok()?;
    if response.Status().ok()? != KeyCredentialStatus::Success {
        return None;
    }
    let signature = response.Result().ok()?;
    let algorithm = AsymmetricKeyAlgorithmProvider::OpenAlgorithm(
        &AsymmetricAlgorithmNames::RsaSignPkcs1Sha256().ok()?,
    )
    .ok()?;
    let format = CryptographicPublicKeyBlobType::X509SubjectPublicKeyInfo;
    let public = credential.RetrievePublicKeyWithBlobType(format).ok()?;
    let key = algorithm
        .ImportPublicKeyWithBlobType(&public, format)
        .ok()?;
    if !CryptographicEngine::VerifySignature(&key, &message, &signature).ok()? {
        return None;
    }
    let mut bytes = Zeroizing::new(vec![0; signature.Length().ok()? as usize]);
    DataReader::FromBuffer(&signature)
        .ok()?
        .ReadBytes(&mut bytes)
        .ok()?;
    let mut result = Zeroizing::new([0; 32]);
    hkdf::Hkdf::<sha2::Sha256>::new(Some(label.as_bytes()), &bytes)
        .expand(b"DashPay Desktop/Hello/v1", &mut result[..])
        .ok()?;
    Some(result)
}

pub(super) fn derive(dir: &Path, label: &str, enroll: bool) -> Option<Zeroizing<[u8; 32]>> {
    let _apartment = Apartment::enter()?;
    let request = if enroll {
        KeyCredentialManager::RequestCreateAsync(
            &name(label),
            KeyCredentialCreationOption::FailIfExists,
        )
    } else {
        KeyCredentialManager::OpenAsync(&name(label))
    }
    .ok()?
    .join()
    .ok()?;
    if request.Status().ok()? != KeyCredentialStatus::Success {
        return None;
    }
    let result = (|| {
        let credential = request.Credential().ok()?;
        if enroll {
            let proof = credential.GetAttestationAsync().ok()?.join().ok()?;
            if !attested(
                proof.Status().ok()?,
                proof.AttestationBuffer().ok()?.Length().ok()?,
            ) {
                return None;
            }
        }
        let key = sign(&credential, label)?;
        if enroll && sign(&credential, label)? != key {
            return None;
        }
        Some(key)
    })();
    if enroll && result.is_none() {
        remove(dir, label);
    }
    result
}

#[test]
fn attestation_must_succeed_and_include_evidence() {
    use KeyCredentialAttestationStatus as Status;
    assert!(!attested(Status::TemporaryFailure, 1));
    assert!(!attested(Status::NotSupported, 1));
    assert!(!attested(Status::UnknownError, 1));
    assert!(!attested(Status::Success, 0));
    assert!(attested(Status::Success, 1));
}

pub(super) fn remove(_dir: &Path, label: &str) -> bool {
    let Some(_apartment) = Apartment::enter() else {
        return false;
    };
    KeyCredentialManager::DeleteAsync(&name(label))
        .and_then(|operation| operation.join())
        .is_ok()
}
