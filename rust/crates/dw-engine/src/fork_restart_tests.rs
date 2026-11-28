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
    let fx = fx.reopen();
    fx.assert_change_withheld("another restart");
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
    assert!(
        !(store.forks.stop_after_marks).load(std::sync::atomic::Ordering::SeqCst),
        "the truncation's batch stopped after its marks"
    );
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
