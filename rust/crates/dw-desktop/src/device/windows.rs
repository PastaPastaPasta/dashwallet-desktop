use super::{DeviceError, DeviceFailure};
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

struct Apartment(std::marker::PhantomData<*mut ()>);

impl Apartment {
    fn enter() -> Option<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.ok()?;
        Some(Self(std::marker::PhantomData))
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

fn attested(status: KeyCredentialAttestationStatus, bytes: u32) -> Result<(), DeviceError> {
    match status {
        KeyCredentialAttestationStatus::Success if bytes > 0 => Ok(()),
        KeyCredentialAttestationStatus::NotSupported => Err(DeviceError::AttestationUnsupported),
        _ => Err(DeviceError::AttestationFailed),
    }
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

pub(super) fn derive(
    _dir: &Path,
    label: &str,
    enroll: bool,
) -> Result<Zeroizing<[u8; 32]>, DeviceFailure> {
    let _apartment = Apartment::enter().ok_or(DeviceError::Unavailable)?;
    let request = if enroll {
        KeyCredentialManager::RequestCreateAsync(
            &name(label),
            KeyCredentialCreationOption::FailIfExists,
        )
    } else {
        KeyCredentialManager::OpenAsync(&name(label))
    }
    .and_then(|operation| operation.join())
    .map_err(|_| DeviceError::Unavailable)?;
    if request.Status().ok() != Some(KeyCredentialStatus::Success) {
        return Err(DeviceError::Unavailable.into());
    }
    let result = (|| {
        let credential = request.Credential().map_err(|_| DeviceError::Unavailable)?;
        if enroll {
            let proof = credential
                .GetAttestationAsync()
                .and_then(|op| op.join())
                .map_err(|_| DeviceError::AttestationFailed)?;
            let status = proof.Status().map_err(|_| DeviceError::AttestationFailed)?;
            let bytes = proof
                .AttestationBuffer()
                .and_then(|buffer| buffer.Length())
                .unwrap_or(0);
            attested(status, bytes)?;
        }
        let key = sign(&credential, label).ok_or(DeviceError::Unavailable)?;
        if enroll && sign(&credential, label).as_ref() != Some(&key) {
            return Err(DeviceError::Unavailable);
        }
        Ok(key)
    })();
    result.map_err(|error| DeviceFailure {
        error,
        created: enroll,
    })
}

#[test]
fn attestation_must_succeed_and_include_evidence() {
    use KeyCredentialAttestationStatus as Status;
    assert_eq!(
        attested(Status::TemporaryFailure, 1),
        Err(DeviceError::AttestationFailed)
    );
    assert_eq!(
        attested(Status::NotSupported, 0),
        Err(DeviceError::AttestationUnsupported)
    );
    assert!(attested(Status::UnknownError, 1).is_err());
    assert!(attested(Status::Success, 0).is_err());
    assert!(attested(Status::Success, 1).is_ok());
}

pub(super) fn remove(_dir: &Path, label: &str) -> bool {
    let Some(_apartment) = Apartment::enter() else {
        return false;
    };
    let name = name(label);
    KeyCredentialManager::DeleteAsync(&name)
        .and_then(|operation| operation.join())
        .is_ok()
        || KeyCredentialManager::OpenAsync(&name)
            .and_then(|operation| operation.join())
            .and_then(|request| request.Status())
            .is_ok_and(|status| status == KeyCredentialStatus::NotFound)
}
