//! An asset unlock paying the wallet: the Core side of every move out of
//! Platform (Shielded or the Platform addresses to the Dash wallet, an
//! identity's withdrawal). Platform signs it and Core relays it; it has no
//! inputs, so no InstantSend lock settles it and it reads unconfirmed until
//! a block mines it (#1967). Abandon is never offered while a block may
//! still mine it, across a restart too; once mined, its row confirms and the
//! history change is announced to every open view.

use dashcore::blockdata::transaction::special_transaction::asset_unlock::qualified_asset_unlock::AssetUnlockPayload;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::request_info::AssetUnlockRequestInfo;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::unqualified_asset_unlock::AssetUnlockBasePayload;
use dashcore::blockdata::transaction::special_transaction::{TransactionPayload, TransactionType};
use dashcore::bls_sig_utils::BLSSignature;
use dashcore::{QuorumHash, ScriptBuf, TxOut};

use super::*;

const UNLOCKED: u64 = 349_999_810;
/// The request height Platform signed the unlock at.
const REQUESTED: u32 = BIRTH + 5;

fn asset_unlock(to: &Address) -> Transaction {
    signed_unlock(to, 1, REQUESTED, 0)
}

/// An unlock of payload `version`, signed for `request_height` (`sig`: the
/// quorum's signature, which differs between signings).
fn signed_unlock(to: &Address, version: u8, request_height: u32, sig: u8) -> Transaction {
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
                    version,
                    index: 42,
                    fee: 1_000,
                },
                request_info: AssetUnlockRequestInfo {
                    request_height,
                    quorum_hash: QuorumHash::all_zeros(),
                },
                quorum_sig: BLSSignature::from([sig; 96]),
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

/// Past its expiry window no block can mine a version 1 unlock (Platform
/// signs the withdrawal again, under another txid): Abandon is offered for
/// it as for any payment.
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

/// A version 2 unlock keeps its txid when Platform signs the withdrawal
/// again after its request expires: past the window it may still mine, so
/// Abandon stays refused, and the instance signed again confirms its row.
#[test]
fn a_stable_txid_asset_unlock_offers_no_abandon_past_its_expiry_window() {
    let (_dir, engine, session, id) = engine_wallet();
    let to = receive_address(&engine, &session, id);
    let version = AssetUnlockPayload::STABLE_TXID_VERSION;
    let tx = signed_unlock(&to, version, REQUESTED, 0);
    let txid = tx.txid();
    mempool(&engine, &session, id, &tx);

    mined(&engine, &session, id, REQUESTED + 48, vec![unrelated(1)]);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(
        !can_abandon(&engine, &session, id, txid),
        "Abandon offered on a stable-txid unlock past its first request's window"
    );

    // Platform signs it again for a later request: the same txid, another
    // instance, which the wallet keeps only the first of.
    let resigned = signed_unlock(&to, version, REQUESTED + 50, 7);
    assert_eq!(resigned.txid(), txid, "signed again under the same txid");
    assert_ne!(resigned.instance_hash(), tx.instance_hash());
    relay(&engine, &session, id, &resigned);
    mined(&engine, &session, id, REQUESTED + 49, vec![unrelated(2)]);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid), "signed again");

    let session = reopen(&engine, session);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid), "after a reopen");

    mined(&engine, &session, id, REQUESTED + 52, vec![resigned]);
    assert_ne!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid));
}

/// An unlock whose payload the decoder keeps as raw bytes (a layout this
/// build doesn't know) is still an unlock by its type: its request height is
/// unknown, so Abandon stays refused, across a reopen too.
#[test]
fn an_asset_unlock_whose_payload_stays_raw_offers_no_abandon_across_a_reopen() {
    use dashcore::consensus::encode::serialize;
    let (_dir, engine, session, id) = engine_wallet();
    let to = receive_address(&engine, &session, id);
    let mut tx = asset_unlock(&to);
    let mut bytes = serialize(tx.special_transaction_payload.as_ref().unwrap());
    bytes.push(0);
    tx.special_transaction_payload = Some(TransactionPayload::RawPayloadType(
        TransactionType::AssetUnlock.to_u16(),
        bytes,
    ));
    assert_eq!(tx.tx_type(), TransactionType::AssetUnlock);
    let txid = tx.txid();
    mempool(&engine, &session, id, &tx);

    mined(&engine, &session, id, REQUESTED + 48, vec![unrelated(1)]);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(
        !can_abandon(&engine, &session, id, txid),
        "Abandon offered on an unlock of unknown request height"
    );

    let session = reopen(&engine, session);
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
    assert!(!can_abandon(&engine, &session, id, txid), "after a reopen");
}

/// Offered past its window, an Abandon is held before the lock that applies
/// it while a rollback brings the tip back inside the window: the abandon
/// checks again under that lock and refuses.
#[test]
fn an_abandon_refuses_an_unlock_a_rollback_made_minable_since_the_offer() {
    use platform_wallet::key_wallet_manager::WalletInterface;
    let (_dir, engine, session, id) = engine_wallet();
    let to = receive_address(&engine, &session, id);
    let tx = asset_unlock(&to);
    let txid = tx.txid();
    mempool(&engine, &session, id, &tx);
    mined(&engine, &session, id, REQUESTED + 48, vec![unrelated(1)]);
    assert!(can_abandon(&engine, &session, id, txid), "past its window");
    super::own_spend_disk_tests::start_offline_spv(&engine, &session);

    let pause = Arc::new(crate::coins::TestPause::default());
    *session.hub.pause_abandon.lock().unwrap() = Some(Arc::clone(&pause));
    let abandoning = {
        let s = Arc::clone(&session);
        session
            .rt
            .spawn(async move { s.abandon_transaction(id, txid).await })
    };
    assert!(
        pause.wait_reached(std::time::Duration::from_secs(60)),
        "the abandon reached its lock"
    );
    deliver(&engine, &session, id, |wm| {
        Box::pin(async move {
            wm.truncate_above(REQUESTED + 40).unwrap();
        })
    });
    pause.release.notify_one();
    let outcome = engine.block_on(abandoning).unwrap();
    assert!(
        matches!(
            outcome,
            Err(crate::EngineError::TxActionRefused(
                crate::tx_actions::TxActionRefusal::InMempool
            ))
        ),
        "{outcome:?}"
    );
    assert_eq!(status_of(&engine, &session, id), TxStatusKind::Unconfirmed);
}
