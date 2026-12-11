//! The Shielded balance's fundraising address and viewing key, for a
//! fundraiser site that publishes both (Dashfund): anyone with the key
//! decrypts the payments the address receives and shows their total.
//!
//! The account is the wallet's own shielded account 0, so its notes stay
//! the Shielded balance's: the scan finds a note at any diversifier index
//! through the account's incoming viewing key, and every read and spend
//! works on the account's notes, never on an address. The address is the
//! external one at diversifier index [`FUNDRAISING_INDEX`]: deterministic,
//! so a restore gives it again, and not the default address, which the
//! wallet's spends take change to.
//!
//! The key is the account's external-scope incoming viewing key, its 64
//! bytes (`dk ‖ ivk`) in bech32m under `dashivk` on mainnet and `tdashivk`
//! elsewhere. It sees every note the account receives, so the vault gives
//! it only under a `revealSecret` grant, as the recovery phrase, and it is
//! never logged.

use dashcore::Network;
use dpp::address_funds::OrchardAddress;
use dw_vault::{SHIELDED_ACCOUNT, Vault, WalletId};
use grovedb_commitment_tree::{FullViewingKey, Scope};
use platform_wallet::wallet::shielded::{
    AccountViewingKeys, ShieldedActivityEntry, ShieldedActivityStatus, ShieldedDirection,
};
use zeroize::Zeroizing;

use super::errors::{PlatformError, ShieldedError};
use super::shielded::ShieldedFundraising;
use super::shielded_pool::{self as pool, PwShielded, ShieldedLib};

/// The diversifier index of the fundraising address.
pub(crate) const FUNDRAISING_INDEX: u32 = 1;

/// The fundraising address of the account whose full viewing key is `fvk`.
pub(crate) fn fundraising_address(network: Network, fvk: &FullViewingKey) -> String {
    let address = fvk.address_at(FUNDRAISING_INDEX, Scope::External);
    OrchardAddress::from_raw_bytes(&address.to_raw_address_bytes())
        .expect("an Orchard address reads back")
        .to_bech32m_string(network)
}

/// An incoming viewing key's 64 bytes as a wallet shows them, in bech32m.
fn encode_viewing_key(network: Network, ivk: &[u8; 64]) -> Zeroizing<String> {
    let hrp = if network == Network::Mainnet {
        "dashivk"
    } else {
        "tdashivk"
    };
    let hrp = bech32::Hrp::parse(hrp).expect("a static HRP");
    Zeroizing::new(bech32::encode::<bech32::Bech32m>(hrp, ivk).expect("64 bytes fit"))
}

fn received(entries: &[ShieldedActivityEntry]) -> u32 {
    let incoming = (entries.iter())
        .filter(|e| e.direction == ShieldedDirection::In)
        .filter(|e| e.status != ShieldedActivityStatus::Failed)
        .count();
    u32::try_from(incoming).unwrap_or(u32::MAX)
}

/// The fundraising address, once the account's viewing key is bound: the
/// refusals of the receive address until then.
pub(super) async fn fundraising(lib: &PwShielded) -> Result<ShieldedFundraising, ShieldedError> {
    pool::receive_address(lib).await?;
    let fvk = lib.bound_viewing_key().await?;
    let fvk = AccountViewingKeys::from_fvk_bytes(&fvk).map_err(PlatformError::from)?;
    Ok(ShieldedFundraising {
        address: fundraising_address(lib.network(), &fvk.full_viewing_key),
        account: SHIELDED_ACCOUNT,
        diversifier_index: FUNDRAISING_INDEX,
        received: received(&lib.activity(0, u32::MAX).await?),
    })
}

/// `wallet`'s incoming viewing key, from the vault under `grant` (a
/// `revealSecret` grant, which this consumes). Blocking: the vault's read.
pub(super) fn reveal_viewing_key(
    vault: &Vault,
    wallet: &WalletId,
    grant: &str,
) -> Result<Zeroizing<String>, PlatformError> {
    let ivk = vault.reveal_shielded_viewing_key(wallet, grant)?;
    Ok(encode_viewing_key(vault.network(), &ivk))
}

#[cfg(test)]
#[path = "shielded_fundraising_vector_tests.rs"]
mod tests;
