//! Derivation-path shapes the signer scopes are made of (BIP44, DIP9, DIP-13
//! identities, DIP-14 256-bit children, DIP-15 DashPay).
//!
//! Every predicate checks the whole path: its length, each hardened or
//! normal step, and the coin type of the vault's network. A path that is a
//! prefix or an extension of an allowed shape is refused. 256-bit (DIP-14)
//! children are accepted only where DIP-15 puts them, and only non-hardened.
//!
//! A 31-bit step is valid only with `index < 2^31`. `ChildNumber`'s variants
//! are public, so `Normal { index: 2^31 }` or `Hardened { index: 2^31 | i }`
//! can be built directly; key-wallet would derive them (the second as an
//! alias of `i'`), so the predicates refuse them (review DW-E0-03 M2).

use key_wallet::Network;
use key_wallet::bip32::{ChildNumber, DerivationPath};
use key_wallet::dip9::{
    DASHPAY_CONTACT_INFO_ENC_TO_USER_ID_CHILD, DASHPAY_CONTACT_INFO_PRIVATE_DATA_CHILD,
    FEATURE_PURPOSE, FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_ADDRESS_TOPUP,
    FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_SHIELDED_ADDRESS_TOPUP, FEATURE_PURPOSE_COINJOIN,
    FEATURE_PURPOSE_DASHPAY, FEATURE_PURPOSE_DASHPAY_AUTO_ACCEPT, FEATURE_PURPOSE_IDENTITIES,
    FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_AUTHENTICATION,
    FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_INVITATIONS,
    FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_REGISTRATION,
    FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_TOPUP, FEATURE_PURPOSE_PLATFORM_PAYMENT,
};

/// BIP44 purpose.
const BIP44: u32 = 44;
/// DIP9 feature of the DIP3 provider keys, `m/9'/coin'/3'` (dash-qt's
/// keychain; key-wallet's `dip9` names no constant for it).
const FEATURE_PURPOSE_PROVIDER_KEYS: u32 = 3;
/// Provider key families under [`FEATURE_PURPOSE_PROVIDER_KEYS`].
const PROVIDER_VOTING_KEYS: u32 = 1;
const PROVIDER_OWNER_KEYS: u32 = 2;
/// DIP-13 key type of ECDSA identity keys (`KeyDerivationType::ECDSA`).
const ECDSA_KEY_TYPE: u32 = 0;

/// SLIP-44 coin type: 5 on mainnet, 1 everywhere else.
pub(crate) fn coin_type(network: Network) -> u32 {
    if network == Network::Mainnet { 5 } else { 1 }
}

/// First index past the 31-bit child range (BIP32 `2^31`).
const INDEX_LIMIT: u32 = 1 << 31;

fn is_hardened(c: &ChildNumber, index: u32) -> bool {
    *c == ChildNumber::Hardened { index }
}

/// The index of a valid 31-bit hardened step.
fn hardened_index(c: &ChildNumber) -> Option<u32> {
    match c {
        ChildNumber::Hardened { index } if *index < INDEX_LIMIT => Some(*index),
        _ => None,
    }
}

/// Whether `c` is a valid 31-bit non-hardened step.
fn is_normal(c: &ChildNumber) -> bool {
    matches!(c, ChildNumber::Normal { index } if *index < INDEX_LIMIT)
}

/// `m/9'/coin'/feature'`, the first three steps of every DIP9 path.
fn has_dip9_feature(p: &[ChildNumber], network: Network, feature: u32) -> bool {
    p.len() >= 3
        && is_hardened(&p[0], FEATURE_PURPOSE)
        && is_hardened(&p[1], coin_type(network))
        && is_hardened(&p[2], feature)
}

/// A keychain voting key `m/9'/coin'/3'/1'/index`, `index` non-hardened.
pub fn is_voting_key(path: &DerivationPath, network: Network) -> bool {
    is_provider_key(path, network, PROVIDER_VOTING_KEYS)
}

/// A keychain owner key `m/9'/coin'/3'/2'/index`, `index` non-hardened.
pub fn is_owner_key(path: &DerivationPath, network: Network) -> bool {
    is_provider_key(path, network, PROVIDER_OWNER_KEYS)
}

/// The path of keychain voting key `index` ([`is_voting_key`]); key
/// `index`'s path whatever the index, which the scope check then judges.
pub(crate) fn voting_key_path(network: Network, index: u32) -> DerivationPath {
    provider_key_path(network, PROVIDER_VOTING_KEYS, index)
}

/// The path of keychain owner key `index` ([`is_owner_key`]), as
/// [`voting_key_path`].
pub(crate) fn owner_key_path(network: Network, index: u32) -> DerivationPath {
    provider_key_path(network, PROVIDER_OWNER_KEYS, index)
}

fn provider_key_path(network: Network, family: u32, index: u32) -> DerivationPath {
    DerivationPath::from(vec![
        ChildNumber::Hardened {
            index: FEATURE_PURPOSE,
        },
        ChildNumber::Hardened {
            index: coin_type(network),
        },
        ChildNumber::Hardened {
            index: FEATURE_PURPOSE_PROVIDER_KEYS,
        },
        ChildNumber::Hardened { index: family },
        ChildNumber::Normal { index },
    ])
}

fn is_provider_key(path: &DerivationPath, network: Network, family: u32) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 5
        && has_dip9_feature(p, network, FEATURE_PURPOSE_PROVIDER_KEYS)
        && is_hardened(&p[3], family)
        && is_normal(&p[4])
}

/// Whether `path` lies inside the CoinJoin account branch of `network`.
pub fn is_coinjoin_path(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() >= 4 && has_dip9_feature(p, network, FEATURE_PURPOSE_COINJOIN)
}

/// An address key of CoinJoin account 0, `m/9'/coin'/4'/0'/{0,1}/index`
/// (key-wallet `ManagedAccountType::CoinJoin`'s external and internal
/// pools): the coins "Move mixed coins" drains into a Shielded lock. Other
/// CoinJoin accounts, the account node and hardened children are refused.
pub fn is_coinjoin_address(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 6
        && has_dip9_feature(p, network, FEATURE_PURPOSE_COINJOIN)
        && is_hardened(&p[3], 0)
        && is_chain_and_index(&p[4..])
}

/// A shielded top-up credit key `m/9'/coin'/5'/5'/index`, `index`
/// non-hardened (key-wallet `AccountType::AssetLockShieldedAddressTopUp`):
/// the one-time key of a Core → Shielded lock. Registration, top-up and
/// invitation credit keys are refused.
pub fn is_shielded_top_up_credit_key(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 5
        && has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES)
        && is_hardened(
            &p[3],
            FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_SHIELDED_ADDRESS_TOPUP,
        )
        && is_normal(&p[4])
}

/// Whether `path` lies inside a BIP44 account of `network`
/// (`m/44'/coin'/account'/…`, the account a 31-bit hardened step).
pub fn is_bip44_path(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() >= 4
        && is_hardened(&p[0], BIP44)
        && is_hardened(&p[1], coin_type(network))
        && hardened_index(&p[2]).is_some()
}

/// The DIP-13 ECDSA identity authentication key
/// `m/9'/coin'/5'/0'/0'/identity'/key'`, as `(identity, key)`. The key index
/// is the identity key id (platform-wallet `identity_auth_derivation_path`).
pub fn identity_auth_key(path: &DerivationPath, network: Network) -> Option<(u32, u32)> {
    let p: &[ChildNumber] = path.as_ref();
    let shaped = p.len() == 7
        && has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES)
        && is_hardened(&p[3], FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_AUTHENTICATION)
        && is_hardened(&p[4], ECDSA_KEY_TYPE);
    if !shaped {
        return None;
    }
    Some((hardened_index(&p[5])?, hardened_index(&p[6])?))
}

/// DIP-13 identity sub-features of the App Connect keys (dips#191).
const APP_SESSION_SUBFEATURE: u32 = 6;
const APP_ENCRYPTION_SUBFEATURE: u32 = 7;
/// DIP-13 purpose levels of an application encryption key.
const APP_ENCRYPTION_PURPOSE: u32 = 1;
const APP_DECRYPTION_PURPOSE: u32 = 2;

fn hardened256(c: &ChildNumber) -> Option<[u8; 32]> {
    match c {
        ChildNumber::Hardened256 { index } => Some(*index),
        _ => None,
    }
}

fn app_key_prefix(p: &[ChildNumber], network: Network, subfeature: u32) -> Option<[u8; 32]> {
    let shaped = p.len() >= 6
        && has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES)
        && is_hardened(&p[3], subfeature)
        && is_hardened(&p[4], ECDSA_KEY_TYPE);
    if shaped { hardened256(&p[5]) } else { None }
}

/// The App Connect session key
/// `m/9'/coin'/5'/6'/0'/identity'/request'` (both DIP-14 256-bit hardened
/// children), as `(identity, request)`.
pub fn app_session_key(path: &DerivationPath, network: Network) -> Option<([u8; 32], [u8; 32])> {
    let p: &[ChildNumber] = path.as_ref();
    if p.len() != 7 {
        return None;
    }
    Some((
        app_key_prefix(p, network, APP_SESSION_SUBFEATURE)?,
        hardened256(&p[6])?,
    ))
}

/// The App Connect shared encryption key
/// `m/9'/coin'/5'/7'/0'/identity'/contract'/purpose'/rotation'`, or the
/// legacy form without `rotation'` that test-network wallets registered, as
/// `(identity, contract)`. `purpose'` is `1'` or `2'`.
pub fn app_encryption_key(path: &DerivationPath, network: Network) -> Option<([u8; 32], [u8; 32])> {
    let p: &[ChildNumber] = path.as_ref();
    let rotation_ok = match p.len() {
        9 => hardened_index(&p[8]).is_some(),
        8 => network != Network::Mainnet,
        _ => false,
    };
    if !rotation_ok
        || !(is_hardened(&p[7], APP_ENCRYPTION_PURPOSE)
            || is_hardened(&p[7], APP_DECRYPTION_PURPOSE))
    {
        return None;
    }
    Some((
        app_key_prefix(p, network, APP_ENCRYPTION_SUBFEATURE)?,
        hardened256(&p[6])?,
    ))
}

/// A DIP-15 contactInfo key: an identity authentication key path followed
/// by exactly `65536'` (`encToUserId`) or `65537'` (`privateData`) and a
/// hardened derivation index.
pub fn is_contact_info_key(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 9
        && identity_auth_key(&p[..7].into(), network).is_some()
        && (is_hardened(&p[7], DASHPAY_CONTACT_INFO_ENC_TO_USER_ID_CHILD)
            || is_hardened(&p[7], DASHPAY_CONTACT_INFO_PRIVATE_DATA_CHILD))
        && hardened_index(&p[8]).is_some()
}

/// The DIP-15 receiving (friendship) account
/// `m/9'/coin'/15'/account'/<user id>/<friend id>`, the ids being DIP-14
/// non-hardened 256-bit children.
pub fn is_dashpay_receiving_account(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 6
        && has_dip9_feature(p, network, FEATURE_PURPOSE_DASHPAY)
        && hardened_index(&p[3]).is_some()
        && matches!(p[4], ChildNumber::Normal256 { .. })
        && matches!(p[5], ChildNumber::Normal256 { .. })
}

/// An address of a DIP-15 receiving account: the account path plus one
/// non-hardened index.
pub fn is_dashpay_receiving_address(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 7 && is_dashpay_receiving_account(&p[..6].into(), network) && is_normal(&p[6])
}

/// The DIP-15 auto-accept key `m/9'/coin'/16'/expiry'`.
pub fn is_auto_accept_key(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 4
        && has_dip9_feature(p, network, FEATURE_PURPOSE_DASHPAY_AUTO_ACCEPT)
        && hardened_index(&p[3]).is_some()
}

/// BIP44 account 0 itself, `m/44'/coin'/0'`: the account whose xpub
/// platform-wallet's seed-binding check compares (`seed_binding.rs`).
pub fn is_bip44_account_zero(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 3
        && is_hardened(&p[0], BIP44)
        && is_hardened(&p[1], coin_type(network))
        && is_hardened(&p[2], 0)
}

/// A BIP44 address `m/44'/coin'/account'/{0,1}/index`.
pub fn is_bip44_address(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 5 && is_bip44_path(path, network) && is_chain_and_index(&p[3..])
}

/// A BIP32 account address `m/account'/{0,1}/index` (key-wallet's
/// `BIP32Account`). The second step is never hardened, so no such path
/// reaches a DIP9 or BIP44 key.
pub fn is_bip32_address(path: &DerivationPath) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 3 && hardened_index(&p[0]).is_some() && is_chain_and_index(&p[1..])
}

fn is_chain_and_index(p: &[ChildNumber]) -> bool {
    matches!(p[0], ChildNumber::Normal { index: 0 | 1 }) && is_normal(&p[1])
}

/// An asset-lock credit key under `m/9'/coin'/5'`: registration
/// `1'/index`, top-up `2'/index` or `2'/identity'/index`, invitation
/// `3'/index` (key-wallet `AccountType::Identity*`), Platform address
/// top-up `4'/index` (`AccountType::AssetLockAddressTopUp`, 0.2 X1b's
/// Core → own Platform address), shielded top-up `5'/index`
/// (`AccountType::AssetLockShieldedAddressTopUp`, 0.1 E1's Core →
/// Shielded), all of whose pools use non-hardened indices. A hardened last step is refused, so no credit key
/// is ever the top-up account node itself
/// ([`is_identity_top_up_account`]).
///
/// The wallet holds the `4'` and `5'` account xpubs (platform-wallet builds
/// those locks from them), so no scope allows `KeyUse::Export` of one of
/// these keys, `SignerScope::Full` included: a non-hardened child private
/// key next to its account xpub reveals the account xpriv. Nor of their
/// account nodes ([`is_asset_lock_credit_account`]). A credit key only
/// signs and gives its public key.
///
/// Before invitation creation (roadmap X3) exports an invitation key:
/// platform-wallet documents it as hardened (`m/9'/coin'/5'/3'/index'`,
/// `contact_requests.rs:66-71`), while this shape signs non-hardened ones.
/// A non-hardened child private key exported next to the `5'/3'` account
/// xpub the wallet holds reveals the account xpriv and every voucher, so X3
/// must use hardened voucher keys or keep that xpub out of the wallet.
pub fn is_asset_lock_credit_key(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    if !has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES) || p.len() < 5 {
        return false;
    }
    let leaf = is_normal(&p[p.len() - 1]);
    match (hardened_index(&p[3]), p.len()) {
        (Some(FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_REGISTRATION), 5)
        | (Some(FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_TOPUP), 5)
        | (Some(FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_INVITATIONS), 5)
        | (Some(FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_ADDRESS_TOPUP), 5)
        | (Some(FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_SHIELDED_ADDRESS_TOPUP), 5) => leaf,
        (Some(FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_TOPUP), 6) => {
            hardened_index(&p[4]).is_some() && leaf
        }
        _ => false,
    }
}

/// The account node of an asset-lock credit key
/// ([`is_asset_lock_credit_key`]): `m/9'/coin'/5'/sub'` for the
/// registration, top-up, invitation, Platform address and shielded top-up
/// subfeatures, and an identity's top-up account `2'/identity'`
/// ([`is_identity_top_up_account`]). Its private key derives every credit
/// key below it, so no scope allows `KeyUse::Export` of one either. Its
/// ancestors (`m/9'/coin'/5'`, `m/9'/coin'`, `m/9'`) derive them too and are
/// not refused here, as `m` is not: the only `Export`s are the auto-accept
/// key (`16'/…`) and the scan's master key (`m`, by design), so no
/// operation reaches an ancestor, and a new `Export` of one is a new
/// operation to rule on.
pub fn is_asset_lock_credit_account(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    if !has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES) {
        return false;
    }
    let subfeature = p.len() == 4
        && matches!(
            hardened_index(&p[3]),
            Some(
                FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_REGISTRATION
                    | FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_TOPUP
                    | FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_INVITATIONS
                    | FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_ADDRESS_TOPUP
                    | FEATURE_PURPOSE_ASSET_LOCK_SUBFEATURE_SHIELDED_ADDRESS_TOPUP
            )
        );
    subfeature || is_identity_top_up_account(path, network)
}

/// A DIP-17 Platform payment address key of account 0, key class 0
/// (`m/9'/coin'/17'/0'/0'/index`, key-wallet `AccountType::PlatformPayment`,
/// whose pool appends a non-hardened index): the one account the engine's
/// Platform addresses use (release 0.1). Other accounts and key classes are
/// not reached.
pub fn is_platform_payment_address(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 6
        && has_dip9_feature(p, network, FEATURE_PURPOSE_PLATFORM_PAYMENT)
        && is_hardened(&p[3], 0)
        && is_hardened(&p[4], 0)
        && is_normal(&p[5])
}

/// The top-up account of one identity, `m/9'/coin'/5'/2'/identity'`
/// (key-wallet `AccountType::IdentityTopUp`). platform-wallet asks the
/// signer for its extended public key when it first tops that identity up
/// (`asset_lock/build.rs:600-620`).
pub fn is_identity_top_up_account(path: &DerivationPath, network: Network) -> bool {
    let p: &[ChildNumber] = path.as_ref();
    p.len() == 5
        && has_dip9_feature(p, network, FEATURE_PURPOSE_IDENTITIES)
        && is_hardened(&p[3], FEATURE_PURPOSE_IDENTITIES_SUBFEATURE_TOPUP)
        && hardened_index(&p[4]).is_some()
}
