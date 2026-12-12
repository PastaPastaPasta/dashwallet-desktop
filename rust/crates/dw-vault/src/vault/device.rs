use super::{
    BackupKek, GrantKind, Inner, Key32, LockState, PASSPHRASE_MAX_AGE_SECS, UnlockScope, Vault,
    VaultError, VaultFile, VaultStatus, crypto, file, open_policy, retry_after, verify_manifest,
};
use crate::file::DeviceSlot;
use sha2::{Digest, Sha256};
use std::sync::MutexGuard;
use zeroize::Zeroizing;

fn device_label(file: &VaultFile, generation: &[u8; 16]) -> String {
    let mut hash = Sha256::new();
    hash.update(b"DashPay Desktop/device/v1");
    hash.update(file::slot_b_aad(&file.vault_id, &file.network));
    hash.update(generation);
    hex::encode(hash.finalize())
}

pub(super) fn label(file: &VaultFile) -> Option<String> {
    let device = file.slot_b.as_ref()?.device.as_ref()?;
    Some(device_label(file, &device.generation))
}

fn device_aad(
    file: &VaultFile,
    generation: &[u8; 16],
    domain: &[u8],
) -> Result<Vec<u8>, VaultError> {
    let slot = file.slot_p.as_ref().ok_or(VaultError::NotEncrypted)?;
    let mut aad = domain.to_vec();
    aad.extend(file::slot_p_aad(
        &file.vault_id,
        &file.network,
        &slot.kdf,
        &slot.salt,
    ));
    aad.extend(generation);
    aad.extend(&slot.wrapped_dek.nonce);
    aad.extend(&slot.wrapped_dek.ct);
    Ok(aad)
}

pub(super) fn wrap_aad(
    file: &VaultFile,
    generation: Option<&[u8; 16]>,
) -> Result<Vec<u8>, VaultError> {
    match generation {
        Some(id) => device_aad(file, id, b"dw-vault/device-dek/v1"),
        None => Ok(file::slot_b_aad(&file.vault_id, &file.network)),
    }
}

fn check_throttle(file: &VaultFile, now: u64) -> Result<(), VaultError> {
    if let Some(retry_after_secs) = retry_after(&file.throttle, now) {
        return Err(VaultError::Throttled { retry_after_secs });
    }
    if file.throttle.failed_attempts >= 8 {
        return Err(VaultError::CredentialRequired);
    }
    Ok(())
}

impl Vault {
    pub(super) fn device_prompt(&self) -> Result<MutexGuard<'_, ()>, VaultError> {
        self.shared
            .device_prompt
            .try_lock()
            .map_err(|_| VaultError::QuickUnlockUnavailable)
    }

    pub(super) fn retire_device(&self, label: Option<String>) {
        if let Some(label) = label
            && let Some(provider) = &self.shared.config.device_auth
            && provider.remove(self.dir(), &label).is_err()
        {
            tracing::warn!("could not retire a device credential");
        }
    }

    pub fn device_available(&self) -> bool {
        self.shared
            .config
            .device_auth
            .as_ref()
            .is_some_and(|provider| provider.available())
    }

    pub fn enroll_device(&self, grant_id: &str) -> Result<VaultStatus, VaultError> {
        let _prompt = self.device_prompt()?;
        let provider = self
            .shared
            .config
            .device_auth
            .as_ref()
            .ok_or(VaultError::QuickUnlockUnavailable)?;
        self.check_grant(grant_id, GrantKind::ChangeCredential, None)?;
        let generation = crypto::random_array()?;
        let label = {
            let inner = self.inner();
            if Self::state_of(&inner) != LockState::Unlocked {
                return Err(VaultError::Locked);
            }
            let file = inner.file.as_ref().ok_or(VaultError::NoVault)?;
            if file.slot_p.is_none() {
                return Err(VaultError::NotEncrypted);
            }
            device_label(file, &generation)
        };
        let key = provider.derive(self.dir(), &label, true)?;
        if let Err(error) = self.publish_quick_key(grant_id, &key, Some(generation)) {
            self.retire_device(Some(label));
            return Err(error);
        }
        Ok(self.status())
    }

    pub(super) fn seal_device_backup(
        &self,
        file: &VaultFile,
        key: &Key32,
        generation: [u8; 16],
    ) -> Result<DeviceSlot, VaultError> {
        let inner = self.inner();
        let backup = inner.backup_kek.as_ref().ok_or(VaultError::Locked)?;
        let aad = device_aad(file, &generation, b"dw-vault/device-backup/v1")?;
        let wrapped_backup = crypto::seal(key, &backup.key[..], &aad)?;
        Ok(DeviceSlot {
            generation,
            wrapped_backup,
        })
    }

    pub(super) fn prompt_device(&self, unlocking: bool) -> Result<(Key32, u64), VaultError> {
        let _prompt = self.device_prompt()?;
        let provider = self
            .shared
            .config
            .device_auth
            .as_ref()
            .ok_or(VaultError::QuickUnlockUnavailable)?;
        let (label, epoch) = {
            let inner = self.inner();
            if unlocking && Self::state_of(&inner) != LockState::Locked {
                return Err(VaultError::CredentialRequired);
            }
            let file = inner.file.as_ref().ok_or(VaultError::NoVault)?;
            check_throttle(file, self.now())?;
            (
                label(file).ok_or(VaultError::QuickUnlockUnavailable)?,
                inner.epoch,
            )
        };
        Ok((provider.derive(self.dir(), &label, false)?, epoch))
    }

    pub(super) fn open_quick_key(
        &self,
        inner: &mut Inner,
        key: &[u8],
        epoch: Option<u64>,
        total: u64,
    ) -> Result<Key32, VaultError> {
        let now = self.now();
        let file = inner.file.as_ref().ok_or(VaultError::NoVault)?;
        let slot = file
            .slot_b
            .as_ref()
            .ok_or(VaultError::QuickUnlockUnavailable)?;
        if let Some(epoch) = epoch {
            if epoch != inner.epoch || slot.device.is_none() {
                return Err(VaultError::Locked);
            }
            check_throttle(file, now)?;
        }
        let key = key.try_into().map_err(|_| {
            VaultError::InvalidArgument("the quick-unlock key must be 32 bytes".into())
        })?;
        let opened = crypto::open(
            key,
            &slot.wrapped_dek,
            &wrap_aad(file, slot.device.as_ref().map(|record| &record.generation))?,
        )
        .ok_or(VaultError::QuickUnlockUnavailable)?;
        let dek: Key32 = Zeroizing::new(
            opened[..]
                .try_into()
                .map_err(|_| VaultError::Corrupt("data key length".into()))?,
        );
        let manifest = verify_manifest(file, &dek, inner.high_water)?;
        let policy = open_policy(file, &dek, inner.policy_floor)?.unwrap_or_default();
        inner.high_water = inner.high_water.max(manifest.generation);
        if !policy
            .last_passphrase_at
            .is_some_and(|at| at <= now && now - at <= PASSPHRASE_MAX_AGE_SECS)
        {
            return Err(VaultError::PassphraseStale);
        }
        if total > policy.spend_limit_duffs {
            return Err(VaultError::QuickUnlockLimitExceeded {
                limit_duffs: policy.spend_limit_duffs,
            });
        }
        Ok(dek)
    }

    pub fn unlock_device(&self) -> Result<VaultStatus, VaultError> {
        let (key, epoch) = self.prompt_device(true)?;
        let _writer = self.writer();
        let (link_dek, vault_id) = {
            let ops = self.epoch_guard();
            let mut inner = self.inner();
            let dek = self.open_quick_key(&mut inner, &key[..], Some(epoch), 0)?;
            let file = inner.file.as_ref().ok_or(VaultError::NoVault)?;
            let slot = file.slot_p.as_ref().ok_or(VaultError::NotEncrypted)?;
            let device = file
                .slot_b
                .as_ref()
                .and_then(|slot| slot.device.as_ref())
                .ok_or(VaultError::QuickUnlockUnavailable)?;
            let backup = crypto::open(
                &key,
                &device.wrapped_backup,
                &device_aad(file, &device.generation, b"dw-vault/device-backup/v1")?,
            )
            .ok_or(VaultError::QuickUnlockUnavailable)?;
            let backup = BackupKek {
                kdf: slot.kdf,
                salt: slot.salt.clone(),
                key: Zeroizing::new(
                    backup[..]
                        .try_into()
                        .map_err(|_| VaultError::QuickUnlockUnavailable)?,
                ),
            };
            let vault_id = file.vault_id.clone();
            inner.install_key(Zeroizing::new(*dek), UnlockScope::Full, &ops);
            inner.device_unlocked = true;
            inner.backup_kek = Some(backup);
            super::clear_signing_window(&mut inner);
            (dek, vault_id)
        };
        self.sync_links_after_key(&link_dek, &vault_id);
        Ok(self.status())
    }
}
