//! A wallet's masternodes from its provider transactions (MG-03 §3, D1):
//! platform-wallet's `aggregate_masternodes` (Core's `block.vtx` order,
//! per-type numbering), plus what it leaves out: the collateral outpoint
//! resolved per Core with the internal output checked (MG-00 D43, MG-01
//! §7), and the operator's share. Pure; not facade.

use std::collections::{BTreeSet, HashMap, HashSet};

use dashcore::blockdata::transaction::special_transaction::provider_registration::ProviderMasternodeType;
use dashcore::transaction::TransactionPayload;
use dashcore::{OutPoint, Transaction, Txid};
use dw_protx::params::{EVONODE_COLLATERAL, MASTERNODE_COLLATERAL, collateral_amount};
use dw_protx::payloads::checked_collateral;
use platform_wallet::masternode::{ListMembership, MasternodeRecord, aggregate_masternodes};

/// One of the wallet's masternodes.
#[derive(Debug, Clone)]
pub(crate) struct OwnedMasternode {
    /// The library's record: keys, payout, service, revocation, numbering.
    /// Its `status` and `collateral` are not used.
    pub record: MasternodeRecord,
    /// The collateral per Core, `None` when the ProRegTx isn't held or its
    /// internal output didn't check out.
    pub collateral: Option<OutPoint>,
    /// ProRegTx `operatorReward`, basis points.
    pub operator_reward: Option<u16>,
    /// A version-3 ProRegTx or ProUpRegTx is among its transactions
    /// (MG-03 D25): its payouts and shares aren't read yet (MG-03b), so the
    /// record's keys, payout and service aren't reported.
    pub shared_unsupported: bool,
}

impl OwnedMasternode {
    /// The ProRegTx is held but not in a block.
    pub fn unconfirmed(&self) -> bool {
        self.record.has_registration && self.record.registration_height == 0
    }

    /// The ProRegTx's block height.
    pub fn registered_height(&self) -> Option<u32> {
        (self.record.has_registration && self.record.registration_height > 0)
            .then_some(self.record.registration_height)
    }
}

/// The first ProRegTx/ProUpRegTx version with Core v24's `payouts` and
/// `shares` in place of `scriptPayout` (`ProTxVersion::ExtAddr`,
/// `evo/providertx.h`). The pinned library decodes version 3 (BL-187), but
/// the wallet's masternode rows read only version 2's fields: a version-3
/// payload stays unsupported here until MG-03b reads the rest.
const SHARED_PAYLOAD_VERSION: u16 = 3;

/// The ProTx hash (wire order) of a ProRegTx or ProUpRegTx of version 3 or
/// later.
fn shared_payload(tx: &Transaction) -> Option<[u8; 32]> {
    use TransactionPayload::*;
    match &tx.special_transaction_payload {
        Some(ProviderRegistrationPayloadType(p)) if p.version >= SHARED_PAYLOAD_VERSION => {
            Some(tx.txid().to_byte_array())
        }
        Some(ProviderUpdateRegistrarPayloadType(p)) if p.version >= SHARED_PAYLOAD_VERSION => {
            Some(p.pro_tx_hash.to_byte_array())
        }
        _ => None,
    }
}

/// A ProRegTx, ProUpServTx, ProUpRegTx or ProUpRevTx.
fn is_provider(tx: &Transaction) -> bool {
    use TransactionPayload::*;
    matches!(
        tx.special_transaction_payload,
        Some(
            ProviderRegistrationPayloadType(_)
                | ProviderUpdateServicePayloadType(_)
                | ProviderUpdateRegistrarPayloadType(_)
                | ProviderUpdateRevocationPayloadType(_)
        )
    )
}

/// Whether an amount is an evonode's collateral, a regular masternode's,
/// or neither (`None`).
pub(crate) fn collateral_kind(amount: u64) -> Option<bool> {
    match amount {
        MASTERNODE_COLLATERAL => Some(false),
        EVONODE_COLLATERAL => Some(true),
        _ => None,
    }
}

/// The collateral each ProRegTx among `txs` names, as Core accepted it
/// ([`checked_collateral`]), with the amount its type needs.
pub(crate) fn registration_collaterals<'a>(
    txs: impl IntoIterator<Item = &'a Transaction>,
) -> Vec<(OutPoint, u64)> {
    txs.into_iter()
        .filter_map(|tx| match &tx.special_transaction_payload {
            Some(TransactionPayload::ProviderRegistrationPayloadType(p)) => {
                let evonode = p.masternode_type == ProviderMasternodeType::HighPerformance;
                Some((
                    checked_collateral(tx, p, evonode)?,
                    collateral_amount(evonode),
                ))
            }
            _ => None,
        })
        .collect()
}

/// The ProRegTxs among `txs` by the collateral each names.
pub(crate) fn registrations_by_collateral<'a>(
    txs: impl IntoIterator<Item = &'a Transaction>,
) -> HashMap<OutPoint, BTreeSet<Txid>> {
    let mut out: HashMap<OutPoint, BTreeSet<Txid>> = HashMap::new();
    for tx in txs {
        if let Some(TransactionPayload::ProviderRegistrationPayloadType(p)) =
            &tx.special_transaction_payload
        {
            let evonode = p.masternode_type == ProviderMasternodeType::HighPerformance;
            if let Some(collateral) = checked_collateral(tx, p, evonode) {
                out.entry(collateral).or_default().insert(tx.txid());
            }
        }
    }
    out
}

/// The library numbers each type in block order, where a ProRegTx not yet in
/// a block (height 0) comes first: a new masternode would be "Masternode 1"
/// while it registers and another number once mined (#651). Within each
/// type, the numbers the library gave are handed out again in three groups,
/// each in the library's order: mined registrations, then unconfirmed ones,
/// then rows with no registration (update-only), which the library numbers
/// last. A registration then keeps its number from Registering on, as long
/// as it is the only one unconfirmed; two that confirm in the other order
/// take the mined order's numbers.
fn pending_last(records: &mut [MasternodeRecord]) {
    for evonode in [false, true] {
        let mut numbered: Vec<usize> = (0..records.len())
            .filter(|&i| records[i].is_evonode == evonode && records[i].type_index > 0)
            .collect();
        let mut numbers: Vec<u32> = numbered.iter().map(|&i| records[i].type_index).collect();
        numbers.sort_unstable();
        numbered.sort_by_key(|&i| {
            let r = &records[i];
            let group = match (r.has_registration, r.registration_height) {
                (false, _) => 2,
                (true, 0) => 1,
                (true, _) => 0,
            };
            (group, r.type_index)
        });
        for (i, n) in numbered.into_iter().zip(numbers) {
            records[i].type_index = n;
        }
    }
}

/// Adds the provider transactions among `history` that `txs` lacks, then
/// orders `txs` by txid, as the library hands them over. A held one not
/// yet in a block takes the history's block, if it has one (#729): the
/// wallet that sent a transaction can hold its pre-block copy.
pub(crate) fn add_history<'a>(
    txs: &mut Vec<(u32, u32, Transaction)>,
    history: impl IntoIterator<Item = (u32, u32, &'a Transaction)>,
) {
    let held: HashMap<Txid, usize> = txs
        .iter()
        .enumerate()
        .map(|(i, (_, _, tx))| (tx.txid(), i))
        .collect();
    for (h, p, tx) in history {
        if !is_provider(tx) {
            continue;
        }
        match held.get(&tx.txid()) {
            Some(&i) if txs[i].0 == 0 && h > 0 => (txs[i].0, txs[i].1) = (h, p),
            Some(_) => {}
            None => txs.push((h, p, tx.clone())),
        }
    }
    txs.sort_by_cached_key(|(_, _, tx)| tx.txid());
}

/// Aggregates `(height, in-block position, tx)` provider transactions.
pub(crate) fn aggregate(txs: &[(u32, u32, Transaction)]) -> Vec<OwnedMasternode> {
    let mut records = aggregate_masternodes(txs.iter().map(|(h, p, tx)| (*h, *p, tx)), |_| {
        ListMembership::ListUnavailable
    });
    pending_last(&mut records);
    let shared: HashSet<[u8; 32]> = txs
        .iter()
        .filter_map(|(_, _, tx)| shared_payload(tx))
        .collect();
    records
        .into_iter()
        .map(|record| {
            let registration =
                txs.iter()
                    .find_map(|(_, _, tx)| match &tx.special_transaction_payload {
                        Some(TransactionPayload::ProviderRegistrationPayloadType(p))
                            if tx.txid().to_byte_array() == record.pro_tx_hash =>
                        {
                            Some((tx, p))
                        }
                        _ => None,
                    });
            let collateral =
                registration.and_then(|(tx, p)| checked_collateral(tx, p, record.is_evonode));
            let shared_unsupported = shared.contains(&record.pro_tx_hash);
            OwnedMasternode {
                // a version-3 row reads none of its later fields (MG-03b)
                operator_reward: registration
                    .filter(|_| !shared_unsupported)
                    .map(|(_, p)| p.operator_reward),
                collateral,
                shared_unsupported,
                record,
            }
        })
        .collect()
}
