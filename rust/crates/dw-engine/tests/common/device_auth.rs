use dw_vault::{Credential, DeviceAuth, DeviceOperation, GrantPurpose, Vault, VaultError};
use std::path::Path;
use zeroize::Zeroizing;

pub struct TestDevice;

impl DeviceAuth for TestDevice {
    fn available(&self) -> bool {
        true
    }

    fn derive(
        &self,
        _: &Path,
        _: &str,
        _: DeviceOperation,
    ) -> Result<Zeroizing<[u8; 32]>, dw_vault::DeviceFailure> {
        Ok(Zeroizing::new([42; 32]))
    }

    fn remove(&self, _: &Path, _: &str) -> Result<(), VaultError> {
        Ok(())
    }
}

pub fn enroll(vault: &Vault, passphrase: &[u8]) -> Result<(), VaultError> {
    let grant = vault.authorize(
        GrantPurpose::ChangeCredential,
        None,
        Credential::Passphrase(passphrase),
    )?;
    vault.enroll_device(&grant.id)?;
    Ok(())
}
