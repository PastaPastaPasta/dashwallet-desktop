//! An asset unlock paying the wallet: the Core side of every move out of
//! Platform (Shielded or the Platform addresses to the Dash wallet, an
//! identity's withdrawal). Platform signs it and Core relays it; it has no
//! inputs, so no InstantSend lock settles it and it reads unconfirmed until
//! a block mines it (#1967). Abandon is never offered while a block may
//! still mine it, across a restart too; once mined, its row confirms and the
//! history change is announced to every open view.

use dashcore::blockdata::transaction::special_transaction::TransactionPayload;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::qualified_asset_unlock::AssetUnlockPayload;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::request_info::AssetUnlockRequestInfo;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::unqualified_asset_unlock::AssetUnlockBasePayload;
use dashcore::bls_sig_utils::BLSSignature;
use dashcore::{QuorumHash, ScriptBuf, TxOut};

use super::*;

const UNLOCKED: u64 = 349_999_810;
/// The request height Platform signed the unlock at.
const REQUESTED: u32 = BIRTH + 5;

fn asset_unlock(to: &Address) -> Transaction {
    Transaction {
        version: 3,
        lock_time: 0,
        input: Vec::new(),
        output: vec![TxOut {
            value: UNLOCKED,
            script_pubkey: to.script_pubkey(),
        }],
        special_transaction_payload: Some(TransactionPayload::AssetUnlockPayloadType(
            AssetUnlockPayload {
                base: AssetUnlockBasePayload {
                    version: 1,
                    index: 42,
                    fee: 1_000,
                },
                request_info: AssetUnlockRequestInfo {
                    request_height: REQUESTED,
                    quorum_hash: QuorumHash::all_zeros(),
                },
                quorum_sig: BLSSignature::from([0u8; 96]),
            },
        )),
    }
}

/// A transaction of someone else's, to carry a block that moves the tip.
fn unrelated(n: u8) -> Transaction {
    Transaction {
        version: 2,
        lock_time: 0,
        input: vec![TxIn {
            previous_output: OutPoint::new(Txid::from_byte_array([n; 32]), 0),
            ..Default::default()
        }],
        output: vec![TxOut {
            value: 1_000,
            script_pubkey: ScriptBuf::new(),
        }],
        special_transaction_payload: None,
    }
}

fn status_of(engine: &Engine, session: &Arc<NetworkSession>, id: WalletId) -> TxStatusKind {
    let rows = rows(engine, session, id);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0].3, UNLOCKED as i64);
    rows[0].1
}

fn can_abandon(engine: &Engine, session: &Arc<NetworkSession>, id: WalletId, txid: Txid) -> bool {
    engine
        .block_on(session.tx_detail_extras(id, txid))
        .unwrap()
        .can_abandon
}

/// Relayed, it reads unconfirmed and Abandon is not offered, before and
/// after a restart. Mined, it reads confirmed: the history change names it,
/// and a restart keeps it confirmed with no Abandon.
#[test]
fn an_asset_unlock_offers_no_abandon_while_it_waits_and_confirms_with_its_block() {
    let (_dir, engine, session, id, recorder) = engine_wallet_recorded();
    let to = receive_address(&engine, &session, id);
    let tx = asset_unlock(&to);
    let txid = tx.txid();

    mempool(&engine, &session, id, &tx);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(
        !can_abandon(&engine, &session, id, txid),
        "Abandon offered on an asset unlock a block may still mine"
    );

    let session = reopen(&engine, session);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid), "after a restart");

    let from = recorder.len();
    mined(&engine, &session, id, REQUESTED + 1, vec![tx]);
    assert_ne!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid));
    assert!(
        recorder.wait_for(from, |e| matches!(
            e,
            crate::EngineEvent::HistoryChanged { wallet_id, txids, .. }
                if *wallet_id == id && (txids.is_empty() || txids.contains(&txid))
        )),
        "the block's history change names the unlock"
    );

    let session = reopen(&engine, session);
    assert_ne!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(
        !can_abandon(&engine, &session, id, txid),
        "mined, after a restart"
    );
}

/// Past its expiry window no block can mine it (Platform signs the
/// withdrawal again): Abandon is offered for it as for any payment.
#[test]
fn an_asset_unlock_past_its_expiry_window_offers_abandon() {
    let (_dir, engine, session, id) = engine_wallet();
    let to = receive_address(&engine, &session, id);
    let tx = asset_unlock(&to);
    let txid = tx.txid();
    mempool(&engine, &session, id, &tx);

    // The last block that may mine it.
    mined(&engine, &session, id, REQUESTED + 47, vec![unrelated(1)]);
    assert!(!can_abandon(&engine, &session, id, txid));
    mined(&engine, &session, id, REQUESTED + 48, vec![unrelated(2)]);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(can_abandon(&engine, &session, id, txid));
}
