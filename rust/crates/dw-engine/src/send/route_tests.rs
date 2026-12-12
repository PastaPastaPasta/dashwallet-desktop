//! Two-step payments (`send::route`): every crash point between and inside
//! the steps resumes to a state that pays the recipient at most once, never
//! before step 1's funds are spendable, and never after a refusal or a
//! cancel. A crash is a dropped step-1 guard and a reopened session.

use std::collections::HashMap;

use super::*;
use crate::send::route::{
    RouteAuto, RoutePlan, RouteRecord, RouteSource, RouteState, RouteStep1, RouteView,
    Step1Evidence, Step1Running, route_key,
};

const AMOUNT: u64 = 20_000_000;
const EXPECTED: u64 = AMOUNT + 1_000;

struct AcceptBroadcast;

impl crate::send::TestBroadcaster for AcceptBroadcast {
    fn before_entry(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async {})
    }

    fn broadcast(
        &self,
        tx: &Transaction,
        _first: bool,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<dashcore::Txid, platform_wallet::PlatformWalletError>,
                > + Send,
        >,
    > {
        let txid = tx.txid();
        Box::pin(async move { Ok(txid) })
    }
}

/// A hand-off the library refuses with its reason.
struct Refuse(&'static str);

impl crate::send::TestBroadcaster for Refuse {
    fn before_entry(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async {})
    }

    fn broadcast(
        &self,
        _tx: &Transaction,
        _first: bool,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<dashcore::Txid, platform_wallet::PlatformWalletError>,
                > + Send,
        >,
    > {
        let reason = self.0.to_owned();
        Box::pin(async move {
            Err(platform_wallet::PlatformWalletError::TransactionBroadcast(
                reason,
            ))
        })
    }
}

fn plan(own: &str) -> RoutePlan {
    RoutePlan {
        spend_grant: None,
        source: RouteSource::Platform,
        recipient: FOREIGN.into(),
        amount_duffs: AMOUNT,
        own_address: own.into(),
        step1_credits: ((EXPECTED + 50_000) * 1000).to_string(),
        step1_fee_credits: "1000000".into(),
        step1_expected_duffs: EXPECTED,
        auto: true,
    }
}

fn refusal<T: std::fmt::Debug>(r: Result<T, EngineError>) -> String {
    match send_failure(r) {
        SendFailure::RouteRefused { reason } => reason,
        other => panic!("expected a route refusal, got {other:?}"),
    }
}

impl Fixture {
    /// Credits a coin of `value` at `address`, confirmed or not.
    fn credit_at(&self, address: &str, seed: u8, value: u64, confirmed: bool) -> OutPoint {
        let session = Arc::clone(&self.session);
        let id = self.wallet;
        let inner = Arc::clone(&session);
        let address: dashcore::Address = (address.parse::<dashcore::Address<_>>().unwrap())
            .require_network(dashcore::Network::Regtest)
            .unwrap();
        self.engine.block_on(async move {
            session
                .on_runtime(async move {
                    let wallet = inner.wallet(&id).await?;
                    let outpoint = OutPoint::new(Txid::from_byte_array([seed; 32]), 0);
                    let mut utxo = Utxo::new(
                        outpoint,
                        TxOut {
                            value,
                            script_pubkey: address.script_pubkey(),
                        },
                        address,
                        if confirmed { 1 } else { 0 },
                        false,
                    );
                    utxo.is_confirmed = confirmed;
                    let mut state = wallet.state_mut().await;
                    (state.core_wallet.accounts.standard_bip44_accounts)
                        .get_mut(&0)
                        .expect("BIP44 account 0")
                        .utxos
                        .insert(outpoint, utxo);
                    Ok(outpoint)
                })
                .await
                .unwrap()
        })
    }

    /// Takes the coin at `outpoint` out of the wallet, as a spend would.
    fn spend(&self, outpoint: OutPoint) {
        let session = Arc::clone(&self.session);
        let id = self.wallet;
        let inner = Arc::clone(&session);
        self.engine.block_on(async move {
            session
                .on_runtime(async move {
                    let wallet = inner.wallet(&id).await?;
                    let mut state = wallet.state_mut().await;
                    (state.core_wallet.accounts.standard_bip44_accounts)
                        .get_mut(&0)
                        .expect("BIP44 account 0")
                        .utxos
                        .remove(&outpoint);
                    Ok::<_, EngineError>(())
                })
                .await
                .unwrap()
        })
    }

    fn begin(&self, own: &str) -> Result<(RouteRecord, Step1Running), EngineError> {
        self.begin_shown(own, true)
    }

    /// Start under a confirm note that said step 2 runs on its own
    /// (`auto`), or that Finish sends it.
    fn begin_shown(
        &self,
        own: &str,
        auto: bool,
    ) -> Result<(RouteRecord, Step1Running), EngineError> {
        let plan = RoutePlan { auto, ..plan(own) };
        self.engine
            .block_on(self.session.route_begin(self.wallet, plan, &HashMap::new()))
    }

    fn view(&self, id: &str, evidence: Step1Evidence) -> RouteView {
        let evidence = HashMap::from([(id.to_owned(), evidence)]);
        let views = self
            .engine
            .block_on(self.session.route_views(self.wallet, &evidence))
            .unwrap();
        views.into_iter().find(|v| v.record.id == id).unwrap()
    }

    fn state(&self, id: &str, evidence: Step1Evidence) -> RouteState {
        self.view(id, evidence).state
    }

    fn note(&self, id: &str, step1: RouteStep1) {
        self.engine
            .block_on(self.session.route_note_step1(self.wallet, id, step1))
            .unwrap();
    }

    /// Step 2 with a network that accepts it: the transaction sent.
    fn finish(&self, id: &str) -> Result<Transaction, EngineError> {
        let draft = self
            .engine
            .block_on(self.session.route_draft(self.wallet, id))?;
        *draft.broadcaster.lock().unwrap() = Some(Arc::new(AcceptBroadcast));
        let grant = self.spend_grant(AMOUNT + FEE_ROOM);
        self.engine.block_on(self.session.route_send(
            self.wallet,
            id,
            Arc::clone(&draft),
            grant,
        ))?;
        let txid = self
            .engine
            .block_on(self.session.invoice_payment(route_key(self.wallet, id)))
            .unwrap()
            .expect("step 2 is bound to the route");
        let db = self.session.live().unwrap().appdb;
        let raw = db
            .setting(
                &self.wallet.to_string(),
                &format!("{}{txid}", crate::tx_actions::SENT_TX_PREFIX),
            )
            .unwrap()
            .expect("step 2's sent mark holds its transaction");
        Ok(dashcore::consensus::deserialize(&hex::decode(raw).unwrap()).unwrap())
    }
}

/// What `tx` pays to `address`.
fn paid_to(tx: &Transaction, address: &str) -> u64 {
    let script = (address.parse::<dashcore::Address<_>>().unwrap())
        .require_network(dashcore::Network::Regtest)
        .unwrap()
        .script_pubkey();
    (tx.output.iter())
        .filter(|o| o.script_pubkey == script)
        .map(|o| o.value)
        .sum()
}

#[test]
fn a_crash_before_step1_hand_off_moved_nothing_and_never_pays() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    drop(running);
    let f = f.reopen();
    // The source holds no record of a move to the route's address: it was
    // never signed.
    assert_eq!(
        f.state(&record.id, Step1Evidence::NotSeen),
        RouteState::NotMoved
    );
    // Step 2 reads no source: a route not proven to have moved nothing is
    // refused as still moving, never paid.
    assert_eq!(
        refusal(
            f.engine
                .block_on(f.session.route_draft(f.wallet, &record.id))
        ),
        "moving"
    );
    assert_eq!(refusal(f.finish(&record.id)), "moving");
    // A route that moved nothing does not block a new one.
    let evidence = HashMap::from([(record.id.clone(), Step1Evidence::NotSeen)]);
    let (next, _) = f
        .engine
        .block_on(
            f.session
                .route_begin(f.wallet, plan(&f.own_address()), &evidence),
        )
        .unwrap();
    assert_ne!(next.id, record.id);
    // Starting the new route noted the old one for good: funds that reach
    // its address later (the source's record was missed) never ready it, so
    // only the new route can pay the recipient. That it moved nothing rests
    // on a missing record, which a read can miss: not known.
    let old = f.view(&record.id, Step1Evidence::Seen);
    assert_eq!(old.state, RouteState::NotMoved);
    assert!(!old.step1_known);
    f.credit_at(&own, 16, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Seen),
        RouteState::NotMoved
    );
    assert_eq!(refusal(f.finish(&record.id)), "notMoved");
}

#[test]
fn step1_running_with_no_record_at_the_source_yet_is_moving() {
    let f = fixture(false);
    let (record, running) = f.begin(&f.own_address()).unwrap();
    assert_eq!(
        f.state(&record.id, Step1Evidence::NotSeen),
        RouteState::Moving
    );
    // While it runs the route is open: no second route.
    assert_eq!(refusal(f.begin(&f.own_address())), "open");
    drop(running);
    assert_eq!(
        f.state(&record.id, Step1Evidence::NotSeen),
        RouteState::NotMoved
    );
    // A missing record at the source is not noted: a later read that finds
    // it (a read that missed it) moves the route on.
    assert_eq!(f.state(&record.id, Step1Evidence::Seen), RouteState::Moving);
}

#[test]
fn a_crash_after_step1_hand_off_resumes_once_the_funds_arrive() {
    // Restart, then the event: the app stopped after step 1 went out but
    // before its outcome was noted; the funds arrive after the restart.
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    drop(running);
    let f = f.reopen();
    assert_eq!(f.state(&record.id, Step1Evidence::Seen), RouteState::Moving);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Moving
    );
    assert_eq!(refusal(f.finish(&record.id)), "moving");
    // Not spendable yet: still moving, step 2 waits.
    f.credit_at(&own, 7, EXPECTED, false);
    assert_eq!(f.state(&record.id, Step1Evidence::Seen), RouteState::Moving);
    assert_eq!(refusal(f.finish(&record.id)), "moving");
    f.credit_at(&own, 8, EXPECTED, true);
    assert_eq!(f.state(&record.id, Step1Evidence::Seen), RouteState::Ready);
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Seen),
        RouteState::Sent {
            txid: tx.txid().to_string()
        }
    );
}

#[test]
fn funds_that_arrived_before_a_restart_are_ready_after_it() {
    // The event, then the restart: step 1 was noted, its funds arrived, and
    // the app stopped before step 2.
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(
        &record.id,
        RouteStep1::Sent {
            reference: Some("m".into()),
        },
    );
    drop(running);
    f.credit_at(&own, 9, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    let f = f.reopen();
    // The record survives the restart, ready as noted; the wallet loads its
    // coins again (the fixture's are injected, so again by hand).
    f.credit_at(&own, 9, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
}

#[test]
fn a_refused_step1_never_readies_even_when_coins_reach_its_address() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(
        &record.id,
        RouteStep1::Refused {
            code: "platform.feature_off".into(),
        },
    );
    drop(running);
    f.credit_at(&own, 10, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Seen),
        RouteState::NotMoved
    );
    assert_eq!(refusal(f.finish(&record.id)), "notMoved");
    assert_eq!(
        f.engine
            .block_on(f.session.invoice_payment(route_key(f.wallet, &record.id)))
            .unwrap(),
        None
    );
}

#[test]
fn a_crash_during_step2_prepare_leaves_it_ready_and_pays_once() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    f.credit_at(&own, 11, EXPECTED, true);
    // Prepared and signed, never marked or handed off: the app stops.
    let draft = f
        .engine
        .block_on(f.session.route_draft(f.wallet, &record.id))
        .unwrap();
    let prepared = f
        .engine
        .block_on(draft.prepare(f.spend_grant(AMOUNT + FEE_ROOM)))
        .unwrap();
    drop(prepared);
    drop(draft);
    let f = f.reopen();
    f.credit_at(&own, 11, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn a_crash_after_step2_is_marked_never_pays_twice() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    f.credit_at(&own, 12, EXPECTED, true);
    // The durable mark and the route's binding are written; the app stops
    // before the network hand-off.
    let draft = f
        .engine
        .block_on(f.session.route_draft(f.wallet, &record.id))
        .unwrap();
    let prepared = f
        .engine
        .block_on(draft.prepare(f.spend_grant(AMOUNT + FEE_ROOM)))
        .unwrap();
    let txid = prepared.summary().txid.clone();
    f.engine
        .block_on(draft.mark_sent(&prepared, true, Some(route_key(f.wallet, &record.id))))
        .unwrap();
    drop(prepared);
    drop(draft);
    let f = f.reopen();
    f.credit_at(&own, 13, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Sent { txid: txid.clone() }
    );
    assert_eq!(refusal(f.finish(&record.id)), "sent");
    assert_eq!(
        refusal(
            f.engine.block_on(
                f.session
                    .route_cancel(f.wallet, &record.id, Step1Evidence::Unknown)
            )
        ),
        "sent"
    );
    // Even a draft built before the restart cannot bind a second payment.
    let other = f.draft(vec![pay(FOREIGN, AMOUNT)]);
    let candidate = f
        .engine
        .block_on(other.prepare(f.spend_grant(AMOUNT + FEE_ROOM)))
        .unwrap();
    assert!(
        f.engine
            .block_on(other.mark_sent(&candidate, true, Some(route_key(f.wallet, &record.id))))
            .is_err()
    );
}

#[test]
fn a_cancel_after_step1_keeps_the_funds_in_the_dash_wallet() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    let coin = f.credit_at(&own, 14, EXPECTED, true);
    let view = f
        .engine
        .block_on(
            f.session
                .route_cancel(f.wallet, &record.id, Step1Evidence::Unknown),
        )
        .unwrap();
    assert_eq!(view.state, RouteState::Cancelled { moved: true });
    assert_eq!(refusal(f.finish(&record.id)), "cancelled");
    let f = f.reopen();
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Cancelled { moved: true }
    );
    f.credit_at(&own, 14, EXPECTED, true);
    let coins = f
        .engine
        .block_on(f.session.utxos(f.wallet, CoinFilter::default()))
        .unwrap();
    assert!(coins.iter().any(|c| c.outpoint == coin && !c.reserved));
    // An ended route can be dismissed; an open one cannot.
    f.engine
        .block_on(
            f.session
                .route_dismiss(f.wallet, &record.id, Step1Evidence::Unknown),
        )
        .unwrap();
    assert!(
        f.engine
            .block_on(f.session.route_records(f.wallet))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_route_pays_only_its_own_fresh_address_and_a_valid_recipient() {
    let f = fixture(false);
    assert_eq!(refusal(f.begin(&other_foreign())), "notOwn");
    let mut bad = plan(&f.own_address());
    bad.recipient = "not an address".into();
    assert!(matches!(
        send_failure(
            f.engine
                .block_on(f.session.route_begin(f.wallet, bad, &HashMap::new()))
        ),
        SendFailure::InvalidAddress { .. }
    ));
    assert!(
        f.engine
            .block_on(f.session.route_records(f.wallet))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_open_route_survives_a_restart_and_holds_a_second_one() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    let f = f.reopen();
    let records = f
        .engine
        .block_on(f.session.route_records(f.wallet))
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].recipient, FOREIGN);
    assert_eq!(records[0].amount_duffs, AMOUNT);
    assert_eq!(records[0].own_address, own);
    assert_eq!(refusal(f.begin(&f.own_address())), "open");
    assert_eq!(
        refusal(
            f.engine.block_on(f.session.route_dismiss(
                f.wallet,
                &record.id,
                Step1Evidence::Unknown
            ))
        ),
        "moving"
    );
}

#[test]
fn funds_once_ready_stay_ready_when_spent_from_the_dash_wallet() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    let coin = f.credit_at(&own, 13, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    // The coin leaves the address (a send from the Dash wallet, or mixing):
    // the route stays ready, across a restart too, and stays the open one.
    f.spend(coin);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    let f = f.reopen();
    assert_eq!(
        f.state(&record.id, Step1Evidence::Failed),
        RouteState::Ready
    );
    assert_eq!(refusal(f.begin(&f.own_address())), "open");
}

#[test]
fn a_noted_step1_that_failed_at_its_source_moved_nothing_for_good() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(
        &record.id,
        RouteStep1::Sent {
            reference: Some("m".into()),
        },
    );
    drop(running);
    assert_eq!(f.state(&record.id, Step1Evidence::Seen), RouteState::Moving);
    // The pending move failed and can no longer land: known from the source.
    let failed = f.view(&record.id, Step1Evidence::Failed);
    assert_eq!(failed.state, RouteState::NotMoved);
    assert!(failed.step1_known);
    let f = f.reopen();
    // Noted for good: coins that reach the address later never ready it,
    // whatever the source says, so a new route for the same payment is the
    // only one that can pay.
    f.credit_at(&own, 14, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Seen),
        RouteState::NotMoved
    );
    assert_eq!(refusal(f.finish(&record.id)), "notMoved");
    f.begin(&f.own_address()).unwrap();
}

#[test]
fn unconfirmed_funds_without_an_instantsend_lock_are_not_ready() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    f.credit_at(&own, 15, EXPECTED, false);
    let views = f
        .engine
        .block_on(f.session.route_views(f.wallet, &HashMap::new()))
        .unwrap();
    let view = views
        .into_iter()
        .find(|v| v.record.id == record.id)
        .unwrap();
    assert_eq!(view.state, RouteState::Moving);
    assert_eq!(view.arrived_duffs, 0);
    assert!(!view.record.arrived);
    assert_eq!(refusal(f.finish(&record.id)), "moving");
}

#[test]
fn an_unconfirmed_coin_at_the_address_proves_step1_went_out() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    drop(running);
    f.credit_at(&own, 17, EXPECTED, false);
    // The source's record was missed, but the coin says step 1 went out: the
    // route is moving, not ready, and it still holds a second route.
    assert_eq!(
        f.state(&record.id, Step1Evidence::NotSeen),
        RouteState::Moving
    );
    let evidence = HashMap::from([(record.id.clone(), Step1Evidence::NotSeen)]);
    let again = f.engine.block_on(f.session.route_begin(
        f.wallet,
        plan(&f.own_address()),
        &evidence,
    ));
    assert_eq!(refusal(again), "open");
}

#[test]
fn a_cancel_while_the_source_cannot_be_read_does_not_claim_funds_moved() {
    let f = fixture(false);
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    drop(running);
    let view = f
        .engine
        .block_on(
            f.session
                .route_cancel(f.wallet, &record.id, Step1Evidence::Unknown),
        )
        .unwrap();
    // Step 1 may have gone out, so the cancel keeps what it moved in the
    // Dash wallet; but whether it moved anything is not known yet.
    assert_eq!(view.state, RouteState::Cancelled { moved: true });
    assert!(!view.step1_known);
    // A read that reaches the source settles it.
    let seen = f.view(&record.id, Step1Evidence::Seen);
    assert_eq!(seen.state, RouteState::Cancelled { moved: true });
    assert!(seen.step1_known);
    let none = f.view(&record.id, Step1Evidence::Failed);
    assert_eq!(none.state, RouteState::Cancelled { moved: false });
    assert!(none.step1_known);
    // Funds at the address are known to have moved.
    f.credit_at(&own, 18, EXPECTED, true);
    let arrived = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(arrived.state, RouteState::Cancelled { moved: true });
    assert!(arrived.step1_known);
}

/// A network hand-off that stops where the app would crash: after step 2 is
/// signed and before its sent mark (`after_record`), or after the mark and
/// before the network (`before_entry`). It says when it got there.
struct Crash {
    after_record: bool,
    reached: std::sync::mpsc::Sender<()>,
    /// Dropped by [`Fixture::crash`]: the held hand-off task dies there.
    kill: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

impl Crash {
    /// Holds the task at the crash point until the test crashes it: the
    /// task then unwinds, so nothing after this point runs.
    fn stop_here(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        let kill = self.kill.lock().unwrap().take();
        let _ = self.reached.send(());
        Box::pin(async move {
            if let Some(kill) = kill {
                let _ = kill.await;
            }
            panic!("the app stopped here");
        })
    }
}

impl crate::send::TestBroadcaster for Crash {
    fn before_entry(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        if self.after_record {
            return Box::pin(async {});
        }
        self.stop_here()
    }

    fn after_record(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        if !self.after_record {
            return Box::pin(async {});
        }
        self.stop_here()
    }

    fn broadcast(
        &self,
        tx: &Transaction,
        _first: bool,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<dashcore::Txid, platform_wallet::PlatformWalletError>,
                > + Send,
        >,
    > {
        let txid = tx.txid();
        Box::pin(async move { Ok(txid) })
    }
}

type AutoOutcome = Vec<(WalletId, String, Result<RouteView, EngineError>)>;

impl Fixture {
    /// The automatic step 2 hands off to a network that accepts it.
    fn accept_auto(&self) {
        *self.session.route_auto.broadcaster.lock().unwrap() = Some(Arc::new(AcceptBroadcast));
    }

    /// "Ask for my passphrase for every payment", set with the passphrase.
    fn asks_every_payment(&self, on: bool) {
        let grant = self.engine.block_on(self.session.vault_op(|v| {
            v.authorize(
                GrantPurpose::ChangeCredential,
                None,
                Credential::Passphrase(b"pass phrase"),
            )
        }));
        self.engine
            .block_on(
                self.session
                    .set_payment_authentication(on, grant.unwrap().id),
            )
            .unwrap();
    }

    /// The automatic step 2's hand-off fails with `reason`.
    fn broadcast_refusing(&self, reason: &'static str) {
        *self.session.route_auto.broadcaster.lock().unwrap() = Some(Arc::new(Refuse(reason)));
    }

    /// One automatic pass.
    fn auto(&self) -> AutoOutcome {
        self.engine.block_on(self.session.route_auto_finish())
    }

    /// A route whose step 1 went out and whose funds are spendable at its
    /// address: ready.
    fn ready_route(&self) -> (RouteRecord, OutPoint) {
        let own = self.own_address();
        let (record, running) = self.begin(&own).unwrap();
        self.note(&record.id, RouteStep1::Sent { reference: None });
        drop(running);
        let coin = self.credit_at(&own, 40, EXPECTED, true);
        (record, coin)
    }

    fn bound(&self, id: &str) -> Option<String> {
        self.engine
            .block_on(self.session.invoice_payment(route_key(self.wallet, id)))
            .unwrap()
    }

    fn unlock(&self, scope: dw_vault::UnlockScope) {
        self.engine
            .block_on(
                self.session
                    .vault_op(move |v| v.unlock(b"pass phrase", scope).map(|_| ())),
            )
            .unwrap();
    }

    /// The vault locked, then fully unlocked (the signing window opens).
    fn relock_and_unlock(&self) {
        self.session.lock_vault_sync().unwrap();
        self.unlock(dw_vault::UnlockScope::Full);
    }

    /// An automatic pass on the engine's runtime that stops at `crash`'s
    /// point; returns once it got there, the task still held there.
    fn auto_until_crash(&self, after_record: bool) -> Crashing {
        let (reached, at) = std::sync::mpsc::channel();
        let (kill, killed) = tokio::sync::oneshot::channel();
        *self.session.route_auto.broadcaster.lock().unwrap() = Some(Arc::new(Crash {
            after_record,
            reached,
            kill: std::sync::Mutex::new(Some(killed)),
        }));
        let session = Arc::clone(&self.session);
        let task = self
            .session
            .rt
            .spawn(async move { session.route_auto_finish().await });
        at.recv_timeout(Duration::from_secs(60))
            .expect("the automatic step 2 reached the crash point");
        Crashing { pass: task, kill }
    }

    /// The app stops at the crash point: the pass, and the hand-off task it
    /// holds on the session's runtime, end there without running further
    /// (a reopen then waits for that task to let go of the session).
    fn crash(&self, crashing: Crashing) {
        crashing.pass.abort();
        let _ = self.engine.block_on(crashing.pass);
        drop(crashing.kill);
    }
}

/// An automatic pass held at a crash point.
struct Crashing {
    pass: tokio::task::JoinHandle<AutoOutcome>,
    kill: tokio::sync::oneshot::Sender<()>,
}

fn sent(outcome: &AutoOutcome, id: &str) -> bool {
    outcome.iter().any(|(_, i, r)| {
        i == id && matches!(r, Ok(v) if matches!(v.state, RouteState::Sent { .. }))
    })
}

fn authorized_route(fixture: &Fixture, every_payment: bool) -> RouteRecord {
    fixture.relock_and_unlock();
    fixture.accept_auto();
    fixture.asks_every_payment(every_payment);
    route_with_approval(fixture, Credential::Passphrase(b"pass phrase"))
}

fn route_with_approval(fixture: &Fixture, credential: Credential<'_>) -> RouteRecord {
    let own = fixture.own_address();
    let grant = fixture
        .session
        .vault()
        .authorize(
            GrantPurpose::Spend {
                max_duffs: EXPECTED,
            },
            Some(&fixture.wallet.0),
            credential,
        )
        .unwrap();
    let plan = RoutePlan {
        spend_grant: Some(grant.id),
        ..plan(&own)
    };
    let (record, running) = fixture
        .engine
        .block_on(
            fixture
                .session
                .route_begin(fixture.wallet, plan, &HashMap::new()),
        )
        .unwrap();
    fixture.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    assert!(!record.auto);
    assert_eq!(
        fixture.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Armed
    );
    assert!(fixture.auto().is_empty());
    record
}

#[test]
fn locking_revokes_the_approval_for_a_pending_payment() {
    let fixture = fixture(true);
    let record = authorized_route(&fixture, false);
    fixture.relock_and_unlock();
    fixture.asks_every_payment(false);
    fixture.credit_at(&record.own_address, 42, EXPECTED, true);
    assert!(fixture.auto().is_empty());
    assert_eq!(
        fixture.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    assert!(fixture.bound(&record.id).is_none());
}

#[test]
fn one_authorization_pays_the_confirmed_route_with_every_payment_authentication() {
    let fixture = fixture(true);
    let record = authorized_route(&fixture, true);
    fixture.credit_at(&record.own_address, 42, EXPECTED, true);
    let outcome = fixture.auto();
    assert!(sent(&outcome, &record.id), "{outcome:?}");
    assert!(fixture.auto().is_empty());
}

#[test]
fn step2_runs_on_its_own_once_the_funds_are_ready() {
    let f = fixture(false);
    f.accept_auto();
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    // Start armed it; the funds are not there yet: nothing runs, it stays armed.
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Moving);
    assert_eq!(view.auto, RouteAuto::Armed);
    assert!(f.auto().is_empty());
    // Not trusted yet: still waiting.
    f.credit_at(&own, 41, EXPECTED, false);
    assert!(f.auto().is_empty());
    f.credit_at(&own, 42, EXPECTED, true);
    let outcome = f.auto();
    assert!(sent(&outcome, &record.id), "{outcome:?}");
    let txid = f.bound(&record.id).expect("step 2 is bound to the route");
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Sent { txid });
    assert_eq!(view.auto, RouteAuto::Off);
    // Once: no second pass, no Finish, pays again.
    assert!(f.auto().is_empty());
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn device_approval_pays_only_the_confirmed_route_without_opening_a_window() {
    let fixture = fixture(true);
    fixture.relock_and_unlock();
    fixture.accept_auto();
    fixture.asks_every_payment(true);
    let vault = fixture.session.vault();
    device_auth::enroll(vault, b"pass phrase").unwrap();
    fixture.session.lock_vault_sync().unwrap();
    fixture
        .engine
        .block_on(fixture.session.vault_op(dw_vault::Vault::unlock_device))
        .unwrap();
    let record = route_with_approval(&fixture, Credential::Device);
    fixture.credit_at(&record.own_address, 42, EXPECTED, true);
    assert!(sent(&fixture.auto(), &record.id));
    assert!(fixture.auto().is_empty());
    assert!(!vault.signing_window_open());
}

#[test]
fn device_unlock_leaves_step_two_for_resume_or_a_passphrase_unlock() {
    let fixture = fixture(true);
    fixture.relock_and_unlock();
    fixture.accept_auto();
    fixture
        .engine
        .block_on(
            fixture
                .session
                .vault_op(|vault| device_auth::enroll(vault, b"pass phrase")),
        )
        .unwrap();
    let (record, _) = fixture.ready_route();
    fixture.session.lock_vault_sync().unwrap();
    fixture
        .engine
        .block_on(fixture.session.vault_op(dw_vault::Vault::unlock_device))
        .unwrap();
    assert!(fixture.auto().is_empty());
    assert_eq!(fixture.bound(&record.id), None);
    assert_eq!(
        fixture.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::AwaitingPassphrase
    );
    fixture.unlock(dw_vault::UnlockScope::Full);
    assert!(sent(&fixture.auto(), &record.id));
    assert!(fixture.auto().is_empty());
}

#[test]
fn device_unlock_after_restart_shows_consent_without_arming_a_payment() {
    let fixture = fixture(true);
    fixture.relock_and_unlock();
    fixture
        .engine
        .block_on(
            fixture
                .session
                .vault_op(|vault| device_auth::enroll(vault, b"pass phrase")),
        )
        .unwrap();
    let (record, _) = fixture.ready_route();
    let fixture = fixture.reopen();
    fixture.accept_auto();
    fixture.credit_at(&record.own_address, 40, EXPECTED, true);
    fixture
        .engine
        .block_on(fixture.session.vault_op(dw_vault::Vault::unlock_device))
        .unwrap();
    assert_eq!(
        fixture.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::AwaitingPassphrase
    );
    assert!(fixture.auto().is_empty());
    assert_eq!(fixture.bound(&record.id), None);
    fixture.unlock(dw_vault::UnlockScope::Full);
    assert!(sent(&fixture.auto(), &record.id));
    assert!(fixture.auto().is_empty());
}

#[test]
fn no_automatic_step2_while_locked_or_unlocked_for_mixing_only() {
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    let (record, _) = f.ready_route();
    f.session.lock_vault_sync().unwrap();
    // Locked: nothing is signed, nothing is tried, the route stays ready and armed.
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Ready);
    assert_eq!(view.auto, RouteAuto::Armed);
    // Unlocked for mixing only: still nothing.
    f.unlock(dw_vault::UnlockScope::MixingOnly);
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Armed
    );
    // Fully unlocked: it pays, once.
    f.unlock(dw_vault::UnlockScope::Full);
    assert!(sent(&f.auto(), &record.id));
    assert!(f.bound(&record.id).is_some());
}

#[test]
fn step2_waits_for_the_next_unlock_once_the_signing_window_closed() {
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    let (record, _) = f.ready_route();
    // The funds arrive after the window after the unlock ended (time, sleep):
    // nothing is asked of the vault, the route stays armed.
    f.session.vault().end_signing_window();
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Armed
    );
    // The next full unlock opens a fresh window: it pays, once.
    f.relock_and_unlock();
    assert!(sent(&f.auto(), &record.id));
    assert!(f.auto().is_empty());
}

#[test]
fn no_automatic_step2_while_the_wallet_asks_for_the_passphrase_every_payment() {
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    let (record, _) = f.ready_route();
    let grant = f.engine.block_on(f.session.vault_op(|v| {
        v.authorize(
            GrantPurpose::ChangeCredential,
            None,
            Credential::Passphrase(b"pass phrase"),
        )
    }));
    f.engine
        .block_on(
            f.session
                .set_payment_authentication(true, grant.unwrap().id),
        )
        .unwrap();
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    // The card offers Finish: step 2 does not run on its own.
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
}

#[test]
fn a_route_started_while_every_payment_asked_waits_for_finish_after_the_setting_changes() {
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    f.asks_every_payment(true);
    // Its confirm note said Finish sends step 2: Start records no consent.
    let (record, _) = f.ready_route();
    f.asks_every_payment(false);
    f.relock_and_unlock();
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
}

#[test]
fn a_restart_sends_nothing_before_the_user_unlocks() {
    // Restart, then the event: step 1 went out, the app stopped, and the
    // funds arrive after the restart.
    let f = fixture(true);
    f.relock_and_unlock();
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    let f = f.reopen();
    f.accept_auto();
    f.credit_at(&own, 43, EXPECTED, true);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    assert!(f.auto().is_empty());
    // The vault opens unlocked for the test's own reads? Either way, nothing
    // is armed until the user unlocks.
    if f.session.vault().status().state == dw_vault::LockState::Unlocked {
        assert!(f.auto().is_empty());
        assert_eq!(f.bound(&record.id), None);
        f.session.lock_vault_sync().unwrap();
    }
    assert_eq!(f.bound(&record.id), None);
    // The user unlocks: the open route is armed again (the card reads so
    // before the pass runs) and pays, once.
    f.unlock(dw_vault::UnlockScope::Full);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Armed
    );
    assert!(sent(&f.auto(), &record.id));
    assert!(f.auto().is_empty());
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn funds_that_arrived_before_a_restart_wait_for_the_unlock() {
    // The event, then the restart: the funds arrived while the vault was
    // locked, and the app stopped before anything ran.
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    let (record, _) = f.ready_route();
    f.session.lock_vault_sync().unwrap();
    assert!(f.auto().is_empty());
    let f = f.reopen();
    f.accept_auto();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    f.unlock(dw_vault::UnlockScope::Full);
    assert!(sent(&f.auto(), &record.id));
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn an_unencrypted_wallet_after_a_restart_waits_for_finish() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    let f = f.reopen();
    f.accept_auto();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    // No unlock ever comes: Finish sends it.
    assert!(f.auto().is_empty());
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
}

#[test]
fn a_cancel_before_step2_starts_wins_over_the_automatic_step2() {
    let f = fixture(false);
    f.accept_auto();
    let (record, _) = f.ready_route();
    // The pass read the route ready and holds its grant; the user cancels
    // before Finish's call runs.
    let (reached, at) = std::sync::mpsc::channel();
    let (release, hold) = tokio::sync::oneshot::channel();
    *f.session.route_auto.before_finish.lock().unwrap() = Some((reached, hold));
    let session = Arc::clone(&f.session);
    let pass = f
        .session
        .rt
        .spawn(async move { session.route_auto_finish().await });
    at.recv_timeout(Duration::from_secs(60)).unwrap();
    let cancelled = f
        .engine
        .block_on(
            f.session
                .route_cancel(f.wallet, &record.id, Step1Evidence::Unknown),
        )
        .unwrap();
    assert_eq!(cancelled.state, RouteState::Cancelled { moved: true });
    release.send(()).unwrap();
    let outcome = f.engine.block_on(pass).unwrap();
    // Exactly one outcome: cancelled, never paid.
    assert_eq!(outcome.len(), 1);
    assert_eq!(refusal(outcome.into_iter().next().unwrap().2), "cancelled");
    assert_eq!(f.bound(&record.id), None);
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Cancelled { moved: true });
    assert_eq!(view.auto, RouteAuto::Off);
}

#[test]
fn a_cancel_between_step2s_draft_and_its_send_wins_over_the_automatic_step2() {
    let f = fixture(false);
    f.accept_auto();
    let (record, _) = f.ready_route();
    // Step 2's draft read the route ready; the user cancels before its send
    // takes the route lock. The send's own read under the lock refuses it.
    let (reached, at) = std::sync::mpsc::channel();
    let (release, hold) = tokio::sync::oneshot::channel();
    *f.session.route_auto.before_send.lock().unwrap() = Some((reached, hold));
    let session = Arc::clone(&f.session);
    let pass = f
        .session
        .rt
        .spawn(async move { session.route_auto_finish().await });
    at.recv_timeout(Duration::from_secs(60)).unwrap();
    let cancelled = f
        .engine
        .block_on(
            f.session
                .route_cancel(f.wallet, &record.id, Step1Evidence::Unknown),
        )
        .unwrap();
    assert_eq!(cancelled.state, RouteState::Cancelled { moved: true });
    release.send(()).unwrap();
    let outcome = f.engine.block_on(pass).unwrap();
    assert_eq!(outcome.len(), 1);
    assert_eq!(refusal(outcome.into_iter().next().unwrap().2), "cancelled");
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).state,
        RouteState::Cancelled { moved: true }
    );
}

#[test]
fn a_start_under_the_finish_note_is_never_armed() {
    // The wallet's settings allow step 2 on its own, but the confirm note
    // the user started from said Finish sends it (still loading, a failed
    // read): that answer stands.
    let f = fixture(true);
    f.relock_and_unlock();
    f.accept_auto();
    let own = f.own_address();
    let (record, running) = f.begin_shown(&own, false).unwrap();
    assert!(!record.auto);
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    f.credit_at(&own, 44, EXPECTED, true);
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    // A later full unlock arms only routes whose Start consented.
    f.relock_and_unlock();
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
}

#[test]
fn a_cancel_racing_a_running_step2_is_refused_once_it_was_marked() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    // Step 2 is marked and bound, its hand-off still running: a cancel
    // waits for it and is refused, so the payment is the one outcome.
    let pass = f.auto_until_crash(false);
    let session = Arc::clone(&f.session);
    let id = record.id.clone();
    let wallet = f.wallet;
    let (waits, waiting) = std::sync::mpsc::channel();
    *f.session.route_auto.cancel_waits.lock().unwrap() = Some(waits);
    let cancel = f.session.rt.spawn(async move {
        session
            .route_cancel(wallet, &id, Step1Evidence::Unknown)
            .await
    });
    waiting
        .recv_timeout(Duration::from_secs(60))
        .expect("the cancel waits for step 2's route lock");
    assert!(!cancel.is_finished(), "the cancel waits for step 2");
    f.crash(pass);
    assert_eq!(refusal(f.engine.block_on(cancel).unwrap()), "sent");
    assert!(matches!(
        f.view(&record.id, Step1Evidence::Unknown).state,
        RouteState::Sent { .. }
    ));
}

#[test]
fn a_crash_after_the_automatic_step2_signed_before_its_mark_pays_once() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    let pass = f.auto_until_crash(true);
    f.crash(pass);
    assert_eq!(f.bound(&record.id), None);
    let f = f.reopen();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Ready);
    // After the restart nothing runs on its own; Finish pays, exactly once.
    f.accept_auto();
    assert!(f.auto().is_empty());
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn a_crash_after_the_automatic_step2_was_marked_never_pays_twice() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    let pass = f.auto_until_crash(false);
    let txid = f
        .bound(&record.id)
        .expect("marked and bound before the hand-off");
    f.crash(pass);
    let f = f.reopen();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Sent { txid }
    );
    f.accept_auto();
    assert!(f.auto().is_empty());
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn a_crash_before_the_mark_then_a_restart_and_unlock_pays_once() {
    let f = fixture(true);
    f.relock_and_unlock();
    let (record, _) = f.ready_route();
    let pass = f.auto_until_crash(true);
    f.crash(pass);
    assert_eq!(f.bound(&record.id), None);
    let f = f.reopen();
    f.accept_auto();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    assert!(f.auto().is_empty());
    // The unlock arms it again: the signed step 2 was never handed off, so
    // this one pays, once.
    f.relock_and_unlock();
    assert!(sent(&f.auto(), &record.id));
    assert!(f.bound(&record.id).is_some());
    assert!(f.auto().is_empty());
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn a_crash_after_the_mark_then_a_restart_and_unlock_never_pays_twice() {
    let f = fixture(true);
    f.relock_and_unlock();
    let (record, _) = f.ready_route();
    let pass = f.auto_until_crash(false);
    let txid = f.bound(&record.id).expect("marked and bound");
    f.crash(pass);
    let f = f.reopen();
    f.accept_auto();
    f.relock_and_unlock();
    f.credit_at(&record.own_address, 40, EXPECTED, true);
    // Armed again by the unlock, the route reads sent: nothing is tried.
    assert!(f.auto().is_empty());
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Sent { txid: txid.clone() }
    );
    assert_eq!(f.bound(&record.id), Some(txid));
}

#[test]
fn a_ready_route_short_of_its_amount_waits_for_finish() {
    let f = fixture(false);
    f.accept_auto();
    let own = f.own_address();
    let (record, running) = f.begin(&own).unwrap();
    f.note(&record.id, RouteStep1::Sent { reference: None });
    drop(running);
    // The funds arrived (a read notes it), then were spent from the Dash
    // wallet before any pass ran: paying now would draw on other coins.
    let coin = f.credit_at(&own, 44, EXPECTED, true);
    assert_eq!(
        f.state(&record.id, Step1Evidence::Unknown),
        RouteState::Ready
    );
    f.spend(coin);
    assert!(f.auto().is_empty());
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    // Finish pays it from other coins.
    f.credit(45, COIN);
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
}

#[test]
fn a_refused_automatic_step2_falls_back_to_finish_with_its_reason() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    f.broadcast_refusing("rejected: bad-txns-something");
    let outcome = f.auto();
    assert_eq!(outcome.len(), 1);
    assert!(outcome[0].2.is_err());
    assert_eq!(f.bound(&record.id), None);
    let view = f.view(&record.id, Step1Evidence::Unknown);
    assert_eq!(view.state, RouteState::Ready);
    let RouteAuto::Refused(reason) = view.auto else {
        panic!("the refusal is kept for the card: {:?}", view.auto)
    };
    assert!(
        matches!(
            reason.error(),
            EngineError::Send(SendFailure::BroadcastRejected { .. })
        ),
        "{reason:?}"
    );
    // One attempt per arming: no retry on the next event.
    assert!(f.auto().is_empty());
    // Finish pays it, once.
    f.accept_auto();
    let tx = f.finish(&record.id).unwrap();
    assert_eq!(paid_to(&tx, FOREIGN), AMOUNT);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Off
    );
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}

#[test]
fn an_automatic_step2_with_no_peers_stays_armed_and_pays_once_they_connect() {
    let f = fixture(false);
    let (record, _) = f.ready_route();
    f.broadcast_refusing("no peers connected");
    let outcome = f.auto();
    assert_eq!(outcome.len(), 1);
    assert!(matches!(
        outcome[0].2,
        Err(EngineError::Send(SendFailure::NoPeers))
    ));
    assert_eq!(f.bound(&record.id), None);
    assert_eq!(
        f.view(&record.id, Step1Evidence::Unknown).auto,
        RouteAuto::Armed
    );
    f.accept_auto();
    assert!(sent(&f.auto(), &record.id));
    assert!(f.auto().is_empty());
    assert_eq!(refusal(f.finish(&record.id)), "sent");
}
