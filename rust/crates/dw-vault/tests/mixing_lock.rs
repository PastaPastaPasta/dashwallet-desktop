//! Auto-lock while CoinJoin mixes (`Vault::lock_for_mixing`): to every
//! caller but the mixing signers the vault is locked. Each signing path is
//! refused `Locked`, with no credential and with whatever was issued before;
//! the passphrase is needed again. A lock, the end of mixing, an unlock and
//! a restart each end the state.

mod common;

use std::str::FromStr;

use common::*;
use dw_vault::{
    Credential, GrantKind, GrantPurpose, LockState, SignerError, SignerLife, SignerScope,
    UnlockScope, Vault, VaultError,
};
use key_wallet::Signer;
use key_wallet::bip32::DerivationPath;

const BIP44: &str = "m/44'/1'/0'/0/0";
const COINJOIN: &str = "m/9'/1'/4'/0'/0/0";
const IDENTITY_KEY: &str = "m/9'/1'/5'/0'/0'/0'/0'";

fn path(s: &str) -> DerivationPath {
    DerivationPath::from_str(s).unwrap()
}

/// Encrypted vault holding wallets 1 and 2, unlocked fully.
fn unlocked_vault(fx: &Fixture) -> Vault {
    let v = fx.open();
    v.create(Some(PASS)).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    v.store_wallet_secret(&wallet(2), &secret(2)).unwrap();
    v.set_signing_window_allowed(&v.vault_id().unwrap(), true);
    assert_eq!(v.lock_state(), LockState::Unlocked);
    v
}

/// [`unlocked_vault`], then locked for mixing.
fn mixing_locked(fx: &Fixture) -> Vault {
    let v = unlocked_vault(fx);
    let status = v.lock_for_mixing();
    assert_eq!(status.state, LockState::Locked);
    assert!(status.mixing_continues);
    v
}

/// Each signing path of the app, by the grant that unlocks its key: no
/// path reaches a key without one, and the mixing signers need none.
fn signing_paths() -> Vec<(&'static str, GrantPurpose)> {
    let spend = GrantPurpose::Spend { max_duffs: 100_000 };
    vec![
        ("Core send", spend),
        ("PSBT signing", spend),
        (
            "transfer to Shielded (shield funding)",
            GrantPurpose::PlatformOp {
                max_duffs: 100_000,
                max_credits: 0,
            },
        ),
        (
            "transfer to Platform (asset lock)",
            GrantPurpose::PlatformOp {
                max_duffs: 100_000,
                max_credits: 0,
            },
        ),
        (
            "Platform spend",
            GrantPurpose::PlatformOp {
                max_duffs: 0,
                max_credits: 1_000_000,
            },
        ),
        (
            "Shielded spend",
            GrantPurpose::PlatformOp {
                max_duffs: 0,
                max_credits: 1_000_000,
            },
        ),
        ("export and backup", GrantPurpose::RevealSecret),
        ("reveal phrase or keys", GrantPurpose::RevealSecret),
        (
            "identity and DashPay signing",
            GrantPurpose::PlatformOp {
                max_duffs: 0,
                max_credits: 1_000_000,
            },
        ),
        ("identity scan", GrantPurpose::IdentityScan),
        (
            "masternode owner signing",
            GrantPurpose::MasternodeOp { max_duffs: 100_000 },
        ),
        ("masternode voting", GrantPurpose::Governance),
        (
            "masternode payout withdrawal",
            GrantPurpose::MasternodeWithdraw {
                pro_tx_hash: [7; 32],
                max_credits: 1_000,
                destination: None,
            },
        ),
        ("message signing", GrantPurpose::SignMessage),
        (
            "App Connect and WalletConnect signing",
            GrantPurpose::AppConnect {
                max_credits: 1_000,
                request: [3; 20],
                plan: [4; 32],
            },
        ),
        (
            "passphrase or quick unlock change",
            GrantPurpose::ChangeCredential,
        ),
        ("wipe", GrantPurpose::Wipe),
    ]
}

fn wallet_of(p: &GrantPurpose) -> Option<[u8; 32]> {
    p.wallet_scoped().then(|| wallet(1))
}

#[tokio::test]
async fn it_reads_locked_and_keeps_only_the_mixing_signers() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    assert_eq!(v.lock_state(), LockState::Locked);
    assert!(v.mixing_continues());
    assert!(v.status().mixing_continues);
    assert!(!v.signing_window_open());

    let mixing = v.mixing_signer(&wallet(1)).unwrap();
    assert_eq!(mixing.scope(), SignerScope::CoinJoinOnly);
    mixing.sign_ecdsa(&path(COINJOIN), [7; 32]).await.unwrap();
    assert!(matches!(
        mixing.sign_ecdsa(&path(BIP44), [7; 32]).await,
        Err(SignerError::PathNotAllowed(_))
    ));
    let funding = v.mixing_funding_signer(&wallet(2)).unwrap();
    assert_eq!(funding.scope(), SignerScope::CoinJoinFunding);
    funding.sign_ecdsa(&path(COINJOIN), [7; 32]).await.unwrap();
}

#[test]
fn every_signing_path_is_refused_locked_without_the_passphrase() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    for (name, purpose) in signing_paths() {
        let w = wallet_of(&purpose);
        // Those that ask for the passphrase in every state still do.
        let expected = if purpose.requires_credential() {
            VaultError::CredentialRequired
        } else {
            VaultError::Locked
        };
        assert_eq!(
            v.authorize(purpose, w.as_ref(), Credential::None)
                .map(|g| g.id),
            Err(expected),
            "{name}"
        );
    }
    // None of them is refused on an unlocked vault for want of a key.
    let fx = Fixture::new();
    let unlocked = unlocked_vault(&fx);
    for (name, purpose) in signing_paths() {
        if purpose.requires_credential() {
            continue;
        }
        let w = wallet_of(&purpose);
        assert!(
            unlocked
                .authorize(purpose, w.as_ref(), Credential::None)
                .is_ok(),
            "{name}"
        );
    }
    // The signing window closed: nothing it would cover is issued.
    assert!(!v.signing_window_covers(&[GrantPurpose::Spend { max_duffs: 1 }]));
}

#[test]
fn every_key_read_without_a_grant_is_refused_locked() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    let w = wallet(1);
    // DashPay contact crypto (identity background signer).
    assert_eq!(
        v.dashpay_crypto_signer(&w).map(|_| ()),
        Err(VaultError::Locked)
    );
    // Shielded viewing key (the shielded account's background reads).
    assert_eq!(
        v.shielded_viewing_key(&w).map(|_| ()),
        Err(VaultError::Locked)
    );
    // Export and backup: the backup bundle needs the full key.
    assert_eq!(
        v.backup_bundle(&w, Some(b"backup"), b"{}", b"hdr")
            .map(|_| ()),
        Err(VaultError::Locked)
    );
    assert_eq!(v.seed_derivation(&w), Err(VaultError::Locked));
    assert_eq!(
        v.store_wallet_secret(&wallet(3), &secret(3)),
        Err(VaultError::Locked)
    );
    assert_eq!(v.delete_wallet_secret(&w), Err(VaultError::Locked));
    assert_eq!(
        v.masternode_key_roles(&[7; 32]).map(|_| ()),
        Err(VaultError::Locked)
    );
}

/// What the app holds when auto-lock fires: grants not redeemed yet,
/// redeemed tokens and the signers issued from them. None of it works
/// afterwards.
#[tokio::test]
async fn what_was_issued_before_is_refused_after() {
    let fx = Fixture::new();
    let v = unlocked_vault(&fx);
    let w = wallet(1);
    // With the passphrase: the signing window caps what it issues.
    let grant = |p: GrantPurpose| {
        v.authorize(p, Some(&w), Credential::Passphrase(PASS))
            .unwrap()
            .id
    };
    let token = |p: GrantPurpose, k: GrantKind| v.redeem_grant(&grant(p), k, Some(&w)).unwrap();

    let pending: Vec<(String, GrantKind)> = signing_paths()
        .into_iter()
        .filter(|(_, p)| p.wallet_scoped())
        .map(|(_, p)| (grant(p), p.kind()))
        .collect();
    assert!(pending.len() >= 8);
    let spend = token(GrantPurpose::Spend { max_duffs: 100_000 }, GrantKind::Spend);
    let message = token(GrantPurpose::SignMessage, GrantKind::SignMessage);
    let platform = token(
        GrantPurpose::PlatformOp {
            max_duffs: 100_000,
            max_credits: 1_000_000,
        },
        GrantKind::PlatformOp,
    );
    let masternode = token(
        GrantPurpose::MasternodeOp { max_duffs: 100_000 },
        GrantKind::MasternodeOp,
    );
    let governance = token(GrantPurpose::Governance, GrantKind::Governance);
    let send_signer = v.signer(&w, &spend).unwrap();
    let message_signer = v.signer(&w, &message).unwrap();
    let identity_signer = v
        .platform_signer(&w, &platform, SignerScope::PlatformIdentity)
        .unwrap();
    let mixing_before = v.mixing_signer(&w).unwrap();
    send_signer.sign_ecdsa(&path(BIP44), [1; 32]).await.unwrap();
    let identity_key = path(IDENTITY_KEY);
    identity_signer.public_key(&identity_key).await.unwrap();

    v.lock_for_mixing();

    for (id, kind) in pending {
        assert!(v.redeem_grant(&id, kind, Some(&w)).is_err(), "{kind:?}");
    }
    for (name, signer) in [
        ("Core send", &send_signer),
        ("message signing", &message_signer),
        ("mixing signer of the old epoch", &mixing_before),
    ] {
        let p = if name.starts_with("mixing") {
            COINJOIN
        } else {
            BIP44
        };
        assert_eq!(
            signer.sign_ecdsa(&path(p), [1; 32]).await.map(|_| ()),
            Err(SignerError::Locked),
            "{name}"
        );
    }
    assert_eq!(
        identity_signer.public_key(&identity_key).await.map(|_| ()),
        Err(SignerError::Locked)
    );
    // Tokens redeemed before issue no signer, spend key or scan key now.
    assert!(v.signer(&w, &spend).is_err());
    assert!(
        v.platform_signer(&w, &platform, SignerScope::PlatformIdentity)
            .is_err()
    );
    assert!(
        v.platform_signer(
            &w,
            &platform,
            SignerScope::PlatformFunding { max_duffs: 100_000 }
        )
        .is_err()
    );
    assert!(
        v.shield_drain_signer(&w, &platform, 100_000, &SignerLife::new())
            .is_err()
    );
    assert!(v.shielded_spend_key(&w, &platform).is_err());
    assert!(v.masternode_signer(&w, &masternode).is_err());
    assert!(v.vote_signer(&w, &governance).is_err());
    // A mixing signer issued now works.
    let mixing = v.mixing_signer(&w).unwrap();
    mixing.sign_ecdsa(&path(COINJOIN), [1; 32]).await.unwrap();
}

#[tokio::test]
async fn the_passphrase_is_needed_again_and_an_unlock_restores_full_use() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    let w = wallet(1);
    let spend = GrantPurpose::Spend { max_duffs: 100_000 };

    // With the passphrase, one grant: the vault stays locked for mixing.
    let g = v
        .authorize(spend, Some(&w), Credential::Passphrase(PASS))
        .unwrap();
    assert!(matches!(
        v.authorize(spend, Some(&w), Credential::Passphrase(b"wrong")),
        Err(VaultError::WrongPassphrase { .. })
    ));
    let t = v.redeem_grant(&g.id, GrantKind::Spend, Some(&w)).unwrap();
    assert!(t.has_own_key());
    assert_eq!(v.lock_state(), LockState::Locked);
    assert!(v.mixing_continues());

    let status = v.unlock(PASS, UnlockScope::Full).unwrap();
    assert_eq!(status.state, LockState::Unlocked);
    assert!(!status.mixing_continues);
    assert!(!v.mixing_continues());
    let g = v.authorize(spend, Some(&w), Credential::None).unwrap();
    let t = v.redeem_grant(&g.id, GrantKind::Spend, Some(&w)).unwrap();
    v.signer(&w, &t)
        .unwrap()
        .sign_ecdsa(&path(BIP44), [2; 32])
        .await
        .unwrap();
    v.dashpay_crypto_signer(&w).unwrap();
    v.seed_derivation(&w).unwrap();
    v.mixing_signer(&w)
        .unwrap()
        .sign_ecdsa(&path(COINJOIN), [2; 32])
        .await
        .unwrap();
}

#[test]
fn an_unlock_for_mixing_only_leaves_the_locked_state_too() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    let status = v.unlock(PASS, UnlockScope::MixingOnly).unwrap();
    assert_eq!(status.state, LockState::UnlockedMixingOnly);
    assert!(!status.mixing_continues);
}

#[tokio::test]
async fn a_lock_ends_it_and_stops_the_mixing_signers() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    let mixing = v.mixing_signer(&wallet(1)).unwrap();
    let status = v.lock();
    assert_eq!(status.state, LockState::Locked);
    assert!(!status.mixing_continues);
    assert_eq!(
        mixing
            .sign_ecdsa(&path(COINJOIN), [3; 32])
            .await
            .map(|_| ()),
        Err(SignerError::Locked)
    );
    assert_eq!(
        v.mixing_signer(&wallet(1)).map(|_| ()),
        Err(VaultError::Locked)
    );
    // A lock is not an auto-lock: nothing to end.
    assert!(!v.end_lock_for_mixing());
}

#[tokio::test]
async fn the_end_of_mixing_locks_fully() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    let mixing = v.mixing_signer(&wallet(1)).unwrap();
    assert!(v.end_lock_for_mixing());
    assert_eq!(v.lock_state(), LockState::Locked);
    assert!(!v.mixing_continues());
    assert_eq!(
        mixing
            .sign_ecdsa(&path(COINJOIN), [3; 32])
            .await
            .map(|_| ()),
        Err(SignerError::Locked)
    );
    assert_eq!(
        v.mixing_funding_signer(&wallet(1)).map(|_| ()),
        Err(VaultError::Locked)
    );
    assert!(!v.end_lock_for_mixing());
}

#[test]
fn the_end_of_mixing_leaves_an_unlocked_vault_alone() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    v.unlock(PASS, UnlockScope::Full).unwrap();
    assert!(!v.end_lock_for_mixing());
    assert_eq!(v.lock_state(), LockState::Unlocked);
}

#[test]
fn a_restart_locks_fully() {
    let fx = Fixture::new();
    let v = mixing_locked(&fx);
    drop(v);
    let v = fx.open();
    let status = v.status();
    assert_eq!(status.state, LockState::Locked);
    assert!(!status.mixing_continues);
    assert_eq!(
        v.mixing_signer(&wallet(1)).map(|_| ()),
        Err(VaultError::Locked)
    );
}

#[test]
fn a_mixing_only_unlock_can_be_locked_for_mixing() {
    let fx = Fixture::new();
    let v = unlocked_vault(&fx);
    v.lock();
    v.unlock(PASS, UnlockScope::MixingOnly).unwrap();
    let status = v.lock_for_mixing();
    assert_eq!(status.state, LockState::Locked);
    assert!(status.mixing_continues);
    v.mixing_signer(&wallet(1)).unwrap();
}

#[test]
fn a_vault_without_its_key_or_passphrase_locks_as_lock_does() {
    let fx = Fixture::new();
    let v = unlocked_vault(&fx);
    v.lock();
    let status = v.lock_for_mixing();
    assert_eq!(status.state, LockState::Locked);
    assert!(!status.mixing_continues);
    assert_eq!(
        v.mixing_signer(&wallet(1)).map(|_| ()),
        Err(VaultError::Locked)
    );

    let fx = Fixture::new();
    let v = fx.open();
    v.create(None).unwrap();
    v.store_wallet_secret(&wallet(1), &secret(1)).unwrap();
    let status = v.lock_for_mixing();
    assert_eq!(status.state, LockState::Unencrypted);
    assert!(!status.mixing_continues);
}
