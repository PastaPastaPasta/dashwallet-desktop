//! Spending unconfirmed funds (owner ruling 2026-12-12, QT-065): an
//! ordinary payment's automatic selection spends confirmed, InstantSend-
//! locked and trusted coins first, then the wallet's own unconfirmed coins
//! (an asset unlock from its unshield or withdrawal, change of its own
//! unconfirmed payments), then unconfirmed coins received from others. The
//! "Spend unconfirmed funds" setting off spends only confirmed or
//! InstantSend-locked coins automatically. Every hold stays, and a payment
//! whose unconfirmed ancestors exceed the mempool's chain limits is refused
//! before it is signed. Driven through the production wallet manager, store
//! and draft.

use std::collections::BTreeSet;
use std::sync::Arc;

use dashcore::blockdata::transaction::special_transaction::TransactionPayload;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::qualified_asset_unlock::AssetUnlockPayload;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::request_info::AssetUnlockRequestInfo;
use dashcore::blockdata::transaction::special_transaction::asset_unlock::unqualified_asset_unlock::AssetUnlockBasePayload;
use dashcore::bls_sig_utils::BLSSignature;
use dashcore::{Address, OutPoint, QuorumHash, Transaction, TxOut, Txid};

use super::own_spend_disk_tests::{
    Accept, COIN, FUNDED_AT, abandon, fresh_address, funding, prepare, wait_stored,
};
use super::{BIRTH, balances, engine_wallet, instant_lock, mempool, mined, reopen, rows};
use crate::history::TxStatusKind;
use crate::send::{CoinSource, FeeMode, SendFailure};
use crate::session::NetworkSession;
use crate::{Engine, EngineError, WalletId};

/// What the unshield brings to the Dash wallet.
const UNLOCKED: u64 = 28_196_545;
/// The request height Platform signed the unlock at.
const REQUESTED: u32 = BIRTH + 5;
/// The owner's payment.
const PAY: u64 = 2_000_000;

/// A version 1 asset unlock of `value` to `to`: no inputs, so no
/// InstantSend lock settles it here and it reads unconfirmed until mined.
fn unlock(to: &Address, value: u64, index: u64) -> Transaction {
    Transaction {
        version: 3,
        lock_time: 0,
        input: Vec::new(),
        output: vec![TxOut {
            value,
            script_pubkey: to.script_pubkey(),
        }],
        special_transaction_payload: Some(TransactionPayload::AssetUnlockPayloadType(
            AssetUnlockPayload {
                base: AssetUnlockBasePayload {
                    version: 1,
                    index,
                    fee: 190,
                },
                request_info: AssetUnlockRequestInfo {
                    request_height: REQUESTED,
                    quorum_hash: QuorumHash::all_zeros(),
                },
                quorum_sig: BLSSignature::from([0; 96]),
            },
        )),
    }
}

/// A wallet past its birth whose only coin is an unshield of [`UNLOCKED`]
/// still in the mempool; returns the unlock.
fn wallet_with_pending_unshield() -> (
    tempfile::TempDir,
    Engine,
    Arc<NetworkSession>,
    WalletId,
    Transaction,
) {
    let (dir, engine, session, id) = engine_wallet();
    mined(
        &engine,
        &session,
        id,
        FUNDED_AT,
        vec![super::own_spend_disk_tests::foreign()],
    );
    let to = fresh_address(&engine, &session, id);
    let tx = unlock(&to, UNLOCKED, 42);
    mempool(&engine, &session, id, &tx);
    let b = balances(&session, id);
    assert_eq!((b.confirmed, b.unconfirmed), (0, UNLOCKED), "{b:?}");
    (dir, engine, session, id, tx)
}

fn max(engine: &Engine, session: &Arc<NetworkSession>, id: WalletId) -> u64 {
    engine
        .block_on(session.max_spendable(id, CoinSource::Any, FeeMode::PerKb(1000)))
        .unwrap()
}

fn set_spend_unconfirmed(engine: &Engine, session: &Arc<NetworkSession>, on: bool) {
    engine
        .block_on(session.set_spend_unconfirmed_change(on))
        .unwrap();
}

/// The inputs of a payment of `amount` prepared automatically, or the
/// refusal.
fn auto_inputs(
    engine: &Engine,
    session: &Arc<NetworkSession>,
    id: WalletId,
    amount: u64,
) -> Result<BTreeSet<OutPoint>, EngineError> {
    let (_draft, prepared) = prepare(
        engine,
        session,
        id,
        CoinSource::Any,
        amount,
        false,
        &Arc::new(Accept::default()),
    );
    prepared.map(|p| (p.summary().inputs.iter()).map(|i| i.outpoint).collect())
}

/// Prepares and broadcasts a payment of `amount` from `source`, then
/// relays it back as dash-spv would; returns it.
fn send_relayed(
    engine: &Engine,
    session: &Arc<NetworkSession>,
    id: WalletId,
    source: CoinSource,
    amount: u64,
) -> Transaction {
    let tx = super::own_spend_disk_tests::send(engine, session, id, source, amount, false);
    mempool(engine, session, id, &tx);
    wait_stored(session, id, &[tx.txid()]);
    tx
}

fn status(
    engine: &Engine,
    session: &Arc<NetworkSession>,
    id: WalletId,
    txid: Txid,
) -> TxStatusKind {
    let txid = txid.to_string();
    rows(engine, session, id)
        .into_iter()
        .find(|r| r.0 == txid)
        .map(|r| r.1)
        .expect("a history row")
}

fn is_balance_refusal(r: &Result<BTreeSet<OutPoint>, EngineError>) -> bool {
    matches!(
        r,
        Err(EngineError::Send(
            SendFailure::AmountExceedsBalance { .. }
                | SendFailure::AmountWithFeeExceedsBalance { .. }
        ))
    )
}

/// The owner's case: the wallet's only Dash is an unshield the network has
/// not mined yet. "Max" and the From balance count it, and a payment from
/// it builds, signs and is counted once.
#[test]
fn a_wallet_whose_only_coin_is_an_unconfirmed_unshield_can_send() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let coin = OutPoint::new(unshield.txid(), 0);
    assert_eq!(
        max(&engine, &session, id),
        UNLOCKED,
        "Max counts the unshield"
    );
    let inputs = auto_inputs(&engine, &session, id, PAY);
    assert_eq!(
        inputs.as_ref().ok(),
        Some(&BTreeSet::from([coin])),
        "{inputs:?}"
    );

    let sent = send_relayed(&engine, &session, id, CoinSource::Any, PAY);
    let fee = UNLOCKED - sent.output.iter().map(|o| o.value).sum::<u64>();
    let b = balances(&session, id);
    assert_eq!(b.total, UNLOCKED - PAY - fee, "counted once: {b:?}");
    assert_eq!(
        status(&engine, &session, id, sent.txid()),
        TxStatusKind::Unconfirmed
    );

    // The parent mines, then the child: both confirm, nothing counts twice.
    mined(&engine, &session, id, REQUESTED + 1, vec![unshield]);
    mined(&engine, &session, id, REQUESTED + 2, vec![sent.clone()]);
    let b = balances(&session, id);
    assert_eq!((b.total, b.unconfirmed), (UNLOCKED - PAY - fee, 0), "{b:?}");
    assert_ne!(
        status(&engine, &session, id, sent.txid()),
        TxStatusKind::Unconfirmed
    );
}

/// "Spend unconfirmed funds" off: automatic selection spends confirmed or
/// InstantSend-locked coins only (today's behaviour with the setting off),
/// and coin control may still pick the coin by hand, as it always could.
#[test]
fn with_the_setting_off_an_unconfirmed_unshield_waits_for_its_block() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    set_spend_unconfirmed(&engine, &session, false);
    assert_eq!(max(&engine, &session, id), 0);
    let refused = auto_inputs(&engine, &session, id, PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");
    let coin = OutPoint::new(unshield.txid(), 0);
    assert!(super::own_spend_disk_tests::spendable_for(
        &engine, &session, id, coin, PAY
    ));

    set_spend_unconfirmed(&engine, &session, true);
    assert_eq!(max(&engine, &session, id), UNLOCKED);
}

/// Trusted coins go first; then the wallet's own unconfirmed coins; coins
/// received from others last, even where one of them alone would cover
/// the payment.
#[test]
fn automatic_selection_reaches_for_trusted_then_own_then_received() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let trusted = funding(11, &[fresh_address(&engine, &session, id)], COIN / 10);
    mempool(&engine, &session, id, &trusted);
    instant_lock(&engine, &session, id, &trusted);
    let received = funding(12, &[fresh_address(&engine, &session, id)], 10 * COIN);
    mempool(&engine, &session, id, &received);
    let (t, u, r) = (
        OutPoint::new(trusted.txid(), 0),
        OutPoint::new(unshield.txid(), 0),
        OutPoint::new(received.txid(), 0),
    );
    assert_eq!(max(&engine, &session, id), COIN / 10 + UNLOCKED + 10 * COIN);

    let small = auto_inputs(&engine, &session, id, PAY).unwrap();
    assert_eq!(small, BTreeSet::from([t]), "trusted alone covers it");
    let mid = auto_inputs(&engine, &session, id, COIN / 10 + PAY).unwrap();
    assert!(
        mid.contains(&u) && !mid.contains(&r),
        "then the unshield, not the payment received: {mid:?}"
    );
    let large = auto_inputs(&engine, &session, id, 2 * COIN).unwrap();
    assert!(large.contains(&r), "the received payment last: {large:?}");

    set_spend_unconfirmed(&engine, &session, false);
    assert_eq!(max(&engine, &session, id), COIN / 10);
    let refused = auto_inputs(&engine, &session, id, COIN / 10 + PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");
}

/// A held coin stays held: a user lock and a pending payment's reservation
/// keep the unconfirmed unshield out of automatic selection and Max.
#[test]
fn a_locked_or_reserved_unconfirmed_coin_is_not_spent() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let coin = OutPoint::new(unshield.txid(), 0);
    engine
        .block_on(session.lock_outpoints(id, vec![coin]))
        .unwrap();
    assert_eq!(max(&engine, &session, id), 0, "user-locked");
    let refused = auto_inputs(&engine, &session, id, PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");
    engine
        .block_on(session.unlock_outpoints(id, vec![coin]))
        .unwrap();

    let (_held_draft, held) = prepare(
        &engine,
        &session,
        id,
        CoinSource::Any,
        PAY,
        false,
        &Arc::new(Accept::default()),
    );
    let held = held.unwrap();
    assert_eq!(
        max(&engine, &session, id),
        0,
        "reserved by a prepared payment"
    );
    let refused = auto_inputs(&engine, &session, id, PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");
    drop(held);
}

/// The parent never mines: once its expiry window passes, a version 1
/// unlock can be abandoned, and its abandon takes the payment built on it
/// along. The payment's other coin comes back (after its rescan), the
/// history says Abandoned, and no balance counts the unlock or the
/// payment's change.
#[test]
fn a_payment_on_an_expired_unshield_is_abandoned_with_it_and_frees_its_other_coin() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let trusted = funding(11, &[fresh_address(&engine, &session, id)], COIN / 10);
    mempool(&engine, &session, id, &trusted);
    instant_lock(&engine, &session, id, &trusted);
    let other = OutPoint::new(trusted.txid(), 0);
    let child = send_relayed(&engine, &session, id, CoinSource::Any, UNLOCKED + PAY);
    let spent: BTreeSet<OutPoint> = child.input.iter().map(|i| i.previous_output).collect();
    assert_eq!(
        spent,
        BTreeSet::from([other, OutPoint::new(unshield.txid(), 0)])
    );

    mined(
        &engine,
        &session,
        id,
        REQUESTED + 48,
        vec![super::own_spend_disk_tests::foreign()],
    );
    abandon(&engine, &session, id, unshield.txid());
    assert_eq!(
        status(&engine, &session, id, child.txid()),
        TxStatusKind::Abandoned
    );
    let b = balances(&session, id);
    assert_eq!(b.unconfirmed, 0, "neither the unlock nor the change: {b:?}");
    let held: BTreeSet<OutPoint> = super::own_spend_disk_tests::coins(&engine, &session, id)
        .into_iter()
        .map(|c| c.0)
        .collect();
    assert!(
        held.contains(&other) || session.hub.rescan_held(&id).contains(&other),
        "the payment's other coin is back or waiting for its rescan: {held:?}"
    );
    assert!(!held.contains(&OutPoint::new(unshield.txid(), 0)));
}

/// A restart between the payment and its parent's block: the payment stays
/// pending and the unshield stays spent (never offered twice). The change
/// is withheld after the restart (#818's insurance: no evidence holds the
/// unshield spent until a block or a lock does), shown as pending, and
/// offered once the parent and the payment mine.
#[test]
fn a_restart_before_the_unshield_mines_keeps_the_payment_and_its_coin_spent() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let sent = send_relayed(&engine, &session, id, CoinSource::Any, PAY);
    let change = max(&engine, &session, id);
    assert!(
        change > 0 && change < UNLOCKED - PAY,
        "the change: {change}"
    );
    let session = reopen(&engine, session);
    assert_eq!(
        status(&engine, &session, id, sent.txid()),
        TxStatusKind::Unconfirmed
    );
    let b = balances(&session, id);
    assert_eq!(
        (b.total, b.withheld),
        (0, change),
        "withheld, shown as pending: {b:?}"
    );
    assert_eq!(max(&engine, &session, id), 0);
    let refused = auto_inputs(&engine, &session, id, PAY);
    assert!(
        is_balance_refusal(&refused),
        "the unshield is not offered again: {refused:?}"
    );

    mined(&engine, &session, id, REQUESTED + 1, vec![unshield, sent]);
    assert_eq!(max(&engine, &session, id), change);
    assert_eq!(balances(&session, id).total, change);
}

/// A rescan from the birth between the payment and its parent's block: the
/// scan finds the blocks again and peers relay both transactions again;
/// the payment stays pending, the unshield is never offered twice and
/// nothing counts twice. Then both mine.
#[test]
fn a_rescan_before_the_unshield_mines_keeps_the_payment_and_its_coin_spent() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let sent = send_relayed(&engine, &session, id, CoinSource::Any, PAY);
    let change = max(&engine, &session, id);
    let s = Arc::clone(&session);
    engine
        .block_on(
            session.on_runtime(async move { s.start_rescan(vec![id], BIRTH, |_| BIRTH).await }),
        )
        .unwrap();
    mined(
        &engine,
        &session,
        id,
        FUNDED_AT,
        vec![super::own_spend_disk_tests::foreign()],
    );
    super::relay(&engine, &session, id, &unshield);
    super::relay(&engine, &session, id, &sent);
    let b = balances(&session, id);
    assert!(b.total <= change, "never more than the change: {b:?}");
    assert_eq!(
        status(&engine, &session, id, sent.txid()),
        TxStatusKind::Unconfirmed
    );
    let refused = auto_inputs(&engine, &session, id, UNLOCKED - PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");

    mined(&engine, &session, id, REQUESTED + 1, vec![unshield, sent]);
    assert_eq!(balances(&session, id).total, change);
    assert_eq!(max(&engine, &session, id), change);
}

/// Past its expiry window no block can mine a version 1 unlock: its coin
/// is no longer offered (it could only fund a payment that never
/// confirms), and Abandon is offered for it. A version 2 unlock keeps its
/// txid when Platform signs it again, so its coin stays offered.
#[test]
fn an_unshield_past_its_expiry_window_is_no_longer_offered() {
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    mined(
        &engine,
        &session,
        id,
        REQUESTED + 47,
        vec![super::own_spend_disk_tests::foreign()],
    );
    assert_eq!(
        max(&engine, &session, id),
        UNLOCKED,
        "the last block that may mine it"
    );
    mined(
        &engine,
        &session,
        id,
        REQUESTED + 48,
        vec![super::own_spend_disk_tests::foreign()],
    );
    assert_eq!(max(&engine, &session, id), 0);
    let refused = auto_inputs(&engine, &session, id, PAY);
    assert!(is_balance_refusal(&refused), "{refused:?}");
    assert!(
        engine
            .block_on(session.tx_detail_extras(id, unshield.txid()))
            .unwrap()
            .can_abandon
    );

    let mut stable = unlock(&fresh_address(&engine, &session, id), UNLOCKED, 43);
    if let Some(TransactionPayload::AssetUnlockPayloadType(p)) =
        &mut stable.special_transaction_payload
    {
        p.base.version = AssetUnlockPayload::STABLE_TXID_VERSION;
    }
    mempool(&engine, &session, id, &stable);
    assert_eq!(
        max(&engine, &session, id),
        UNLOCKED,
        "a version 2 unlock still may mine"
    );
}

/// A payment received from someone else, spent before it mined, whose
/// sender's rival spend of the same coin mines instead and pays the wallet
/// too, so the wallet sees it: the received payment and the wallet's
/// payment built on it can never confirm, and both rows go, as every spend
/// a mined rival beats does (`a_conflicting_spend_seen_mid_sync_is_dropped_
/// when_its_rival_is_mined`). The other coin the wallet's payment spent is
/// back and offered, and the balance counts exactly the rival's payment and
/// that coin.
#[test]
fn a_payment_on_a_received_coin_its_sender_replaced_frees_its_other_coin() {
    let (_dir, engine, session, id, trusted, received, child) = received_then_spent();
    let other = OutPoint::new(trusted.txid(), 0);

    // The sender spends the same coin again, paying the wallet half.
    let rival = funding(12, &[fresh_address(&engine, &session, id)], COIN / 2);
    assert_ne!(rival.txid(), received.txid());
    mined(&engine, &session, id, FUNDED_AT + 1, vec![rival.clone()]);

    let ids: Vec<String> = rows(&engine, &session, id)
        .into_iter()
        .map(|r| r.0)
        .collect();
    assert!(!ids.contains(&child.txid().to_string()), "{ids:?}");
    assert!(!ids.contains(&received.txid().to_string()), "{ids:?}");
    let held: BTreeSet<OutPoint> = super::own_spend_disk_tests::coins(&engine, &session, id)
        .into_iter()
        .map(|c| c.0)
        .collect();
    assert_eq!(
        held,
        BTreeSet::from([other, OutPoint::new(rival.txid(), 0)])
    );
    assert_eq!(balances(&session, id).total, COIN / 10 + COIN / 2);
    assert_eq!(max(&engine, &session, id), COIN / 10 + COIN / 2);
}

/// The same, but the sender's rival pays only the sender: the wallet never
/// sees it (its filters match the wallet's scripts only), so the received
/// payment and the payment built on it stay pending, and the other coin the
/// payment spent stays spent, until the user abandons the payment. Then the
/// coin comes back (after its rescan) and the payment's change goes.
#[test]
fn a_payment_on_a_received_coin_replaced_out_of_sight_waits_for_an_abandon() {
    let (_dir, engine, session, id, trusted, received, child) = received_then_spent();
    let other = OutPoint::new(trusted.txid(), 0);
    // The sender's rival pays only the sender: its block matches none of
    // the wallet's filters, so the wallet is never handed it. Blocks go by.
    for h in 1..=6u8 {
        let unrelated = Transaction {
            output: vec![TxOut {
                value: COIN,
                script_pubkey: super::elsewhere(),
            }],
            ..funding(100 + h, &[], 0)
        };
        mined(
            &engine,
            &session,
            id,
            FUNDED_AT + u32::from(h),
            vec![unrelated],
        );
    }
    for tx in [&received, &child] {
        assert_eq!(
            status(&engine, &session, id, tx.txid()),
            TxStatusKind::Unconfirmed
        );
    }
    // Its change is still offered: a payment built on it would wait with it.
    let own = super::own_spend_disk_tests::own_scripts(&engine, &session, id);
    let change = super::own_spend_disk_tests::change_of(&child, &own);
    let offered = auto_inputs(&engine, &session, id, PAY).unwrap();
    assert_eq!(offered, BTreeSet::from([change]));

    abandon(&engine, &session, id, child.txid());
    assert_eq!(
        status(&engine, &session, id, child.txid()),
        TxStatusKind::Abandoned
    );
    let held: BTreeSet<OutPoint> = super::own_spend_disk_tests::coins(&engine, &session, id)
        .into_iter()
        .map(|c| c.0)
        .collect();
    assert!(
        held.contains(&other) || session.hub.rescan_held(&id).contains(&other),
        "the payment's other coin is back or waiting for its rescan: {held:?}"
    );
    assert!(
        !held.iter().any(|o| o.txid == child.txid()),
        "its change is gone"
    );
}

/// A wallet with a trusted coin of 0.1 DASH and an unconfirmed payment of 1
/// DASH received from someone else, then its own payment of 1.02 DASH
/// spending both; returns them.
#[allow(clippy::type_complexity)]
fn received_then_spent() -> (
    tempfile::TempDir,
    Engine,
    Arc<NetworkSession>,
    WalletId,
    Transaction,
    Transaction,
    Transaction,
) {
    let (dir, engine, session, id) = engine_wallet();
    mined(
        &engine,
        &session,
        id,
        FUNDED_AT,
        vec![super::own_spend_disk_tests::foreign()],
    );
    let trusted = funding(11, &[fresh_address(&engine, &session, id)], COIN / 10);
    mempool(&engine, &session, id, &trusted);
    instant_lock(&engine, &session, id, &trusted);
    let received = funding(12, &[fresh_address(&engine, &session, id)], COIN);
    mempool(&engine, &session, id, &received);
    let child = send_relayed(&engine, &session, id, CoinSource::Any, COIN + PAY);
    let spent: BTreeSet<OutPoint> = child.input.iter().map(|i| i.previous_output).collect();
    assert_eq!(
        spent,
        BTreeSet::from([
            OutPoint::new(trusted.txid(), 0),
            OutPoint::new(received.txid(), 0)
        ])
    );
    (dir, engine, session, id, trusted, received, child)
}

/// The wallet's own payments, each spending the last one's change while
/// the unshield they all descend from waits for its block: 24 of them make
/// 25 unmined transactions, the mempool's limit. The next payment would
/// make a 26th: automatic selection, Max and coin control all refuse it
/// before it is signed. Once the unshield mines, it builds.
#[test]
fn a_payment_past_the_mempool_chain_limit_is_refused_until_a_block() {
    const SMALL: u64 = 100_000;
    let (_dir, engine, session, id, unshield) = wallet_with_pending_unshield();
    let own = super::own_spend_disk_tests::own_scripts(&engine, &session, id);
    let mut last = unshield.clone();
    for _ in 0..crate::send::chain::ANCESTOR_LIMIT - 1 {
        last = send_relayed(&engine, &session, id, CoinSource::Any, SMALL);
    }
    let change = super::own_spend_disk_tests::change_of(&last, &own);

    assert_eq!(max(&engine, &session, id), 0, "Max leaves the change out");
    let refused = auto_inputs(&engine, &session, id, SMALL);
    assert!(
        matches!(
            refused,
            Err(EngineError::Send(SendFailure::TooLongMempoolChain))
        ),
        "{refused:?}"
    );
    let (_draft, chosen) = prepare(
        &engine,
        &session,
        id,
        CoinSource::Outpoints(vec![change]),
        SMALL,
        false,
        &Arc::new(Accept::default()),
    );
    assert!(
        matches!(
            chosen.as_ref().err(),
            Some(EngineError::Send(SendFailure::TooLongMempoolChain))
        ),
        "coin control: {:?}",
        chosen.err()
    );

    mined(&engine, &session, id, REQUESTED + 1, vec![unshield]);
    assert!(max(&engine, &session, id) > 0);
    let inputs = auto_inputs(&engine, &session, id, SMALL).unwrap();
    assert_eq!(inputs, BTreeSet::from([change]));
}
