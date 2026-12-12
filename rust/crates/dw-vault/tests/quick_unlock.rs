//! Slot B (quick unlock), the forgot-passphrase recovery and `destroy`
//! (docs/contracts/m2-engine.md §2.9; IOS-009, IOS-011, IOS-014, IOS-016,
//! IOS-109). Rust enforces the spending limit and the passphrase age, so
//! these tests are the control, not the UI.

#![allow(non_snake_case)] // test names carry checklist ids (IOS-011, …)

mod common;

use common::*;
use dw_vault::mnemonic;
use dw_vault::{
    Credential, DEFAULT_QUICK_UNLOCK_SPEND_LIMIT, GrantKind, GrantPurpose, LockState,
    PASSPHRASE_MAX_AGE_SECS, QUICK_UNLOCK_SPEND_LIMITS, UnlockScope, Vault, VaultError,
};
use key_wallet::Network;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

const PHRASE: &[u8] =
    b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

fn change_credential_grant(v: &Vault) -> String {
    v.authorize(
        GrantPurpose::ChangeCredential,
        None,
        Credential::Passphrase(PASS),
    )
    .expect("passphrase grant")
    .id
}

/// Encrypted vault with wallets 1 and 2, quick unlock enrolled, locked.
fn enrolled(fx: &Fixture) -> (Vault, Vec<u8>) {
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();
    let key = v.enroll_quick_unlock(&change_credential_grant(&v)).unwrap();
    v.lock();
    (v, key.to_vec())
}

fn spend(max_duffs: u64) -> GrantPurpose {
    GrantPurpose::Spend { max_duffs }
}

#[derive(Default)]
struct Device {
    keys: Mutex<HashMap<String, Zeroizing<[u8; 32]>>>,
    during_prompt: Mutex<Option<Vault>>,
    deny: std::sync::atomic::AtomicBool,
    fail_attestation: std::sync::atomic::AtomicBool,
    removal_fails: std::sync::atomic::AtomicBool,
}

impl dw_vault::DeviceAuth for Device {
    fn available(&self) -> bool {
        true
    }

    fn derive(
        &self,
        _: &Path,
        label: &str,
        operation: dw_vault::DeviceOperation,
    ) -> Result<Zeroizing<[u8; 32]>, dw_vault::DeviceFailure> {
        if let Some(vault) = self.during_prompt.lock().unwrap().take() {
            vault.lock();
        }
        if self.deny.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(dw_vault::DeviceFailure {
                error: VaultError::QuickUnlockUnavailable,
                created: false,
            });
        }
        let mut keys = self.keys.lock().unwrap();
        if operation == dw_vault::DeviceOperation::Enroll {
            let bytes = hex::decode(label).unwrap().try_into().unwrap();
            assert!(
                keys.insert(label.to_string(), Zeroizing::new(bytes))
                    .is_none()
            );
            if self
                .fail_attestation
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                return Err(dw_vault::DeviceFailure {
                    error: VaultError::AttestationFailed,
                    created: true,
                });
            }
        }
        keys.get(label).cloned().ok_or(dw_vault::DeviceFailure {
            error: VaultError::QuickUnlockUnavailable,
            created: false,
        })
    }

    fn remove(&self, _: &Path, label: &str) -> Result<(), VaultError> {
        if self.removal_fails.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(VaultError::QuickUnlockUnavailable);
        }
        self.keys.lock().unwrap().remove(label);
        Ok(())
    }
}

fn with_device(fixture: &Fixture, device: &Arc<Device>) -> Vault {
    let mut config = fixture.config();
    config.device_auth = Some(device.clone());
    Vault::open(fixture.vault_dir(), Network::Regtest, "regtest", config).unwrap()
}

fn device_vault(fixture: &Fixture, device: &Arc<Device>) -> Vault {
    let vault = with_device(fixture, device);
    vault.create(Some(PASS)).unwrap();
    vault.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    vault
        .enroll_device(&change_credential_grant(&vault))
        .unwrap();
    vault
}

#[test]
fn rotating_the_passphrase_removes_legacy_enrollment_too() {
    let fixture = Fixture::new();
    let (vault, key) = enrolled(&fixture);
    assert!(vault.status().legacy_quick_unlock);
    vault.change_passphrase(PASS, OTHER).unwrap();
    drop(vault);
    let vault = fixture.open();
    assert!(!vault.status().quick_unlock_enrolled);
    assert_eq!(
        vault
            .authorize(spend(1), Some(&wallet(1)), Credential::QuickUnlock(&key))
            .unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    vault.unlock(OTHER, UnlockScope::Full).unwrap();
}

#[test]
fn a_failed_setup_retires_only_a_newly_created_credential() {
    use std::sync::atomic::Ordering::SeqCst;
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    device.removal_fails.store(true, SeqCst);
    device.deny.store(true, SeqCst);
    assert_eq!(
        vault
            .enroll_device(&change_credential_grant(&vault))
            .unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    let pending = || {
        std::fs::read_dir(fixture.vault_dir())
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("retire-device-")
            })
            .count()
    };
    assert_eq!(pending(), 0);
    device.deny.store(false, SeqCst);
    device.fail_attestation.store(true, SeqCst);
    assert_eq!(
        vault
            .enroll_device(&change_credential_grant(&vault))
            .unwrap_err(),
        VaultError::AttestationFailed
    );
    assert_eq!(pending(), 1);
    assert_eq!(device.keys.lock().unwrap().len(), 2);
    drop(vault);
    device.removal_fails.store(false, SeqCst);
    let vault = with_device(&fixture, &device);
    vault.retry_device_removals();
    assert_eq!(pending(), 0);
    assert_eq!(device.keys.lock().unwrap().len(), 1);
    vault.unlock_device().unwrap();
}

#[test]
fn device_grants_preflight_again_before_prompting_even_without_a_full_key() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    vault.lock();
    for state in [LockState::Locked, LockState::UnlockedMixingOnly] {
        if state == LockState::UnlockedMixingOnly {
            vault.unlock(PASS, UnlockScope::MixingOnly).unwrap();
        }
        assert!(vault.device_approval_eligible(&[spend(1)]));
        assert!(!vault.device_approval_eligible(&[spend(DEFAULT_QUICK_UNLOCK_SPEND_LIMIT + 1)]));
        vault
            .authorize(spend(1), Some(&wallet(1)), Credential::Device)
            .unwrap();
        assert_eq!(vault.lock_state(), state);
    }
    fixture.clock.advance(PASSPHRASE_MAX_AGE_SECS + 1);
    device.deny.store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        vault
            .authorize(spend(1), Some(&wallet(1)), Credential::Device)
            .unwrap_err(),
        VaultError::PassphraseStale
    );
}

#[test]
fn a_locked_offer_cannot_authorize_from_the_display_copy() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    drop(device_vault(&fixture, &device));
    let mut file = fixture.read_json();
    file["quick_unlock"]["spend_limit_duffs"] = 500_000_000u64.into();
    fixture.write_json(&file);
    let vault = with_device(&fixture, &device);
    assert!(vault.device_approval_eligible(&[spend(500_000_000)]));
    assert!(matches!(
        vault.authorize(spend(500_000_000), Some(&wallet(1)), Credential::Device),
        Err(VaultError::Corrupt(_))
    ));
    assert_eq!(vault.lock_state(), LockState::Locked);
}

#[test]
fn failed_retirement_retries_after_reopening_without_touching_the_new_enrollment() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    device
        .removal_fails
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(!vault.remove_quick_unlock().unwrap().quick_unlock_enrolled);
    vault
        .enroll_device(&change_credential_grant(&vault))
        .unwrap();
    assert_eq!(device.keys.lock().unwrap().len(), 2);
    drop(vault);
    let vault = with_device(&fixture, &device);
    device
        .removal_fails
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(vault.device_available());
    assert_eq!(device.keys.lock().unwrap().len(), 1);
    vault.unlock_device().unwrap();
}

#[test]
fn device_eligibility_uses_the_sealed_policy_without_prompting() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    device.deny.store(true, std::sync::atomic::Ordering::SeqCst);
    let cap = DEFAULT_QUICK_UNLOCK_SPEND_LIMIT;
    assert!(vault.device_approval_eligible(&[spend(cap)]));
    assert!(!vault.device_approval_eligible(&[spend(cap), spend(1)]));
    assert!(!vault.device_approval_eligible(&[GrantPurpose::IdentityScan]));
    fixture.clock.rewind_wall(1);
    assert!(!vault.device_approval_eligible(&[spend(1)]));
    fixture.clock.advance(1);
    vault
        .enroll_quick_unlock(&change_credential_grant(&vault))
        .unwrap();
    assert!(vault.status().legacy_quick_unlock);
    assert!(!vault.device_approval_eligible(&[spend(1)]));
    vault.remove_quick_unlock().unwrap();
    assert!(!vault.status().legacy_quick_unlock);
}

#[test]
fn device_unlock_preserves_backups_but_never_grants_ambient_authority() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    drop(device_vault(&fixture, &device));
    let vault = with_device(&fixture, &device);
    allow_window(&vault);
    fixture.clock.advance(60);
    assert_eq!(vault.unlock_device().unwrap().state, LockState::Unlocked);
    assert!(!vault.signing_window_open());
    assert_eq!(vault.quick_unlock_policy().last_passphrase_at, Some(T0));
    let bundle = vault
        .backup_bundle(&wallet(1), None, b"{}", b"hdr")
        .unwrap();
    let destination = Fixture::new();
    let restored = destination.open();
    restored.create(None).unwrap();
    let (recovered, payload) = restored
        .open_backup_bundle(&bundle, Some(PASS), None, b"hdr")
        .unwrap();
    assert_eq!(&payload[..], b"{}");
    assert_eq!(&recovered.seed[..], &secret(1).seed[..]);
    assert_eq!(&recovered.mnemonic[..], &secret(1).mnemonic[..]);
    for purpose in [
        GrantPurpose::IdentityScan,
        GrantPurpose::RevealSecret,
        spend(1),
    ] {
        assert!(
            vault
                .authorize(purpose, Some(&wallet(1)), Credential::None)
                .is_err()
        );
    }
    assert!(
        vault
            .authorize(GrantPurpose::ChangeCredential, None, Credential::Device)
            .is_err()
    );
    let cap = DEFAULT_QUICK_UNLOCK_SPEND_LIMIT;
    assert_eq!(
        vault
            .authorize_set(
                &[spend(cap), spend(1)],
                Some(&wallet(1)),
                Credential::Device
            )
            .unwrap_err(),
        VaultError::QuickUnlockLimitExceeded { limit_duffs: cap }
    );
    vault
        .authorize(spend(cap), Some(&wallet(1)), Credential::Device)
        .unwrap();
    vault.lock();
    fixture.clock.advance(PASSPHRASE_MAX_AGE_SECS);
    assert_eq!(
        vault.unlock_device().unwrap_err(),
        VaultError::PassphraseStale
    );
    assert_eq!(vault.lock_state(), LockState::Locked);
    vault.unlock(PASS, UnlockScope::Full).unwrap();
}

#[test]
fn device_enrollment_and_prompt_are_bound_to_the_original_epoch() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    assert_eq!(
        vault.enroll_device("missing").unwrap_err(),
        VaultError::GrantInvalid
    );
    let grant = change_credential_grant(&vault);
    *device.during_prompt.lock().unwrap() = Some(vault.clone());
    assert!(vault.enroll_device(&grant).is_err());
    assert_eq!(device.keys.lock().unwrap().len(), 1);
    vault.unlock_device().unwrap();
    *device.during_prompt.lock().unwrap() = Some(vault.clone());
    assert!(
        vault
            .authorize(spend(1), Some(&wallet(1)), Credential::Device)
            .is_err()
    );
    assert_eq!(vault.lock_state(), LockState::Locked);
    device.deny.store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        vault.unlock_device().unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    assert_eq!(vault.status().failed_attempts, 0);
    vault.unlock(PASS, UnlockScope::Full).unwrap();
    vault.remove_quick_unlock().unwrap();
    assert!(device.keys.lock().unwrap().is_empty());
}

#[test]
fn device_unlock_neither_bypasses_nor_resets_passphrase_throttling() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    vault.lock();
    for _ in 0..3 {
        assert!(vault.unlock(OTHER, UnlockScope::Full).is_err());
    }
    assert_eq!(
        vault.unlock_device().unwrap_err(),
        VaultError::Throttled {
            retry_after_secs: 60
        }
    );
    fixture.clock.advance(60);
    assert_eq!(vault.unlock_device().unwrap().failed_attempts, 3);
    vault.lock();
    assert_eq!(
        vault
            .unlock(PASS, UnlockScope::Full)
            .unwrap()
            .failed_attempts,
        0
    );
}

#[test]
fn device_unlock_requires_an_intact_backup_key() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    drop(device_vault(&fixture, &device));
    let mut file = fixture.read_json();
    let ciphertext = &mut file["slot_b"]["device"]["wrapped_backup"]["ct"];
    *ciphertext = flip_hex(ciphertext.as_str().unwrap()).into();
    fixture.write_json(&file);
    let vault = with_device(&fixture, &device);
    assert_eq!(
        vault.unlock_device().unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    assert_eq!(vault.lock_state(), LockState::Locked);
    vault.unlock(PASS, UnlockScope::Full).unwrap();
}

#[test]
fn destroy_retires_the_native_key() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = with_device(&fixture, &device);
    vault.create(Some(PASS)).unwrap();
    vault
        .enroll_device(&change_credential_grant(&vault))
        .unwrap();
    vault.destroy(Credential::Passphrase(PASS)).unwrap();
    assert!(device.keys.lock().unwrap().is_empty());
}

#[test]
fn restoring_a_retired_device_record_cannot_authorize_after_rotation() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    let previous = fixture.read_json()["slot_b"].clone();
    let keys = device.keys.lock().unwrap().clone();
    vault.change_passphrase(PASS, OTHER).unwrap();
    let mut file = fixture.read_json();
    file["slot_b"] = previous;
    fixture.write_json(&file);
    *device.keys.lock().unwrap() = keys;
    let reopened = with_device(&fixture, &device);
    assert_eq!(
        reopened
            .authorize(spend(1), Some(&wallet(1)), Credential::Device)
            .unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    assert_eq!(
        reopened.unlock_device().unwrap_err(),
        VaultError::QuickUnlockUnavailable
    );
    reopened.unlock(OTHER, UnlockScope::Full).unwrap();
}

#[test]
fn rotating_the_passphrase_retires_device_and_its_backup_key() {
    let fixture = Fixture::new();
    let device = Arc::new(Device::default());
    let vault = device_vault(&fixture, &device);
    vault
        .enroll_device(&change_credential_grant(&vault))
        .unwrap();
    assert_eq!(device.keys.lock().unwrap().len(), 1);
    vault.change_passphrase(PASS, OTHER).unwrap();
    assert!(device.keys.lock().unwrap().is_empty());
    let vault = with_device(&fixture, &device);
    assert!(!vault.status().quick_unlock_enrolled);
    assert!(vault.unlock_device().is_err());
    vault.unlock(OTHER, UnlockScope::Full).unwrap();
}

#[test]
fn test_IOS_011_enrol_needs_an_encrypted_vault_and_a_passphrase_grant() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(None).unwrap();
    assert_eq!(
        v.enroll_quick_unlock("nope").unwrap_err(),
        VaultError::NotEncrypted
    );

    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    assert_eq!(
        v.enroll_quick_unlock("nope").unwrap_err(),
        VaultError::GrantInvalid
    );
    // A grant for another purpose is refused and left alone.
    let reveal = v
        .authorize(
            GrantPurpose::RevealSecret,
            Some(&wallet(1)),
            Credential::Passphrase(PASS),
        )
        .unwrap();
    assert_eq!(
        v.enroll_quick_unlock(&reveal.id).unwrap_err(),
        VaultError::GrantPurposeMismatch
    );

    let key = v.enroll_quick_unlock(&change_credential_grant(&v)).unwrap();
    assert_eq!(key.len(), 32);
    assert!(v.status().quick_unlock_enrolled);
    let policy = v.quick_unlock_policy();
    assert!(policy.enrolled);
    assert_eq!(policy.spend_limit_duffs, DEFAULT_QUICK_UNLOCK_SPEND_LIMIT);
    assert_eq!(policy.passphrase_max_age_secs, PASSPHRASE_MAX_AGE_SECS);
    assert_eq!(policy.last_passphrase_at, Some(T0));
    // The wrap key is not in the file.
    let raw = fx.raw();
    assert!(
        !raw.windows(key.len()).any(|w| w == &key[..]),
        "wrap key leaked into the vault file"
    );
    assert!(!String::from_utf8_lossy(&raw).contains(&hex::encode(&key[..])));
}

#[test]
fn test_IOS_016_quick_unlock_spends_up_to_the_limit_only() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    let w = Some(&wallet(1));

    let grant = v
        .authorize(
            spend(DEFAULT_QUICK_UNLOCK_SPEND_LIMIT),
            w,
            Credential::QuickUnlock(&key),
        )
        .unwrap();
    // The lock state does not change; the grant carries its own key.
    assert_eq!(v.lock_state(), LockState::Locked);
    let token = v.redeem_grant(&grant.id, GrantKind::Spend, w).unwrap();
    v.signer(&wallet(1), &token)
        .expect("signer from the grant's key");

    assert_eq!(
        v.authorize(
            spend(DEFAULT_QUICK_UNLOCK_SPEND_LIMIT + 1),
            w,
            Credential::QuickUnlock(&key)
        ),
        Err(VaultError::QuickUnlockLimitExceeded {
            limit_duffs: DEFAULT_QUICK_UNLOCK_SPEND_LIMIT
        })
    );
    v.authorize(GrantPurpose::SignMessage, w, Credential::QuickUnlock(&key))
        .unwrap();
}

#[test]
fn test_IOS_011_quick_unlock_never_reveals_wipes_or_changes_credentials() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    for (purpose, w) in [
        (GrantPurpose::RevealSecret, Some(wallet(1))),
        (GrantPurpose::Wipe, Some(wallet(1))),
        (GrantPurpose::ChangeCredential, None),
        // The identity scan releases the master key: never by quick unlock
        // (E0-04 design §3.7).
        (GrantPurpose::IdentityScan, Some(wallet(1))),
    ] {
        assert_eq!(
            v.authorize(purpose, w.as_ref(), Credential::QuickUnlock(&key)),
            Err(VaultError::CredentialRequired),
            "{purpose:?}"
        );
    }
    // Also while unlocked.
    v.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(
        v.authorize(
            GrantPurpose::RevealSecret,
            Some(&wallet(1)),
            Credential::QuickUnlock(&key)
        ),
        Err(VaultError::CredentialRequired)
    );
}

#[test]
fn test_IOS_011_wrong_or_stale_keys_are_refused() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    let w = Some(&wallet(1));
    assert_eq!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&[7; 32])),
        Err(VaultError::QuickUnlockUnavailable)
    );
    assert!(matches!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&[7; 5])),
        Err(VaultError::InvalidArgument(_))
    ));
    // A failed quick unlock does not count toward the passphrase throttle.
    assert_eq!(v.status().failed_attempts, 0);

    // Re-enrolling replaces the key; the old one stops working.
    let fresh = v.enroll_quick_unlock(&change_credential_grant(&v)).unwrap();
    assert_eq!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&key)),
        Err(VaultError::QuickUnlockUnavailable)
    );
    v.authorize(spend(1), w, Credential::QuickUnlock(&fresh))
        .unwrap();

    // Removing slot B: unavailable; idempotent.
    assert!(!v.remove_quick_unlock().unwrap().quick_unlock_enrolled);
    v.remove_quick_unlock().unwrap();
    assert_eq!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&fresh)),
        Err(VaultError::QuickUnlockUnavailable)
    );
}

#[test]
fn test_IOS_011_passphrase_older_than_seven_days_stales_quick_unlock() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    let w = Some(&wallet(1));
    fx.clock.advance(PASSPHRASE_MAX_AGE_SECS);
    v.authorize(spend(1), w, Credential::QuickUnlock(&key))
        .unwrap();
    fx.clock.advance(1);
    assert_eq!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&key)),
        Err(VaultError::PassphraseStale)
    );

    // Entering the passphrase refreshes it, and the time survives a restart.
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.lock();
    let reopened = fx.open();
    assert!(reopened.status().quick_unlock_enrolled);
    assert_eq!(
        reopened.quick_unlock_policy().last_passphrase_at,
        Some(T0 + PASSPHRASE_MAX_AGE_SECS + 1)
    );
    reopened
        .authorize(spend(1), w, Credential::QuickUnlock(&key))
        .unwrap();
}

#[test]
fn test_IOS_016_spending_limit_options_need_a_passphrase_grant() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    let w = Some(&wallet(1));
    let grant = change_credential_grant(&v);
    assert!(matches!(
        v.set_quick_unlock_spend_limit(&grant, 12_345),
        Err(VaultError::InvalidArgument(_))
    ));
    // The invalid value did not consume the grant.
    let policy = v.set_quick_unlock_spend_limit(&grant, 100_000_000).unwrap();
    assert_eq!(policy.spend_limit_duffs, 100_000_000);
    v.authorize(spend(100_000_000), w, Credential::QuickUnlock(&key))
        .unwrap();

    let policy = v
        .set_quick_unlock_spend_limit(&change_credential_grant(&v), 0)
        .unwrap();
    assert_eq!(policy.spend_limit_duffs, 0);
    assert_eq!(
        v.authorize(spend(1), w, Credential::QuickUnlock(&key)),
        Err(VaultError::QuickUnlockLimitExceeded { limit_duffs: 0 })
    );

    // The limit survives removal and re-enrolment.
    v.remove_quick_unlock().unwrap();
    v.enroll_quick_unlock(&change_credential_grant(&v)).unwrap();
    assert_eq!(v.quick_unlock_policy().spend_limit_duffs, 0);
}

#[test]
fn test_IOS_016_editing_the_policy_in_the_file_is_detected() {
    let fx = Fixture::new();
    let (_v, key) = enrolled(&fx);
    let mut json = fx.read_json();
    json["quick_unlock"]["spend_limit_duffs"] = serde_json::json!(500_000_000u64);
    fx.write_json(&json);
    let v = fx.open();
    // The display copy shows the edit, but authorize checks the sealed one.
    assert_eq!(v.quick_unlock_policy().spend_limit_duffs, 500_000_000);
    assert!(matches!(
        v.authorize(
            spend(500_000_000),
            Some(&wallet(1)),
            Credential::QuickUnlock(&key)
        ),
        Err(VaultError::Corrupt(_))
    ));

    // Refreshing the passphrase time in the file is detected the same way.
    let fx = Fixture::new();
    let (_v, key) = enrolled(&fx);
    fx.clock.advance(PASSPHRASE_MAX_AGE_SECS + 1);
    let mut json = fx.read_json();
    json["quick_unlock"]["last_passphrase_at"] =
        serde_json::json!(T0 + PASSPHRASE_MAX_AGE_SECS + 1);
    fx.write_json(&json);
    assert!(matches!(
        fx.open()
            .authorize(spend(1), Some(&wallet(1)), Credential::QuickUnlock(&key)),
        Err(VaultError::Corrupt(_))
    ));
}

#[test]
fn test_IOS_014_recovery_replaces_the_vault_with_the_phrase() {
    let fx = Fixture::new();
    let phrase_secret = mnemonic::derive_secret(PHRASE, b"", false).unwrap();
    let id = mnemonic::wallet_id_for_seed(&phrase_secret.seed, Network::Regtest).unwrap();
    let device = Arc::new(Device::default());
    let v = with_device(&fx, &device);
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&id, &phrase_secret).unwrap();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();
    v.enroll_device(&change_credential_grant(&v)).unwrap();
    v.lock();
    let old_file = fx.raw();

    // The phrase must derive the wallet.
    assert_eq!(
        v.recover_with_mnemonic(&wallet(2), PHRASE, b"", OTHER),
        Err(VaultError::RecoveryMismatch)
    );
    assert_eq!(
        v.recover_with_mnemonic(&id, b"not a phrase", b"", OTHER),
        Err(VaultError::RecoveryMismatch)
    );
    assert_eq!(
        v.recover_with_mnemonic(&id, PHRASE, b"wrong 25th word", OTHER),
        Err(VaultError::RecoveryMismatch)
    );
    assert!(matches!(
        v.recover_with_mnemonic(&id, PHRASE, b"", b""),
        Err(VaultError::PassphraseRejected(_))
    ));
    assert_eq!(fx.raw(), old_file, "a refused recovery changed the vault");

    let lost = v.recover_with_mnemonic(&id, PHRASE, b"", OTHER).unwrap();
    assert!(device.keys.lock().unwrap().is_empty());
    assert_eq!(lost, vec![wallet(2)]);
    let status = v.status();
    assert_eq!(status.state, LockState::Unlocked);
    assert!(!status.quick_unlock_enrolled);
    assert_eq!(status.wallets_with_secrets, vec![id]);

    // The old file is kept next to the new one.
    let copies: Vec<_> = std::fs::read_dir(fx.vault_dir())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("vault.dwv.replaced-")
        })
        .collect();
    assert_eq!(copies.len(), 1);
    assert_eq!(std::fs::read(copies[0].path()).unwrap(), old_file);

    // A fresh process: the new passphrase opens it, the old one does not.
    let reopened = fx.open();
    assert!(matches!(
        reopened.unlock(PASS, UnlockScope::Full),
        Err(VaultError::WrongPassphrase { .. })
    ));
    reopened.unlock(OTHER, UnlockScope::Full).unwrap();
    let reveal = reopened
        .authorize(
            GrantPurpose::RevealSecret,
            Some(&id),
            Credential::Passphrase(OTHER),
        )
        .unwrap();
    assert_eq!(
        &reopened.reveal_mnemonic(&id, &reveal.id).unwrap().phrase[..],
        PHRASE
    );
}

#[test]
fn test_IOS_014_recovery_needs_an_encrypted_vault() {
    let fx = Fixture::new();
    let phrase_secret = mnemonic::derive_secret(PHRASE, b"", false).unwrap();
    let id = mnemonic::wallet_id_for_seed(&phrase_secret.seed, Network::Regtest).unwrap();
    let v = fx.open();
    assert_eq!(
        v.recover_with_mnemonic(&id, PHRASE, b"", OTHER),
        Err(VaultError::NoVault)
    );
    v.create(None).unwrap();
    assert_eq!(
        v.recover_with_mnemonic(&id, PHRASE, b"", OTHER),
        Err(VaultError::NotEncrypted)
    );
}

#[test]
fn test_IOS_109_destroy_needs_an_empty_vault_and_the_passphrase() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    assert_eq!(
        v.destroy(Credential::Passphrase(PASS)),
        Err(VaultError::NotEmpty)
    );
    for n in [1, 2] {
        let wipe = v
            .authorize(
                GrantPurpose::Wipe,
                Some(&wallet(n)),
                Credential::Passphrase(PASS),
            )
            .unwrap();
        let token = v
            .redeem_grant(&wipe.id, GrantKind::Wipe, Some(&wallet(n)))
            .unwrap();
        assert!(v.wipe_wallet_secret(&wallet(n), &token).unwrap());
    }
    assert_eq!(
        v.destroy(Credential::QuickUnlock(&key)),
        Err(VaultError::CredentialRequired)
    );
    assert_eq!(
        v.destroy(Credential::None),
        Err(VaultError::CredentialRequired)
    );
    assert!(matches!(
        v.destroy(Credential::Passphrase(b"nope")),
        Err(VaultError::WrongPassphrase { .. })
    ));
    let status = v.destroy(Credential::Passphrase(PASS)).unwrap();
    assert_eq!(status.state, LockState::NoVault);
    assert!(!fx.file_path().exists());
    assert_eq!(fx.open().lock_state(), LockState::NoVault);
    // Idempotent.
    assert_eq!(
        v.destroy(Credential::None).unwrap().state,
        LockState::NoVault
    );
    // A new vault can be created afterwards.
    v.create(Some(OTHER)).unwrap();
}

#[test]
fn test_IOS_009_destroy_of_an_unencrypted_vault_deletes_the_os_store_key() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(None).unwrap();
    assert_eq!(fx.os.len(), 1);
    assert_eq!(
        v.destroy(Credential::None).unwrap().state,
        LockState::NoVault
    );
    assert_eq!(fx.os.len(), 0);
    assert!(!fx.file_path().exists());
}

/// A recovery keeps the replaced vault's sealed spending limit when the
/// data key is in memory. Locked (the passphrase is forgotten) nothing
/// authenticates the old limit: the plain copy can say anything, a valid
/// higher limit included, so the new vault starts at 0.
#[test]
fn a_recovery_keeps_the_spending_limit() {
    for (limit, plain, locked, kept) in [
        (0, None, true, 0),
        (10_000_000, None, true, 0),
        (DEFAULT_QUICK_UNLOCK_SPEND_LIMIT, None, true, 0),
        (0, Some(DEFAULT_QUICK_UNLOCK_SPEND_LIMIT), true, 0),
        (0, Some(123), true, 0),
        (100_000_000, None, false, 100_000_000),
        (0, None, false, 0),
    ] {
        let fx = Fixture::new();
        let phrase_secret = mnemonic::derive_secret(PHRASE, b"", false).unwrap();
        let id = mnemonic::wallet_id_for_seed(&phrase_secret.seed, Network::Regtest).unwrap();
        let mut v = fx.open();
        v.create(Some(PASS)).unwrap();
        v.store_wallet_secret(&id, &phrase_secret).unwrap();
        v.set_quick_unlock_spend_limit(&change_credential_grant(&v), limit)
            .unwrap();
        if let Some(plain) = plain {
            drop(v);
            let mut json = fx.read_json();
            json["quick_unlock"]["spend_limit_duffs"] = serde_json::json!(plain);
            fx.write_json(&json);
            v = fx.open();
        }
        if locked {
            v.lock();
        }
        v.recover_with_mnemonic(&id, PHRASE, b"", OTHER).unwrap();
        let case = format!("{limit} {plain:?} locked={locked}");
        assert_eq!(v.quick_unlock_policy().spend_limit_duffs, kept, "{case}");
        allow_window(&v);
        assert_eq!(v.signing_window_remaining(), Some(kept), "{case}");
    }
}

/// An older sealed policy put back on its own (the file's other parts left
/// as they are) is refused: it no longer counts as the user's limit, and
/// quick unlock and the signing window both fall to 0.
#[test]
fn an_older_sealed_policy_put_back_is_refused() {
    let limit = *QUICK_UNLOCK_SPEND_LIMITS
        .iter()
        .max()
        .expect("spending limit options");
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.set_quick_unlock_spend_limit(&change_credential_grant(&v), limit)
        .unwrap();
    let generous = fx.read_json()["quick_unlock"].clone();
    v.set_quick_unlock_spend_limit(&change_credential_grant(&v), 0)
        .unwrap();
    drop(v);

    let mut json = fx.read_json();
    json["quick_unlock"] = generous;
    fx.write_json(&json);

    let v = fx.open();
    assert_eq!(
        v.authorize(
            spend(limit),
            Some(&wallet(1)),
            Credential::QuickUnlock(&key)
        ),
        Err(VaultError::PassphraseStale)
    );
    v.unlock(PASS, UnlockScope::Full).unwrap();
    allow_window(&v);
    assert_eq!(v.signing_window_remaining(), Some(0));
    assert_eq!(v.quick_unlock_policy().spend_limit_duffs, 0);
    v.lock();
    assert_eq!(
        v.authorize(spend(1), Some(&wallet(1)), Credential::QuickUnlock(&key)),
        Err(VaultError::QuickUnlockLimitExceeded { limit_duffs: 0 })
    );
}

/// Deleting the policy from a vault that had one does not bring back the
/// default: the limit is 0 until the user sets it again.
#[test]
fn a_deleted_policy_counts_as_limit_zero() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    drop(v);
    let mut json = fx.read_json();
    json.as_object_mut()
        .expect("vault file object")
        .remove("quick_unlock");
    fx.write_json(&json);

    let v = fx.open();
    v.unlock(PASS, UnlockScope::Full).unwrap();
    allow_window(&v);
    assert_eq!(v.signing_window_remaining(), Some(0));
    v.lock();
    assert_eq!(
        v.authorize(spend(1), Some(&wallet(1)), Credential::QuickUnlock(&key)),
        Err(VaultError::QuickUnlockLimitExceeded { limit_duffs: 0 })
    );

    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.set_quick_unlock_spend_limit(
        &change_credential_grant(&v),
        DEFAULT_QUICK_UNLOCK_SPEND_LIMIT,
    )
    .unwrap();
    v.lock();
    v.authorize(spend(1), Some(&wallet(1)), Credential::QuickUnlock(&key))
        .expect("the limit the user set again");
}

/// #173 item 10, with quick unlock enrolled: a sealed limit that no longer
/// authenticates refuses quick-unlock payments, the passphrase still checks
/// (it no longer refreshes a policy it can't open), and Settings can set a
/// new limit, which holds after a reopen.
#[test]
fn a_damaged_limit_on_an_enrolled_vault_can_be_set_again() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    let w = wallet(1);
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.set_quick_unlock_spend_limit(
        &change_credential_grant(&v),
        DEFAULT_QUICK_UNLOCK_SPEND_LIMIT,
    )
    .unwrap();
    drop(v);
    let mut json = fx.read_json();
    let ct = json["quick_unlock"]["sealed"]["ct"]
        .as_str()
        .unwrap()
        .to_owned();
    let flipped = format!(
        "{}{}",
        if ct.starts_with('0') { '1' } else { '0' },
        &ct[1..]
    );
    json["quick_unlock"]["sealed"]["ct"] = serde_json::json!(flipped);
    fx.write_json(&json);

    let v = fx.open();
    // The damaged limit counts as none: a quick-unlock payment is refused.
    assert!(
        v.authorize(spend(1), Some(&w), Credential::QuickUnlock(&key))
            .is_err()
    );
    // The passphrase still checks; while unlocked the policy says the limit
    // can't be read, and reports 0, the limit in force, not the plain copy.
    v.unlock(PASS, UnlockScope::Full).unwrap();
    let policy = v.quick_unlock_policy();
    assert!(policy.limit_unreadable);
    assert_eq!(policy.spend_limit_duffs, 0);
    // A passphrase unlock alone repairs nothing: after a reopen without
    // setting the limit, quick unlock is still refused (Q17 T1).
    drop(v);
    let v = fx.open();
    assert!(
        v.authorize(spend(1), Some(&w), Credential::QuickUnlock(&key))
            .is_err()
    );
    // Settings' grant is issued, and the limit is set again.
    v.unlock(PASS, UnlockScope::Full).unwrap();
    let limit = QUICK_UNLOCK_SPEND_LIMITS
        .iter()
        .copied()
        .find(|&l| l > 0 && l != DEFAULT_QUICK_UNLOCK_SPEND_LIMIT)
        .unwrap();
    v.set_quick_unlock_spend_limit(&change_credential_grant(&v), limit)
        .unwrap();
    assert_eq!(v.quick_unlock_policy().spend_limit_duffs, limit);
    assert!(!v.quick_unlock_policy().limit_unreadable);
    drop(v);

    // After a reopen the new limit is the one enforced.
    let v = fx.open();
    assert_eq!(v.quick_unlock_policy().spend_limit_duffs, limit);
    assert!(
        v.authorize(spend(limit), Some(&w), Credential::QuickUnlock(&key))
            .is_ok()
    );
    assert!(
        v.authorize(spend(limit + 1), Some(&w), Credential::QuickUnlock(&key))
            .is_err()
    );
}

/// A phone's biometric unlock of a passphrase vault (docs/design/MOBILE-UNLOCK.md):
/// slot B's key unlocks, under slot B's rules, and never stands in for the passphrase.
#[test]
fn slot_b_unlocks_while_the_passphrase_is_fresh() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    assert_eq!(v.lock_state(), LockState::Locked);
    assert_eq!(
        v.unlock_quick(&[7; 32], UnlockScope::Full),
        Err(VaultError::QuickUnlockUnavailable)
    );
    assert!(matches!(
        v.unlock_quick(&[7; 5], UnlockScope::Full),
        Err(VaultError::InvalidArgument(_))
    ));
    assert_eq!(v.lock_state(), LockState::Locked);
    assert_eq!(v.status().failed_attempts, 0);

    v.unlock_quick(&key, UnlockScope::MixingOnly).unwrap();
    assert_eq!(v.lock_state(), LockState::UnlockedMixingOnly);
    v.lock();
    v.unlock_quick(&key, UnlockScope::Full).unwrap();
    assert_eq!(v.lock_state(), LockState::Unlocked);

    // Unlocked by slot B, the passphrase is still asked where it always is.
    assert_eq!(
        v.authorize(
            GrantPurpose::RevealSecret,
            Some(&wallet(1)),
            Credential::None
        )
        .unwrap_err(),
        VaultError::CredentialRequired
    );
    v.lock();

    fx.clock.advance(PASSPHRASE_MAX_AGE_SECS + 1);
    assert_eq!(
        v.unlock_quick(&key, UnlockScope::Full),
        Err(VaultError::PassphraseStale)
    );
    assert_eq!(v.lock_state(), LockState::Locked);
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.lock();
    v.unlock_quick(&key, UnlockScope::Full).unwrap();
    v.lock();

    assert!(!v.remove_quick_unlock().unwrap().quick_unlock_enrolled);
    assert_eq!(
        v.unlock_quick(&key, UnlockScope::Full),
        Err(VaultError::QuickUnlockUnavailable)
    );
}

#[test]
fn slot_b_waits_out_the_passphrase_throttle() {
    let fx = Fixture::new();
    let (v, key) = enrolled(&fx);
    for _ in 0..3 {
        assert!(v.unlock(b"wrong", UnlockScope::Full).is_err());
    }
    assert!(matches!(
        v.unlock_quick(&key, UnlockScope::Full),
        Err(VaultError::Throttled { .. })
    ));
    assert_eq!(v.lock_state(), LockState::Locked);
}
