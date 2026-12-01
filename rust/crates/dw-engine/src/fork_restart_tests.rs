//! #1219: a payment with change mined in a block a reorg then disconnects,
//! with the new chain not holding the payment. key-wallet drops the payment
//! and its change in memory, but the wallet store keeps the payment's record
//! in the replaced block and its change unspent. The engine's store marks
//! such records before it commits the truncation (`crate::fork_marks`), so
//! after a restart the payment loads out of a block and its change is
//! withheld, neither counted nor offered, until a block holds it again.

use std::collections::BTreeSet;
use std::sync::Arc;

use dashcore::{OutPoint, Transaction};

use super::own_spend_disk_tests::{
    COIN, FUNDED_AT, TIP, change_of, eventually, foreign, fresh_address, funding, own_scripts,
    send, spendable_for, wait_stored,
};
use super::{balances, engine_wallet, mempool, mined, reopen, rows};
use crate::history::TxStatusKind;
use crate::send::CoinSource;
use crate::session::NetworkSession;
use crate::{Engine, WalletId};

struct Fx {
    _dir: tempfile::TempDir,
    engine: Engine,
    session: Arc<NetworkSession>,
    id: WalletId,
    funded: Transaction,
    p: Transaction,
    change: OutPoint,
}

impl Fx {
    fn reopen(mut self) -> Self {
        self.session = reopen(&self.engine, self.session);
        self
    }

    fn offered(&self) -> bool {
        let half = self.change_value() / 2;
        spendable_for(&self.engine, &self.session, self.id, self.change, half)
    }

    fn total(&self) -> u64 {
        balances(&self.session, self.id).total
    }

    fn change_value(&self) -> u64 {
        self.p.output[self.change.vout as usize].value
    }

    fn status(&self) -> Option<TxStatusKind> {
        let txid = self.p.txid().to_string();
        (rows(&self.engine, &self.session, self.id).into_iter())
            .find(|r| r.0 == txid)
            .map(|r| r.1)
    }

    fn marked(&self) -> bool {
        let appdb = Arc::clone(&self.session.live().unwrap().appdb);
        crate::fork_marks::load(&appdb, self.id)
            .unwrap()
            .contains_key(&self.p.txid())
    }

    /// The block the history names for the payment.
    fn block(&self) -> Option<dashcore::BlockHash> {
        (self.session.hub.history).read_wallet(&self.id, |h| {
            (h.txs.get(&self.p.txid()))
                .and_then(|e| e.context.block_info())
                .map(|b| b.block_hash())
        })
    }

    /// The SPV header chain holds `block` at `TIP + 1`, and the balances
    /// are read again.
    fn header_at_payment(&self, block: dashcore::BlockHash) {
        super::own_spend_disk_tests::header_chain(&self.session, &[(TIP + 1, block)]);
        self.engine.block_on(self.session.reread_balances(self.id));
    }

    fn assert_change_counted(&self, state: &str) {
        assert_eq!(self.total(), self.change_value(), "{state}: counted");
        assert!(self.offered(), "{state}: offered");
        assert!(
            matches!(
                self.status(),
                Some(TxStatusKind::Confirming | TxStatusKind::Confirmed)
            ),
            "{state}: the payment lists in its block: {:?}",
            self.status()
        );
    }

    /// A fork truncated the chain to `height`, and the hub heard it.
    fn truncate(&self, height: u32) {
        super::deliver(&self.engine, &self.session, self.id, move |wm| {
            Box::pin(async move {
                use platform_wallet::key_wallet_manager::WalletInterface;
                wm.truncate_above(height).unwrap();
            })
        });
    }

    /// The change is not counted, not offered, and the payment lists out
    /// of a block.
    fn assert_change_withheld(&self, state: &str) {
        assert!(!self.offered(), "{state}: the change is offered");
        assert_eq!(self.total(), 0, "{state}: the change is counted");
        assert_eq!(
            self.status(),
            Some(TxStatusKind::Unconfirmed),
            "{state}: the payment lists out of a block"
        );
    }
}

/// The wallet's one coin A, funded at [`FUNDED_AT`]; a payment P from it
/// with change, mined at `TIP + 1` and stored; then a fork truncates the
/// chain to [`TIP`], and the new chain does not hold P.
fn forked_out() -> Fx {
    let (dir, engine, session, id) = engine_wallet();
    let to = fresh_address(&engine, &session, id);
    let funded = funding(9, std::slice::from_ref(&to), COIN);
    mined(&engine, &session, id, FUNDED_AT, vec![funded.clone()]);
    mined(&engine, &session, id, TIP, vec![foreign()]);
    let p = send(&engine, &session, id, CoinSource::Any, COIN / 2, false);
    mempool(&engine, &session, id, &p);
    mined(&engine, &session, id, TIP + 1, vec![p.clone()]);
    wait_stored(&session, id, &[p.txid()]);
    let change = change_of(&p, &own_scripts(&engine, &session, id));
    let fx = Fx {
        _dir: dir,
        engine,
        session,
        id,
        funded,
        p,
        change,
    };
    assert!(fx.offered(), "the mined payment's change is offered");
    assert_eq!(fx.total(), fx.change_value());
    fx
}

/// After the fork and a restart the change is neither counted nor offered,
/// and the payment lists out of a block; also after another restart.
#[test]
fn a_payments_change_a_fork_took_out_of_its_block_is_not_offered_after_a_restart() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    assert!(!fx.offered(), "in the session: the change is offered");
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart");
    fx.header_at_payment(dashcore::BlockHash::from_byte_array([0xee; 32]));
    fx.assert_change_withheld("the header chain holds another block there");
    let fx = fx.reopen();
    fx.assert_change_withheld("another restart");
}

/// A mark naming the block the active chain holds, as a batch folding the
/// fork with a block of the new chain that holds the payment writes: once
/// the header chain holds that block, the payment is back in it, its change
/// counts and is offered, and the mark goes.
#[test]
fn a_mark_whose_block_the_header_chain_holds_goes_and_the_change_counts() {
    let fx = forked_out();
    let block = fx.block().expect("the payment is mined");
    let key = format!("{}{}", crate::fork_marks::FORK_MARK_PREFIX, fx.p.txid());
    let value = block.to_string();
    (fx.session.live().unwrap().appdb)
        .set_settings_durable(&fx.id.to_string(), &[(key.as_str(), Some(value.as_str()))])
        .unwrap();
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart, no header yet");
    fx.header_at_payment(block);
    fx.assert_change_counted("the header chain holds its block");
    eventually("the mark goes", || !fx.marked());
    let fx = fx.reopen();
    fx.assert_change_counted("a restart");
}

/// The marks do not read at a load: every record in a block above the
/// ChainLock is withheld until the header chain holds its block.
#[test]
fn marks_that_do_not_read_withhold_the_records_above_the_chainlock_until_their_headers() {
    let fx = forked_out().reopen();
    let block = fx.block().expect("the payment is mined");
    fx.assert_change_counted("a restart that reads the marks");
    (fx.session.hub.fail_forks_read).store(true, std::sync::atomic::Ordering::SeqCst);
    let (session, id) = (Arc::clone(&fx.session), fx.id);
    fx.engine
        .block_on(
            fx.session
                .on_runtime(async move { session.load_history_for(vec![id]).await }),
        )
        .unwrap();
    fx.assert_change_withheld("the marks do not read");
    fx.header_at_payment(block);
    fx.assert_change_counted("the header chain holds its block");
}

/// The payment mined again on the new chain, after a restart: its change
/// counts once and can be spent, and its mark goes; also after another
/// restart.
#[test]
fn a_payment_mined_again_on_the_new_chain_counts_its_change_once() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart");
    mined(
        &fx.engine,
        &fx.session,
        fx.id,
        TIP + 1,
        vec![foreign(), fx.p.clone()],
    );
    wait_stored(&fx.session, fx.id, &[fx.p.txid()]);
    eventually("the change counts", || fx.total() == fx.change_value());
    assert!(fx.offered(), "mined again: the change is offered");
    eventually("the mark goes", || !fx.marked());
    let fx = fx.reopen();
    assert_eq!(fx.total(), fx.change_value(), "a restart: counted once");
    assert!(fx.offered(), "a restart: the change is offered");
    assert!(
        matches!(
            fx.status(),
            Some(TxStatusKind::Confirming | TxStatusKind::Confirmed)
        ),
        "a restart: the payment lists in its new block: {:?}",
        fx.status()
    );
    let held: BTreeSet<OutPoint> =
        super::own_spend_disk_tests::coins(&fx.engine, &fx.session, fx.id)
            .into_iter()
            .map(|c| c.0)
            .collect();
    assert_eq!(held, BTreeSet::from([fx.change]), "the change is held once");
}

/// A crash once the marks are written but before the store commits the
/// truncation: the next start still withholds the change.
#[test]
fn a_crash_between_the_marks_and_the_truncations_store_still_withholds_the_change() {
    let fx = forked_out();
    let store = Arc::clone(&fx.session.live().unwrap().store);
    (store.forks.stop_after_marks).store(true, std::sync::atomic::Ordering::SeqCst);
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    eventually("the truncation's batch stopped after its marks", || {
        !(store.forks.stop_after_marks).load(std::sync::atomic::Ordering::SeqCst)
    });
    drop(store);
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart after the crash");
}

/// A record mined above a fork's height in a block the new chain holds is
/// not touched: a payment the scan stores after the fork counts its change.
#[test]
fn a_payment_mined_after_the_fork_is_not_withheld() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    mined(
        &fx.engine,
        &fx.session,
        fx.id,
        TIP + 1,
        vec![foreign(), fx.p.clone()],
    );
    wait_stored(&fx.session, fx.id, &[fx.p.txid()]);
    eventually("the mark goes", || !fx.marked());
    let fx = fx.reopen();
    assert_eq!(fx.total(), fx.change_value(), "a restart: counted");
    assert!(fx.offered(), "a restart: offered");
}

/// The way out of the hold when the new chain never holds the payment:
/// Abandon. The payment lists abandoned, its change stays out, and its
/// coin comes back once the abandon's rescan has passed the blocks the scan
/// had reached, after another restart too.
#[test]
fn abandoning_a_payment_a_fork_took_out_gives_its_coin_back() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart");
    super::own_spend_disk_tests::abandon(&fx.engine, &fx.session, fx.id, fx.p.txid());
    assert_eq!(fx.status(), Some(TxStatusKind::Abandoned));
    for (height, txs) in [
        (FUNDED_AT, vec![fx.funded.clone()]),
        (TIP, vec![foreign()]),
        (TIP + 1, vec![foreign()]),
    ] {
        mined(&fx.engine, &fx.session, fx.id, height, txs);
    }
    eventually("the coin counts", || fx.total() == COIN);
    assert!(!fx.offered(), "the change is offered");
    let fx = fx.reopen();
    assert_eq!(fx.total(), COIN, "a restart: only the coin counts");
    assert!(!fx.offered(), "a restart: the change is offered");
}

impl Fx {
    /// Stores a lock row for the payment in the wallet store, `verified`
    /// or not.
    fn store_lock_row(&self, verified: bool) {
        use platform_wallet::changeset::PlatformWalletPersistence;
        self.session
            .live()
            .unwrap()
            .persister
            .flush(self.id.0)
            .unwrap();
        let lock = dashcore::InstantLock {
            txid: self.p.txid(),
            inputs: self.p.input.iter().map(|i| i.previous_output).collect(),
            ..Default::default()
        };
        let blob = bincode::serde::encode_to_vec(&lock, bincode::config::standard()).unwrap();
        let db = self.session.data_dir().join(crate::session::WALLET_DB_FILE);
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO core_instant_locks (wallet_id, txid, islock_blob, verified) \
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                &self.id.0[..],
                AsRef::<[u8]>::as_ref(&self.p.txid()),
                blob,
                verified
            ],
        )
        .unwrap();
    }

    /// Whether Activity lists the payment InstantSend-locked.
    fn listed_locked(&self) -> bool {
        let txid = self.p.txid().to_string();
        (rows(&self.engine, &self.session, self.id).into_iter()).any(|r| r.0 == txid && r.2)
    }

    fn can_abandon(&self) -> bool {
        (self.engine)
            .block_on(self.session.tx_detail_extras(self.id, self.p.txid()))
            .unwrap()
            .can_abandon
    }

    fn try_abandon(&self) -> Result<BTreeSet<dashcore::Txid>, crate::EngineError> {
        let (s, id, txid) = (Arc::clone(&self.session), self.id, self.p.txid());
        self.engine.block_on(self.session.on_runtime(async move {
            let manager = s.manager()?;
            s.abandon_inner(&manager, id, txid).await
        }))
    }
}

/// #1311: the payment's only stored lock row is unverified, so the network
/// may never have locked it. After a restart its change stays withheld and
/// its coin spent, but it lists out of a block without a lock and Abandon
/// is the way out, as for an unverified lock on the sweep path (#859).
#[test]
fn a_payment_a_fork_took_out_with_only_an_unverified_lock_can_be_abandoned() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    fx.store_lock_row(false);
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart");
    assert!(!fx.listed_locked(), "listed InstantSend-locked");
    assert!(fx.can_abandon(), "Abandon is not offered");
    fx.try_abandon().expect("Abandon goes ahead");
    assert_eq!(fx.status(), Some(TxStatusKind::Abandoned));
    for (height, txs) in [
        (FUNDED_AT, vec![fx.funded.clone()]),
        (TIP, vec![foreign()]),
        (TIP + 1, vec![foreign()]),
    ] {
        mined(&fx.engine, &fx.session, fx.id, height, txs);
    }
    eventually("the coin counts", || fx.total() == COIN);
    assert!(!fx.offered(), "the change is offered");
    let fx = fx.reopen();
    assert_eq!(fx.status(), Some(TxStatusKind::Abandoned), "a restart");
    assert_eq!(fx.total(), COIN, "a restart: only the coin counts");
    assert!(!fx.offered(), "a restart: the change is offered");
    assert!(!fx.listed_locked(), "a restart: listed InstantSend-locked");
}

/// A verified lock row still keeps the payment locked: Abandon is refused
/// and it lists InstantSend-locked, with its change withheld.
#[test]
fn a_payment_a_fork_took_out_with_a_verified_lock_stays_locked() {
    let fx = forked_out();
    fx.truncate(TIP);
    eventually("the payment is marked", || fx.marked());
    fx.store_lock_row(true);
    let fx = fx.reopen();
    fx.assert_change_withheld("a restart");
    assert!(fx.listed_locked(), "not listed InstantSend-locked");
    assert!(!fx.can_abandon(), "Abandon is offered");
    assert!(matches!(
        fx.try_abandon(),
        Err(crate::EngineError::TxActionRefused(
            crate::tx_actions::TxActionRefusal::InstantLocked
        ))
    ));
}
