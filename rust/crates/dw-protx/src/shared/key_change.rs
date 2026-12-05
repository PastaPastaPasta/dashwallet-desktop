//! The shared registrar key change (MG-04b §3.3, slice 2d): the
//! ProUpSharedRegTx every owner signs. `protx
//! shared_update_registrar_prepare` builds it (`PrepareSharedRegistrarUpdate`,
//! rc.3 `providertx_service.cpp:1336-1371`): the payload with the keys set or
//! kept, one empty signature per share for the fee's size, the funding
//! wallet's fee inputs and `inputsHash`. Each owner signs
//! `SerializeHash(payload)` (`:1150-1158`), which leaves the signatures out;
//! the funding wallet inserts them in share order and signs its fee inputs
//! again (`CombineShared`, `:1224-1236`), since the payload they were signed
//! over changed. The fee inputs' signature hash covers the payload whatever
//! the hash type (`script/interpreter.cpp:1437-1438`), so no signature made
//! before the insert spends them after it: only the funder can finish.

use std::collections::BTreeMap;

use dashcore::{OutPoint, ScriptBuf, TxIn, TxOut};

use super::rawtx::{SPECIAL_VERSION, SpecialTx};
use super::rules::{self, SharedMn, verify_hash_canonical};
use super::{
    CompactSignature, ProUpSharedRegTx, TRANSACTION_PROVIDER_UPDATE_SHARED_REGISTRAR, payload_bytes,
};
use crate::rules::Reject;

/// The sequence the wallet writes on its own inputs (MG-04b D16).
pub const SEQUENCE: u32 = 0xffff_ffff;

/// The keys a key change writes: absolute, a kept one copied from the list
/// (`:1345-1353`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Keys {
    /// Basic serialization (`Set(key, false)`, `:1348`).
    pub operator_public_key: [u8; 48],
    pub voting_key_id: [u8; 20],
}

/// The payload `PrepareSharedRegistrarUpdate` writes before funding: one
/// empty signature per share (`vchSigs.assign(n, CompactSignature{})`,
/// `:1358`), so the fee is sized for the signed transaction.
pub fn placeholder(mn: &SharedMn, keys: Keys) -> ProUpSharedRegTx {
    ProUpSharedRegTx {
        version: ProUpSharedRegTx::CURRENT_VERSION,
        pro_tx_hash: mn.pro_tx_hash,
        operator_public_key: keys.operator_public_key,
        voting_key_id: keys.voting_key_id,
        inputs_hash: [0; 32],
        sigs: vec![[0; 65]; mn.shares.len()],
    }
}

/// The prepared request: the placeholder payload on `inputs`, its change
/// output if any, `inputsHash` over the inputs (`UpdateInputsHash`), the
/// inputs unsigned, lock time 0 and final sequences (D16).
pub fn prepare(mn: &SharedMn, keys: Keys, inputs: &[OutPoint], change: Option<TxOut>) -> SpecialTx {
    let mut p = placeholder(mn, keys);
    let mut tx = SpecialTx {
        version: SPECIAL_VERSION,
        tx_type: TRANSACTION_PROVIDER_UPDATE_SHARED_REGISTRAR,
        input: inputs
            .iter()
            .map(|o| TxIn {
                previous_output: *o,
                script_sig: ScriptBuf::new(),
                sequence: SEQUENCE,
                witness: Default::default(),
            })
            .collect(),
        output: change.into_iter().collect(),
        lock_time: 0,
        payload: Vec::new(),
    };
    p.inputs_hash = tx.inputs_hash();
    tx.payload = payload_bytes(&p);
    tx
}

/// Why a received request isn't one an owner may sign.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Not a version-3, type-12 transaction whose payload decodes.
    NotKeyChange,
    /// It updates another masternode (`ComputeSharedSignHash`,
    /// `sharedmndialogs.cpp:292-312`).
    OtherMasternode,
    /// Core's trivial rules (`CheckProUpSharedRegTx`'s first checks), or a
    /// signature count other than the share count, which no combine can
    /// fill (`InsertUnanimousSignatures`).
    Rules(Reject),
    /// `inputsHash` isn't the transaction's inputs: the owners' signatures
    /// wouldn't bind the fee inputs that make the request single-use
    /// (`providertx.h:527`).
    InputsHash,
}

/// A request that passes [`check`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    /// The payload as received; its signatures (placeholders or filled)
    /// aren't read.
    pub payload: ProUpSharedRegTx,
    pub keys: Keys,
    /// What every owner signs: `SerializeHash(payload)`.
    pub sign_hash: [u8; 32],
}

/// The checks before any owner signs `tx` or a signature over it is taken:
/// a version-3 ProUpSharedRegTx of `mn` (dash-qt's reader checks the type
/// and the ProTx hash only, `sharedmndialogs.cpp:292-312`), Core's trivial
/// rules, one signature slot per share, and `inputsHash` equal to its
/// inputs. The inputs' scriptSigs, sequences and lock time are the
/// funder's: an owner's signature doesn't cover them (MG-04b D101).
pub fn check(tx: &SpecialTx, mn: &SharedMn) -> Result<Checked, Refusal> {
    if tx.version != SPECIAL_VERSION || tx.tx_type != TRANSACTION_PROVIDER_UPDATE_SHARED_REGISTRAR {
        return Err(Refusal::NotKeyChange);
    }
    let payload: ProUpSharedRegTx =
        dashcore::consensus::deserialize(&tx.payload).map_err(|_| Refusal::NotKeyChange)?;
    if payload.pro_tx_hash != mn.pro_tx_hash {
        return Err(Refusal::OtherMasternode);
    }
    rules::check_update_shared_registrar_trivial(&payload).map_err(Refusal::Rules)?;
    if payload.sigs.len() != mn.shares.len() {
        return Err(Refusal::Rules("bad-proupsharedreg-sig-count"));
    }
    if payload.inputs_hash != tx.inputs_hash() {
        return Err(Refusal::InputsHash);
    }
    Ok(Checked {
        keys: Keys {
            operator_public_key: payload.operator_public_key,
            voting_key_id: payload.voting_key_id,
        },
        sign_hash: payload.sign_hash(),
        payload,
    })
}

/// Whether `sig` is share `index`'s owner signature over `sign_hash`.
pub fn verifies(mn: &SharedMn, sign_hash: [u8; 32], index: u16, sig: &CompactSignature) -> bool {
    mn.shares
        .get(usize::from(index))
        .is_some_and(|s| verify_hash_canonical(sign_hash, s.owner_key_id, sig))
}

/// Why [`combine`] refuses, with Core's texts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CombineError {
    #[error("a shared registrar update requires a signature from every share")]
    Count,
    #[error("missing signature for share {0}")]
    Missing(u16),
}

/// `InsertUnanimousSignatures`: one signature per share, in share order,
/// into the request. Every scriptSig is emptied: the fee inputs were signed
/// (if at all) over the payload before the insert (`:1231-1232`), so the
/// funder signs them again on the result.
pub fn combine(
    request: &SpecialTx,
    checked: &Checked,
    mn: &SharedMn,
    sigs: &BTreeMap<u16, CompactSignature>,
) -> Result<SpecialTx, CombineError> {
    if sigs.len() != mn.shares.len() {
        return Err(CombineError::Count);
    }
    let ordered = (0..mn.shares.len())
        .map(|i| {
            let i = u16::try_from(i).unwrap_or(u16::MAX);
            sigs.get(&i).copied().ok_or(CombineError::Missing(i))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let payload = ProUpSharedRegTx {
        sigs: ordered,
        ..checked.payload.clone()
    };
    let mut tx = request.clone();
    for input in &mut tx.input {
        input.script_sig = ScriptBuf::new();
    }
    tx.payload = payload_bytes(&payload);
    Ok(tx)
}
