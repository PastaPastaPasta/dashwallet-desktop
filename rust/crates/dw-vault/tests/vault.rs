//! Behaviour of the vault through its public API (review H2): passphrase
//! checks and the persisted throttle, tamper and rollback detection, encrypt
//! and change-passphrase, lock invalidation, grants (expiry, purpose, single
//! use, wallet binding, credential rules) and mixing-only unlock.

mod common;

use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use common::*;
use dw_vault::{
    Credential, GrantKind, GrantPurpose, KdfPolicy, LockState, MemoryOsStore, OsSecretStore,
    SeedDerivation, SignerError, UnlockScope, Vault, VaultConfig, VaultError, WalletSecret,
    inspect_vault_dir, mnemonic,
};
use key_wallet::Network;
use key_wallet::Signer;
use key_wallet::bip32::{DerivationPath, ExtendedPrivKey};
use zeroize::Zeroizing;

const BIP44: &str = "m/44'/1'/0'/0/0";
const COINJOIN: &str = "m/9'/1'/4'/0'/0/0";

fn path(s: &str) -> DerivationPath {
    DerivationPath::from_str(s).unwrap()
}

/// Public key at `p` derived straight from the seed of `secret(n)`.
fn expected_pubkey(n: u8, p: &str) -> dashcore::ecdsa::EcdsaPublicKey {
    let master = ExtendedPrivKey::new_master(Network::Regtest, &[n; 64]).unwrap();
    let key = master.derive_priv(&path(p)).unwrap();
    key.private_key.public_key()
}

/// Encrypted vault holding wallets 1 and 2, left locked.
fn locked_vault(fx: &Fixture) -> Vault {
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();
    v.lock();
    v
}

fn spend() -> GrantPurpose {
    GrantPurpose::Spend { max_duffs: 1_000 }
}

// MARK: passphrase and throttle

#[test]
fn wrong_passphrase_counts_and_throttles_across_restart() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);

    for expected in 1..=2 {
        match v.unlock(b"nope", UnlockScope::Full) {
            Err(VaultError::WrongPassphrase {
                failed_attempts,
                retry_after_secs,
            }) => {
                assert_eq!(failed_attempts, expected);
                assert_eq!(retry_after_secs, None);
            }
            other => panic!("attempt {expected}: {other:?}"),
        }
    }
    assert_eq!(
        v.unlock(b"nope", UnlockScope::Full),
        Err(VaultError::WrongPassphrase {
            failed_attempts: 3,
            retry_after_secs: Some(60),
        })
    );
    // Throttled even with the right passphrase; no attempt is counted.
    assert_eq!(
        v.unlock(PASS, UnlockScope::Full),
        Err(VaultError::Throttled {
            retry_after_secs: 60
        })
    );
    assert_eq!(v.status().failed_attempts, 3);

    // A restart reads the counter from disk.
    fx.clock.advance(20);
    let restarted = fx.open();
    let status = restarted.status();
    assert_eq!(status.state, LockState::Locked);
    assert_eq!(status.failed_attempts, 3);
    assert_eq!(status.retry_after_secs, Some(40));
    assert_eq!(
        restarted.unlock(PASS, UnlockScope::Full),
        Err(VaultError::Throttled {
            retry_after_secs: 40
        })
    );
    assert_eq!(
        restarted.authorize(spend(), Some(&wallet(1)), Credential::Passphrase(PASS)),
        Err(VaultError::Throttled {
            retry_after_secs: 40
        })
    );
    assert!(matches!(
        restarted.change_passphrase(PASS, OTHER),
        Err(VaultError::Throttled { .. })
    ));

    // After the wait the right passphrase works and resets the counter on disk.
    fx.clock.advance(40);
    restarted.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(restarted.status().failed_attempts, 0);
    assert_eq!(fx.open().status().failed_attempts, 0);
    assert_eq!(fx.read_json()["throttle"]["failed_attempts"], 0);
}

#[test]
fn passphrase_operations_on_an_unencrypted_vault() {
    let fx = Fixture::new();
    let v = fx.open();
    assert_eq!(v.unlock(PASS, UnlockScope::Full), Err(VaultError::NoVault));
    v.create(None).unwrap();
    assert_eq!(v.lock_state(), LockState::NoKeys);
    assert_eq!(
        v.unlock(PASS, UnlockScope::Full),
        Err(VaultError::NotEncrypted)
    );
    assert_eq!(
        v.change_passphrase(PASS, OTHER),
        Err(VaultError::NotEncrypted)
    );
    assert_eq!(
        v.authorize(spend(), Some(&wallet(1)), Credential::Passphrase(PASS)),
        Err(VaultError::NotEncrypted)
    );
    assert_eq!(v.create(None), Err(VaultError::AlreadyExists));
    // A second handle on the same directory sees the file.
    assert_eq!(fx.open().create(Some(PASS)), Err(VaultError::AlreadyExists));
}

/// The vault id lives as long as the vault file: kept by `encrypt`, a
/// passphrase change and a restart, new for every vault created after a
/// `destroy` (hosts key per-vault settings by it).
#[test]
fn the_vault_id_belongs_to_one_vault_file() {
    let fx = Fixture::new();
    let v = fx.open();
    assert_eq!(v.vault_id(), None);
    v.create(None).unwrap();
    let first = v.vault_id().expect("an id");
    assert_eq!(first.len(), 16);
    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    v.encrypt(PASS, &grant.id).unwrap();
    assert_eq!(v.vault_id().as_ref(), Some(&first));
    v.change_passphrase(PASS, OTHER).unwrap();
    assert_eq!(fx.open().vault_id().as_ref(), Some(&first));
    v.destroy(Credential::Passphrase(OTHER)).unwrap();
    assert_eq!(v.vault_id(), None);
    v.create(Some(PASS)).unwrap();
    assert_ne!(v.vault_id().as_ref(), Some(&first));
}

// MARK: tamper and rollback

/// Tampers with the vault file of a locked vault, restarts, and returns
/// what unlocking reports.
fn unlock_after(fx: &Fixture, tamper: impl FnOnce(&mut serde_json::Value)) -> VaultError {
    let mut json = fx.read_json();
    tamper(&mut json);
    fx.write_json(&json);
    fx.open()
        .unlock(PASS, UnlockScope::Full)
        .expect_err("tampered vault unlocked")
}

fn seed_record(n: u8) -> String {
    format!("wallet/{}/seed", hex::encode(wallet(n)))
}

#[test]
fn tampered_record_is_detected() {
    let fx = Fixture::new();
    locked_vault(&fx);
    let err = unlock_after(&fx, |j| {
        let ct = j["records"][seed_record(1)]["ct"]
            .as_str()
            .unwrap()
            .to_owned();
        j["records"][seed_record(1)]["ct"] = flip_hex(&ct).into();
    });
    assert!(
        matches!(err, VaultError::Corrupt(ref d) if d.contains("differs from the manifest")),
        "{err:?}"
    );
}

#[test]
fn deleted_or_swapped_records_are_detected() {
    let fx = Fixture::new();
    locked_vault(&fx);
    let original = fx.raw();

    let err = unlock_after(&fx, |j| {
        j["records"]
            .as_object_mut()
            .unwrap()
            .remove(&seed_record(2));
    });
    assert!(
        matches!(err, VaultError::Corrupt(ref d) if d.contains("record set")),
        "{err:?}"
    );

    fx.restore_raw(&original);
    let err = unlock_after(&fx, |j| {
        let one = j["records"][seed_record(1)].clone();
        let two = j["records"][seed_record(2)].clone();
        j["records"][seed_record(1)] = two;
        j["records"][seed_record(2)] = one;
    });
    assert!(matches!(err, VaultError::Corrupt(_)), "{err:?}");

    fx.restore_raw(&original);
    fx.open().unlock(PASS, UnlockScope::Full).unwrap();
}

#[test]
fn tampered_manifest_is_detected() {
    let fx = Fixture::new();
    locked_vault(&fx);
    let err = unlock_after(&fx, |j| {
        let ct = j["manifest"]["ct"].as_str().unwrap().to_owned();
        j["manifest"]["ct"] = flip_hex(&ct).into();
    });
    assert_eq!(
        err,
        VaultError::Corrupt("manifest failed authentication".into())
    );
}

/// The wrapped key and the KDF parameters are authenticated; a changed byte
/// fails exactly like a wrong passphrase (the AEAD cannot tell them apart)
/// and counts toward the throttle.
#[test]
fn tampered_wrapped_key_or_kdf_params_fail_to_unwrap() {
    let fx = Fixture::new();
    locked_vault(&fx);
    let original = fx.raw();

    let err = unlock_after(&fx, |j| {
        let ct = j["slot_p"]["wrapped_dek"]["ct"]
            .as_str()
            .unwrap()
            .to_owned();
        j["slot_p"]["wrapped_dek"]["ct"] = flip_hex(&ct).into();
    });
    assert!(
        matches!(
            err,
            VaultError::WrongPassphrase {
                failed_attempts: 1,
                ..
            }
        ),
        "{err:?}"
    );

    fx.restore_raw(&original);
    let err = unlock_after(&fx, |j| {
        let salt = j["slot_p"]["salt"].as_str().unwrap().to_owned();
        j["slot_p"]["salt"] = flip_hex(&salt).into();
    });
    assert!(matches!(err, VaultError::WrongPassphrase { .. }), "{err:?}");
}

#[test]
fn record_rolled_back_to_an_older_ciphertext_is_detected() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let old = fx.read_json()["records"][seed_record(1)].clone();
    // Re-storing the same wallet seals the records again (new nonces).
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    v.lock();

    let err = unlock_after(&fx, |j| j["records"][seed_record(1)] = old);
    assert!(matches!(err, VaultError::Corrupt(_)), "{err:?}");
}

/// A wallet's records are never replaced by a store (DP2-02, Sol r4): a
/// different seed, phrase or derivation under a wallet that has a secret is
/// refused and leaves the file as it was; the same records store again.
#[test]
fn a_different_secret_is_not_stored_over_a_wallets_records() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let before = fx.raw();

    let other_phrase = WalletSecret {
        mnemonic: Zeroizing::new(b"another phrase".to_vec()),
        ..secret(1)
    };
    let raw_seed = WalletSecret {
        derivation: SeedDerivation::RawSeed,
        ..secret(1)
    };
    for (name, different) in [
        ("seed", secret(2)),
        ("phrase", other_phrase),
        ("derivation", raw_seed),
    ] {
        let refused = v.store_wallet_secret(&wallet(1), &different).unwrap_err();
        assert_eq!(refused, VaultError::WalletSecretExists, "{name}");
        assert_eq!(refused.code(), "vault.wallet_secret_exists");
        assert!(fx.raw() == before, "{name}: the file changed");
    }
    let shown = reveal(&v, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&shown.phrase[..], b"phrase-1");

    // The same records again: sealed anew, as the rollback test relies on;
    // a raw seed, with no phrase records, as well.
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert!(fx.raw() != before);
    let shown = reveal(&v, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&shown.phrase[..], b"phrase-1");
    let raw_seed = WalletSecret {
        derivation: SeedDerivation::RawSeed,
        ..secret(2)
    };
    v.store_wallet_secret(&wallet(2), &raw_seed).unwrap();
    v.store_wallet_secret(&wallet(2), &raw_seed).unwrap();
}

/// An older but self-consistent vault file put on disk while the app runs
/// is never adopted: the vault keeps its newer in-memory generation, and its
/// next write puts every record back.
#[test]
fn file_rolled_back_on_disk_is_not_adopted() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let older = fx.raw();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();
    fx.restore_raw(&older);

    // Passphrase checks and grants use the in-memory file.
    v.change_passphrase(PASS, OTHER).unwrap();
    v.lock();
    v.unlock(OTHER, UnlockScope::Full).unwrap();
    assert_eq!(v.status().wallets_with_secrets, vec![wallet(1), wallet(2)]);
    v.seed_derivation(&wallet(2)).unwrap();

    let reopened = fx.open();
    assert_eq!(
        reopened.status().wallets_with_secrets,
        vec![wallet(1), wallet(2)]
    );
    reopened.unlock(OTHER, UnlockScope::Full).unwrap();
}

#[test]
fn tampered_unencrypted_vault_is_detected() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let mut j = fx.read_json();
    let ct = j["manifest"]["ct"].as_str().unwrap().to_owned();
    j["manifest"]["ct"] = flip_hex(&ct).into();
    fx.write_json(&j);

    let restarted = fx.open();
    assert_eq!(restarted.lock_state(), LockState::Unencrypted);
    assert!(matches!(
        restarted.seed_derivation(&wallet(1)),
        Err(VaultError::Corrupt(_))
    ));
}

// MARK: encrypt and change passphrase

#[test]
fn encrypt_adds_slot_p_and_deletes_slot_o() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert_eq!(fx.os.len(), 1);
    assert_eq!(v.lock_state(), LockState::Unencrypted);

    // A grant of another purpose does not encrypt and is left in place.
    let wrong = v
        .authorize(
            GrantPurpose::SignMessage,
            Some(&wallet(1)),
            Credential::None,
        )
        .unwrap();
    assert_eq!(
        v.encrypt(PASS, &wrong.id),
        Err(VaultError::GrantPurposeMismatch)
    );
    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    let status = v.encrypt(PASS, &grant.id).unwrap();
    assert_eq!(status.state, LockState::Locked);
    assert!(status.encrypted);
    assert_eq!(fx.os.len(), 0);
    let json = fx.read_json();
    assert!(json["slot_o"].is_null());
    assert!(json["slot_p"].is_object());

    // The grant was consumed; the vault cannot be encrypted twice.
    assert_eq!(
        v.encrypt(OTHER, &grant.id),
        Err(VaultError::AlreadyEncrypted)
    );
    v.unlock(PASS, UnlockScope::Full).unwrap();
    let revealed = reveal(&v, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");

    let restarted = fx.open();
    assert_eq!(restarted.lock_state(), LockState::Locked);
    restarted.unlock(PASS, UnlockScope::Full).unwrap();
    restarted.seed_derivation(&wallet(1)).unwrap();
}

/// An OS secret store wrapper whose `delete` can fail on demand, remove the
/// entry while still returning an error, run a hook immediately after delete,
/// and count `delete` calls.
struct FlakyDeleteOsStore {
    inner: MemoryOsStore,
    fail_delete: AtomicBool,
    delete_before_error: AtomicBool,
    delete_calls: AtomicUsize,
    after_delete: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl FlakyDeleteOsStore {
    fn new(fail_delete: bool) -> Self {
        Self {
            inner: MemoryOsStore::new(),
            fail_delete: AtomicBool::new(fail_delete),
            delete_before_error: AtomicBool::new(false),
            delete_calls: AtomicUsize::new(0),
            after_delete: Mutex::new(None),
        }
    }

    fn set_fail_delete(&self, fail: bool) {
        self.fail_delete.store(fail, Ordering::SeqCst);
    }

    fn set_delete_before_error(&self, remove_first: bool) {
        self.delete_before_error
            .store(remove_first, Ordering::SeqCst);
    }

    fn set_after_delete(&self, hook: impl FnOnce() + Send + 'static) {
        *self.after_delete.lock().unwrap() = Some(Box::new(hook));
    }

    fn delete_calls(&self) -> usize {
        self.delete_calls.load(Ordering::SeqCst)
    }

    fn reset_delete_calls(&self) {
        self.delete_calls.store(0, Ordering::SeqCst);
    }

    fn delete_direct(&self, service: &[u8; 32], label: &str) -> bool {
        self.inner.delete(service, label).unwrap()
    }

    fn len(&self) -> usize {
        self.inner.len()
    }
}

impl OsSecretStore for FlakyDeleteOsStore {
    fn put(&self, service: &[u8; 32], label: &str, secret: &[u8]) -> Result<(), VaultError> {
        self.inner.put(service, label, secret)
    }

    fn get(
        &self,
        service: &[u8; 32],
        label: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, VaultError> {
        self.inner.get(service, label)
    }

    fn delete(&self, service: &[u8; 32], label: &str) -> Result<bool, VaultError> {
        self.delete_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_delete.load(Ordering::SeqCst) {
            if self.delete_before_error.load(Ordering::SeqCst) {
                let _ = self.inner.delete(service, label);
            }
            return Err(VaultError::OsStoreUnavailable("keyring locked".into()));
        }
        let removed = self.inner.delete(service, label)?;
        if let Some(hook) = self.after_delete.lock().unwrap().take() {
            hook();
        }
        Ok(removed)
    }

    fn name(&self) -> &'static str {
        "flaky-delete"
    }
}

fn open_with_flaky_os(fx: &Fixture, os: &Arc<FlakyDeleteOsStore>) -> Vault {
    Vault::open(
        fx.vault_dir(),
        Network::Regtest,
        "regtest",
        VaultConfig {
            kdf: KdfPolicy::Fixed(fx.kdf),
            os_store: os.clone(),
            clock: fx.clock.clone(),
            grant_ttl_secs: TTL,
            device_auth: None,
        },
    )
    .expect("open")
}

/// A failed OS-store delete during `encrypt` must still report success once
/// `slot_p` is durable (encrypted and locked, with `os_key_retirement_pending`
/// set) and keep `slot_o` recorded in `vault.dwv` so later unlocks retry and
/// finish deleting the keyring copy once the store recovers (#2043, #2055).
#[test]
fn encrypt_keeps_slot_o_on_delete_failure_and_retries_on_unlock() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert_eq!(os.len(), 1);
    assert!(!v.status().os_key_retirement_pending);

    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    let status = v.encrypt(PASS, &grant.id).unwrap();

    // Encrypted and locked, never falling back to slot O, reporting pending
    // retirement while slot O stays recorded so the keyring copy is not orphaned.
    assert!(status.encrypted);
    assert_eq!(status.state, LockState::Locked);
    assert!(status.os_key_retirement_pending);
    assert!(v.status().os_key_retirement_pending);
    assert_eq!(v.seed_derivation(&wallet(1)), Err(VaultError::Locked));
    assert_eq!(os.len(), 1);
    assert!(inspect_vault_dir(&fx.vault_dir(), os.as_ref()).has_os_store_key);
    let json = fx.read_json();
    assert!(json["slot_p"].is_object());
    assert!(json["slot_o"].is_object());

    // Unlocking while the OS store is still unavailable succeeds and preserves
    // the pending retirement record.
    let unlocked = v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(unlocked.os_key_retirement_pending);
    assert_eq!(os.len(), 1);
    assert!(fx.read_json()["slot_o"].is_object());

    // Once the OS store recovers, the next unlock deletes the stale key,
    // clears slot O from vault.dwv, and clears the status flag.
    os.set_fail_delete(false);
    v.lock();
    let retired = v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!retired.os_key_retirement_pending);
    assert!(!v.status().os_key_retirement_pending);
    assert_eq!(os.len(), 0);
    assert!(!inspect_vault_dir(&fx.vault_dir(), os.as_ref()).has_os_store_key);
    assert!(fx.read_json()["slot_o"].is_null());
    let revealed = reveal(&v, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");
}

/// `unlock` retries the OS-store delete with no vault lock held, so a lock
/// can land while it runs. The status it returns is one snapshot taken after
/// the retry: `Locked` with retirement done, never `Unlocked` with it done.
#[test]
fn unlock_reports_a_lock_that_overlapped_slot_o_retirement() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    assert!(
        v.encrypt(PASS, &grant.id)
            .unwrap()
            .os_key_retirement_pending
    );

    os.set_fail_delete(false);
    let locker = v.clone();
    os.set_after_delete(move || {
        locker.lock();
    });
    let status = v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!status.os_key_retirement_pending);
    assert_eq!(status.state, LockState::Locked);
    assert_eq!(status, v.status());
    assert_eq!(os.len(), 0);
}

/// Reopening a vault with a pending `slot_o` must NOT call the OS store or
/// retire `slot_o` until `slot_p` is proven by a valid passphrase (#2055).
#[test]
fn open_does_not_retire_pending_slot_o_until_slot_p_opens() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    let status = v.encrypt(PASS, &grant.id).unwrap();
    assert!(status.os_key_retirement_pending);
    assert_eq!(os.len(), 1);
    assert!(fx.read_json()["slot_o"].is_object());
    drop(v);

    os.set_fail_delete(false);
    os.reset_delete_calls();
    let restarted = open_with_flaky_os(&fx, &os);
    assert_eq!(restarted.lock_state(), LockState::Locked);
    assert!(restarted.status().os_key_retirement_pending);
    assert_eq!(os.delete_calls(), 0, "open must not touch the OS keyring");
    assert_eq!(os.len(), 1);
    assert!(fx.read_json()["slot_o"].is_object());

    // A wrong passphrase does not open slot P and must not touch the OS store.
    assert!(matches!(
        restarted.unlock(OTHER, UnlockScope::Full),
        Err(VaultError::WrongPassphrase { .. })
    ));
    assert_eq!(os.delete_calls(), 0);
    assert_eq!(os.len(), 1);

    // Once slot P opens with the right passphrase, retirement completes.
    let unlocked = restarted.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!unlocked.os_key_retirement_pending);
    assert!(!restarted.status().os_key_retirement_pending);
    assert_eq!(os.len(), 0);
    assert!(fx.read_json()["slot_o"].is_null());
    let revealed = reveal(&restarted, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");
}

/// Injecting a forged `slot_p` into an unencrypted vault file must not cause
/// `Vault::open` or a failed unlock to delete the sole OS-store copy of the
/// data key (#2055 point 2).
#[test]
fn open_with_tampered_slot_p_never_deletes_unencrypted_os_store_key() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert_eq!(os.len(), 1);
    drop(v);

    // Grab a syntactically valid `slot_p` from a separate vault and inject it
    // beside the real `slot_o` on disk.
    let decoy = Fixture::new();
    let decoy_vault = decoy.open();
    decoy_vault.create(Some(OTHER)).unwrap();
    let fake_slot_p = decoy.read_json()["slot_p"].clone();

    let mut tampered = fx.read_json();
    tampered["slot_p"] = fake_slot_p;
    fx.write_json(&tampered);

    os.reset_delete_calls();
    let reopened = open_with_flaky_os(&fx, &os);
    assert_eq!(reopened.lock_state(), LockState::Locked);
    assert_eq!(os.delete_calls(), 0);
    assert_eq!(
        os.len(),
        1,
        "tampered slot_p must not delete slot_o on open"
    );

    assert!(matches!(
        reopened.unlock(OTHER, UnlockScope::Full),
        Err(VaultError::WrongPassphrase { .. })
    ));
    assert_eq!(os.delete_calls(), 0);
    assert_eq!(os.len(), 1);
}

/// Changing the passphrase, recovering with a mnemonic, or destroying the
/// vault also cleans up a pending `slot_o` once the OS store recovers.
#[test]
fn change_passphrase_recover_and_destroy_retire_pending_slot_o() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    let status = v.encrypt(PASS, &grant.id).unwrap();
    assert!(status.os_key_retirement_pending);
    assert_eq!(os.len(), 1);
    assert!(fx.read_json()["slot_o"].is_object());

    os.set_fail_delete(false);
    let changed = v.change_passphrase(PASS, OTHER).unwrap();
    assert!(!changed.os_key_retirement_pending);
    assert_eq!(os.len(), 0);
    assert!(fx.read_json()["slot_o"].is_null());

    // Separate vault: recover_with_mnemonic deletes pending slot_o too.
    const RECOVERY_PHRASE: &[u8] =
        b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    let fx2 = Fixture::new();
    let os2 = Arc::new(FlakyDeleteOsStore::new(false));
    let v2 = open_with_flaky_os(&fx2, &os2);
    let phrase_secret = mnemonic::derive_secret(RECOVERY_PHRASE, b"", false).unwrap();
    let id = mnemonic::wallet_id_for_seed(&phrase_secret.seed, Network::Regtest).unwrap();
    v2.create(None).unwrap();
    v2.store_wallet_secret(&id, &phrase_secret).unwrap();
    let g2 = v2
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os2.set_fail_delete(true);
    assert!(v2.encrypt(PASS, &g2.id).unwrap().os_key_retirement_pending);
    assert_eq!(os2.len(), 1);
    assert!(fx2.read_json()["slot_o"].is_object());
    os2.set_fail_delete(false);
    v2.recover_with_mnemonic(&id, RECOVERY_PHRASE, b"", OTHER)
        .unwrap();
    assert!(!v2.status().os_key_retirement_pending);
    assert_eq!(os2.len(), 0);
    assert!(fx2.read_json()["slot_o"].is_null());

    // Separate vault: destroy deletes pending slot_o too.
    let fx3 = Fixture::new();
    let os3 = Arc::new(FlakyDeleteOsStore::new(false));
    let v3 = open_with_flaky_os(&fx3, &os3);
    v3.create(None).unwrap();
    let g3 = v3
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os3.set_fail_delete(true);
    assert!(v3.encrypt(PASS, &g3.id).unwrap().os_key_retirement_pending);
    assert_eq!(os3.len(), 1);
    os3.set_fail_delete(false);
    v3.destroy(Credential::Passphrase(PASS)).unwrap();
    assert_eq!(os3.len(), 0);
}

/// If deleting the old OS-store entry fails during `recover_with_mnemonic`,
/// the new `vault.dwv` keeps that `slot_o` recorded so later unlocks retry and
/// delete the key that would otherwise still open `vault.dwv.replaced-*` (#2055 point 3).
#[test]
fn recover_with_mnemonic_keeps_slot_o_on_delete_failure_and_retries_on_unlock() {
    const RECOVERY_PHRASE: &[u8] =
        b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    let phrase_secret = mnemonic::derive_secret(RECOVERY_PHRASE, b"", false).unwrap();
    let id = mnemonic::wallet_id_for_seed(&phrase_secret.seed, Network::Regtest).unwrap();
    v.create(None).unwrap();
    v.store_wallet_secret(&id, &phrase_secret).unwrap();
    let old_slot_o = fx.read_json()["slot_o"].clone();

    let g = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    assert!(v.encrypt(PASS, &g.id).unwrap().os_key_retirement_pending);
    assert_eq!(os.len(), 1);

    // Recovery runs while the OS store delete is still failing.
    v.recover_with_mnemonic(&id, RECOVERY_PHRASE, b"", OTHER)
        .unwrap();
    assert_eq!(os.len(), 1);
    assert!(v.status().os_key_retirement_pending);
    assert_eq!(
        fx.read_json()["slot_o"],
        old_slot_o,
        "new vault.dwv must retain the replaced vault's unretired slot_o"
    );
    drop(v);

    // Reopening does not hit the OS store before the new passphrase opens slot P.
    os.set_fail_delete(false);
    os.reset_delete_calls();
    let reopened = open_with_flaky_os(&fx, &os);
    assert_eq!(os.delete_calls(), 0);
    assert_eq!(os.len(), 1);
    assert!(reopened.status().os_key_retirement_pending);

    // Unlocking with the recovered passphrase finishes deleting the old key and clears slot_o.
    let unlocked = reopened.unlock(OTHER, UnlockScope::Full).unwrap();
    assert!(!unlocked.os_key_retirement_pending);
    assert!(!reopened.status().os_key_retirement_pending);
    assert_eq!(os.len(), 0);
    assert!(fx.read_json()["slot_o"].is_null());
}

/// A delete that actually removed the keyring entry before reporting an error
/// leaves `slot_o` recorded, and the next unlock's retry sees `Ok(false)` and
/// clears `slot_o` cleanly (#2055 point 5).
#[test]
fn delete_that_removes_entry_but_reports_error_still_clears_slot_o_on_retry() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();

    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    os.set_delete_before_error(true);
    let status = v.encrypt(PASS, &grant.id).unwrap();
    assert!(status.encrypted);
    assert_eq!(status.state, LockState::Locked);
    assert!(status.os_key_retirement_pending);
    assert_eq!(os.len(), 0, "entry was already removed before the error");
    assert!(fx.read_json()["slot_o"].is_object());

    os.set_fail_delete(false);
    os.set_delete_before_error(false);
    let unlocked = v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!unlocked.os_key_retirement_pending);
    assert!(!v.status().os_key_retirement_pending);
    assert!(fx.read_json()["slot_o"].is_null());
    let revealed = reveal(&v, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");
}

/// Simulates a crash right after `os_store.delete` succeeded and before phase 2
/// cleared `slot_o` from `vault.dwv`: reopening leaves the vault locked with
/// pending retirement (no keyring call on open), and the next unlock clears
/// `slot_o` (#2055 point 5).
#[test]
fn crash_between_os_store_delete_and_clearing_slot_o_recovers_on_unlock() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();

    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    os.set_fail_delete(true);
    v.encrypt(PASS, &grant.id).unwrap();

    // Remove the OS-store entry directly while vault.dwv still holds slot_o,
    // reproducing the exact on-disk/keyring state after a mid-retirement crash.
    let slot_o = fx.read_json()["slot_o"].clone();
    let service: [u8; 32] = hex::decode(slot_o["service"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let label = slot_o["label"].as_str().unwrap();
    assert!(os.delete_direct(&service, label));
    assert_eq!(os.len(), 0);
    assert!(fx.read_json()["slot_o"].is_object());
    drop(v);

    os.set_fail_delete(false);
    os.reset_delete_calls();
    let restarted = open_with_flaky_os(&fx, &os);
    assert_eq!(os.delete_calls(), 0);
    assert!(restarted.status().os_key_retirement_pending);
    assert!(fx.read_json()["slot_o"].is_object());

    let unlocked = restarted.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!unlocked.os_key_retirement_pending);
    assert!(fx.read_json()["slot_o"].is_null());
    let revealed = reveal(&restarted, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");
}

/// If phase 2 (`clear_retired_slot_o`) fails to rewrite `vault.dwv` after
/// `os_store.delete` succeeded, `encrypt` still reports success with pending
/// retirement, and a later unlock completes phase 2 once the directory is
/// writable again (#2055 point 5).
#[test]
fn failed_phase_two_write_keeps_slot_o_and_clears_on_next_unlock() {
    let fx = Fixture::new();
    let os = Arc::new(FlakyDeleteOsStore::new(false));
    let v = open_with_flaky_os(&fx, &os);
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();

    let grant = v
        .authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
    // Block `file::write`'s `remove_file("vault.dwv.tmp")` by placing a
    // directory at `vault.dwv.tmp` immediately after `os_store.delete` succeeds.
    let blocker = fx.vault_dir().join("vault.dwv.tmp");
    let blocker_in_hook = blocker.clone();
    os.set_after_delete(move || {
        std::fs::create_dir(&blocker_in_hook).unwrap();
    });

    let status = v.encrypt(PASS, &grant.id).unwrap();
    assert!(status.encrypted);
    assert_eq!(status.state, LockState::Locked);
    assert!(status.os_key_retirement_pending);
    assert_eq!(
        os.len(),
        0,
        "OS-store entry was deleted before phase 2 failed"
    );
    assert!(fx.read_json()["slot_o"].is_object());

    // Remove the phase-2 blocker, reopen (must not touch OS store), then unlock.
    std::fs::remove_dir(&blocker).unwrap();
    drop(v);
    os.reset_delete_calls();
    let restarted = open_with_flaky_os(&fx, &os);
    assert_eq!(os.delete_calls(), 0);
    assert!(restarted.status().os_key_retirement_pending);

    let unlocked = restarted.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!unlocked.os_key_retirement_pending);
    assert!(!restarted.status().os_key_retirement_pending);
    assert!(fx.read_json()["slot_o"].is_null());
    let revealed = reveal(&restarted, 1, Credential::Passphrase(PASS)).unwrap();
    assert_eq!(&revealed.phrase[..], b"phrase-1");
}

/// DEC-134's split: the check changes nothing, and an apply after slot P
/// changed meanwhile is refused without counting an attempt.
#[test]
fn a_checked_passphrase_change_applies_only_to_the_slot_it_checked() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    let checked = v.check_passphrase_change(PASS, OTHER).unwrap();
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.lock();
    v.apply_passphrase_change(checked).unwrap();
    v.unlock(OTHER, UnlockScope::Full).unwrap();

    let stale = v.check_passphrase_change(OTHER, b"third").unwrap();
    v.change_passphrase(OTHER, PASS).unwrap();
    assert!(matches!(
        v.apply_passphrase_change(stale),
        Err(VaultError::WrongPassphrase {
            failed_attempts: 0,
            ..
        })
    ));
    v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(matches!(
        v.check_passphrase_change(b"wrong", OTHER),
        Err(VaultError::WrongPassphrase { .. })
    ));
}

#[test]
fn change_passphrase_keeps_records_and_lock_state() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    let before = fx.read_json()["records"].clone();

    let status = v.change_passphrase(PASS, OTHER).unwrap();
    assert_eq!(status.state, LockState::Locked);
    assert_eq!(fx.read_json()["records"], before);
    assert!(matches!(
        v.unlock(PASS, UnlockScope::Full),
        Err(VaultError::WrongPassphrase { .. })
    ));
    v.unlock(OTHER, UnlockScope::Full).unwrap();
    assert_eq!(
        &reveal(&v, 2, Credential::Passphrase(OTHER)).unwrap().phrase[..],
        b"phrase-2"
    );

    // Unlocked stays unlocked.
    assert_eq!(
        v.change_passphrase(OTHER, PASS).unwrap().state,
        LockState::Unlocked
    );
    assert!(matches!(
        v.change_passphrase(b"", PASS),
        Err(VaultError::WrongPassphrase { .. })
    ));
    assert!(matches!(
        v.change_passphrase(PASS, b""),
        Err(VaultError::PassphraseRejected(_))
    ));

    let restarted = fx.open();
    restarted.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(
        restarted.status().wallets_with_secrets,
        vec![wallet(1), wallet(2)]
    );
}

// MARK: grants

fn reveal(
    v: &Vault,
    n: u8,
    credential: Credential<'_>,
) -> Result<dw_vault::RevealedMnemonic, VaultError> {
    let grant = v.authorize(GrantPurpose::RevealSecret, Some(&wallet(n)), credential)?;
    v.reveal_mnemonic(&wallet(n), &grant.id)
}

#[test]
fn grants_expire_are_single_use_and_keep_their_purpose() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    let w = wallet(1);

    let g = v
        .authorize(GrantPurpose::SignMessage, Some(&w), Credential::None)
        .unwrap();
    assert_eq!(g.expires_at, T0 + TTL);
    assert_eq!(g.wallet, Some(w));
    assert!(g.single_use);
    // Purpose mismatch leaves the grant in place.
    assert_eq!(
        v.redeem_grant(&g.id, GrantKind::Spend, Some(&w))
            .unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    // Still valid at the expiry second.
    fx.clock.advance(TTL);
    let token = v
        .redeem_grant(&g.id, GrantKind::SignMessage, Some(&w))
        .unwrap();
    assert_eq!(token.purpose(), GrantPurpose::SignMessage);
    assert_eq!(token.wallet(), Some(w));
    // Single use.
    assert_eq!(
        v.redeem_grant(&g.id, GrantKind::SignMessage, Some(&w))
            .unwrap_err(),
        VaultError::GrantInvalid
    );

    let late = v
        .authorize(GrantPurpose::SignMessage, Some(&w), Credential::None)
        .unwrap();
    fx.clock.advance(TTL + 1);
    assert_eq!(
        v.redeem_grant(&late.id, GrantKind::SignMessage, Some(&w))
            .unwrap_err(),
        VaultError::GrantInvalid
    );

    let revoked = v
        .authorize(GrantPurpose::SignMessage, Some(&w), Credential::None)
        .unwrap();
    v.revoke_grant(&revoked.id);
    v.revoke_grant("unknown");
    assert_eq!(
        v.redeem_grant(&revoked.id, GrantKind::SignMessage, Some(&w))
            .unwrap_err(),
        VaultError::GrantInvalid
    );
}

/// `grant_purpose` reads a grant's caps without consuming it (DP1-03: a
/// registration refused for its cost keeps its grant).
#[test]
fn grant_purpose_reads_the_caps_and_leaves_the_grant() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    allow_window(&v);
    let w = wallet(1);
    let op = GrantPurpose::PlatformOp {
        max_duffs: 0,
        max_credits: 7,
    };
    let g = v.authorize(op, Some(&w), Credential::None).unwrap();
    for _ in 0..2 {
        assert_eq!(
            v.grant_purpose(&g.id, GrantKind::PlatformOp, Some(&w)),
            Ok(op)
        );
    }
    assert_eq!(
        v.grant_purpose(&g.id, GrantKind::Spend, Some(&w)),
        Err(VaultError::GrantPurposeMismatch)
    );
    assert_eq!(
        v.grant_purpose(&g.id, GrantKind::PlatformOp, Some(&wallet(2))),
        Err(VaultError::GrantPurposeMismatch)
    );
    let token = v
        .redeem_grant(&g.id, GrantKind::PlatformOp, Some(&w))
        .unwrap();
    assert_eq!(token.max_credits(), Some(7));
    assert_eq!(
        v.grant_purpose(&g.id, GrantKind::PlatformOp, Some(&w)),
        Err(VaultError::GrantInvalid)
    );
    // A grant revoked by the lock reports the lock.
    let g = v.authorize(op, Some(&w), Credential::None).unwrap();
    v.lock();
    assert_eq!(
        v.grant_purpose(&g.id, GrantKind::PlatformOp, Some(&w)),
        Err(VaultError::Locked)
    );
}

/// Review M-6: wallet-scoped grants name their wallet and work only on it.
#[test]
fn grants_are_bound_to_their_wallet() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    allow_window(&v);
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();

    assert!(matches!(
        v.authorize(spend(), None, Credential::None),
        Err(VaultError::InvalidArgument(_))
    ));
    assert!(matches!(
        v.authorize(
            GrantPurpose::ChangeCredential,
            Some(&wallet(1)),
            Credential::Passphrase(PASS)
        ),
        Err(VaultError::InvalidArgument(_))
    ));
    // A malformed request does not count as a passphrase attempt.
    assert!(matches!(
        v.authorize(
            GrantPurpose::RevealSecret,
            None,
            Credential::Passphrase(b"x")
        ),
        Err(VaultError::InvalidArgument(_))
    ));
    assert_eq!(v.status().failed_attempts, 0);

    let g = v
        .authorize(
            GrantPurpose::RevealSecret,
            Some(&wallet(1)),
            Credential::Passphrase(PASS),
        )
        .unwrap();
    assert_eq!(
        v.reveal_mnemonic(&wallet(2), &g.id).unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    assert_eq!(
        &v.reveal_mnemonic(&wallet(1), &g.id).unwrap().phrase[..],
        b"phrase-1"
    );

    let s = v
        .authorize(spend(), Some(&wallet(1)), Credential::None)
        .unwrap();
    assert_eq!(
        v.check_grant(&s.id, GrantKind::Spend, Some(&wallet(2)))
            .unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    let token = v
        .redeem_grant(&s.id, GrantKind::Spend, Some(&wallet(1)))
        .unwrap();
    assert_eq!(token.max_duffs(), Some(1_000));
    assert_eq!(
        v.signer(&wallet(2), &token).unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    v.signer(&wallet(1), &token).unwrap();

    let wipe = v
        .authorize(
            GrantPurpose::Wipe,
            Some(&wallet(1)),
            Credential::Passphrase(PASS),
        )
        .unwrap();
    let wipe = v
        .redeem_grant(&wipe.id, GrantKind::Wipe, Some(&wallet(1)))
        .unwrap();
    assert_eq!(
        v.wipe_wallet_secret(&wallet(2), &wipe).unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    assert!(v.wipe_wallet_secret(&wallet(1), &wipe).unwrap());
    assert_eq!(v.status().wallets_with_secrets, vec![wallet(2)]);
}

/// Review M5: reveal, wipe and credential change need the passphrase on an
/// encrypted vault even while it is unlocked; spending and signing do not.
#[test]
fn reveal_wipe_and_credential_change_need_the_passphrase_when_encrypted() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    allow_window(&v);
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert_eq!(v.lock_state(), LockState::Unlocked);
    let w = Some(&wallet(1));

    for (purpose, wallet) in [
        (GrantPurpose::RevealSecret, w),
        (GrantPurpose::Wipe, w),
        (GrantPurpose::ChangeCredential, None),
    ] {
        assert_eq!(
            v.authorize(purpose, wallet, Credential::None),
            Err(VaultError::CredentialRequired),
            "{purpose:?} unlocked"
        );
        v.authorize(purpose, wallet, Credential::Passphrase(PASS))
            .unwrap();
    }
    for purpose in [
        spend(),
        GrantPurpose::SignMessage,
        GrantPurpose::PlatformOp {
            max_duffs: 1,
            max_credits: 1,
        },
        GrantPurpose::IdentityScan,
    ] {
        v.authorize(purpose, w, Credential::None).unwrap();
    }

    v.lock();
    assert_eq!(
        v.authorize(GrantPurpose::RevealSecret, w, Credential::None),
        Err(VaultError::CredentialRequired)
    );
    assert_eq!(
        v.authorize(spend(), w, Credential::None),
        Err(VaultError::Locked)
    );
    assert_eq!(
        v.authorize(spend(), w, Credential::QuickUnlock(b"k")),
        Err(VaultError::QuickUnlockUnavailable)
    );

    // Unencrypted: no passphrase exists, so no credential is needed.
    let fx2 = Fixture::new();
    let u = fx2.open();
    u.create(None).unwrap();
    u.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    assert_eq!(
        &reveal(&u, 1, Credential::None).unwrap().phrase[..],
        b"phrase-1"
    );
    u.authorize(GrantPurpose::ChangeCredential, None, Credential::None)
        .unwrap();
}

// MARK: lock

#[tokio::test]
async fn lock_invalidates_grants_tokens_and_signers() {
    let fx = Fixture::new();
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    allow_window(&v);
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let w = Some(&wallet(1));

    let pending = v.authorize(spend(), w, Credential::None).unwrap();
    let redeemed = v.authorize(spend(), w, Credential::None).unwrap();
    let token = v.redeem_grant(&redeemed.id, GrantKind::Spend, w).unwrap();
    let for_signer = v.authorize(spend(), w, Credential::None).unwrap();
    let signer_token = v.redeem_grant(&for_signer.id, GrantKind::Spend, w).unwrap();
    let signer = v.signer(&wallet(1), &signer_token).unwrap();
    let mixing = v.mixing_signer(&wallet(1)).unwrap();
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap(),
        expected_pubkey(1, BIP44)
    );

    assert_eq!(v.lock().state, LockState::Locked);
    assert_eq!(
        v.redeem_grant(&pending.id, GrantKind::Spend, w)
            .unwrap_err(),
        VaultError::GrantInvalid
    );
    assert_eq!(
        v.check_grant(&pending.id, GrantKind::Spend, w).unwrap_err(),
        VaultError::Locked
    );
    assert_eq!(
        v.signer(&wallet(1), &token).unwrap_err(),
        VaultError::Locked
    );
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap_err(),
        SignerError::Locked
    );
    assert_eq!(
        mixing.public_key(&path(COINJOIN)).await.unwrap_err(),
        SignerError::Locked
    );

    // Unlocking again does not revive them.
    v.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap_err(),
        SignerError::Locked
    );
    assert_eq!(
        v.signer(&wallet(1), &token).unwrap_err(),
        VaultError::GrantInvalid
    );
}

// MARK: passphrase grants keep the lock state (review M4)

#[tokio::test]
async fn passphrase_grant_on_a_locked_vault_leaves_it_locked() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    let w = Some(&wallet(1));

    let g = v
        .authorize(spend(), w, Credential::Passphrase(PASS))
        .unwrap();
    assert_eq!(v.lock_state(), LockState::Locked);
    // The grant carries its own key, so the early check passes while locked;
    // for another wallet it reports the mismatch, not the lock.
    v.check_grant(&g.id, GrantKind::Spend, w).unwrap();
    assert_eq!(
        v.check_grant(&g.id, GrantKind::Spend, Some(&wallet(2)))
            .unwrap_err(),
        VaultError::GrantPurposeMismatch
    );
    let token = v.redeem_grant(&g.id, GrantKind::Spend, w).unwrap();
    let signer = v.signer(&wallet(1), &token).unwrap();
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap(),
        expected_pubkey(1, BIP44)
    );
    assert_eq!(v.lock_state(), LockState::Locked);
    // The vault itself still has no key.
    assert_eq!(
        v.seed_derivation(&wallet(1)).unwrap_err(),
        VaultError::Locked
    );
    assert_eq!(
        v.store_wallet_secret(&wallet(3), &secret(3)).unwrap_err(),
        VaultError::Locked
    );

    // Reveal and wipe work under their own grants and leave it locked too.
    assert_eq!(
        &reveal(&v, 2, Credential::Passphrase(PASS)).unwrap().phrase[..],
        b"phrase-2"
    );
    let wipe = v
        .authorize(GrantPurpose::Wipe, w, Credential::Passphrase(PASS))
        .unwrap();
    let wipe = v.redeem_grant(&wipe.id, GrantKind::Wipe, w).unwrap();
    assert!(v.wipe_wallet_secret(&wallet(1), &wipe).unwrap());
    assert_eq!(v.lock_state(), LockState::Locked);
    assert_eq!(v.status().wallets_with_secrets, vec![wallet(2)]);

    // lock() also stops a signer that holds its grant's key.
    v.lock();
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap_err(),
        SignerError::Locked
    );
}

#[tokio::test]
async fn passphrase_grant_on_a_mixing_only_vault_keeps_mixing_only() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    v.unlock(PASS, UnlockScope::MixingOnly).unwrap();
    let w = Some(&wallet(1));

    let g = v
        .authorize(spend(), w, Credential::Passphrase(PASS))
        .unwrap();
    assert_eq!(v.lock_state(), LockState::UnlockedMixingOnly);
    let token = v.redeem_grant(&g.id, GrantKind::Spend, w).unwrap();
    let signer = v.signer(&wallet(1), &token).unwrap();
    // Full scope for this grant's signer only.
    assert_eq!(
        signer.public_key(&path(BIP44)).await.unwrap(),
        expected_pubkey(1, BIP44)
    );
    assert_eq!(v.lock_state(), LockState::UnlockedMixingOnly);
    assert_eq!(
        v.authorize(spend(), w, Credential::None),
        Err(VaultError::MixingOnly)
    );
}

#[test]
fn passphrase_grant_on_an_unlocked_vault_keeps_it_unlocked() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    v.unlock(PASS, UnlockScope::Full).unwrap();
    v.authorize(spend(), Some(&wallet(1)), Credential::Passphrase(PASS))
        .unwrap();
    assert_eq!(v.lock_state(), LockState::Unlocked);
    // A wrong passphrase is refused even though the vault is unlocked.
    assert!(matches!(
        v.authorize(spend(), Some(&wallet(1)), Credential::Passphrase(b"no")),
        Err(VaultError::WrongPassphrase { .. })
    ));
}

// MARK: mixing-only unlock

#[tokio::test]
async fn mixing_only_unlock_limits_keys_to_the_coinjoin_account() {
    let fx = Fixture::new();
    let v = locked_vault(&fx);
    assert_eq!(
        v.unlock(PASS, UnlockScope::MixingOnly).unwrap().state,
        LockState::UnlockedMixingOnly
    );

    // Everything that needs the full key refuses.
    assert_eq!(
        v.seed_derivation(&wallet(1)).unwrap_err(),
        VaultError::MixingOnly
    );
    assert_eq!(
        v.store_wallet_secret(&wallet(3), &secret(3)).unwrap_err(),
        VaultError::MixingOnly
    );
    assert_eq!(
        v.authorize(
            GrantPurpose::SignMessage,
            Some(&wallet(1)),
            Credential::None
        ),
        Err(VaultError::MixingOnly)
    );

    let mixing = v.mixing_signer(&wallet(1)).unwrap();
    assert_eq!(mixing.scope(), dw_vault::SignerScope::CoinJoinOnly);
    assert_eq!(
        mixing.public_key(&path(COINJOIN)).await.unwrap(),
        expected_pubkey(1, COINJOIN)
    );
    assert!(matches!(
        mixing.public_key(&path(BIP44)).await,
        Err(SignerError::PathNotAllowed(_))
    ));
    assert!(matches!(
        mixing.sign_ecdsa(&path(BIP44), [7; 32]).await,
        Err(SignerError::PathNotAllowed(_))
    ));
    mixing.sign_ecdsa(&path(COINJOIN), [7; 32]).await.unwrap();
    assert_eq!(
        v.mixing_signer(&wallet(9)).unwrap_err(),
        VaultError::NoSecret
    );

    // QT-112: mixing makes denominations from BIP44 coins under the
    // mixing-only unlock, through the funding scope.
    let funding = v.mixing_funding_signer(&wallet(1)).unwrap();
    assert_eq!(funding.scope(), dw_vault::SignerScope::CoinJoinFunding);
    funding.sign_ecdsa(&path(BIP44), [7; 32]).await.unwrap();
    funding.sign_ecdsa(&path(COINJOIN), [7; 32]).await.unwrap();
    assert_eq!(
        funding.public_key(&path(BIP44)).await.unwrap(),
        expected_pubkey(1, BIP44)
    );

    // Upgrading to a full unlock changes the scope and invalidates the
    // mixing signer (new epoch).
    v.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(
        mixing.public_key(&path(COINJOIN)).await.unwrap_err(),
        SignerError::Locked
    );
    v.seed_derivation(&wallet(1)).unwrap();

    v.lock();
    assert_eq!(v.mixing_signer(&wallet(1)).unwrap_err(), VaultError::Locked);
}

/// Review M1: a crafted `vault.dwv` with an absurd Argon2id cost is refused
/// as corrupt (no 4 TiB allocation, no hours of hashing) and the attempt is
/// not counted.
#[test]
fn crafted_kdf_cost_in_the_vault_file_is_corrupt() {
    let fx = Fixture::new();
    locked_vault(&fx);
    let original = fx.raw();
    for (field, value) in [
        ("m_kib", u64::from(u32::MAX)),
        ("t", u64::from(u32::MAX)),
        ("p", 17),
    ] {
        fx.restore_raw(&original);
        let err = unlock_after(&fx, |j| j["slot_p"]["kdf"][field] = value.into());
        assert!(
            matches!(err, VaultError::Corrupt(ref d) if d.contains("above the limits")),
            "{field}: {err:?}"
        );
        assert_eq!(fx.open().status().failed_attempts, 0);
    }
}
