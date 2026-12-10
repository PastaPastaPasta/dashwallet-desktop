//! Two-step payments (`send::route`): every crash point between and inside
//! the steps resumes to a state that pays the recipient at most once, never
//! before step 1's funds are spendable, and never after a refusal or a
//! cancel. A crash is a dropped step-1 guard and a reopened session.

use std::collections::HashMap;

use super::*;
use crate::send::route::{
    RoutePlan, RouteRecord, RouteSource, RouteState, RouteStep1, RouteView, Step1Evidence,
    Step1Running, route_key,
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

fn plan(own: &str) -> RoutePlan {
    RoutePlan {
        source: RouteSource::Platform,
        recipient: FOREIGN.into(),
        amount_duffs: AMOUNT,
        own_address: own.into(),
        step1_credits: ((EXPECTED + 50_000) * 1000).to_string(),
        step1_fee_credits: "1000000".into(),
        step1_expected_duffs: EXPECTED,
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
        self.engine.block_on(
            self.session
                .route_begin(self.wallet, plan(own), &HashMap::new()),
        )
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
