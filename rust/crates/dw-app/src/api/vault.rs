//! The vault: lock state, unlocking and locking, credentials and grants,
//! quick unlock, recovery, and the BIP39 helpers hosts call before a wallet
//! exists.
//!
//! Every call that runs Argon2id or writes the vault file goes through
//! `NetworkSession::vault_op` (blocking pool, lock-state event on change);
//! the ones that end the vault's epoch on purpose go through
//! `revoking_vault_op` or `change_passphrase`, as dw-ffi's `Vault` does.
//!
//! Secrets the renderer sends (passphrases,
//! phrases) are moved into `Zeroizing` buffers as soon as the command body
//! starts; the renderer's own copies (DOM values, JS strings) cannot be
//! zeroed (G-01 H-01). Quick-unlock key material never crosses IPC.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use dw_engine::{EngineError, NetworkSession};
use dw_engine::platform::RevokeCause;
use dw_vault::mnemonic::{Checksum, Language};
use dw_vault::{Credential, GrantPurpose, MnemonicError, UnlockScope};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zeroize::Zeroizing;

use crate::dto::platform::LockOutcome;
use crate::dto::{LockStatus, mirror_enum};
use crate::device_unlock::{
    DevicePrompt, DeviceSecret, DeviceStoreError, DeviceUnavailableReason, DeviceUnlockStatus, Slot, SlotKind,
};
use crate::error::{AppCode, AppError, EngineCode, VaultCode};
use crate::ipc::commands;
use crate::state::{AppState, parse_wallet_id};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[
    (
        "Vault::signing_window_open",
        "internal: `quick_unlock_policy` reports it; the host does not call it",
    ),
    (
        "Vault::signing_window_covers",
        "internal: `authorize_set` decides the window under the same lock as the grant insert",
    ),
    (
        "Vault::signing_window_remaining",
        "internal: `quick_unlock_policy` reports the duff still left in the window",
    ),
    (
        "Vault::window_lease_allowed",
        "internal: the engine's lease checks a composed set of window grants against the sealed limit",
    ),
    (
        "NetworkSession::adopt_signing_window_default",
        "internal: `create_vault` stores the signing window for the encrypted vault it made",
    ),
    (
        "NetworkSession::set_payment_auth_row_for_test",
        "test-only (`test-support`): writes a legacy payment-auth row to prove an upgrade still asks",
    ),
    (
        "Vault::end_signing_window",
        "internal: a sleep in this process ends the window; lock drops it with the key",
    ),
    (
        "Vault::attach_policy_commitments",
        "internal: the engine attaches the app database's policy commitments when it opens a session",
    ),
    (
        "Vault::require_signing_window_heartbeat",
        "internal: the app requires the sleep watcher's beats for every vault it opens",
    ),
    (
        "Vault::signing_window_heartbeat",
        "internal: the process sleep watcher beats on every tick it saw no sleep in",
    ),
    (
        "Vault::set_signing_window_allowed",
        "internal: the engine tells the vault the stored \"ask every payment\" choice",
    ),
    (
        "NetworkSession::fail_next_payment_auth_write_for_test",
        "test-only (`test-support`): proves vault creation does not fail on the setting's write",
    ),
    (
        "Vault::signing_window_allowed",
        "internal: tests read the choice the engine gave the vault",
    ),

    (
        "Vault::stash_link",
        "internal: the engine's `NetworkSession::stash_link` calls it after classifying the link itself (DP5-01 D3)",
    ),
    (
        "Vault::stashed_links",
        "internal: reached through `NetworkSession::stashed_links` (`stashed_links`)",
    ),
    (
        "Vault::take_stashed_link",
        "internal: reached through `NetworkSession::take_stashed_link` (`open_stashed_link`), which passes only the kinds it hands back",
    ),
    (
        "Vault::read_stashed_invitation",
        "internal: the engine's invitation status and claim read the stashed link in place (DP5-02 D13); never handed to a host",
    ),
    (
        "Vault::hold_stashed_link",
        "internal: the engine holds an open claim's link against the stash's expiry and eviction (DP5-03 D12); never a host's",
    ),
    (
        "Vault::retain_stashed_link_holds",
        "internal: the engine's bring-up keeps only the open claims' link holds (DP5-03 D12); never a host's",
    ),
    (
        "Vault::forget_stashed_link",
        "internal: reached through `NetworkSession::forget_invitation` (`forget_invitation`) and `NetworkSession::forget_stashed_link` (`dismiss_stashed_link`)",
    ),
    (
        "NetworkSession::lock_vault_sync",
        "internal: superseded by `lock` (`lock_vault`, async, awaits the lease drain); dw-ffi's synchronous `Vault::lock` maps to it for the frozen Swift shells, and the console and the relock timer use it",
    ),
    (
        "Vault::with_revealed_seed",
        "internal: a closure over the seed for the engine's own key derivations (masternode keys, MG), never a host call",
    ),
    (
        "Vault::store_masternode_key",
        "internal: reached through `Masternodes::attach_key`, which checks the key first (MG-03 D8, MG-01 D7)",
    ),
    (
        "Vault::masternode_key",
        "deferred (MG-03/MG-05): reading an attached key is bound with the Masternodes domain and its grant purposes (MG-01 D11)",
    ),
    (
        "Vault::masternode_key_roles",
        "internal: reached through the masternodes facade's rows (`MasternodeRoles::attached`, MG-03 D8, MG-01 D15)",
    ),
    (
        "Vault::masternode_key_id",
        "internal: the engine records an attached key's id from it after a vault write whose outcome it couldn't tell, and compares every recorded id with it once a session (MG-03 D31, D34)",
    ),
    (
        "Vault::delete_masternode_keys",
        "internal: reached through `Masternodes::untrack` and `detach_key` (MG-03 D8, MG-00 D22)",
    ),
    (
        "Vault::shielded_viewing_key",
        "internal: the engine binds the Orchard account's viewing key from it, prompt-free, at the Platform start or the first shielded call (m4 §2.13); never a host's",
    ),
    (
        "Vault::shielded_viewing_keys",
        "internal: the engine binds account 0's and each identity tip account's viewing key from it, prompt-free, as platform-wallet's seedless bind requires; never a host's",
    ),
    (
        "Vault::shielded_spend_key",
        "internal: reached through `DashPay::shielded_send`, `unshield_to_core` and `unshield_to_platform`, which redeem their `ShieldedSpend` grant for one spend (m4 §2.13)",
    ),
    (
        "Vault::shield_drain_signer",
        "internal: the shield drain (\"Move mixed coins\" to Shielded) issues its funding signer from the `Spend` grant it redeems, inside its lease; never a host's",
    ),
    (
        "Vault::shield_drain_signer_held",
        "internal: the shield drain's funding signer for a token whose key the drain's lease holds; never a host's",
    ),
    (
        "Vault::shielded_spend_key_held",
        "internal: the engine's shielded spends read the spend key under the call permit's key hold (m4 §2.13); never a host's",
    ),
    (
        "Vault::grant_identity_key_matches",
        "internal: the engine's contact-request writes ask it before they redeem a grant (DP2-02); the UI sees the refusal",
    ),
    (
        "Vault::redeem_grant_holding_key",
        "internal: the engine's contact-request writes redeem their grant through it (DP2-02); the grant comes from `authorize` as for any write",
    ),
    (
        "Vault::open",
        "internal: the engine opens the vault when it opens a network",
    ),
    (
        "Vault::dir",
        "internal: a path the engine owns",
    ),
    (
        "Vault::vault_id",
        "internal: keys the engine's per-vault settings (`paymentAuthentication`); the id itself means nothing to the UI",
    ),
    (
        "Vault::network",
        "internal: `openNetwork` returns the network",
    ),
    (
        "Vault::lock",
        "internal: `lock` goes through NetworkSession::lock_vault, which revokes the leases around the vault's own lock",
    ),
    (
        "Vault::lock_for_mixing",
        "internal: `autoLock` goes through NetworkSession::auto_lock_vault, which revokes the leases around it",
    ),
    (
        "Vault::end_lock_for_mixing",
        "internal: the engine locks fully once mixing ends (NetworkSession::auto_lock_vault)",
    ),
    (
        "Vault::mixing_continues",
        "internal: `Vault::status` carries it (`mixingContinues`)",
    ),
    (
        "Vault::lock_state",
        "internal: `Vault::status` carries the state",
    ),
    (
        "Vault::lock_state_with_origin",
        "internal: the engine separates passphrase and device unlocks for identity discovery",
    ),
    (
        "Vault::retry_device_removals",
        "internal: network session startup retries removal of retired device credentials",
    ),
    (
        "Vault::change_passphrase",
        "internal: `change_passphrase` goes through NetworkSession::change_passphrase, which verifies before it revokes (DEC-134)",
    ),
    (
        "Vault::epoch",
        "internal: the lease table compares epochs around `vault_op`",
    ),
    (
        "Vault::purge_expired_grants",
        "internal: the engine purges grants on its own events",
    ),
    (
        "Vault::check_grant",
        "internal: the engine checks a grant before it spends or signs",
    ),
    (
        "Vault::grant_purpose",
        "internal: the engine reads a grant's purpose to bind it to a lease",
    ),
    (
        "Vault::redeem_grant",
        "internal: the engine redeems the grants the commands pass it",
    ),
    (
        "Vault::hold_key",
        "internal: key holds back the lease table's grants",
    ),
    (
        "Vault::signer",
        "internal: signers never cross the IPC boundary; the engine builds them under a redeemed grant",
    ),
    (
        "Vault::signer_held",
        "internal: signers never cross the IPC boundary; the lease table builds them",
    ),
    (
        "Vault::platform_signer",
        "internal: Platform signers are built by the engine under a PlatformOp grant",
    ),
    (
        "Vault::platform_signer_held",
        "internal: Platform signers are built by the lease table",
    ),
    (
        "Vault::vote_signer",
        "internal: the vote signer is built by the engine under a Governance grant (MG-05)",
    ),
    (
        "Vault::vote_signer_held",
        "internal: the vote signer is built by the lease table (MG-05)",
    ),
    (
        "Vault::masternode_signer",
        "internal: masternode signers are built by the engine under a MasternodeOp grant (MG-05)",
    ),
    (
        "Vault::masternode_signer_held",
        "internal: masternode signers are built by the lease table (MG-05)",
    ),
    (
        "Vault::masternode_withdrawal_signer",
        "internal: the evonode credit withdrawal's single-use signer is built by the engine's lease under a MasternodeWithdraw grant (MG-13 P3, P12)",
    ),
    (
        "Vault::masternode_withdrawal_signer_held",
        "internal: the evonode credit withdrawal's single-use signer is built by the lease table (MG-13 P12)",
    ),
    (
        "Vault::dashpay_crypto_signer",
        "internal: the DashPay signer is built by the engine's bring-up and leases",
    ),
    (
        "Vault::mixing_signer",
        "internal: the CoinJoin session builds its mixing signer",
    ),
    (
        "Vault::mixing_funding_signer",
        "internal: the CoinJoin session builds its funding signer",
    ),
    (
        "Vault::scan_key",
        "internal: the identity scan holds the master key inside the engine",
    ),
    (
        "Vault::scan_key_held",
        "internal: the identity scan holds the master key inside the engine",
    ),
    (
        "Vault::store_wallet_secret",
        "internal: `importWallet` and the backup restore store seeds, never the host directly",
    ),
    (
        "Vault::delete_wallet_secret",
        "internal: `removeWallet` and a failed import delete a wallet's records",
    ),
    (
        "Vault::wipe_wallet_secret",
        "internal: `removeWallet` redeems the Wipe grant and calls it",
    ),
    (
        "Vault::has_wallet_secret",
        "internal: `WalletSummary.watchOnly` and `LockStatus.walletsWithSecrets` report it",
    ),
    (
        "Vault::has_wallet_mnemonic",
        "internal: `WalletSummary.hasMnemonic` reports it",
    ),
    (
        "Vault::seed_derivation",
        "internal: the engine reads how a stored seed was derived (strict BIP39 or Dash Core) when it restores keys",
    ),
    (
        "Vault::export_wallet_secret",
        "internal: the Dash Core export reads the seed inside the engine",
    ),
    (
        "Vault::core_mnemonic_check",
        "internal: the Dash Core compatibility checks run inside the engine",
    ),
    (
        "Vault::backup_bundle",
        "internal: backup bundles are written by the engine's backup scheduler",
    ),
    (
        "Vault::open_backup_bundle",
        "internal: backup bundles are read by the engine's restore",
    ),
    (
        "Vault::wrote_bundle",
        "internal: the engine's backup bookkeeping",
    ),
    (
        "Vault::own_key_only",
        "internal: the engine's backup bookkeeping",
    ),
];

/// Dash Core caps `walletpassphrase`'s timeout at this many seconds.
const MAX_RELOCK_SECS: u64 = 100_000_000;

/// What a grant authorizes (E0-04 design §3.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GrantPurposeSpec {
    ShieldPayment {
        max_duffs: u64,
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        plan: [u8; 32],
    },
    /// `TxDraft::prepare`; the transaction may debit at most `max_duffs`.
    Spend { max_duffs: u64 },
    /// Revealing the recovery phrase.
    RevealSecret,
    /// `signMessage`.
    SignMessage,
    /// Passphrase change, vault encryption, quick-unlock enrolment and policy.
    /// Not bound to a wallet.
    ChangeCredential,
    /// `removeWallet`.
    Wipe,
    /// Platform writes: Core funding up to `max_duffs`, credits up to `max_credits`.
    PlatformOp {
        max_duffs: u64,
        #[ts(type = "string")]
        #[serde(with = "crate::dto::credits")]
        max_credits: u64,
    },
    /// The identity scan, the only grant that releases the wallet's master key.
    IdentityScan,
    /// Governance votes with the wallet's voting keys; signs no transaction.
    Governance,
    /// Masternode transactions (ProRegTx, ProUpRegTx): each may take at most
    /// `max_duffs` out of the wallet, fee included.
    MasternodeOp { max_duffs: u64 },
    MasternodeWithdraw {
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        pro_tx_hash: [u8; 32],
        #[ts(type = "string")]
        #[serde(with = "crate::dto::credits")]
        max_credits: u64,
        #[ts(type = "string | null")]
        #[serde(with = "crate::dto::hex_array::option")]
        destination_hash: Option<[u8; 32]>,
    },
    /// One App Connect login (`app_connect_approve`): the request and plan
    /// its quote named, credits up to `max_credits`. Needs the passphrase
    /// every time: never quick unlock or a cached unlock.
    AppConnect {
        #[ts(type = "string")]
        #[serde(with = "crate::dto::credits")]
        max_credits: u64,
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        request: [u8; 20],
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        plan: [u8; 32],
    },
    /// Disconnecting one App Connect login (`app_connect_disconnect`): the
    /// login on `identity` whose request hashes to `request` and credits up to
    /// `max_credits`. Needs the passphrase every time: never quick unlock or a
    /// cached unlock.
    AppDisconnect {
        #[ts(type = "string")]
        #[serde(with = "crate::dto::credits")]
        max_credits: u64,
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        identity: [u8; 32],
        #[ts(type = "string")]
        #[serde(with = "crate::dto::hex_array")]
        request: [u8; 20],
        #[ts(type = "string")]
        #[serde(with = "crate::dto::credits")]
        revision: u64,
        #[serde(default)]
        confirmed_legacy_keys: bool,
        #[ts(type = "string | null")]
        #[serde(default, with = "crate::dto::hex_array::option")]
        prior_conflict: Option<[u8; 16]>,
    },
}

impl From<GrantPurposeSpec> for GrantPurpose {
    fn from(p: GrantPurposeSpec) -> Self {
        use GrantPurposeSpec as S;
        match p {
            S::Spend { max_duffs } => GrantPurpose::Spend { max_duffs },
            S::ShieldPayment { max_duffs, plan } => GrantPurpose::ShieldPayment { max_duffs, plan },
            S::RevealSecret => GrantPurpose::RevealSecret,
            S::SignMessage => GrantPurpose::SignMessage,
            S::ChangeCredential => GrantPurpose::ChangeCredential,
            S::Wipe => GrantPurpose::Wipe,
            S::PlatformOp {
                max_duffs,
                max_credits,
            } => GrantPurpose::PlatformOp {
                max_duffs,
                max_credits,
            },
            S::IdentityScan => GrantPurpose::IdentityScan,
            S::Governance => GrantPurpose::Governance,
            S::MasternodeOp { max_duffs } => GrantPurpose::MasternodeOp { max_duffs },
            S::MasternodeWithdraw { mut pro_tx_hash, max_credits, destination_hash } => {
                pro_tx_hash.reverse();
                GrantPurpose::MasternodeWithdraw {
                    pro_tx_hash, max_credits,
                    destination: destination_hash.map(dw_vault::WithdrawalDestination::from_bytes),
                }
            }
            S::AppConnect {
                max_credits,
                request,
                plan,
            } => GrantPurpose::AppConnect {
                max_credits,
                request,
                plan,
            },
            S::AppDisconnect {
                max_credits,
                identity,
                request,
                revision,
                confirmed_legacy_keys,
                prior_conflict,
            } => GrantPurpose::AppDisconnect {
                max_credits,
                identity,
                request,
                revision,
                confirmed_legacy_keys,
                prior_conflict,
            },
        }
    }
}

impl From<GrantPurpose> for GrantPurposeSpec {
    fn from(p: GrantPurpose) -> Self {
        use GrantPurpose as P;
        match p {
            P::Spend { max_duffs } => Self::Spend { max_duffs },
            P::ShieldPayment { max_duffs, plan } => Self::ShieldPayment { max_duffs, plan },
            P::RevealSecret => Self::RevealSecret,
            P::SignMessage => Self::SignMessage,
            P::ChangeCredential => Self::ChangeCredential,
            P::Wipe => Self::Wipe,
            P::PlatformOp {
                max_duffs,
                max_credits,
            } => Self::PlatformOp {
                max_duffs,
                max_credits,
            },
            P::IdentityScan => Self::IdentityScan,
            P::Governance => Self::Governance,
            P::MasternodeOp { max_duffs } => Self::MasternodeOp { max_duffs },
            P::AppConnect {
                max_credits,
                request,
                plan,
            } => Self::AppConnect {
                max_credits,
                request,
                plan,
            },
            P::AppDisconnect {
                max_credits,
                identity,
                request,
                revision,
                confirmed_legacy_keys,
                prior_conflict,
            } => Self::AppDisconnect {
                max_credits,
                identity,
                request,
                revision,
                confirmed_legacy_keys,
                prior_conflict,
            },
            P::MasternodeWithdraw { mut pro_tx_hash, max_credits, destination } => {
                pro_tx_hash.reverse();
                Self::MasternodeWithdraw {
                    pro_tx_hash, max_credits,
                    destination_hash: destination.map(|bound| bound.to_bytes()),
                }
            }
        }
    }
}

/// The credential presented to `authorize`.
#[derive(Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CredentialSpec {
    /// The vault passphrase.
    Passphrase { passphrase: String },
    QuickUnlock,
    /// No credential: an unencrypted vault, or a full-scope unlocked one for
    /// purposes that do not need the passphrase.
    Unencrypted,
    /// The device lock of a device-protected wallet: the app shows the
    /// system prompt and uses the secret it releases as the passphrase
    /// (docs/design/MOBILE-UNLOCK.md). `app.device_unlock_not_protected` on
    /// any other wallet.
    Device { prompt: DevicePrompt },
    /// The app PIN of a PIN wallet (docs/design/MOBILE-UNLOCK.md, "App
    /// PIN"). `app.pin_not_protected` on any other wallet.
    Pin { pin: String },
    /// A PIN wallet's biometric item, behind the system biometric prompt.
    /// Refused (`app.pin_required`) for purposes that need the PIN itself:
    /// revealing the recovery phrase, Wipe, key export, credential changes.
    Biometric { prompt: DevicePrompt },
}

impl std::fmt::Debug for CredentialSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CredentialSpec::Passphrase { .. } => "Passphrase(<redacted>)",
            CredentialSpec::QuickUnlock => "QuickUnlock",
            CredentialSpec::Unencrypted => "Unencrypted",
            CredentialSpec::Device { .. } => "Device",
            CredentialSpec::Pin { .. } => "Pin(<redacted>)",
            CredentialSpec::Biometric { .. } => "Biometric",
        })
    }
}

/// The credential with its bytes in a zeroing buffer.
enum OwnedCredential {
    Passphrase(Zeroizing<Vec<u8>>),
    QuickUnlock,
    None,
    /// A device secret, as the passphrase of the vault it was read for.
    Device {
        passphrase: Zeroizing<Vec<u8>>,
        slot: Slot,
    },
}

/// The credential as the renderer sent it: a device credential is read
/// from the store only once the session is known ([`Self::resolve`]).
enum CredentialInput {
    Owned(OwnedCredential),
    Device(DevicePrompt),
    Pin(Zeroizing<String>),
    Biometric(DevicePrompt),
}

impl From<CredentialSpec> for CredentialInput {
    fn from(c: CredentialSpec) -> Self {
        Self::Owned(match c {
            CredentialSpec::Passphrase { passphrase } => {
                OwnedCredential::Passphrase(Zeroizing::new(passphrase.into_bytes()))
            }
            CredentialSpec::QuickUnlock => OwnedCredential::QuickUnlock,
            CredentialSpec::Unencrypted => OwnedCredential::None,
            CredentialSpec::Device { prompt } => return Self::Device(prompt),
            CredentialSpec::Pin { pin } => return Self::Pin(Zeroizing::new(pin)),
            CredentialSpec::Biometric { prompt } => return Self::Biometric(prompt),
        })
    }
}

impl CredentialInput {
    /// Shows the device prompt for a device credential, before any vault
    /// call: nothing waits on the user while holding the vault.
    async fn resolve(
        self,
        state: &AppState,
        session: &Arc<NetworkSession>,
        purposes: &[GrantPurpose],
    ) -> Result<OwnedCredential, AppError> {
        match self {
            Self::Owned(c) => {
                if matches!(c, OwnedCredential::Passphrase(_)) {
                    refuse_typed(state, session).await?;
                }
                Ok(c)
            }
            Self::Device(prompt) => {
                let (passphrase, slot) = device_passphrase(state, session, prompt).await?;
                Ok(OwnedCredential::Device { passphrase, slot })
            }
            Self::Pin(pin) => {
                let (passphrase, slot) = pin_passphrase(state, session, pin).await?;
                Ok(OwnedCredential::Device { passphrase, slot })
            }
            Self::Biometric(prompt) => {
                if purposes.iter().any(pin_only) {
                    return Err(pin_required());
                }
                let (passphrase, slot) = pin_biometric_passphrase(state, session, prompt).await?;
                Ok(OwnedCredential::Device { passphrase, slot })
            }
        }
    }
}

/// The slot of the session's vault when it is device-protected.
async fn device_slot(
    state: &AppState,
    session: &NetworkSession,
) -> Result<Option<crate::device_unlock::Slot>, AppError> {
    let vault = session.vault();
    if !vault.status().encrypted {
        return Ok(None);
    }
    state
        .device
        .slot(session.data_dir(), SlotKind::Device, vault.vault_id())
        .await
}

/// Whether the session's vault is device-protected or PIN-protected. An
/// index that can't be read counts as protected: the caller refuses rather
/// than guess.
pub(crate) async fn device_protected(state: &AppState, session: &NetworkSession) -> bool {
    !matches!(device_slot(state, session).await, Ok(None)) || !matches!(pin_slot(state, session).await, Ok(None))
}

/// The PIN slot of the session's vault when it is a PIN wallet
/// (docs/design/MOBILE-UNLOCK.md, "App PIN").
async fn pin_slot(state: &AppState, session: &NetworkSession) -> Result<Option<Slot>, AppError> {
    let vault = session.vault();
    if !vault.status().encrypted {
        return Ok(None);
    }
    state.device.pin_slot(session.data_dir(), vault.vault_id()).await
}

/// A PIN wallet: an index that can't be read counts as one.
async fn is_pin_wallet(state: &AppState, session: &NetworkSession) -> Result<bool, AppError> {
    match pin_slot(state, session).await {
        Ok(slot) => Ok(slot.is_some()),
        Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => Ok(true),
        Err(e) => Err(e),
    }
}

fn pin_not_protected() -> AppError {
    AppError::app(AppCode::PinNotProtected, "this wallet has no app PIN")
}

fn pin_required() -> AppError {
    AppError::app(AppCode::PinRequired, "this wallet takes its app PIN here")
}

/// A new PIN must be `PIN_LENGTH` digits.
fn check_new_pin(pin: &str) -> Result<(), AppError> {
    if crate::pin_unlock::well_formed(pin) {
        Ok(())
    } else {
        Err(AppError::app(AppCode::PinRejected, "a PIN is six digits"))
    }
}

/// Purposes the PIN itself must grant, never the biometric item: the
/// recovery phrase and keys, Wipe, changing the credential, connecting an
/// app, and masternode operations.
fn pin_only(purpose: &GrantPurpose) -> bool {
    matches!(
        purpose,
        GrantPurpose::RevealSecret
            | GrantPurpose::ChangeCredential
            | GrantPurpose::Wipe
            | GrantPurpose::AppConnect { .. }
            | GrantPurpose::MasternodeOp { .. }
    )
}

/// A vault this build created holds no wallet from before dw-app kept the
/// backup fact: there is no earlier list to take, so none is ever taken and
/// every wallet it gets is recorded by the path that adds it (or reads as
/// pending).
fn new_vault_phrase_backups(session: &NetworkSession) {
    if let Err(e) = crate::phrase_backup::mark_migrated(session.data_dir()) {
        tracing::warn!(error = %e, "the new vault's phrase backups were not marked migrated");
    }
}

/// The fact in force for each wallet that has one or holds secrets.
fn phrase_backup_entries(
    session: &NetworkSession,
    facts: &crate::phrase_backup::Facts,
) -> Vec<crate::phrase_backup::PhraseBackupEntry> {
    let status: LockStatus = session.vault().status().into();
    let mut ids: std::collections::BTreeSet<String> = facts.wallets.keys().cloned().collect();
    ids.extend(status.wallets_with_secrets);
    ids.into_iter()
        .filter_map(|wallet_id| {
            facts
                .of(&wallet_id)
                .map(|state| crate::phrase_backup::PhraseBackupEntry { wallet_id, state })
        })
        .collect()
}

/// What a PIN wallet's last attempt may do (src/phrase_backup.rs): destroy
/// only while every wallet with secrets has its recovery phrase backed up.
fn pin_cap(session: &NetworkSession) -> crate::pin_unlock::Cap {
    let status: LockStatus = session.vault().status().into();
    crate::phrase_backup::cap(
        &crate::phrase_backup::read(session.data_dir()),
        &status.wallets_with_secrets,
    )
}

/// One counted PIN attempt (`pin_unlock::attempt`), then the PIN wallet's
/// passphrase and its PIN slot. The last failed attempt destroys the seal
/// and the biometric item too, but only while every wallet is backed up
/// ([`pin_cap`]).
async fn pin_passphrase(
    state: &AppState,
    session: &NetworkSession,
    pin: Zeroizing<String>,
) -> Result<(Zeroizing<Vec<u8>>, Slot), AppError> {
    let (secret, slot) = pin_secret(state, session, pin).await?;
    Ok((secret.passphrase(), slot))
}

/// [`pin_passphrase`]'s secret itself.
async fn pin_secret(
    state: &AppState,
    session: &NetworkSession,
    pin: Zeroizing<String>,
) -> Result<(DeviceSecret, Slot), AppError> {
    let slot = pin_slot(state, session).await?.ok_or_else(pin_not_protected)?;
    if !crate::pin_unlock::well_formed(&pin) {
        return Err(AppError::app(AppCode::PinRejected, "a PIN is six digits"));
    }
    match state.device.pin_attempt(&slot, pin, pin_cap(session)).await {
        Ok(secret) => Ok((secret, slot)),
        Err(e) => {
            // The seal is gone: its biometric item goes with it. An invalidated key
            // (`app.pin_invalidated`) leaves the biometric item to open the wallet.
            if e.code_str() == AppCode::PinDestroyed.as_str()
                && let Err(f) = state.device.forget(session.data_dir(), SlotKind::PinBiometric).await
            {
                tracing::warn!(error = %f, "the PIN's biometric item was not removed");
            }
            Err(e)
        }
    }
}

/// The PIN wallet's passphrase behind the system biometric prompt. A key
/// the OS invalidated (a new fingerprint or face) goes, and the answer is
/// `app.pin_biometric_changed`; a cancelled prompt counts no PIN attempt.
async fn pin_biometric_passphrase(
    state: &AppState,
    session: &NetworkSession,
    prompt: DevicePrompt,
) -> Result<(Zeroizing<Vec<u8>>, Slot), AppError> {
    let pin = pin_slot(state, session).await?.ok_or_else(pin_not_protected)?;
    // A seal that is gone takes the biometric item with it; one whose key
    // the store invalidated leaves it to open the wallet.
    if state.device.pin_state(&pin, pin_cap(session)).await?.destroyed {
        if let Err(f) = state.device.forget(session.data_dir(), SlotKind::PinBiometric).await {
            tracing::warn!(error = %f, "the PIN's biometric item was not removed");
        }
        return Err(AppError::app(
            AppCode::PinDestroyed,
            "the PIN is gone: restore with the recovery phrase",
        ));
    }
    let vault = session.vault();
    let slot = state
        .device
        .slot(session.data_dir(), SlotKind::PinBiometric, vault.vault_id())
        .await?
        .ok_or_else(|| AppError::app(AppCode::PinBiometricUnavailable, "no biometric item"))?;
    match state.device.read_pin_biometric(&slot, prompt).await {
        Ok(secret) => Ok((secret.passphrase(), slot)),
        Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => {
            if let Err(f) = state.device.forget(session.data_dir(), SlotKind::PinBiometric).await {
                tracing::warn!(error = %f, "an invalidated PIN biometric item was not removed");
            }
            Err(AppError::app(AppCode::PinBiometricChanged, "the biometric item was invalidated"))
        }
        Err(e) if e.code_str() == AppCode::DeviceUnlockUnavailable.as_str() => {
            Err(AppError::app(AppCode::PinBiometricUnavailable, e.message))
        }
        Err(e) => Err(e),
    }
}

/// Whether `passphrase` opens the session's vault, changing nothing: one
/// KDF run, which the vault's throttle counts as any typed attempt when it
/// is wrong.
async fn check_opens(session: &Arc<NetworkSession>, passphrase: Zeroizing<Vec<u8>>) -> Result<(), AppError> {
    session
        .vault_op(move |v| v.check_passphrase_change(&passphrase, &passphrase).map(|_| ()))
        .await
        .map_err(AppError::from)
}

/// What a PIN wallet never keeps, left by a conversion that stopped before
/// it removed them: the device slot it came from, and slot B with its key.
/// The caller holds `state.device.changes()`.
async fn forget_pin_leftovers(state: &AppState, session: &Arc<NetworkSession>) {
    if session.vault().status().quick_unlock_enrolled {
        biometric_off(state, session).await;
    }
    forget_device(state, session, &[SlotKind::Device, SlotKind::Biometric]).await;
}

fn not_protected() -> AppError {
    AppError::app(
        AppCode::DeviceUnlockNotProtected,
        "this wallet is not protected by the device lock",
    )
}

/// A typed passphrase is not offered to a device-protected vault: nobody
/// knows its passphrase, so a typed one would only count failed attempts
/// against the device unlock's own throttle. An index that can't be read
/// refuses it too, as [`device_protected`] does.
pub(crate) async fn refuse_typed(state: &AppState, session: &NetworkSession) -> Result<(), AppError> {
    if is_pin_wallet(state, session).await? {
        return Err(pin_required());
    }
    match device_slot(state, session).await? {
        Some(_) => Err(AppError::app(
            AppCode::DeviceUnlockRequired,
            "this wallet unlocks with the device lock",
        )),
        None => Ok(()),
    }
}

/// The system prompt, then the device-protected vault's passphrase and the
/// slot it was read from.
async fn device_passphrase(
    state: &AppState,
    session: &NetworkSession,
    prompt: DevicePrompt,
) -> Result<(Zeroizing<Vec<u8>>, Slot), AppError> {
    if is_pin_wallet(state, session).await? {
        return Err(pin_required());
    }
    let slot = device_slot(state, session).await?.ok_or_else(not_protected)?;
    let secret = state.device.read(&slot, prompt).await?;
    Ok((secret.passphrase(), slot))
}

/// Unlocks the session's vault with the passphrase a device, PIN or
/// biometric slot released, as `unlock_with_device` does. The caller holds
/// `state.device.changes()` from the read to here.
async fn unlock_with_secret(
    state: &AppState,
    session: &Arc<NetworkSession>,
    passphrase: Zeroizing<Vec<u8>>,
    slot: Slot,
    mixing_only: bool,
) -> Result<LockStatus, AppError> {
    let vault_id = slot.vault_id.clone();
    let scope = if mixing_only {
        UnlockScope::MixingOnly
    } else {
        UnlockScope::Full
    };
    let status = session
        .vault_op(move |v| {
            if v.vault_id().as_ref() != Some(&vault_id) {
                return Err(dw_vault::VaultError::CredentialRequired);
            }
            v.unlock(&passphrase, scope)
        })
        .await;
    match status {
        Ok(status) => {
            let kind = SlotKind::of(&slot.label).unwrap_or(SlotKind::Device);
            if state.device.settled(session).is_ok()
                && let Err(e) = state.device.mark_superseding(session.data_dir(), kind, &slot, false).await
            {
                tracing::warn!(error = %e, "the slot stays marked");
            }
            Ok(status.into())
        }
        Err(e) => Err(stale_device_slot(state, session, &slot, e.into()).await),
    }
}

/// The network's vault no longer uses these slots (a vault replaced it, it
/// got a passphrase, it was deleted, or biometric unlock went off): their
/// secrets go. A failure only leaves an entry nothing reads. The caller
/// holds `state.device.changes()`.
async fn forget_device(state: &AppState, session: &NetworkSession, kinds: &[SlotKind]) {
    for &kind in kinds {
        if let Err(e) = state.device.forget(session.data_dir(), kind).await {
            tracing::warn!(error = %e, ?kind, "a device-unlock slot was not removed");
        }
    }
}

const ALL_SLOTS: &[SlotKind] = &[SlotKind::Device, SlotKind::Biometric, SlotKind::Pin, SlotKind::PinBiometric];

/// Biometric unlock is off: slot B goes from the vault and its key from the
/// store. The caller holds `state.device.changes()`.
async fn biometric_off(state: &AppState, session: &Arc<NetworkSession>) {
    if let Err(e) = session.vault_op(|v| v.remove_quick_unlock()).await {
        tracing::warn!(error = %e, "slot B was not removed");
    }
    forget_device(state, session, &[SlotKind::Biometric]).await;
}

fn no_biometric_unlock() -> AppError {
    AppError::app(
        AppCode::DeviceUnlockNotProtected,
        "biometric unlock is not on for this wallet",
    )
}

async fn device_unlock_status_of(
    state: &AppState,
    session: &NetworkSession,
) -> Result<DeviceUnlockStatus, AppError> {
    let vault = session.vault();
    let status = vault.status();
    state
        .device
        .status(
            session.data_dir(),
            vault.vault_id(),
            status.encrypted,
            status.quick_unlock_enrolled,
            pin_cap(session),
        )
        .await
}

/// The vault refused the secret read from `slot`. The store authenticates
/// what it returns, so either the vault's passphrase changed since (an "Add
/// a passphrase" that stopped before its slot went, which marked the slot
/// first) or the vault file is damaged. A marked slot goes and the wallet
/// asks for its passphrase; an unmarked one stays, as the only key to a
/// copy of the vault, and the wallet reads as lost. The caller holds
/// `state.device.changes()`.
async fn stale_device_slot(state: &AppState, session: &NetworkSession, slot: &Slot, e: AppError) -> AppError {
    if e.code_str() != VaultCode::WrongPassphrase.as_str() {
        return e;
    }
    let kind = SlotKind::of(&slot.label).unwrap_or(SlotKind::Device);
    let forgot = state.device.forget_superseded(session.data_dir(), kind, slot).await;
    if kind == SlotKind::Pin
        && matches!(forgot, Ok(true))
        && let Err(f) = state.device.forget(session.data_dir(), SlotKind::PinBiometric).await
    {
        tracing::warn!(error = %f, "the PIN's biometric item was not removed");
    }
    match forgot {
        Ok(true) => AppError::app(
            AppCode::DeviceUnlockNotProtected,
            "the device secret no longer opens this wallet: it asks for its passphrase",
        ),
        Ok(false) => AppError::app(AppCode::DeviceUnlockKeyLost, "the device secret does not open this wallet"),
        Err(f) => {
            tracing::warn!(error = %f, "a stale device-unlock slot was not removed");
            AppError::app(AppCode::DeviceUnlockKeyLost, "the device secret does not open this wallet")
        }
    }
}

/// [`stale_device_slot`] for a caller that doesn't hold the lock.
async fn device_refused(state: &AppState, session: &NetworkSession, slot: &Slot, e: AppError) -> AppError {
    if e.code_str() != VaultCode::WrongPassphrase.as_str() {
        return e;
    }
    let _changes = state.device.changes().await;
    stale_device_slot(state, session, slot, e).await
}

/// A vault write that failed may still have replaced the file (it failed
/// after the rename, syncing the folder): the new slot stays pending, as
/// the vault may need it.
fn may_have_written(e: &AppError) -> bool {
    [EngineCode::Storage, EngineCode::Io, EngineCode::Internal]
        .iter()
        .any(|c| e.code_str() == c.as_str())
}

/// The OS invalidated the biometric key read from `slot`, or it no longer
/// opens slot B: biometric unlock goes off, unless a newer enrollment
/// replaced the slot meanwhile.
async fn stale_biometric_slot(state: &AppState, session: &Arc<NetworkSession>, slot: &Slot) {
    let _changes = state.device.changes().await;
    let current = state
        .device
        .slot(session.data_dir(), SlotKind::Biometric, session.vault().vault_id())
        .await;
    if matches!(current, Ok(Some(s)) if s.label == slot.label) {
        biometric_off(state, session).await;
    }
}

/// "Ask for my passphrase for every payment" at the IPC boundary.
///
/// While it is on, an unlocked encrypted vault issues `spend`,
/// `platformOp`, `masternodeOp` and `governance` grants only against the
/// passphrase or the quick-unlock key, never `unencrypted` (MG-05 D11).
/// While it is off, `unencrypted` reaches the vault, which accepts those
/// purposes only inside the signing window and only until the sealed spend
/// limit for the whole window is used up. The check and the grant insert
/// happen under one lock. A purpose the window never issues (reveal, wipe,
/// a credential change) is refused by the vault. A locked vault refuses it
/// itself (`vault.locked`). A mixing-only vault is left to the vault
/// (`vault.mixing_only`) when the setting is off, and is
/// `vault.credential_required` when it is on. A vault with no stored choice
/// is on; a vault this build creates stores the window.
fn check_payment_auth(
    vault: &dw_vault::Vault,
    credential: &OwnedCredential,
    required: bool,
) -> Result<(), dw_vault::VaultError> {
    let status = vault.status();
    if required
        && matches!(credential, OwnedCredential::None)
        && status.encrypted
        && status.state != dw_vault::LockState::Locked
    {
        return Err(dw_vault::VaultError::CredentialRequired);
    }
    Ok(())
}

/// Issues grants through `issue` under "require authentication for every
/// payment" (D11). The setting and its generation are read together under
/// [`PaymentPolicy::gate`](crate::state::PaymentPolicy); once the grants
/// exist the setting is checked again against the vault as it is now. If
/// it is on, or it moved (the setter advances the generation before it
/// writes, under the same gate), or the vault is no longer the one the
/// setting was read for, the stricter rule decides, and a refusal revokes
/// what was issued before the call fails (Sol r2/r3 F1b). So a grant
/// issued once "on" is readable was not judged under "off", and an unlock
/// between the first check and the issue does not let the signing window
/// stand in for "on". One issued before the change keeps its 120 s, as D11
/// says.
async fn issue_grants(
    state: &AppState,
    session: Arc<NetworkSession>,
    purposes: &[GrantPurpose],
    credential: OwnedCredential,
    issue: impl FnOnce(&dw_vault::Vault, Credential<'_>) -> Result<Vec<dw_vault::AuthGrant>, dw_vault::VaultError>
    + Send
    + 'static,
) -> Result<Vec<dw_vault::AuthGrant>, AppError> {
    let payment_policy = Arc::clone(&state.payment_policy);
    let (read_at, policy) = if pays(purposes) {
        #[cfg(test)]
        crate::state::Seam::pass_slot(&state.payment_gate_seam).await;
        let _gate = payment_policy.gate.lock().await;
        let read_at = payment_policy.generation.load(Ordering::SeqCst);
        (read_at, Some(session.payment_authentication().await?))
    } else {
        (0, None)
    };
    #[cfg(test)]
    if policy.is_some() {
        crate::state::Seam::pass_slot(&state.payment_seam).await;
    }
    #[cfg(test)]
    let before_issue = state.before_payment_issue.lock().unwrap().take();
    let device = credential.device_slot().cloned();
    let grants = session
        .vault_op(move |v| {
            credential.check_vault(v)?;
            check_payment_auth(v, &credential, policy.as_ref().is_some_and(|p| p.on))?;
            #[cfg(test)]
            if let Some(hook) = before_issue {
                hook(v);
            }
            let grants = issue(v, credential.as_credential())?;
            if let Some(policy) = &policy
                && (policy.on
                    || payment_policy.generation.load(Ordering::SeqCst) != read_at
                    || v.vault_id() != policy.vault_id)
                && let Err(e) = check_payment_auth(v, &credential, true)
            {
                for grant in &grants {
                    v.revoke_grant(&grant.id);
                }
                return Err(e);
            }
            Ok(grants)
        })
        .await;
    match (grants, device) {
        (Ok(grants), _) => Ok(grants),
        (Err(e), Some(slot)) => Err(device_refused(state, &session, &slot, e.into()).await),
        (Err(e), None) => Err(e.into()),
    }
}

/// Whether the setting applies: a purpose that moves funds (`spend`,
/// `platformOp`, `masternodeOp`, `masternodeWithdraw`) among `purposes`, or
/// casts votes (`governance`: MG-00's "N votes, one passphrase", MG-05 D11).
fn pays(purposes: &[GrantPurpose]) -> bool {
    purposes.iter().any(|p| {
        matches!(
            p,
            GrantPurpose::Spend { .. }
                | GrantPurpose::PlatformOp { .. }
                | GrantPurpose::ShieldPayment { .. }
                | GrantPurpose::MasternodeOp { .. }
                | GrantPurpose::MasternodeWithdraw { .. }
                | GrantPurpose::Governance
        )
    })
}

impl OwnedCredential {
    fn as_credential(&self) -> Credential<'_> {
        match self {
            Self::Passphrase(p) | Self::Device { passphrase: p, .. } => Credential::Passphrase(p),
            Self::QuickUnlock => Credential::Device,
            Self::None => Credential::None,
        }
    }

    fn device_slot(&self) -> Option<&Slot> {
        match self {
            Self::Device { slot, .. } => Some(slot),
            _ => None,
        }
    }

    /// A device secret read for one vault is not offered to another (a
    /// recovery or wipe ran while the prompt was up): refused as a
    /// credential to ask for again, without a failed attempt.
    fn check_vault(&self, v: &dw_vault::Vault) -> Result<(), dw_vault::VaultError> {
        match self {
            Self::Device { slot, .. } if v.vault_id().as_ref() != Some(&slot.vault_id) => {
                Err(dw_vault::VaultError::CredentialRequired)
            }
            _ => Ok(()),
        }
    }
}

/// A single authorization. Grants live in engine memory only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AuthGrant {
    /// Opaque id passed to the call the grant authorizes.
    pub id: String,
    pub purpose: GrantPurposeSpec,
    /// The wallet the grant is bound to; `null` for vault-wide purposes.
    pub wallet_id: Option<String>,
    /// UNIX seconds after which the grant is refused.
    pub expires_at: u64,
    /// The grant is consumed by its first successful use.
    pub single_use: bool,
}

impl From<dw_vault::AuthGrant> for AuthGrant {
    fn from(g: dw_vault::AuthGrant) -> Self {
        let dw_vault::AuthGrant {
            id,
            purpose,
            wallet,
            expires_at,
            single_use,
        } = g;
        AuthGrant {
            id,
            purpose: purpose.into(),
            wallet_id: wallet.map(hex::encode),
            expires_at,
            single_use,
        }
    }
}

/// A revealed recovery phrase. Both fields are secret.
#[derive(Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RevealedMnemonic {
    /// Space-separated phrase.
    pub phrase: String,
    /// The BIP39 passphrase ("25th word"); empty when none.
    pub bip39_passphrase: String,
    /// The written-down check to ask before the wallet counts as backed up
    /// (`confirmPhraseBackup`).
    pub check: crate::phrase_backup::PhraseCheck,
}

impl std::fmt::Debug for RevealedMnemonic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RevealedMnemonic(<redacted>)")
    }
}

impl RevealedMnemonic {
    /// Text for the renderer. The vault's copies are zeroed on drop; the
    /// BIP39 passphrase of a Dash Core import can be any bytes, and text
    /// cannot carry those unchanged.
    fn from_vault(revealed: dw_vault::RevealedMnemonic, dir: &std::path::Path, wallet: &str) -> Result<Self, AppError> {
        let dw_vault::RevealedMnemonic {
            phrase,
            bip39_passphrase,
        } = revealed;
        let text = |bytes: &[u8], what: &str| {
            std::str::from_utf8(bytes).map(str::to_owned).map_err(|_| {
                AppError::new(
                    EngineCode::Internal,
                    format!("the stored {what} is not UTF-8 and cannot be shown as text"),
                )
            })
        };
        let phrase = text(&phrase, "recovery phrase")?;
        let check = crate::phrase_backup::for_reveal(dir, wallet, &phrase)?;
        Ok(RevealedMnemonic {
            phrase,
            bip39_passphrase: text(&bip39_passphrase, "BIP39 passphrase")?,
            check,
        })
    }
}

/// The biometric quick-unlock rules (IOS-011/016), plus the post-unlock
/// signing window. A quick-unlock credential issues a grant only up to
/// `spendLimitDuffs`, and only while the passphrase was entered within
/// `passphraseMaxAgeSecs`. The signing window is the same limit for five
/// minutes after a passphrase unlock, with no biometric key: it is open
/// only in this process, and ends at lock, sleep or quit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QuickUnlockPolicy {
    pub enrolled: bool,
    pub spend_limit_duffs: u64,
    pub passphrase_max_age_secs: u64,
    /// UNIX seconds of the last successful passphrase entry.
    pub last_passphrase_at: Option<u64>,
    /// A passphrase unlock in this process still covers payments, up to
    /// `spendLimitDuffs` in total for the window.
    pub signing_window_open: bool,
    /// Duff still authorizable from the open window. Absent when it is
    /// closed or the sealed policy does not authenticate.
    pub signing_window_remaining_duffs: Option<u64>,
    /// How long that window lasts, in seconds.
    pub signing_window_secs: u64,
    /// The sealed spending limit can't be read (it no longer authenticates):
    /// `spendLimitDuffs` is 0, every payment asks and quick unlock is off
    /// until the limit is set again. Known only while unlocked.
    pub spend_limit_unreadable: bool,
}

impl QuickUnlockPolicy {
    fn of(vault: &dw_vault::Vault) -> Self {
        let p = vault.quick_unlock_policy();
        Self {
            enrolled: p.enrolled,
            spend_limit_duffs: p.spend_limit_duffs,
            passphrase_max_age_secs: p.passphrase_max_age_secs,
            last_passphrase_at: p.last_passphrase_at,
            signing_window_open: vault.signing_window_open(),
            signing_window_remaining_duffs: vault.signing_window_remaining(),
            signing_window_secs: dw_vault::SIGNING_WINDOW_SECS,
            spend_limit_unreadable: p.limit_unreadable,
        }
    }
}

/// Outcome of `recoverWithMnemonic`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VaultRecovery {
    /// The new vault, unlocked.
    pub status: LockStatus,
    /// Wallets whose secrets were in the old vault and are now watch-only:
    /// import their phrases again to restore their keys.
    pub wallets_without_secrets: Vec<String>,
}

/// BIP39 wordlists (IOS-007: restore in 10 languages).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MnemonicLanguageName {
    English,
    ChineseSimplified,
    ChineseTraditional,
    Czech,
    French,
    Italian,
    Japanese,
    Korean,
    Portuguese,
    Spanish,
}

mirror_enum!(Language => MnemonicLanguageName { English, ChineseSimplified, ChineseTraditional, Czech, French, Italian, Japanese, Korean, Portuguese, Spanish });
mirror_enum!(MnemonicLanguageName => Language { English, ChineseSimplified, ChineseTraditional, Czech, French, Italian, Japanese, Korean, Portuguese, Spanish });

/// Checksum verdict of `checkMnemonic`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MnemonicChecksumName {
    /// A valid BIP39 checksum.
    Valid,
    /// Invalid under BIP39 but accepted by Dash Core's weak check (QT-104);
    /// importable only with `coreCompat`.
    CoreOnly,
    Invalid,
}

mirror_enum!(Checksum => MnemonicChecksumName { Valid, CoreOnly, Invalid });

/// Word-by-word validation for the restore screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MnemonicCheck {
    pub word_count: u32,
    /// Zero-based positions of words not in the detected wordlist.
    pub unknown_word_indices: Vec<u32>,
    /// `null` when no wordlist contains every word.
    pub language: Option<MnemonicLanguageName>,
    pub checksum: MnemonicChecksumName,
}

impl From<dw_vault::mnemonic::MnemonicCheck> for MnemonicCheck {
    fn from(c: dw_vault::mnemonic::MnemonicCheck) -> Self {
        let dw_vault::mnemonic::MnemonicCheck {
            word_count,
            unknown_word_indices,
            language,
            checksum,
        } = c;
        MnemonicCheck {
            word_count,
            unknown_word_indices,
            language: language.map(Into::into),
            checksum: checksum.into(),
        }
    }
}

/// The error codes the engine gives these failures when `importWallet` and
/// `createWallet` hit them.
fn mnemonic_error(e: MnemonicError) -> AppError {
    match e {
        MnemonicError::Invalid(detail) => EngineError::InvalidMnemonic(detail),
        MnemonicError::UnsupportedWordCount(n) => {
            EngineError::InvalidArgument(format!("unsupported word count {n}"))
        }
        MnemonicError::PassphraseNotUtf8 => {
            EngineError::InvalidArgument("BIP39 passphrase is not UTF-8".into())
        }
        MnemonicError::Entropy(detail) => EngineError::Internal(format!("entropy: {detail}")),
    }
    .into()
}

/// The user just typed `id`'s recovery phrase to restore it: it counts as
/// backed up.
fn restored_from_phrase(session: &NetworkSession, id: &dw_engine::WalletId) {
    if let Err(e) = crate::phrase_backup::record(
        session.data_dir(),
        &id.to_string(),
        crate::phrase_backup::PhraseBackup::Verified,
    ) {
        tracing::warn!(error = %e, "the restored wallet's phrase backup was not recorded");
    }
}

/// A fresh phrase as text; the vault-side buffer is zeroed on drop.
fn generated_phrase(word_count: u8, language: Language) -> Result<String, AppError> {
    let phrase = dw_vault::mnemonic::generate(word_count.into(), language).map_err(mnemonic_error)?;
    std::str::from_utf8(&phrase).map(str::to_owned).map_err(|_| {
        AppError::new(EngineCode::Internal, "the generated phrase is not UTF-8")
    })
}

commands! {
    #[facade("NetworkSession::vault", "Vault::status")]
    fn lock_status(state) -> LockStatus {
        Ok(state.session().await?.vault().status().into())
    }

    /// Full unlock with the vault passphrase. The copy this process owns is
    /// zeroed on drop; the renderer's (a DOM value, a JS string) cannot be
    /// (G-01 H-01).
    #[facade("NetworkSession::vault_op", "Vault::unlock")]
    fn unlock(state, passphrase: String) -> LockStatus {
        let passphrase = Zeroizing::new(passphrase);
        let session = state.session().await?;
        refuse_typed(&state, &session).await?;
        let status = session
            .vault_op(move |v| v.unlock(passphrase.as_bytes(), UnlockScope::Full))
            .await?;
        Ok(status.into())
    }

    /// dash-qt "Unlock for mixing only" (QT-112): the data key is in memory
    /// but signing is limited to CoinJoin mixing.
    #[facade("NetworkSession::vault_op", "Vault::unlock")]
    fn unlock_mixing_only(state, passphrase: String) -> LockStatus {
        let passphrase = Zeroizing::new(passphrase.into_bytes());
        let session = state.session().await?;
        refuse_typed(&state, &session).await?;
        let status = session
            .vault_op(move |v| v.unlock(&passphrase, UnlockScope::MixingOnly))
            .await?;
        Ok(status.into())
    }

    /// Dash Core's `walletpassphrase` (QT-145): unlocks, then locks again
    /// `timeoutSecs` from now. A later call replaces the timer; `lock` and
    /// closing the network cancel it.
    #[facade("NetworkSession::vault_op", "Vault::unlock", "NetworkSession::relock_after")]
    fn unlock_for(state, passphrase: String, timeout_secs: u64, mixing_only: bool) -> LockStatus {
        let passphrase = Zeroizing::new(passphrase.into_bytes());
        let scope = if mixing_only {
            UnlockScope::MixingOnly
        } else {
            UnlockScope::Full
        };
        let session = state.session().await?;
        refuse_typed(&state, &session).await?;
        let status = session
            .vault_op(move |v| v.unlock(&passphrase, scope))
            .await?;
        session.relock_after(Duration::from_secs(timeout_secs.min(MAX_RELOCK_SECS)));
        Ok(status.into())
    }

    /// Whether a `unlockFor` timer is pending.
    #[facade("NetworkSession::relock_pending")]
    fn relock_pending(state) -> bool {
        Ok(state.session().await?.relock_pending())
    }

    /// The full lock (E0-04 §8.1): revokes leases and returns after their
    /// drain, with its report (each flow it cut and how that ended, bounded
    /// as in D3); `lockProgress` events report it too.
    #[facade("NetworkSession::lock_vault")]
    fn lock(state) -> LockOutcome {
        state.walletconnect.on_vault_locked().await;
        let result: Result<_, AppError> = async {
            Ok(state.session().await?.lock_vault().await?)
        }
        .await;
        state.gift_cards.cancel_all_bitrefill_sign_ins().await;
        Ok(result?.into())
    }

    /// The auto-lock: `lock`, except while a wallet mixes toward its
    /// target. Then the vault locks for everything but mixing, which goes
    /// on (`mixingContinues` in the status), and locks fully once mixing
    /// finishes, stops or fails.
    #[facade("NetworkSession::auto_lock_vault")]
    fn auto_lock(state) -> LockOutcome {
        auto_lock_now(&state).await
    }

    /// The report of the last revocation of every lease on this network
    /// since its session opened, or `null`: whatever revoked them (`lock`,
    /// the relock timer, the console's `walletlock`, `encryptVault`,
    /// `changePassphrase`, `recoverWithMnemonic`, `destroyVault`), it is what that
    /// `lockProgress` `done` said, even if an overflow dropped it (D3).
    /// Kept apart from the event queue.
    #[facade()]
    fn last_lock_report(state) -> Option<LockOutcome> {
        let network = state.session().await?.network().dir_name();
        Ok(state.memory.last_lock_report(&network))
    }

    /// Creates the vault and leaves it unlocked. A passphrase makes it
    /// encrypted (Argon2id); `null` keeps the key in the OS secret store.
    #[facade("NetworkSession::vault_op", "Vault::create")]
    fn create_vault(state, passphrase: Option<String>) -> LockStatus {
        let passphrase = passphrase.map(|p| Zeroizing::new(p.into_bytes()));
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        let status = session
            .vault_op(move |v| v.create(passphrase.as_ref().map(|p| &p[..])))
            .await?;
        forget_device(&state, &session, ALL_SLOTS).await;
        if let Err(e) = session.adopt_signing_window_default().await {
            tracing::warn!(error = %e, "the new vault's payment setting was not stored; every payment asks");
        }
        new_vault_phrase_backups(&session);
        Ok(status.into())
    }

    /// dash-qt "Encrypt Wallet" (QT-111): adds the passphrase slot to an
    /// unencrypted vault. Needs a `changeCredential` grant. Revokes every
    /// lease and leaves the vault locked.
    #[facade("NetworkSession::encrypt_vault", "Vault::encrypt")]
    fn encrypt_vault(state, new_passphrase: String, grant_id: String) -> LockStatus {
        let new_passphrase = Zeroizing::new(new_passphrase.into_bytes());
        let session = state.session().await?;
        let status = session.encrypt_vault(new_passphrase, grant_id).await?;
        Ok(status.into())
    }

    /// Re-wraps the data key under a new passphrase; the seed is unchanged
    /// (QT-111). A wrong old passphrase revokes nothing (DEC-134); a correct
    /// one revokes every lease.
    #[facade(
        "NetworkSession::change_passphrase",
        "Vault::check_passphrase_change",
        "Vault::apply_passphrase_change"
    )]
    fn change_passphrase(state, old_passphrase: String, new_passphrase: String) -> LockStatus {
        let old = Zeroizing::new(old_passphrase.into_bytes());
        let new = Zeroizing::new(new_passphrase.into_bytes());
        let session = state.session().await?;
        refuse_typed(&state, &session).await?;
        let _changes = state.device.changes().await;
        let had_quick_unlock = session.vault().status().quick_unlock_enrolled;
        let status = session.change_passphrase(old, new).await?;
        if had_quick_unlock && !status.quick_unlock_enrolled {
            forget_device(&state, &session, &[SlotKind::Biometric]).await;
        }
        Ok(status.into())
    }

    /// Checks `credential` and issues a single-use grant for `purpose`.
    ///
    /// `walletId` binds the grant to its wallet: required for every purpose
    /// except `changeCredential`, which must pass `null`. A passphrase
    /// credential does not change the lock state. While "require
    /// authentication for every payment" is on, `spend` and `platformOp` on
    /// an encrypted vault need a passphrase or quick-unlock credential
    /// (`vault.credential_required`).
    #[facade("NetworkSession::vault_op", "Vault::authorize")]
    fn authorize(
        state,
        purpose: GrantPurposeSpec,
        wallet_id: Option<String>,
        credential: CredentialSpec
    ) -> AuthGrant {
        // The secret first: an early return must not drop it unwrapped.
        let credential = CredentialInput::from(credential);
        let wallet = wallet_id.as_deref().map(parse_wallet_id).transpose()?;
        let purpose = GrantPurpose::from(purpose);
        let session = state.session().await?;
        let credential = credential.resolve(&state, &session, &[purpose]).await?;
        let mut grants = issue_grants(&state, session, &[purpose], credential, move |v, credential| {
            v.authorize(purpose, wallet.as_ref().map(|w| &w.0), credential)
                .map(|g| vec![g])
        })
        .await?;
        let grant = grants
            .pop()
            .ok_or_else(|| AppError::new(EngineCode::Internal, "no grant issued"))?;
        Ok(grant.into())
    }

    /// `authorize` for the quoted Platform send `operation`
    /// (`platformSendQuote`): a `platformOp` grant with no duffs and the
    /// quote's `credits` (its planned debit), bound to that operation:
    /// `platformSend` refuses any other grant for it, the grant left unused
    /// (`platform.grant_invalid`). It is an ordinary `platformOp` grant
    /// otherwise, as `authorize` issues. A grant an earlier call bound is
    /// revoked, and so is this one if the bind fails. An unknown or sent
    /// operation is `invalid_argument`, and nothing is issued. The payment
    /// rule is `authorize`'s.
    #[facade(
        "DashPay::platform_send_grant",
        "NetworkSession::vault_op",
        "Vault::authorize",
        "DashPay::platform_send_bind"
    )]
    fn authorize_platform_send(
        state,
        wallet_id: String,
        operation: String,
        credential: CredentialSpec
    ) -> AuthGrant {
        // The secret first: an early return must not drop it unwrapped.
        let credential = CredentialInput::from(credential);
        let wallet = parse_wallet_id(&wallet_id)?;
        // One read of the session: the grant, its binding and a revoke all
        // go to the same network's vault, even across a network switch.
        let session = state.session().await?;
        let dashpay = session.dashpay(wallet);
        let cap = dashpay.platform_send_grant(operation.clone()).await?;
        let credential = credential.resolve(&state, &session, &[]).await?;
        let purpose = GrantPurpose::PlatformOp {
            max_duffs: cap.max_duffs,
            max_credits: cap.max_credits,
        };
        let grant = issue_grants(&state, Arc::clone(&session), &[purpose], credential, move |v, credential| {
            v.authorize(purpose, Some(&wallet.0), credential)
                .map(|g| vec![g])
        })
        .await?
        .pop()
        .ok_or_else(|| AppError::new(EngineCode::Internal, "no grant issued"))?;
        #[cfg(test)]
        {
            *state.send_grant_issued.lock().unwrap() = Some(grant.id.clone());
            crate::state::Seam::pass_slot(&state.send_bind_seam).await;
        }
        match dashpay.platform_send_bind(operation, grant.id.clone()).await {
            Ok(replaced) => {
                if let Some(old) = replaced {
                    session.vault().revoke_grant(&old);
                }
            }
            Err(e) => {
                session.vault().revoke_grant(&grant.id);
                return Err(e.into());
            }
        }
        Ok(grant.into())
    }

    /// One credential check for several grants (E0-04 §3.3), one Argon2id
    /// run and one throttle count: "Accept and pay" asks for a `platformOp`
    /// and a `spend` together. Grants come back in the order of `purposes`;
    /// every purpose must be allowed or none is issued; `authorize`'s
    /// payment rule applies to the set.
    #[facade("NetworkSession::vault_op", "Vault::authorize_set")]
    fn authorize_set(
        state,
        purposes: Vec<GrantPurposeSpec>,
        wallet_id: Option<String>,
        credential: CredentialSpec
    ) -> Vec<AuthGrant> {
        // The secret first: an early return must not drop it unwrapped.
        let credential = CredentialInput::from(credential);
        let wallet = wallet_id.as_deref().map(parse_wallet_id).transpose()?;
        let purposes: Vec<GrantPurpose> = purposes.into_iter().map(Into::into).collect();
        let issue = purposes.clone();
        let session = state.session().await?;
        let credential = credential.resolve(&state, &session, &purposes).await?;
        let grants = issue_grants(&state, session, &purposes, credential, move |v, credential| {
            v.authorize_set(&issue, wallet.as_ref().map(|w| &w.0), credential)
        })
        .await?;
        Ok(grants.into_iter().map(AuthGrant::from).collect())
    }

    /// Invalidates a grant before it expires. Unknown ids are ignored.
    #[facade("NetworkSession::vault", "Vault::revoke_grant")]
    fn revoke_grant(state, grant_id: String) -> () {
        state.session().await?.vault().revoke_grant(&grant_id);
        Ok(())
    }

    /// The recovery phrase and BIP39 passphrase of a wallet. Needs a
    /// `revealSecret` grant for it. Both results are secret.
    #[facade("NetworkSession::vault_op", "Vault::reveal_mnemonic")]
    fn reveal_mnemonic(state, wallet_id: String, grant_id: String) -> RevealedMnemonic {
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        let revealed = session
            .vault_op(move |v| v.reveal_mnemonic(&id.0, &grant_id))
            .await?;
        RevealedMnemonic::from_vault(revealed, session.data_dir(), &id.to_string())
    }

    /// Each wallet's recovery-phrase backup as recorded here
    /// (src/phrase_backup.rs); a wallet not listed has no record yet and
    /// counts as not backed up. Works while locked.
    #[facade()]
    fn phrase_backups(state) -> Vec<crate::phrase_backup::PhraseBackupEntry> {
        let session = state.session().await?;
        let facts = crate::phrase_backup::read(session.data_dir())
            .map_err(|e| AppError::new(EngineCode::Internal, e))?;
        Ok(phrase_backup_entries(&session, &facts))
    }

    /// The written-down check for a phrase `generateMnemonic` handed out in
    /// this run of the app; any other phrase is refused.
    #[facade()]
    fn check_new_phrase(state, phrase: String) -> crate::phrase_backup::PhraseCheck {
        let phrase = Zeroizing::new(phrase);
        crate::phrase_backup::for_generated(&phrase)
    }

    /// The words at the check's positions. Right: a revealed wallet's phrase
    /// is recorded as backed up, a generated one as checked for
    /// `importWallet`. A check is used once, right or wrong.
    #[facade()]
    fn confirm_phrase_backup(state, ticket: String, words: Vec<String>) -> () {
        let words = Zeroizing::new(words);
        crate::phrase_backup::confirm(&ticket, &words)
    }

    /// The renderer's earlier "Later" list (`later`, wallet ids), taken once
    /// for the vault's wallets made before dw-app kept the fact: pending when
    /// named, backed up otherwise. Taken once only: afterwards it changes
    /// nothing, and a wallet with no fact reads as pending. The facts in
    /// force come back, as `phraseBackups`.
    #[facade()]
    fn adopt_phrase_backups(state, later: Vec<String>) -> Vec<crate::phrase_backup::PhraseBackupEntry> {
        let later = later
            .iter()
            .map(|id| parse_wallet_id(id).map(|id| id.to_string()))
            .collect::<Result<Vec<_>, _>>()?;
        let session = state.session().await?;
        let status: LockStatus = session.vault().status().into();
        let facts =
            crate::phrase_backup::migrate(session.data_dir(), &status.wallets_with_secrets, &later)
                .map_err(|e| AppError::new(EngineCode::Internal, e))?;
        Ok(phrase_backup_entries(&session, &facts))
    }

    #[facade("NetworkSession::vault_op", "Vault::device_available")]
    fn quick_unlock_provider(state) -> Option<String> {
        let session = state.session().await?;
        let available = session.vault_op(|vault| Ok(vault.device_available())).await?;
        Ok(available.then(|| if cfg!(windows) { "Windows Hello".into() } else { "Touch ID".into() }))
    }

    #[facade("NetworkSession::vault", "Vault::device_approval_eligible")]
    fn device_approval_eligible(state, purposes: Vec<GrantPurposeSpec>) -> bool {
        let purposes: Vec<_> = purposes.into_iter().map(GrantPurpose::from).collect();
        Ok(state.session().await?.vault().device_approval_eligible(&purposes))
    }

    #[facade("NetworkSession::vault_op", "Vault::enroll_device")]
    fn enroll_quick_unlock(state, grant_id: String) -> LockStatus {
        let session = state.session().await?;
        Ok(session.vault_op(move |vault| vault.enroll_device(&grant_id)).await?.into())
    }

    /// Unlocks with Touch ID or Windows Hello (the desktop's device key in
    /// slot B). A phone's device-protected wallet unlocks with
    /// `unlock_with_device` instead.
    #[facade("NetworkSession::vault_op", "Vault::unlock_device")]
    fn quick_unlock(state) -> LockStatus {
        let session = state.session().await?;
        Ok(session.vault_op(dw_vault::Vault::unlock_device).await?.into())
    }

    /// Deletes the biometric slot. Idempotent; the spending limit is kept.
    #[facade("NetworkSession::vault_op", "Vault::remove_quick_unlock")]
    fn remove_quick_unlock(state) -> LockStatus {
        let session = state.session().await?;
        let status = session.vault_op(|v| v.remove_quick_unlock()).await?;
        Ok(status.into())
    }

    /// The quick-unlock rules and the post-unlock signing window. In-memory
    /// read; works while locked (the window is then closed).
    #[facade("NetworkSession::vault", "Vault::quick_unlock_policy")]
    fn quick_unlock_policy(state) -> QuickUnlockPolicy {
        Ok(QuickUnlockPolicy::of(state.session().await?.vault()))
    }

    /// "Ask for my passphrase for every payment". Off (the default) is the
    /// post-unlock signing window. Stored for this network next to its vault.
    #[facade("NetworkSession::payment_authentication")]
    fn payment_authentication(state) -> bool {
        let session = state.session().await?;
        let _gate = state.payment_policy.gate.lock().await;
        Ok(session.payment_authentication().await?.on)
    }

    /// Turns "require authentication for every payment" on or off. Needs a
    /// `changeCredential` grant either way, so the passphrase; refused on a
    /// vault without one (`vault.not_encrypted`), where there is nothing to
    /// ask for. Grants issued and flows started before the change keep
    /// working until they are used or expire.
    #[facade("NetworkSession::set_payment_authentication")]
    fn set_payment_authentication(state, on: bool, grant_id: String) -> () {
        let session = state.session().await?;
        let _gate = state.payment_policy.gate.lock().await;
        // Before the write, which makes the value readable: a grant read
        // under the old value sees the change when it is issued (D11). A
        // write that then fails only makes such a grant ask again.
        state.payment_policy.generation.fetch_add(1, Ordering::SeqCst);
        #[cfg(test)]
        state.pause_payment_set(crate::state::SetPause::AfterBump).await;
        session.set_payment_authentication(on, grant_id).await?;
        #[cfg(test)]
        state.pause_payment_set(crate::state::SetPause::AfterWrite).await;
        Ok(())
    }

    /// Sets the spending limit (IOS-016) to one of 0, 0.1, 0.5, 1 or 5 DASH
    /// in duffs. The signing window and quick unlock both use it. Needs a
    /// `changeCredential` grant. Works whether or not quick unlock is enrolled.
    #[facade("NetworkSession::vault_op", "Vault::set_quick_unlock_spend_limit")]
    fn set_quick_unlock_spend_limit(
        state,
        grant_id: String,
        spend_limit_duffs: u64
    ) -> QuickUnlockPolicy {
        let session = state.session().await?;
        session
            .vault_op(move |v| v.set_quick_unlock_spend_limit(&grant_id, spend_limit_duffs))
            .await?;
        Ok(QuickUnlockPolicy::of(session.vault()))
    }

    /// Forgot passphrase (IOS-014): checks that the phrase and BIP39
    /// passphrase derive the wallet (`vault.recovery_mismatch` otherwise),
    /// then replaces the vault with one encrypted with `newPassphrase`
    /// holding only that wallet's secrets. Other wallets become watch-only
    /// and are listed in the result. Revokes every lease; the new vault is
    /// unlocked.
    #[facade("NetworkSession::recover_vault", "Vault::recover_with_mnemonic")]
    fn recover_with_mnemonic(
        state,
        wallet_id: String,
        mnemonic: String,
        bip39_passphrase: String,
        new_passphrase: String
    ) -> VaultRecovery {
        let mnemonic = Zeroizing::new(mnemonic.into_bytes());
        let bip39_passphrase = Zeroizing::new(bip39_passphrase.into_bytes());
        let new_passphrase = Zeroizing::new(new_passphrase.into_bytes());
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        session.wallet_info(&id)?;
        let _changes = state.device.changes().await;
        let lost = session
            .recover_vault(id.0, mnemonic, bip39_passphrase, new_passphrase)
            .await?;
        forget_device(&state, &session, ALL_SLOTS).await;
        restored_from_phrase(&session, &id);
        Ok(VaultRecovery {
            status: session.vault().status().into(),
            wallets_without_secrets: lost.iter().map(hex::encode).collect(),
        })
    }

    /// Deletes the vault once it holds no secrets (`vault.not_empty`): the
    /// last step of "Delete All" after every wallet was removed. The
    /// credential must be the passphrase on an encrypted vault. Idempotent.
    #[facade("NetworkSession::revoking_vault_op", "Vault::destroy")]
    fn destroy_vault(state, credential: CredentialSpec) -> LockStatus {
        let credential = CredentialInput::from(credential);
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        let credential = credential.resolve(&state, &session, &[GrantPurpose::Wipe]).await?;
        let device = credential.device_slot().cloned();
        let status = session
            .revoking_vault_op(RevokeCause::Lock, move |v| {
                credential.check_vault(v)?;
                v.destroy(credential.as_credential())
            })
            .await;
        let status = match (status, device) {
            (Ok(status), _) => status,
            (Err(e), Some(slot)) => return Err(stale_device_slot(&state, &session, &slot, e.into()).await),
            (Err(e), None) => return Err(e.into()),
        };
        forget_device(&state, &session, ALL_SLOTS).await;
        Ok(status.into())
    }

    /// Whether this phone can protect a wallet with its lock, and whether
    /// the network's vault is so protected (docs/design/MOBILE-UNLOCK.md).
    /// No prompt. On the desktop: unavailable, `notSupported`.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn device_unlock_status(state) -> DeviceUnlockStatus {
        let session = state.session().await?;
        device_unlock_status_of(&state, &session).await
    }

    /// Creates a device-protected vault and leaves it unlocked: a random
    /// 256-bit secret, kept by the OS secure store behind the device's
    /// biometrics or screen lock (one system prompt), is the vault's
    /// passphrase. `app.device_unlock_unavailable` without a secure lock
    /// screen; nothing is created then.
    #[facade("NetworkSession::vault_op", "Vault::create")]
    fn create_vault_with_device(state, prompt: DevicePrompt) -> LockStatus {
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        if session.vault().vault_id().is_some() {
            return Err(EngineError::from(dw_vault::VaultError::AlreadyExists).into());
        }
        let dir = session.data_dir().to_owned();
        let secret = DeviceSecret::generate()?;
        let label = state
            .device
            .create(&dir, SlotKind::Device, None, None, &secret, prompt)
            .await?;
        let passphrase = secret.passphrase();
        drop(secret);
        let created = session
            .vault_op(move |v| v.create(Some(&passphrase)))
            .await
            .map_err(AppError::from);
        let status = match (created, session.vault().vault_id()) {
            (result, Some(vault_id)) => {
                state.device.commit(&dir, SlotKind::Device, label, vault_id).await;
                result?
            }
            (Err(e), None) if may_have_written(&e) => {
                tracing::warn!(error = %e, "the vault write failed; its device slot stays pending");
                state.device.hold_unsettled(&session);
                return Err(e);
            }
            (result, None) => {
                state.device.abandon(&dir, SlotKind::Device, label).await;
                result?;
                return Err(AppError::new(EngineCode::Internal, "the new vault has no id"));
            }
        };
        if let Err(e) = session.adopt_signing_window_default().await {
            tracing::warn!(error = %e, "the new vault's payment setting was not stored; every payment asks");
        }
        new_vault_phrase_backups(&session);
        Ok(status.into())
    }

    /// Unlocks a device-protected vault after the system prompt: `unlock`
    /// (or `unlockMixingOnly`) with the secret the device releases. A
    /// cancelled prompt, a lockout or a lost key leaves it locked.
    #[facade("NetworkSession::vault_op", "Vault::unlock")]
    fn unlock_with_device(state, mixing_only: bool, prompt: DevicePrompt) -> LockStatus {
        let session = state.session().await?;
        // Held from the read to the unlock, so no "Add a passphrase" lands in between.
        let _changes = state.device.changes().await;
        let (passphrase, slot) = device_passphrase(&state, &session, prompt).await?;
        let vault_id = slot.vault_id.clone();
        let scope = if mixing_only {
            UnlockScope::MixingOnly
        } else {
            UnlockScope::Full
        };
        let status = session
            .vault_op(move |v| {
                if v.vault_id().as_ref() != Some(&vault_id) {
                    return Err(dw_vault::VaultError::CredentialRequired);
                }
                v.unlock(&passphrase, scope)
            })
            .await;
        match status {
            Ok(status) => {
                // The secret still opens the vault as this session read it from disk: an "Add a
                // passphrase" that kept its mark did not change it. After a write that may have
                // landed, only the next session can tell.
                if state.device.settled(&session).is_ok()
                    && let Err(e) = state
                        .device
                        .mark_superseding(session.data_dir(), SlotKind::Device, &slot, false)
                        .await
                {
                    tracing::warn!(error = %e, "the device-unlock slot stays marked");
                }
                Ok(status.into())
            }
            Err(e) => Err(stale_device_slot(&state, &session, &slot, e.into()).await),
        }
    }

    /// "Add a passphrase" on a device-protected vault: after the system
    /// prompt, re-wraps the data key under `newPassphrase` (as
    /// `changePassphrase` does, revoking every lease) and deletes the device
    /// secret. From then on the vault asks for the passphrase.
    #[facade(
        "NetworkSession::change_passphrase",
        "Vault::check_passphrase_change",
        "Vault::apply_passphrase_change"
    )]
    fn add_passphrase(state, new_passphrase: String, prompt: DevicePrompt) -> LockStatus {
        let new = Zeroizing::new(new_passphrase.into_bytes());
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        let (old, slot) = device_passphrase(&state, &session, prompt).await?;
        let dir = session.data_dir().to_owned();
        let was_marked = state.device.mark_superseding(&dir, SlotKind::Device, &slot, true).await?;
        let status = match session.change_passphrase(old, new).await {
            Ok(status) => status,
            Err(e) => {
                let e = AppError::from(e);
                if may_have_written(&e) {
                    state.device.hold_unsettled(&session);
                    return Err(e);
                }
                if !was_marked
                    && let Err(u) = state.device.mark_superseding(&dir, SlotKind::Device, &slot, false).await
                {
                    tracing::warn!(error = %u, "the device-unlock slot stays marked");
                    return Err(e);
                }
                return Err(stale_device_slot(&state, &session, &slot, e).await);
            }
        };
        forget_device(&state, &session, &[SlotKind::Device]).await;
        Ok(status.into())
    }

    /// Forgot passphrase / lost device key, onto a device-protected vault:
    /// `recoverWithMnemonic` whose new vault's passphrase is a new device
    /// secret (one system prompt). The replaced vault's secret is deleted
    /// once the new vault exists.
    #[facade("NetworkSession::recover_vault", "Vault::recover_with_mnemonic")]
    fn recover_with_device(
        state,
        wallet_id: String,
        mnemonic: String,
        bip39_passphrase: String,
        prompt: DevicePrompt
    ) -> VaultRecovery {
        let mnemonic = Zeroizing::new(mnemonic.into_bytes());
        let bip39_passphrase = Zeroizing::new(bip39_passphrase.into_bytes());
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        session.wallet_info(&id)?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        let dir = session.data_dir().to_owned();
        // An index that can't be read is put back as it was if the recovery doesn't happen, so
        // the wallet still reads as device-protected and takes no typed guesses.
        let (previous, unread) = match device_slot(&state, &session).await {
            Ok(previous) => (previous, None),
            Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => {
                (None, state.device.index_bytes(&dir, SlotKind::Device).await?)
            }
            Err(e) => return Err(e),
        };
        let before = session.vault().vault_id();
        let secret = DeviceSecret::generate()?;
        let label = match state
            .device
            .create(&dir, SlotKind::Device, previous, before.as_deref(), &secret, prompt)
            .await
        {
            Ok(label) => label,
            Err(e) => {
                if let Some(bytes) = unread {
                    state.device.restore_index(&dir, SlotKind::Device, bytes).await;
                }
                return Err(e);
            }
        };
        let recovered = session
            .recover_vault(id.0, mnemonic, bip39_passphrase, secret.passphrase())
            .await
            .map_err(AppError::from);
        drop(secret);
        let lost = match (recovered, session.vault().vault_id()) {
            (result, Some(vault_id)) if before.as_ref() != Some(&vault_id) => {
                state.device.commit(&dir, SlotKind::Device, label, vault_id).await;
                forget_device(&state, &session, &[SlotKind::Biometric, SlotKind::Pin, SlotKind::PinBiometric]).await;
                result?
            }
            (Err(e), _) if may_have_written(&e) => {
                tracing::warn!(error = %e, "the recovery's vault write failed; its device slot stays pending");
                state.device.hold_unsettled(&session);
                return Err(e);
            }
            (result, _) => {
                state.device.abandon(&dir, SlotKind::Device, label).await;
                if let Some(bytes) = unread {
                    state.device.restore_index(&dir, SlotKind::Device, bytes).await;
                }
                result?;
                return Err(AppError::new(EngineCode::Internal, "the recovered vault has no id"));
            }
        };
        restored_from_phrase(&session, &id);
        Ok(VaultRecovery {
            status: session.vault().status().into(),
            wallets_without_secrets: lost.iter().map(hex::encode).collect(),
        })
    }

    /// Turns on biometric unlock of a passphrase vault on a phone
    /// (docs/design/MOBILE-UNLOCK.md): enrols slot B with a
    /// `changeCredential` grant (the passphrase issues it) and keeps the
    /// slot B key in the secure store, released only by a strong biometric
    /// and invalidated by a new enrollment (one system prompt). The key never
    /// reaches the renderer. Re-enrolling replaces it; a refused prompt
    /// leaves biometric unlock off.
    #[facade(
        "NetworkSession::vault_op",
        "Vault::enroll_quick_unlock",
        "Vault::remove_quick_unlock"
    )]
    fn enroll_biometric_unlock(state, grant_id: String, prompt: DevicePrompt) -> DeviceUnlockStatus {
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        if device_protected(&state, &session).await {
            return Err(AppError::invalid_argument(
                "a device-protected wallet already unlocks with the device",
            ));
        }
        let availability = state.device.availability().await?;
        if let Some(reason) = availability.reason {
            return Err(DeviceStoreError::Unavailable(reason).into());
        }
        if !availability.biometrics {
            return Err(DeviceStoreError::Unavailable(DeviceUnavailableReason::NoBiometrics).into());
        }
        let dir = session.data_dir().to_owned();
        let vault_id = session
            .vault()
            .vault_id()
            .ok_or_else(|| AppError::from(EngineError::from(dw_vault::VaultError::NoVault)))?;
        let previous = state
            .device
            .slot(&dir, SlotKind::Biometric, Some(vault_id.clone()))
            .await
            .ok()
            .flatten();
        let key = session
            .vault_op(move |v| v.enroll_quick_unlock(&grant_id))
            .await?;
        let secret = DeviceSecret::from_key(key)?;
        let created = state
            .device
            .create(&dir, SlotKind::Biometric, previous, None, &secret, prompt)
            .await;
        drop(secret);
        match created {
            Ok(label) => {
                state
                    .device
                    .commit(&dir, SlotKind::Biometric, label, vault_id)
                    .await;
            }
            Err(e) => {
                biometric_off(&state, &session).await;
                return Err(e);
            }
        }
        device_unlock_status_of(&state, &session).await
    }

    /// Unlocks a passphrase vault with a strong biometric: the system
    /// prompt releases the slot B key, which unlocks under slot B's rules
    /// (`vault.passphrase_stale` once the passphrase is a week old;
    /// `vault.throttled` while a typed attempt would be). A key the OS
    /// invalidated (a new fingerprint or face) or one that no longer opens
    /// slot B turns biometric unlock off.
    #[facade("NetworkSession::vault_op", "Vault::unlock_quick", "Vault::remove_quick_unlock")]
    fn unlock_with_biometrics(state, mixing_only: bool, prompt: DevicePrompt) -> LockStatus {
        let session = state.session().await?;
        if is_pin_wallet(&state, &session).await? {
            let _changes = state.device.changes().await;
            let (passphrase, slot) = pin_biometric_passphrase(&state, &session, prompt).await?;
            return unlock_with_secret(&state, &session, passphrase, slot, mixing_only).await;
        }
        let vault = session.vault();
        let slot = state
            .device
            .slot(session.data_dir(), SlotKind::Biometric, vault.vault_id())
            .await?
            .filter(|_| vault.status().quick_unlock_enrolled)
            .ok_or_else(no_biometric_unlock)?;
        let secret = match state.device.read(&slot, prompt).await {
            Ok(secret) => secret,
            Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => {
                stale_biometric_slot(&state, &session, &slot).await;
                return Err(EngineError::from(dw_vault::VaultError::QuickUnlockUnavailable).into());
            }
            Err(e) => return Err(e),
        };
        let key = Zeroizing::new(secret.bytes().to_vec());
        drop(secret);
        let vault_id = slot.vault_id.clone();
        let scope = if mixing_only {
            UnlockScope::MixingOnly
        } else {
            UnlockScope::Full
        };
        let result = session
            .vault_op(move |v| {
                if v.vault_id().as_ref() != Some(&vault_id) {
                    return Err(dw_vault::VaultError::CredentialRequired);
                }
                v.unlock_quick(&key, scope)
            })
            .await
            .map_err(AppError::from);
        match result {
            Ok(status) => Ok(status.into()),
            Err(e) => {
                if e.code_str() == VaultCode::QuickUnlockUnavailable.as_str() {
                    stale_biometric_slot(&state, &session, &slot).await;
                }
                Err(e)
            }
        }
    }

    /// Turns biometric unlock off: slot B goes from the vault and its key
    /// from the store. No prompt: it only removes a way in.
    #[facade("NetworkSession::vault_op", "Vault::remove_quick_unlock")]
    fn remove_biometric_unlock(state) -> DeviceUnlockStatus {
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        biometric_off(&state, &session).await;
        forget_device(&state, &session, &[SlotKind::PinBiometric]).await;
        device_unlock_status_of(&state, &session).await
    }

    /// Creates a PIN wallet's vault and leaves it unlocked
    /// (docs/design/MOBILE-UNLOCK.md, "App PIN"): a random 256-bit secret is
    /// the vault's passphrase, sealed under `pin` in a device-bound store
    /// entry. No prompt. `app.pin_rejected` for a PIN that is not six digits.
    #[facade("NetworkSession::vault_op", "Vault::create")]
    fn create_vault_with_pin(state, pin: String) -> LockStatus {
        let pin = Zeroizing::new(pin);
        check_new_pin(&pin)?;
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        if session.vault().vault_id().is_some() {
            return Err(EngineError::from(dw_vault::VaultError::AlreadyExists).into());
        }
        let dir = session.data_dir().to_owned();
        let secret = DeviceSecret::generate()?;
        let label = state.device.create_pin(&dir, None, None, &secret, &pin, false).await?;
        drop(pin);
        let passphrase = secret.passphrase();
        drop(secret);
        let created = session
            .vault_op(move |v| v.create(Some(&passphrase)))
            .await
            .map_err(AppError::from);
        let status = match (created, session.vault().vault_id()) {
            (result, Some(vault_id)) => {
                state.device.commit(&dir, SlotKind::Pin, label, vault_id).await;
                result?
            }
            (Err(e), None) if may_have_written(&e) => {
                tracing::warn!(error = %e, "the vault write failed; its PIN slot stays pending");
                state.device.hold_unsettled(&session);
                return Err(e);
            }
            (result, None) => {
                state.device.abandon(&dir, SlotKind::Pin, label).await;
                result?;
                return Err(AppError::new(EngineCode::Internal, "the new vault has no id"));
            }
        };
        if let Err(e) = session.adopt_signing_window_default().await {
            tracing::warn!(error = %e, "the new vault's payment setting was not stored; every payment asks");
        }
        new_vault_phrase_backups(&session);
        Ok(status.into())
    }

    /// Unlocks a PIN wallet: one counted attempt (`app.pin_wrong`,
    /// `app.pin_wait`, `app.pin_destroyed`), then `unlock` (or
    /// `unlockMixingOnly`) with the secret the PIN released.
    #[facade("NetworkSession::vault_op", "Vault::unlock")]
    fn unlock_with_pin(state, pin: String, mixing_only: bool) -> LockStatus {
        let pin = Zeroizing::new(pin);
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        let (passphrase, slot) = pin_passphrase(&state, &session, pin).await?;
        let status = unlock_with_secret(&state, &session, passphrase, slot, mixing_only).await?;
        forget_pin_leftovers(&state, &session).await;
        Ok(status)
    }

    /// Change PIN: the current PIN (counted as any attempt), then the same
    /// secret sealed under `newPin`. The vault does not change.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn change_pin(state, old_pin: String, new_pin: String) -> DeviceUnlockStatus {
        let old = Zeroizing::new(old_pin);
        let new = Zeroizing::new(new_pin);
        check_new_pin(&new)?;
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        let (secret, slot) = pin_secret(&state, &session, old).await?;
        state.device.reseal_pin(&slot, &secret, &new).await?;
        drop(secret);
        device_unlock_status_of(&state, &session).await
    }

    /// "Use a passphrase" on a PIN wallet: the PIN (counted), then the
    /// vault's passphrase changes from the secret to `newPassphrase` (as
    /// `changePassphrase` does, revoking every lease), and the PIN and
    /// biometric items go.
    #[facade(
        "NetworkSession::change_passphrase",
        "Vault::check_passphrase_change",
        "Vault::apply_passphrase_change"
    )]
    fn pin_to_passphrase(state, pin: String, new_passphrase: String) -> LockStatus {
        let pin = Zeroizing::new(pin);
        let new = Zeroizing::new(new_passphrase.into_bytes());
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        let (old, slot) = pin_passphrase(&state, &session, pin).await?;
        let dir = session.data_dir().to_owned();
        let was_marked = state.device.mark_superseding(&dir, SlotKind::Pin, &slot, true).await?;
        let mut status = match session.change_passphrase(old, new).await {
            Ok(status) => status,
            Err(e) => {
                let e = AppError::from(e);
                if may_have_written(&e) {
                    state.device.hold_unsettled(&session);
                    return Err(e);
                }
                if !was_marked
                    && let Err(u) = state.device.mark_superseding(&dir, SlotKind::Pin, &slot, false).await
                {
                    tracing::warn!(error = %u, "the PIN slot stays marked");
                    return Err(e);
                }
                return Err(stale_device_slot(&state, &session, &slot, e).await);
            }
        };
        forget_device(&state, &session, &[SlotKind::Pin, SlotKind::PinBiometric, SlotKind::Device]).await;
        if status.quick_unlock_enrolled {
            biometric_off(&state, &session).await;
            status = session.vault().status();
        }
        Ok(status.into())
    }

    /// "Set a PIN" on a passphrase wallet: the typed passphrase changes to a
    /// new secret sealed under `newPin` (revoking every lease). The PIN slot
    /// is written first, marked, so an interrupted change leaves the wallet
    /// a passphrase wallet; biometric unlock (slot B) goes with the
    /// passphrase.
    #[facade(
        "NetworkSession::change_passphrase",
        "Vault::check_passphrase_change",
        "Vault::apply_passphrase_change"
    )]
    fn passphrase_to_pin(state, passphrase: String, new_pin: String) -> LockStatus {
        let old = Zeroizing::new(passphrase.into_bytes());
        let pin = Zeroizing::new(new_pin);
        check_new_pin(&pin)?;
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        refuse_typed(&state, &session).await?;
        let vault_id = session
            .vault()
            .vault_id()
            .filter(|_| session.vault().status().encrypted)
            .ok_or_else(|| AppError::from(EngineError::from(dw_vault::VaultError::NotEncrypted)))?;
        check_opens(&session, old.clone()).await?;
        let dir = session.data_dir().to_owned();
        let secret = DeviceSecret::generate()?;
        let label = state.device.create_pin(&dir, None, None, &secret, &pin, true).await?;
        drop(pin);
        let status = match session.change_passphrase(old, secret.passphrase()).await {
            Ok(status) => status,
            Err(e) => {
                let e = AppError::from(e);
                if may_have_written(&e) {
                    tracing::warn!(error = %e, "the passphrase change failed; its PIN slot stays pending");
                    state.device.hold_unsettled(&session);
                } else {
                    state.device.abandon(&dir, SlotKind::Pin, label).await;
                }
                return Err(e);
            }
        };
        drop(secret);
        if status.quick_unlock_enrolled {
            biometric_off(&state, &session).await;
        }
        state.device.commit(&dir, SlotKind::Pin, label, vault_id).await;
        forget_device(&state, &session, &[SlotKind::Device, SlotKind::Biometric]).await;
        Ok(session.vault().status().into())
    }

    /// "Set a PIN" on a device-protected wallet: the system prompt releases
    /// its secret, which is then sealed under `newPin`; the device slot
    /// goes. The vault does not change.
    #[facade("NetworkSession::vault_op", "Vault::check_passphrase_change")]
    fn device_to_pin(state, new_pin: String, prompt: DevicePrompt) -> DeviceUnlockStatus {
        let pin = Zeroizing::new(new_pin);
        check_new_pin(&pin)?;
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        if is_pin_wallet(&state, &session).await? {
            return Err(pin_required());
        }
        let slot = device_slot(&state, &session).await?.ok_or_else(not_protected)?;
        let secret = state.device.read(&slot, prompt).await?;
        if let Err(e) = check_opens(&session, secret.passphrase()).await {
            return Err(stale_device_slot(&state, &session, &slot, e).await);
        }
        let dir = session.data_dir().to_owned();
        let label = state.device.create_pin(&dir, None, None, &secret, &pin, false).await?;
        drop((pin, secret));
        state.device.commit(&dir, SlotKind::Pin, label, slot.vault_id.clone()).await;
        forget_device(&state, &session, &[SlotKind::Device]).await;
        device_unlock_status_of(&state, &session).await
    }

    /// Forgot PIN / lost PIN, onto a new PIN wallet: `recoverWithMnemonic`
    /// whose new vault's passphrase is a new secret sealed under `pin`. The
    /// replaced vault's slots go once the new vault exists.
    #[facade("NetworkSession::recover_vault", "Vault::recover_with_mnemonic")]
    fn recover_with_pin(state, wallet_id: String, mnemonic: String, bip39_passphrase: String, pin: String) -> VaultRecovery {
        let mnemonic = Zeroizing::new(mnemonic.into_bytes());
        let bip39_passphrase = Zeroizing::new(bip39_passphrase.into_bytes());
        let pin = Zeroizing::new(pin);
        check_new_pin(&pin)?;
        let id = parse_wallet_id(&wallet_id)?;
        let session = state.session().await?;
        session.wallet_info(&id)?;
        let _changes = state.device.changes().await;
        state.device.settled(&session)?;
        let dir = session.data_dir().to_owned();
        let (previous, unread) = match pin_slot(&state, &session).await {
            Ok(previous) => (previous, None),
            Err(e) if e.code_str() == AppCode::DeviceUnlockKeyLost.as_str() => {
                (None, state.device.index_bytes(&dir, SlotKind::Pin).await?)
            }
            Err(e) => return Err(e),
        };
        let before = session.vault().vault_id();
        let secret = DeviceSecret::generate()?;
        let label = match state
            .device
            .create_pin(&dir, previous, before.as_deref(), &secret, &pin, false)
            .await
        {
            Ok(label) => label,
            Err(e) => {
                if let Some(bytes) = unread {
                    state.device.restore_index(&dir, SlotKind::Pin, bytes).await;
                }
                return Err(e);
            }
        };
        drop(pin);
        let recovered = session
            .recover_vault(id.0, mnemonic, bip39_passphrase, secret.passphrase())
            .await
            .map_err(AppError::from);
        drop(secret);
        let lost = match (recovered, session.vault().vault_id()) {
            (result, Some(vault_id)) if before.as_ref() != Some(&vault_id) => {
                state.device.commit(&dir, SlotKind::Pin, label, vault_id).await;
                forget_device(&state, &session, &[SlotKind::Device, SlotKind::Biometric, SlotKind::PinBiometric]).await;
                result?
            }
            (Err(e), _) if may_have_written(&e) => {
                tracing::warn!(error = %e, "the recovery's vault write failed; its PIN slot stays pending");
                state.device.hold_unsettled(&session);
                return Err(e);
            }
            (result, _) => {
                state.device.abandon(&dir, SlotKind::Pin, label).await;
                if let Some(bytes) = unread {
                    state.device.restore_index(&dir, SlotKind::Pin, bytes).await;
                }
                result?;
                return Err(AppError::new(EngineCode::Internal, "the recovered vault has no id"));
            }
        };
        restored_from_phrase(&session, &id);
        Ok(VaultRecovery {
            status: session.vault().status().into(),
            wallets_without_secrets: lost.iter().map(hex::encode).collect(),
        })
    }

    /// A PIN wallet's biometric item on or off. Both take the PIN (counted);
    /// on then shows the system biometric prompt and keeps the wallet's
    /// secret behind a strong biometric only, invalidated by a new
    /// enrollment.
    #[facade("NetworkSession::vault", "Vault::status")]
    fn set_pin_biometric(state, pin: String, on: bool, prompt: DevicePrompt) -> DeviceUnlockStatus {
        let pin = Zeroizing::new(pin);
        let session = state.session().await?;
        let _changes = state.device.changes().await;
        let (secret, slot) = pin_secret(&state, &session, pin).await?;
        let dir = session.data_dir().to_owned();
        if on {
            let availability = state.device.availability().await?;
            if !availability.biometrics {
                return Err(AppError::app(AppCode::PinBiometricUnavailable, "no strong biometric is enrolled"));
            }
            let previous = state
                .device
                .slot(&dir, SlotKind::PinBiometric, Some(slot.vault_id.clone()))
                .await
                .ok()
                .flatten();
            let label = state
                .device
                .create(&dir, SlotKind::PinBiometric, previous, None, &secret, prompt)
                .await?;
            state.device.commit(&dir, SlotKind::PinBiometric, label, slot.vault_id.clone()).await;
        } else {
            forget_device(&state, &session, &[SlotKind::PinBiometric]).await;
        }
        drop(secret);
        device_unlock_status_of(&state, &session).await
    }

    /// A fresh BIP39 phrase of 12, 15, 18, 21 or 24 words. Nothing is
    /// stored: the UI shows it, checks the user wrote it down (QT-103,
    /// IOS-004) and passes it to `importWallet`. `restore_only` while the
    /// open network's RESTORED mark is set: a new wallet waits for it to
    /// clear.
    #[facade("dw_vault::mnemonic::generate")]
    fn generate_mnemonic(state, word_count: u8, language: MnemonicLanguageName) -> String {
        if let Ok(session) = state.session().await {
            dw_engine::store_upgrade::refuse_while_restored(session.data_dir())?;
        }
        let phrase = generated_phrase(word_count, language.into())?;
        crate::phrase_backup::note_generated(&phrase);
        Ok(phrase)
    }

    /// Validates a typed or pasted phrase without importing it.
    #[facade("dw_vault::mnemonic::check")]
    fn check_mnemonic(state, phrase: String) -> MnemonicCheck {
        let phrase = Zeroizing::new(phrase.into_bytes());
        Ok(dw_vault::mnemonic::check(&phrase).into())
    }
}

/// `auto_lock`, for the shell too: a phone in the background locks on the
/// renderer's Auto-Lock deadline even while its web view is paused
/// (`shell::mobile`).
pub(crate) async fn auto_lock_now(state: &crate::state::AppState) -> Result<LockOutcome, AppError> {
    state.walletconnect.on_vault_locked().await;
    let result: Result<_, AppError> = async {
        Ok(state.session().await?.auto_lock_vault().await?)
    }
    .await;
    state.gift_cards.cancel_all_bitrefill_sign_ins().await;
    Ok(result?.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ABANDON_12: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    #[test]
    fn ask_every_payment_covers_an_evonode_credit_withdrawal() {
        let withdraw = GrantPurpose::MasternodeWithdraw {
            pro_tx_hash: [7; 32],
            max_credits: 1,
            destination: None,
        };
        assert!(pays(&[withdraw]));
        assert!(pays(&[GrantPurpose::ShieldPayment {
            max_duffs: 123,
            plan: [7; 32],
        }]));
        assert!(pays(&[GrantPurpose::SignMessage, withdraw]));
        assert!(!pays(&[GrantPurpose::SignMessage, GrantPurpose::IdentityScan]));
    }

    #[test]
    fn grant_purposes_round_trip_with_credits_as_strings() {
        let platform = GrantPurposeSpec::PlatformOp {
            max_duffs: 5,
            max_credits: 123_456_789_012_345_678,
        };
        let json = serde_json::to_value(platform).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "kind": "platformOp",
                "maxDuffs": 5,
                "maxCredits": "123456789012345678"
            })
        );
        let back: GrantPurposeSpec = serde_json::from_value(json).unwrap();
        assert_eq!(back, platform);
        assert_eq!(
            serde_json::to_value(GrantPurposeSpec::IdentityScan).unwrap(),
            serde_json::json!({ "kind": "identityScan" })
        );
        let all = [
            GrantPurposeSpec::Spend { max_duffs: 7 },
            GrantPurposeSpec::RevealSecret,
            GrantPurposeSpec::SignMessage,
            GrantPurposeSpec::ChangeCredential,
            GrantPurposeSpec::Wipe,
            platform,
            GrantPurposeSpec::ShieldPayment {
                max_duffs: 123,
                plan: [7; 32],
            },
            GrantPurposeSpec::IdentityScan,
        ];
        for p in all {
            assert_eq!(GrantPurposeSpec::from(GrantPurpose::from(p)), p);
        }
    }

    fn owned(c: CredentialSpec) -> OwnedCredential {
        match CredentialInput::from(c) {
            CredentialInput::Owned(c) => c,
            CredentialInput::Device(_) | CredentialInput::Pin(_) | CredentialInput::Biometric(_) => {
                panic!("a device, PIN or biometric credential")
            }
        }
    }

    #[test]
    fn a_pin_credential_parses_and_never_prints() {
        let c: CredentialSpec = serde_json::from_str(r#"{"kind":"pin","pin":"123456"}"#).unwrap();
        assert!(!format!("{c:?}").contains("123456"));
        assert!(matches!(CredentialInput::from(c), CredentialInput::Pin(p) if p.as_str() == "123456"));
    }

    #[test]
    fn credentials_parse_and_never_print() {
        let c: CredentialSpec =
            serde_json::from_str(r#"{"kind":"passphrase","passphrase":"hunter2"}"#).unwrap();
        assert!(!format!("{c:?}").contains("hunter2"));
        assert!(matches!(
            owned(c).as_credential(),
            Credential::Passphrase(p) if p == b"hunter2"
        ));
        let c: CredentialSpec = serde_json::from_str(r#"{"kind":"quickUnlock"}"#).unwrap();
        assert!(matches!(
            owned(c).as_credential(),
            Credential::Device
        ));
        let c: CredentialSpec = serde_json::from_str(r#"{"kind":"unencrypted"}"#).unwrap();
        assert!(matches!(
            owned(c).as_credential(),
            Credential::None
        ));
        let c: CredentialSpec = serde_json::from_str(
            r#"{"kind":"device","prompt":{"title":"Unlock","subtitle":null,"cancel":"Cancel"}}"#,
        )
        .unwrap();
        assert!(matches!(CredentialInput::from(c), CredentialInput::Device(p) if p.title == "Unlock"));
        assert!(serde_json::from_str::<CredentialSpec>(r#"{"kind":"bogus"}"#).is_err());
    }

    #[test]
    fn a_grant_maps_every_field() {
        let wallet = dw_engine::WalletId([0xab; 32]);
        let grant = AuthGrant::from(dw_vault::AuthGrant {
            id: "g1".into(),
            purpose: GrantPurpose::Wipe,
            wallet: Some(wallet.0),
            expires_at: 99,
            single_use: true,
        });
        assert_eq!(grant.wallet_id.as_deref(), Some("ab".repeat(32).as_str()));
        assert_eq!(grant.purpose, GrantPurposeSpec::Wipe);
        assert_eq!((grant.expires_at, grant.single_use), (99, true));
    }

    #[test]
    fn mnemonics_are_generated_checked_and_refused() {
        let phrase = generated_phrase(24, Language::English).unwrap();
        let check = MnemonicCheck::from(dw_vault::mnemonic::check(phrase.as_bytes()));
        assert_eq!(check.word_count, 24);
        assert_eq!(check.language, Some(MnemonicLanguageName::English));
        assert_eq!(check.checksum, MnemonicChecksumName::Valid);

        let err = generated_phrase(13, Language::English).unwrap_err();
        assert_eq!(err.code_str(), "invalid_argument");

        let bad = ABANDON_12.replace("about", "zzz");
        let check = MnemonicCheck::from(dw_vault::mnemonic::check(bad.as_bytes()));
        assert_eq!(check.unknown_word_indices, vec![11]);
        assert_eq!(check.checksum, MnemonicChecksumName::Invalid);
        assert_eq!(
            serde_json::to_value(&check).unwrap()["checksum"],
            serde_json::json!("invalid")
        );

        assert_eq!(
            mnemonic_error(MnemonicError::Invalid("x".into())).code_str(),
            "invalid_mnemonic"
        );
        assert_eq!(
            mnemonic_error(MnemonicError::Entropy("x".into())).code_str(),
            "internal"
        );
    }

    #[test]
    fn a_revealed_phrase_is_text_or_an_error() {
        let ok = RevealedMnemonic::from_vault(dw_vault::RevealedMnemonic {
            phrase: Zeroizing::new(ABANDON_12.as_bytes().to_vec()),
            bip39_passphrase: Zeroizing::new(Vec::new()),
        }, tempfile::tempdir().unwrap().path(), "w")
        .unwrap();
        assert_eq!(ok.phrase, ABANDON_12);
        assert!(ok.bip39_passphrase.is_empty());
        assert_eq!(ok.check.positions.len(), 4);
        assert_eq!(format!("{ok:?}"), "RevealedMnemonic(<redacted>)");

        let err = RevealedMnemonic::from_vault(dw_vault::RevealedMnemonic {
            phrase: Zeroizing::new(ABANDON_12.as_bytes().to_vec()),
            bip39_passphrase: Zeroizing::new(vec![0xff, 0xfe]),
        }, tempfile::tempdir().unwrap().path(), "w")
        .unwrap_err();
        assert_eq!(err.code_str(), "internal");
    }
}
