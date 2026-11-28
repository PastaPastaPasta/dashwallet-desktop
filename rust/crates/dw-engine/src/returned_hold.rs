//! The outputs of an abandoned transaction that comes back after all, by
//! its InstantSend lock or a block, are held until there is evidence about
//! them (#1267).
//!
//! Another device of the wallet may already have spent such an output, P's
//! change, in a transaction C that key-wallet held back while P was
//! dismissed. key-wallet and dash-spv keep that held-back C in memory only,
//! so after a restart nothing passes C to the wallet again when P returns,
//! and P's change would be counted and offered until C is mined. Until then
//! each own output of a returning abandoned transaction is excluded as
//! [`crate::ExclusionReason::PendingUnproven`]: neither counted nor offered,
//! and shown as pending.
//!
//! A hold is released only when ([`released`]):
//! - a settled transaction (InstantSend-locked or in a block) or a block
//!   spend key-wallet observed spends the output, or
//! - the returning transaction's block is under a ChainLock at least
//!   [`RELEASE_DEPTH`] blocks deep: the ChainLock's height is at least its
//!   height plus `RELEASE_DEPTH - 1`.
//!
//! There is no timer, and a missing ChainLock never releases a hold.
//!
//! Each hold is stored as a [`RETURNED_HOLD_PREFIX`] mark before the batch
//! that records the transaction's return is committed ([`before_store`]),
//! so no restart sees it back without its hold. A released hold's mark
//! says so and is never written back to held.

use std::collections::{BTreeMap, BTreeSet};
use std::str::FromStr;

use dashcore::{OutPoint, Txid};
use dw_appdb::AppDb;
use key_wallet::managed_account::transaction_record::{OutputRole, TransactionRecord};
use key_wallet::transaction_checking::TransactionContext;
use key_wallet::wallet::managed_wallet_info::ManagedWalletInfo;
use platform_wallet::changeset::PlatformWalletChangeSet;

use crate::WalletId;
use crate::history::{TxEntry, WalletHistory};

/// Settings key prefix (wallet scope) of a held output of a returning
/// abandoned transaction; the value is that transaction's txid, or
/// [`RELEASED`].
pub(crate) const RETURNED_HOLD_PREFIX: &str = "returned_hold:";

/// The value of a released hold's mark.
const RELEASED: &str = "released";

/// How many blocks deep, under a ChainLock, a returning transaction's block
/// must be before its outputs' holds are released without a seen spend.
pub(crate) const RELEASE_DEPTH: u32 = 6;

/// One output's stored hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReturnedHold {
    /// Held for the transaction that sent the output (`None`: a mark whose
    /// txid does not read, which holds the output until a spend is seen).
    Held(Option<Txid>),
    Released,
}

impl ReturnedHold {
    fn decode(value: Option<&str>) -> Self {
        match value {
            Some(RELEASED) => Self::Released,
            v => Self::Held(v.and_then(|v| Txid::from_str(v).ok())),
        }
    }
}

fn key(coin: &OutPoint) -> String {
    format!("{RETURNED_HOLD_PREFIX}{coin}")
}

/// `wallet`'s stored holds. `Err` when they cannot be read.
pub(crate) fn load(
    appdb: &AppDb,
    wallet: WalletId,
) -> Result<BTreeMap<OutPoint, ReturnedHold>, dw_appdb::AppDbError> {
    Ok(
        (appdb.settings_with_prefix_lossy(&wallet.to_string(), RETURNED_HOLD_PREFIX)?)
            .into_iter()
            .filter_map(|(key, value)| {
                let coin = OutPoint::from_str(&key[RETURNED_HOLD_PREFIX.len()..]).ok()?;
                Some((coin, ReturnedHold::decode(value.as_deref())))
            })
            .collect(),
    )
}

/// Whether `context` brings an abandoned transaction back.
fn settles(context: &TransactionContext) -> bool {
    context.block_info().is_some() || matches!(context, TransactionContext::InstantSend(_))
}

/// The wallet's own outputs of `record`.
fn own_outputs(record: &TransactionRecord) -> impl Iterator<Item = OutPoint> + '_ {
    (record.output_details.iter())
        .filter(|o| matches!(o.role, OutputRole::Received | OutputRole::Change))
        .map(|o| OutPoint::new(record.txid, o.index))
}

/// Before `changeset` is committed: stores a hold for each own output of a
/// record it brings back, InstantSend-locked or in a block, whose
/// transaction the user abandoned. A mark already stored, held or released,
/// stays as it is. An error refuses the batch, so no return is stored
/// without its holds.
pub(crate) fn before_store(
    appdb: impl FnOnce() -> Result<std::sync::Arc<AppDb>, String>,
    wallet: WalletId,
    changeset: &PlatformWalletChangeSet,
) -> Result<(), String> {
    let returning: Vec<&TransactionRecord> = (changeset.core.iter())
        .flat_map(|c| c.records.iter().chain(&c.account_records))
        .filter(|r| settles(&r.context) && own_outputs(r).next().is_some())
        .collect();
    if returning.is_empty() {
        return Ok(());
    }
    let appdb = appdb()?;
    let scope = wallet.to_string();
    let mut values = Vec::new();
    for record in returning {
        let abandoned = (appdb.setting(&scope, &crate::tx_actions::abandoned_key(&record.txid)))
            .map_err(|e| format!("reading whether a returning transaction was abandoned: {e}"))?
            .is_some();
        if abandoned {
            let txid = record.txid.to_string();
            values.extend(own_outputs(record).map(|o| (key(&o), txid.clone())));
        }
    }
    if values.is_empty() {
        return Ok(());
    }
    let writes: Vec<(&str, &str, &str)> = (values.iter())
        .map(|(k, v)| (k.as_str(), v.as_str(), v.as_str()))
        .collect();
    appdb
        .add_settings_durable(&scope, RETURNED_HOLD_PREFIX, &writes)
        .map_err(|e| format!("storing the holds of a returning abandoned transaction: {e}"))?;
    tracing::warn!(%wallet, coins = values.len(), "held the outputs of an abandoned transaction that came back");
    Ok(())
}

/// Each output that may be held in `h`, with the transaction that sent it:
/// a stored hold's, and every own output of an abandoned transaction that
/// came back, whether or not its mark is stored yet. A released mark keeps
/// its output out.
fn candidates(h: &WalletHistory) -> BTreeMap<OutPoint, Option<Txid>> {
    let returned = (h.txs.iter())
        .filter(|(_, e)| e.abandoned && !e.is_abandoned())
        .flat_map(|(t, _)| {
            (h.own_outputs.get(t).into_iter())
                .flat_map(|outs| outs.keys())
                .map(|n| (OutPoint::new(*t, *n), Some(*t)))
        });
    let stored = (h.returned_holds.iter()).filter_map(|(o, hold)| match hold {
        ReturnedHold::Held(parent) => Some((*o, *parent)),
        ReturnedHold::Released => None,
    });
    let mut out: BTreeMap<OutPoint, Option<Txid>> = stored.collect();
    for (o, parent) in returned {
        out.entry(o).or_insert(parent);
    }
    out.retain(|o, _| h.returned_holds.get(o) != Some(&ReturnedHold::Released));
    out
}

/// Whether `entry` settled: InstantSend-locked or in a block.
fn settled(entry: &TxEntry) -> bool {
    !entry.is_abandoned() && (entry.instant_locked || settles(&entry.context))
}

/// Whether the hold of `coin`, sent by `parent`, is released: a settled
/// transaction of `h` or a block spend `core` observed spends it, or
/// `parent`'s block is under `chainlock` at least [`RELEASE_DEPTH`] deep.
pub(crate) fn released(
    h: &WalletHistory,
    core: &ManagedWalletInfo,
    chainlock: Option<u32>,
    coin: &OutPoint,
    parent: Option<Txid>,
) -> bool {
    if core.observed_spent_outpoints().contains_key(coin) {
        return true;
    }
    let spent = (h.txs.values())
        .any(|e| settled(e) && e.tx.input.iter().any(|i| i.previous_output == *coin));
    if spent {
        return true;
    }
    let mined_at = parent
        .and_then(|p| h.txs.get(&p))
        .and_then(|e| e.context.block_info())
        .map(|b| b.height());
    match (mined_at, chainlock) {
        (Some(at), Some(locked)) => locked >= at.saturating_add(RELEASE_DEPTH - 1),
        _ => false,
    }
}

/// The outputs of `h` held now, and those whose hold is released.
pub(crate) fn split(
    h: &WalletHistory,
    core: &ManagedWalletInfo,
    chainlock: Option<u32>,
) -> (BTreeSet<OutPoint>, BTreeSet<OutPoint>) {
    let (mut held, mut gone) = (BTreeSet::new(), BTreeSet::new());
    for (o, parent) in candidates(h) {
        match released(h, core, chainlock, &o, parent) {
            true => gone.insert(o),
            false => held.insert(o),
        };
    }
    (held, gone)
}

/// The marks storing that `coins`' holds are released.
pub(crate) fn released_marks(coins: &BTreeSet<OutPoint>) -> Vec<(String, Option<String>)> {
    (coins.iter())
        .map(|o| (key(o), Some(RELEASED.to_owned())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_reads_back_held_for_its_transaction_or_released() {
        let txid = Txid::from_str(&"11".repeat(32)).unwrap();
        assert_eq!(
            ReturnedHold::decode(Some(&txid.to_string())),
            ReturnedHold::Held(Some(txid))
        );
        assert_eq!(ReturnedHold::decode(Some("x")), ReturnedHold::Held(None));
        assert_eq!(ReturnedHold::decode(None), ReturnedHold::Held(None));
        assert_eq!(ReturnedHold::decode(Some(RELEASED)), ReturnedHold::Released);
    }
}
