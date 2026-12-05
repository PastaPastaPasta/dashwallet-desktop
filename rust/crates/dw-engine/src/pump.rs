//! Per-domain event debouncing (reviews H2 and M4).
//!
//! Callbacks from dash-spv and platform-wallet only mark what changed. A
//! background task ([`EventPump::run`]) turns the marks into host events,
//! per domain at most once every [`MIN_INTERVAL`] (≤ 4 Hz):
//!
//! - the first change after a quiet period is delivered at once (leading edge);
//! - changes inside the interval are merged into a dirty set and delivered
//!   when the interval ends (trailing edge), so the last change of a burst is
//!   never dropped.
//!
//! Domains are `Sync`, `Balances` (dirty wallet set), `History` (dirty
//! txids per wallet) and `Platform` (DashPay changes per wallet, DASHPAY
//! §3.5, with the DashPay news of DP2-05). Each has its own interval clock.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

use dashcore::Txid;
use tokio::sync::{Notify, watch};
use tokio::time::{Instant, MissedTickBehavior};

use crate::platform::{DashPayEvent, MAX_NEWS};
use crate::{PlatformChange, WalletId};

/// Minimum spacing between two events of one domain.
pub const MIN_INTERVAL: Duration = Duration::from_millis(250);
/// Period of [`PumpTarget::tick`] (stall detection).
pub(crate) const TICK_INTERVAL: Duration = Duration::from_secs(1);
/// dash-qt collects transaction popups for this long after the first one
/// and then shows the batch (`BitcoinGUI::incomingTransaction` timer).
pub const NEW_TX_BATCH: Duration = Duration::from_millis(100);

/// Transactions of one wallet whose history changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TxidSet {
    /// Re-query everything (e.g. a rescan or a removal).
    All,
    Some(BTreeSet<Txid>),
}

impl TxidSet {
    fn merge(&mut self, txids: Option<&[Txid]>) {
        match (self, txids) {
            (TxidSet::All, _) => {}
            (this, None) => *this = TxidSet::All,
            (TxidSet::Some(set), Some(new)) => set.extend(new.iter().copied()),
        }
    }
}

/// One wallet's transactions of a new-transaction batch.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct NewTxs {
    /// Seen for the first time, in arrival order.
    pub(crate) txids: Vec<Txid>,
    /// Those of `txids` learned live (`EngineEvent::NewTransactions`).
    pub(crate) live: BTreeSet<Txid>,
}

impl NewTxs {
    /// The live ones, in arrival order.
    pub(crate) fn live_in_order(&self) -> Vec<Txid> {
        (self.txids.iter())
            .filter(|t| self.live.contains(*t))
            .copied()
            .collect()
    }
}

#[derive(Debug, Default)]
struct Pending {
    sync: bool,
    balances: BTreeSet<WalletId>,
    history: BTreeMap<WalletId, TxidSet>,
    new_txs: BTreeMap<WalletId, NewTxs>,
    /// When the current new-transaction batch is delivered.
    new_txs_due: Option<Instant>,
    platform: BTreeMap<WalletId, BTreeSet<PlatformChange>>,
    /// DashPay news per wallet and identity, delivered with `platform`.
    news: BTreeMap<WalletId, BTreeMap<String, News>>,
}

/// One identity's DashPay news of a flush: the first [`MAX_NEWS`] events in
/// arrival order, and how many more came.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct News {
    pub(crate) events: Vec<DashPayEvent>,
    pub(crate) more: u32,
}

/// What one `Platform` flush delivers.
pub(crate) type NewsBatch = BTreeMap<WalletId, BTreeMap<String, News>>;

/// Receives the merged changes of one flush. Implemented by the session.
pub(crate) trait PumpTarget: Send + Sync {
    fn flush_sync(&self) -> impl Future<Output = ()> + Send;
    fn flush_balances(&self, wallets: BTreeSet<WalletId>);
    fn flush_history(&self, changes: BTreeMap<WalletId, TxidSet>);
    /// One batch of first-seen transactions, [`NEW_TX_BATCH`] after the
    /// first of them.
    fn flush_new_txs(&self, batches: BTreeMap<WalletId, NewTxs>);
    /// The changes first, then the news: a host that re-queries on a
    /// change already sees the rows the news names.
    fn flush_platform(
        &self,
        changes: BTreeMap<WalletId, BTreeSet<PlatformChange>>,
        news: NewsBatch,
    );
    /// Called every [`TICK_INTERVAL`].
    fn tick(&self);
}

#[derive(Default)]
pub(crate) struct EventPump {
    pending: Mutex<Pending>,
    notify: Notify,
    /// Tests: each [`Self::mark_platform`] call's changes, in order, while
    /// `Some`.
    #[cfg(test)]
    pub(crate) platform_marks: Mutex<Option<Vec<PlatformMark>>>,
}

/// Tests: one [`EventPump::mark_platform`] call.
#[cfg(test)]
pub(crate) type PlatformMark = (WalletId, BTreeSet<PlatformChange>);

impl EventPump {
    fn with_pending(&self, f: impl FnOnce(&mut Pending)) {
        f(&mut self.pending.lock().unwrap_or_else(|p| p.into_inner()));
        self.notify.notify_one();
    }

    pub(crate) fn mark_sync(&self) {
        self.with_pending(|p| p.sync = true);
    }

    pub(crate) fn mark_balances(&self, wallet: WalletId) {
        self.with_pending(|p| {
            p.balances.insert(wallet);
        });
    }

    /// Transactions seen for the first time, each with whether it was
    /// learned live. The first mark of a batch starts its
    /// [`NEW_TX_BATCH`] window.
    pub(crate) fn mark_new_txs(&self, wallet: WalletId, txs: &[(Txid, bool)]) {
        self.with_pending(|p| {
            let batch = p.new_txs.entry(wallet).or_default();
            for &(t, live) in txs {
                if !batch.txids.contains(&t) {
                    batch.txids.push(t);
                }
                if live {
                    batch.live.insert(t);
                }
            }
            if p.new_txs_due.is_none() {
                p.new_txs_due = Some(Instant::now() + NEW_TX_BATCH);
            }
        });
    }

    /// DashPay changes of the wallet (the changeset tap).
    pub(crate) fn mark_platform(
        &self,
        wallet: WalletId,
        changes: impl IntoIterator<Item = PlatformChange>,
    ) {
        #[cfg(test)]
        let changes: BTreeSet<_> = changes.into_iter().collect();
        #[cfg(test)]
        if let Some(marks) = self.platform_marks.lock().unwrap().as_mut() {
            marks.push((wallet, changes.clone()));
        }
        self.with_pending(|p| p.platform.entry(wallet).or_default().extend(changes));
    }

    /// DashPay news of the wallet's identity (the changeset tap), on the
    /// `Platform` clock. Past [`MAX_NEWS`] pending for the identity, an
    /// event is only counted.
    pub(crate) fn mark_news(&self, wallet: WalletId, identity: &str, events: Vec<DashPayEvent>) {
        if events.is_empty() {
            return;
        }
        self.with_pending(|p| {
            let news = (p.news.entry(wallet).or_default())
                .entry(identity.to_owned())
                .or_default();
            for event in events {
                if news.events.len() < MAX_NEWS {
                    news.events.push(event);
                } else {
                    news.more = news.more.saturating_add(1);
                }
            }
        });
    }

    /// Drops a removed wallet's news not delivered yet: nothing announces
    /// a wallet that is gone.
    pub(crate) fn forget_news(&self, wallet: &WalletId) {
        self.take(|p| p.news.remove(wallet));
    }

    /// `txids = None` asks hosts to reload the whole history.
    pub(crate) fn mark_history(&self, wallet: WalletId, txids: Option<&[Txid]>) {
        self.with_pending(|p| {
            p.history
                .entry(wallet)
                .or_insert_with(|| TxidSet::Some(BTreeSet::new()))
                .merge(txids);
        });
    }

    /// Delivers marks to `target` until `stop` turns `true` (or its sender
    /// is dropped).
    pub(crate) async fn run<T: PumpTarget>(&self, target: &T, mut stop: watch::Receiver<bool>) {
        let mut last_sync: Option<Instant> = None;
        let mut last_balances: Option<Instant> = None;
        let mut last_history: Option<Instant> = None;
        let mut last_platform: Option<Instant> = None;
        let mut deadline: Option<Instant> = None;
        let mut ticker = tokio::time::interval(TICK_INTERVAL);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let sleep = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                changed = stop.changed() => {
                    if changed.is_err() || *stop.borrow() {
                        return;
                    }
                    continue;
                }
                _ = self.notify.notified() => {}
                _ = sleep => {}
                _ = ticker.tick() => target.tick(),
            }

            let now = Instant::now();
            deadline = None;
            let due = |last: Option<Instant>| match last {
                Some(t) if now.duration_since(t) < MIN_INTERVAL => Err(t + MIN_INTERVAL),
                _ => Ok(()),
            };
            let mut push_deadline = |at: Instant| {
                deadline = Some(deadline.map_or(at, |d: Instant| d.min(at)));
            };

            let (sync, balances, history, platform, new_txs_due) = {
                let p = self.pending.lock().unwrap_or_else(|p| p.into_inner());
                (
                    p.sync,
                    !p.balances.is_empty(),
                    !p.history.is_empty(),
                    !p.platform.is_empty() || !p.news.is_empty(),
                    p.new_txs_due,
                )
            };
            if let Some(at) = new_txs_due {
                if at <= now {
                    let batches = self.take(|p| {
                        p.new_txs_due = None;
                        std::mem::take(&mut p.new_txs)
                    });
                    target.flush_new_txs(batches);
                } else {
                    push_deadline(at);
                }
            }
            if sync {
                match due(last_sync) {
                    Ok(()) => {
                        self.take(|p| std::mem::take(&mut p.sync));
                        target.flush_sync().await;
                        last_sync = Some(now);
                    }
                    Err(at) => push_deadline(at),
                }
            }
            if balances {
                match due(last_balances) {
                    Ok(()) => {
                        let wallets = self.take(|p| std::mem::take(&mut p.balances));
                        target.flush_balances(wallets);
                        last_balances = Some(now);
                    }
                    Err(at) => push_deadline(at),
                }
            }
            if history {
                match due(last_history) {
                    Ok(()) => {
                        let changes = self.take(|p| std::mem::take(&mut p.history));
                        target.flush_history(changes);
                        last_history = Some(now);
                    }
                    Err(at) => push_deadline(at),
                }
            }
            if platform {
                match due(last_platform) {
                    Ok(()) => {
                        let (changes, news) = self.take(|p| {
                            (std::mem::take(&mut p.platform), std::mem::take(&mut p.news))
                        });
                        target.flush_platform(changes, news);
                        last_platform = Some(now);
                    }
                    Err(at) => push_deadline(at),
                }
            }
        }
    }

    fn take<R>(&self, f: impl FnOnce(&mut Pending) -> R) -> R {
        f(&mut self.pending.lock().unwrap_or_else(|p| p.into_inner()))
    }
}
