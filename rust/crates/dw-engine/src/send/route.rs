//! Two-step payments from the Shielded or Platform balance to a Dash
//! address: step 1 moves the funds to one of the wallet's own fresh Core
//! receiving addresses, step 2 pays the recipient from the Dash wallet as an
//! ordinary Core payment.
//!
//! The route is a durable record in the wallet's settings scope
//! (`send-route:<id>`, JSON), written before step 1 is handed off. Step 1 is
//! the existing move (`DashPay::move_to_core`) or unshield
//! (`DashPay::unshield_to_core`), each with its own journal; the record notes
//! its outcome. Step 2 is a draft sent with [`TxDraft::broadcast_invoice`]
//! under the route's key: the binding is written in the same durable write as
//! the payment's sent mark, before the network hand-off, and a second
//! transaction for the same key can never be marked sent. So the recipient is
//! paid at most once, across any restart.
//!
//! The state is derived on every read:
//! - a binding for the route's key: [`RouteState::Sent`];
//! - cancelled: [`RouteState::Cancelled`] (step 2 never runs);
//! - step 1 refused, failed at its source, or recorded with no evidence of
//!   it at the source and no funds at the address while no call runs:
//!   [`RouteState::NotMoved`];
//! - funds spendable at the route's address and trusted (confirmed or
//!   InstantSend-locked, not reserved, not locked by the user), now or at an
//!   earlier read: [`RouteState::Ready`];
//! - otherwise [`RouteState::Moving`].
//!
//! Facts that must hold whatever happens later are noted on the record:
//! - the funds arrived, at the first read that sees them (spending them from
//!   the Dash wallet does not take the route back to Moving);
//! - step 1 moved nothing, at the first read where its source says the move
//!   failed for good, and when a new route starts beside a route that reads
//!   as not moved: funds that reach the old route's address later never
//!   ready it, so a route given up for a new one can never pay too.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};

use dashcore::hashes::sha256;
use serde::{Deserialize, Serialize};

use super::{FeeMode, Recipient, SendFailure, TxDraft, validate_recipients};
use crate::coins::CoinFilter;
use crate::session::NetworkSession;
use crate::{EngineError, WalletId};

/// Settings key prefix of a route record in its wallet's scope.
pub(crate) const ROUTE_PREFIX: &str = "send-route:";

/// The fee policy of step 2: on SPV every target pays the minimum relay fee.
pub const ROUTE_FEE: FeeMode = FeeMode::Recommended { target_blocks: 6 };

/// What step 2's fee is quoted at before its coins exist: one kilobyte at
/// the policy's rate covers a payment of several inputs.
pub const ROUTE_STEP2_FEE_BYTES: u64 = 1000;

/// Step 2's quoted fee: [`ROUTE_STEP2_FEE_BYTES`] at the policy's rate.
pub fn route_step2_fee() -> u64 {
    super::MIN_FEE_PER_KB * ROUTE_STEP2_FEE_BYTES / 1000
}

/// Which balance step 1 moves from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RouteSource {
    Shielded,
    Platform,
}

/// What the record knows of step 1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RouteStep1 {
    /// The route was recorded before step 1 was handed off; its outcome was
    /// not noted (it is running, or the app stopped meanwhile).
    Recorded,
    /// Step 1 went out (done or pending at its source); `reference` is the
    /// source's id of it when it gave one.
    Sent { reference: Option<String> },
    /// Step 1 was refused before anything was signed: nothing moved.
    Refused { code: String },
}

/// The durable record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteRecord {
    pub id: String,
    pub source: RouteSource,
    /// The Dash address step 2 pays.
    pub recipient: String,
    /// What step 2 pays the recipient, exactly.
    pub amount_duffs: u64,
    /// Step 2's fee rate, duffs per 1000 bytes.
    pub fee_per_kb: u64,
    /// The wallet's own fresh receiving address step 1 pays.
    pub own_address: String,
    /// What step 1 takes from the source, and its fee (credits).
    pub step1_credits: String,
    pub step1_fee_credits: String,
    /// What step 1's quote said reaches the Dash wallet.
    pub step1_expected_duffs: u64,
    /// Step 2's quoted fee, paid from the Dash wallet out of what step 1 moved.
    pub step2_fee_duffs: u64,
    pub created_at: u64,
    pub step1: RouteStep1,
    pub cancelled: bool,
    /// A read saw step 1's funds spendable at the address.
    #[serde(default)]
    pub arrived: bool,
}

/// A route as the caller plans it from step 1's quote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutePlan {
    pub source: RouteSource,
    pub recipient: String,
    pub amount_duffs: u64,
    pub own_address: String,
    pub step1_credits: String,
    pub step1_fee_credits: String,
    pub step1_expected_duffs: u64,
}

/// Whether step 1's source holds a record of a move to the route's address:
/// the sources record a move before they sign it, so `NotSeen` means it
/// was never signed. `Failed`: every such record failed and can no longer
/// land. `Unknown`: the source could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step1Evidence {
    Seen,
    NotSeen,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteState {
    /// Step 1 is, or may be, on its way to the Dash wallet.
    Moving,
    /// Step 1's funds are spendable in the Dash wallet: step 2 may run.
    Ready,
    /// Step 2 was recorded for hand-off (and may be pending): never again.
    Sent { txid: String },
    /// Step 1 was refused or never signed: nothing moved.
    NotMoved,
    /// Cancelled: step 2 never runs. `moved`: step 1 went out, or may have,
    /// so its funds are (or will be) in the Dash wallet.
    Cancelled { moved: bool },
}

impl RouteState {
    /// Still to finish or cancel.
    pub fn open(&self) -> bool {
        matches!(self, RouteState::Moving | RouteState::Ready)
    }

    fn reason(&self) -> &'static str {
        match self {
            RouteState::Moving => "moving",
            RouteState::Ready => "ready",
            RouteState::Sent { .. } => "sent",
            RouteState::NotMoved => "notMoved",
            RouteState::Cancelled { .. } => "cancelled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteView {
    pub record: RouteRecord,
    pub state: RouteState,
    /// Spendable at the route's address now.
    pub arrived_duffs: u64,
    /// Whether what the state says of step 1 (moved or not) rests on
    /// something seen: funds at the address, step 1's noted outcome, or the
    /// source's own answer. `false` while the source cannot be read, and
    /// for a route given up for a new one while its source held no record
    /// of it: a read can miss one.
    pub step1_known: bool,
}

/// Routes whose step 1 runs in this process: the source may not have
/// recorded it yet, so the lack of evidence says nothing.
static IN_FLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// One route write at a time: step 2's prepare and hand-off, cancel and
/// begin never interleave.
static ROUTE_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

/// Holds a route's step 1 as running until dropped.
#[derive(Debug)]
pub struct Step1Running(String);

impl Drop for Step1Running {
    fn drop(&mut self) {
        IN_FLIGHT.lock().unwrap().remove(&self.0);
    }
}

/// What step 2 needs at the route's address before it may run: nine tenths
/// of what step 1's quote said arrives (a fee taken on the way may differ a
/// little from the quote's).
fn ready_threshold(record: &RouteRecord) -> u64 {
    (record.step1_expected_duffs.saturating_mul(9) / 10).max(1)
}

/// The route's state from its record, its source's evidence, what is
/// spendable at its address and the transaction bound to its key.
pub(crate) fn derive(
    record: &RouteRecord,
    evidence: Step1Evidence,
    in_flight: bool,
    arrived: u64,
    bound: Option<String>,
) -> RouteState {
    if let Some(txid) = bound {
        return RouteState::Sent { txid };
    }
    let moved = record.arrived
        || match &record.step1 {
            RouteStep1::Refused { .. } => false,
            RouteStep1::Sent { .. } => arrived > 0 || evidence != Step1Evidence::Failed,
            RouteStep1::Recorded => {
                in_flight
                    || arrived > 0
                    || matches!(evidence, Step1Evidence::Seen | Step1Evidence::Unknown)
            }
        };
    if record.cancelled {
        return RouteState::Cancelled { moved };
    }
    if !moved {
        return RouteState::NotMoved;
    }
    if record.arrived || arrived >= ready_threshold(record) {
        RouteState::Ready
    } else {
        RouteState::Moving
    }
}

/// The code noted when step 1's source said the move failed for good.
const STEP1_FAILED: &str = "failed";

/// The code noted when a new route gave this one up while its source held
/// no record of step 1: likely never signed, but a read can miss a record.
const STEP1_GIVEN_UP: &str = "givenUp";

/// The code an earlier build noted for either of the two above.
const STEP1_NOT_MOVED: &str = "notMoved";

/// The record with step 1 noted as having moved nothing, for `code`.
fn noted_not_moved(record: &RouteRecord, code: &str) -> RouteRecord {
    RouteRecord {
        step1: RouteStep1::Refused { code: code.into() },
        ..record.clone()
    }
}

/// Whether what the route's state says of step 1 rests on something seen
/// ([`RouteView::step1_known`]).
fn step1_known(
    record: &RouteRecord,
    evidence: Step1Evidence,
    in_flight: bool,
    arrived: u64,
) -> bool {
    if record.arrived || arrived > 0 {
        return true;
    }
    match &record.step1 {
        RouteStep1::Sent { .. } => true,
        RouteStep1::Refused { code } => code != STEP1_GIVEN_UP && code != STEP1_NOT_MOVED,
        RouteStep1::Recorded => {
            !in_flight && matches!(evidence, Step1Evidence::Seen | Step1Evidence::Failed)
        }
    }
}

/// The record with the fact a read shows and it does not note yet: the
/// funds arrived, or step 1's source says the move failed for good (an
/// absent record at the source is not noted: a read can miss one).
/// Cancelled routes keep their record as it is.
fn noted_fact(
    record: &RouteRecord,
    state: &RouteState,
    evidence: Step1Evidence,
) -> Option<RouteRecord> {
    match state {
        RouteState::Ready if !record.arrived => Some(RouteRecord {
            arrived: true,
            ..record.clone()
        }),
        RouteState::NotMoved
            if evidence == Step1Evidence::Failed
                && !matches!(record.step1, RouteStep1::Refused { .. }) =>
        {
            Some(noted_not_moved(record, STEP1_FAILED))
        }
        _ => None,
    }
}

/// Whether the route's step 1 runs in this process now. A source's lack of
/// a record of it says nothing while it does.
pub fn route_in_flight(id: &str) -> bool {
    IN_FLIGHT.lock().unwrap().contains(id)
}

/// The key step 2's transaction is bound to.
pub(crate) fn route_key(wallet: WalletId, id: &str) -> [u8; 32] {
    let preimage = format!("dw-send-route\0{wallet}\0{id}");
    sha256::Hash::hash(preimage.as_bytes()).to_byte_array()
}

fn refused(reason: &str) -> EngineError {
    SendFailure::RouteRefused {
        reason: reason.into(),
    }
    .into()
}

fn read_record(value: &str) -> Option<RouteRecord> {
    serde_json::from_str(value).ok()
}

impl NetworkSession {
    /// The wallet's route records, oldest first.
    pub async fn route_records(&self, wallet: WalletId) -> Result<Vec<RouteRecord>, EngineError> {
        let scope = wallet.to_string();
        let mut records: Vec<RouteRecord> = self
            .appdb_op(move |db| db.settings_with_prefix(&scope, ROUTE_PREFIX))
            .await?
            .into_iter()
            .filter_map(|(key, value)| {
                let record = read_record(&value);
                if record.is_none() {
                    tracing::warn!(%key, "a two-step payment record does not read");
                }
                record
            })
            .collect();
        records.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
        Ok(records)
    }

    async fn route_record(&self, wallet: WalletId, id: &str) -> Result<RouteRecord, EngineError> {
        let (scope, key) = (wallet.to_string(), format!("{ROUTE_PREFIX}{id}"));
        let value = self.appdb_op(move |db| db.setting(&scope, &key)).await?;
        value
            .as_deref()
            .and_then(read_record)
            .ok_or_else(|| refused("unknown"))
    }

    /// Replaces the record, only if it still reads as `before`.
    async fn route_replace(
        &self,
        wallet: WalletId,
        before: &RouteRecord,
        after: Option<&RouteRecord>,
    ) -> Result<(), EngineError> {
        let scope = wallet.to_string();
        let key = format!("{ROUTE_PREFIX}{}", before.id);
        let old =
            serde_json::to_string(before).map_err(|e| EngineError::Internal(e.to_string()))?;
        let new = after
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| EngineError::Internal(e.to_string()))?;
        let written = self
            .appdb_op(move |db| {
                db.set_scoped_settings_if_durable(
                    Some((&scope, &key, Some(&old))),
                    &[(&scope, &key, new.as_deref())],
                )
            })
            .await?;
        if !written {
            return Err(refused("changed"));
        }
        Ok(())
    }

    /// Spendable and trusted at `address` in the wallet now (an unconfirmed
    /// coin without an InstantSend lock does not count, as step 2's coin
    /// selection would not spend it), and whether any coin is there at all.
    async fn route_arrived(
        self: &Arc<Self>,
        wallet: WalletId,
        address: &str,
    ) -> Result<(u64, bool), EngineError> {
        let coins = self
            .utxos(
                wallet,
                CoinFilter {
                    include_locked: true,
                    ..Default::default()
                },
            )
            .await?;
        let at: Vec<_> = (coins.iter()).filter(|c| c.address == address).collect();
        let trusted = (at.iter())
            .filter(|c| c.spendable)
            .filter(|c| c.block_height.is_some() || c.instant_locked)
            .map(|c| c.amount)
            .sum();
        Ok((trusted, !at.is_empty()))
    }

    /// The route's view. A fact the record does not note yet (the funds
    /// arrived, or step 1 moved nothing) is noted when this call holds the
    /// route lock (`locked`), or can take it now; the returned record is the
    /// one stored.
    async fn route_view(
        self: &Arc<Self>,
        wallet: WalletId,
        mut record: RouteRecord,
        evidence: Step1Evidence,
        locked: bool,
    ) -> Result<RouteView, EngineError> {
        let bound = self.invoice_payment(route_key(wallet, &record.id)).await?;
        let (arrived, any_coin) = match bound {
            Some(_) => (0, false),
            None => self.route_arrived(wallet, &record.own_address).await?,
        };
        // A coin at the route's own fresh address, trusted or not, is step 1's.
        let evidence = match any_coin {
            true => Step1Evidence::Seen,
            false => evidence,
        };
        let in_flight = IN_FLIGHT.lock().unwrap().contains(&record.id);
        let state = derive(&record, evidence, in_flight, arrived, bound);
        let known = step1_known(&record, evidence, in_flight, arrived);
        if let Some(noted) = noted_fact(&record, &state, evidence) {
            let _guard = match locked {
                true => None,
                false => Some(ROUTE_LOCK.lock().await),
            };
            match self.route_replace(wallet, &record, Some(&noted)).await {
                Ok(()) => record = noted,
                Err(e) => {
                    tracing::debug!(error = %e, "a two-step payment's fact is noted at a later read")
                }
            }
        }
        Ok(RouteView {
            step1_known: known,
            record,
            state,
            arrived_duffs: arrived,
        })
    }

    /// The wallet's routes with their state; `evidence` is the source's
    /// answer for each route whose step 1 outcome was not noted (missing:
    /// unknown).
    pub async fn route_views(
        self: &Arc<Self>,
        wallet: WalletId,
        evidence: &HashMap<String, Step1Evidence>,
    ) -> Result<Vec<RouteView>, EngineError> {
        self.route_views_as(wallet, evidence, false).await
    }

    async fn route_views_as(
        self: &Arc<Self>,
        wallet: WalletId,
        evidence: &HashMap<String, Step1Evidence>,
        locked: bool,
    ) -> Result<Vec<RouteView>, EngineError> {
        let mut views = Vec::new();
        for record in self.route_records(wallet).await? {
            let e = evidence
                .get(&record.id)
                .copied()
                .unwrap_or(Step1Evidence::Unknown);
            views.push(self.route_view(wallet, record, e, locked).await?);
        }
        Ok(views)
    }

    /// Refuses a two-step payment before anything is recorded where its
    /// step 1 could not run: Platform funds off in this session, or the
    /// wallet's Platform funds held after a restore.
    pub fn route_refuse_off(&self, wallet: WalletId) -> Result<(), crate::platform::PlatformError> {
        self.refuse_platform_funds(wallet)
    }

    /// Whether `recipient` and `amount_duffs` make a valid step 2: a Dash
    /// address of this network and an amount above dust, as a draft checks
    /// them. A quote checks them before anything moves.
    pub fn route_check_recipient(
        &self,
        recipient: &str,
        amount_duffs: u64,
    ) -> Result<(), EngineError> {
        validate_recipients(
            vec![Recipient {
                address: recipient.to_owned(),
                amount: amount_duffs,
                subtract_fee_from_amount: false,
                label: None,
                message: None,
            }],
            self.network.core_network(),
        )?;
        Ok(())
    }

    /// Records a new route before step 1 is handed off; refused while
    /// another route of the wallet is open, for an invalid recipient or
    /// amount, and unless `own_address` is one of the wallet's own
    /// receiving addresses. The returned guard marks step 1 as running.
    pub async fn route_begin(
        self: &Arc<Self>,
        wallet: WalletId,
        plan: RoutePlan,
        evidence: &HashMap<String, Step1Evidence>,
    ) -> Result<(RouteRecord, Step1Running), EngineError> {
        let network = self.network.core_network();
        self.route_check_recipient(&plan.recipient, plan.amount_duffs)?;
        let own =
            super::l1_address(plan.own_address.trim(), network).map_err(|_| refused("notOwn"))?;
        if !self.is_receiving_address(wallet, &own).await? {
            return Err(refused("notOwn"));
        }
        if plan.step1_expected_duffs == 0 {
            return Err(refused("notReady"));
        }
        let fee_per_kb = super::MIN_FEE_PER_KB;
        let _write = ROUTE_LOCK.lock().await;
        let views = self.route_views_as(wallet, evidence, true).await?;
        if views.iter().any(|v| v.state.open()) {
            return Err(refused("open"));
        }
        for view in views {
            let unnoted = !matches!(view.record.step1, RouteStep1::Refused { .. });
            if view.state == RouteState::NotMoved && unnoted {
                let failed = evidence.get(&view.record.id) == Some(&Step1Evidence::Failed);
                let code = if failed { STEP1_FAILED } else { STEP1_GIVEN_UP };
                let noted = noted_not_moved(&view.record, code);
                self.route_replace(wallet, &view.record, Some(&noted))
                    .await?;
            }
        }
        let record = RouteRecord {
            id: hex::encode(rand::random::<[u8; 16]>()),
            source: plan.source,
            recipient: plan.recipient.trim().to_owned(),
            amount_duffs: plan.amount_duffs,
            fee_per_kb,
            own_address: own.to_string(),
            step1_credits: plan.step1_credits,
            step1_fee_credits: plan.step1_fee_credits,
            step1_expected_duffs: plan.step1_expected_duffs,
            step2_fee_duffs: route_step2_fee(),
            created_at: crate::coins::now_secs(),
            step1: RouteStep1::Recorded,
            cancelled: false,
            arrived: false,
        };
        IN_FLIGHT.lock().unwrap().insert(record.id.clone());
        let running = Step1Running(record.id.clone());
        let (scope, key) = (wallet.to_string(), format!("{ROUTE_PREFIX}{}", record.id));
        let value =
            serde_json::to_string(&record).map_err(|e| EngineError::Internal(e.to_string()))?;
        self.appdb_op(move |db| db.set_setting_durable(&scope, &key, Some(&value)))
            .await?;
        Ok((record, running))
    }

    /// Notes step 1's outcome on a route still recorded as unnoted.
    pub async fn route_note_step1(
        &self,
        wallet: WalletId,
        id: &str,
        step1: RouteStep1,
    ) -> Result<RouteRecord, EngineError> {
        let _write = ROUTE_LOCK.lock().await;
        let before = self.route_record(wallet, id).await?;
        if before.step1 != RouteStep1::Recorded {
            return Ok(before);
        }
        let after = RouteRecord {
            step1,
            ..before.clone()
        };
        self.route_replace(wallet, &before, Some(&after)).await?;
        Ok(after)
    }

    /// Cancels an unfinished route: step 2 never runs, and whatever step 1
    /// moved stays in the Dash wallet. Refused once step 2 was sent.
    pub async fn route_cancel(
        self: &Arc<Self>,
        wallet: WalletId,
        id: &str,
        evidence: Step1Evidence,
    ) -> Result<RouteView, EngineError> {
        let _write = ROUTE_LOCK.lock().await;
        let record = self.route_record(wallet, id).await?;
        let view = self.route_view(wallet, record, evidence, true).await?;
        if let RouteState::Sent { .. } = view.state {
            return Err(refused("sent"));
        }
        if view.record.cancelled {
            return Ok(view);
        }
        let before = view.record;
        let after = RouteRecord {
            cancelled: true,
            ..before.clone()
        };
        self.route_replace(wallet, &before, Some(&after)).await?;
        self.route_view(wallet, after, evidence, true).await
    }

    /// Forgets a route that ended (sent, not moved or cancelled).
    pub async fn route_dismiss(
        self: &Arc<Self>,
        wallet: WalletId,
        id: &str,
        evidence: Step1Evidence,
    ) -> Result<(), EngineError> {
        let _write = ROUTE_LOCK.lock().await;
        let record = self.route_record(wallet, id).await?;
        let view = self.route_view(wallet, record, evidence, true).await?;
        if view.state.open() {
            return Err(refused(view.state.reason()));
        }
        self.route_replace(wallet, &view.record, None).await
    }

    /// Step 2's draft: the recipient and exactly the route's amount, the
    /// route's fee policy, any coins of the wallet. Refused unless the route
    /// is ready.
    pub async fn route_draft(
        self: &Arc<Self>,
        wallet: WalletId,
        id: &str,
    ) -> Result<Arc<TxDraft>, EngineError> {
        let record = self.route_record(wallet, id).await?;
        let view = self
            .route_view(wallet, record, Step1Evidence::Unknown, false)
            .await?;
        if view.state != RouteState::Ready {
            return Err(refused(view.state.reason()));
        }
        let draft = self.new_tx_draft(wallet)?;
        draft.set_recipients(vec![Recipient {
            address: view.record.recipient.clone(),
            amount: view.record.amount_duffs,
            subtract_fee_from_amount: false,
            label: None,
            message: None,
        }])?;
        draft.set_fee(ROUTE_FEE)?;
        Ok(draft)
    }

    /// Step 2: prepares `draft` (from [`Self::route_draft`]) under `grant`
    /// and hands it off bound to the route's key. The route is read again
    /// under the route lock: cancelled, already sent or no longer ready is
    /// refused before anything is signed.
    pub async fn route_send(
        self: &Arc<Self>,
        wallet: WalletId,
        id: &str,
        draft: Arc<TxDraft>,
        grant: String,
    ) -> Result<RouteView, EngineError> {
        let _write = ROUTE_LOCK.lock().await;
        let record = self.route_record(wallet, id).await?;
        let view = self
            .route_view(wallet, record, Step1Evidence::Unknown, true)
            .await?;
        if view.state != RouteState::Ready {
            return Err(refused(view.state.reason()));
        }
        let record = view.record;
        let prepared = draft.prepare(grant).await?;
        let paid: u64 = (prepared.summary().outputs.iter())
            .filter(|o| o.address.as_deref() == Some(record.recipient.as_str()))
            .map(|o| o.amount)
            .sum();
        if paid != record.amount_duffs {
            let _ = draft.abandon(prepared).await;
            return Err(EngineError::Internal(
                "step 2 does not pay the route's amount".into(),
            ));
        }
        draft
            .broadcast_invoice(prepared, route_key(wallet, id))
            .await?;
        self.route_view(wallet, record, Step1Evidence::Unknown, true)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(step1: RouteStep1, cancelled: bool) -> RouteRecord {
        RouteRecord {
            id: "r".into(),
            source: RouteSource::Platform,
            recipient: "y".into(),
            amount_duffs: 1_000,
            fee_per_kb: 1_000,
            own_address: "x".into(),
            step1_credits: "2000000".into(),
            step1_fee_credits: "1000".into(),
            step1_expected_duffs: 2_000,
            step2_fee_duffs: 1_000,
            created_at: 0,
            step1,
            cancelled,
            arrived: false,
        }
    }

    const SENT: RouteStep1 = RouteStep1::Sent { reference: None };

    #[test]
    fn a_binding_is_sent_whatever_else_holds() {
        for r in [record(RouteStep1::Recorded, true), record(SENT, false)] {
            assert_eq!(
                derive(&r, Step1Evidence::NotSeen, false, 0, Some("t".into())),
                RouteState::Sent { txid: "t".into() }
            );
        }
    }

    #[test]
    fn an_unnoted_step1_with_no_evidence_moved_nothing_unless_it_runs_or_funds_came() {
        let r = record(RouteStep1::Recorded, false);
        assert_eq!(
            derive(&r, Step1Evidence::NotSeen, false, 0, None),
            RouteState::NotMoved
        );
        assert_eq!(
            derive(&r, Step1Evidence::NotSeen, true, 0, None),
            RouteState::Moving
        );
        assert_eq!(
            derive(&r, Step1Evidence::Unknown, false, 0, None),
            RouteState::Moving
        );
        assert_eq!(
            derive(&r, Step1Evidence::Seen, false, 0, None),
            RouteState::Moving
        );
        assert_eq!(
            derive(&r, Step1Evidence::NotSeen, false, 2_000, None),
            RouteState::Ready
        );
    }

    #[test]
    fn ready_needs_the_quoted_arrival_and_a_refusal_never_readies() {
        let r = record(SENT, false);
        assert_eq!(
            derive(&r, Step1Evidence::Unknown, false, 1_799, None),
            RouteState::Moving
        );
        assert_eq!(
            derive(&r, Step1Evidence::Unknown, false, 1_800, None),
            RouteState::Ready
        );
        let refused = record(RouteStep1::Refused { code: "x".into() }, false);
        assert_eq!(
            derive(&refused, Step1Evidence::Seen, false, 5_000, None),
            RouteState::NotMoved
        );
    }

    #[test]
    fn a_step1_that_failed_at_its_source_moved_nothing_unless_funds_came() {
        for step1 in [RouteStep1::Recorded, SENT] {
            let r = record(step1, false);
            assert_eq!(
                derive(&r, Step1Evidence::Failed, false, 0, None),
                RouteState::NotMoved
            );
            assert_eq!(
                derive(&r, Step1Evidence::Failed, false, 2_000, None),
                RouteState::Ready
            );
        }
        // A noted step 1 the source cannot be read for, or no longer lists,
        // went out.
        for e in [Step1Evidence::Unknown, Step1Evidence::NotSeen] {
            assert_eq!(
                derive(&record(SENT, false), e, false, 0, None),
                RouteState::Moving
            );
        }
    }

    #[test]
    fn arrived_funds_keep_the_route_ready_after_they_are_spent() {
        let r = RouteRecord {
            arrived: true,
            ..record(SENT, false)
        };
        assert_eq!(
            derive(&r, Step1Evidence::Failed, false, 0, None),
            RouteState::Ready
        );
        assert_eq!(
            derive(
                &RouteRecord {
                    cancelled: true,
                    ..r
                },
                Step1Evidence::Failed,
                false,
                0,
                None
            ),
            RouteState::Cancelled { moved: true }
        );
    }

    #[test]
    fn a_read_notes_arrival_and_a_failed_move_once_but_never_a_missing_record() {
        use Step1Evidence::{Failed, NotSeen, Seen, Unknown};
        let r = record(SENT, false);
        let ready = noted_fact(&r, &RouteState::Ready, Unknown).unwrap();
        assert!(ready.arrived);
        assert_eq!(noted_fact(&ready, &RouteState::Ready, Unknown), None);
        let gone = noted_fact(&r, &RouteState::NotMoved, Failed).unwrap();
        assert!(matches!(gone.step1, RouteStep1::Refused { .. }));
        assert_eq!(noted_fact(&gone, &RouteState::NotMoved, Failed), None);
        // No record at the source is not proof: a read can miss one.
        for e in [NotSeen, Seen, Unknown] {
            assert_eq!(
                noted_fact(
                    &record(RouteStep1::Recorded, false),
                    &RouteState::NotMoved,
                    e
                ),
                None
            );
        }
        for s in [
            RouteState::Moving,
            RouteState::Sent { txid: "t".into() },
            RouteState::Cancelled { moved: false },
        ] {
            assert_eq!(noted_fact(&r, &s, Failed), None);
        }
    }

    #[test]
    fn a_cancel_says_whether_funds_moved() {
        assert_eq!(
            derive(
                &record(SENT, true),
                Step1Evidence::Unknown,
                false,
                2_000,
                None
            ),
            RouteState::Cancelled { moved: true }
        );
        assert_eq!(
            derive(
                &record(RouteStep1::Recorded, true),
                Step1Evidence::NotSeen,
                false,
                0,
                None
            ),
            RouteState::Cancelled { moved: false }
        );
    }

    #[test]
    fn step1_is_known_only_from_what_was_seen() {
        use Step1Evidence::{Failed, NotSeen, Seen, Unknown};
        let unnoted = record(RouteStep1::Recorded, true);
        // The source can't be read, or step 1 still runs: a cancel reads as
        // moved, but that is not known.
        assert!(!step1_known(&unnoted, Unknown, false, 0));
        assert!(!step1_known(&unnoted, Seen, true, 0));
        // No record at the source is not proof either.
        assert!(!step1_known(&unnoted, NotSeen, false, 0));
        assert!(step1_known(&unnoted, Seen, false, 0));
        assert!(step1_known(&unnoted, Failed, false, 0));
        assert!(step1_known(&unnoted, Unknown, false, 1));
        assert!(step1_known(&record(SENT, true), Unknown, false, 0));
        let given_up = noted_not_moved(&unnoted, STEP1_GIVEN_UP);
        assert!(!step1_known(&given_up, Seen, false, 0));
        assert!(!step1_known(
            &noted_not_moved(&unnoted, STEP1_NOT_MOVED),
            Seen,
            false,
            0
        ));
        assert!(step1_known(
            &noted_not_moved(&unnoted, STEP1_FAILED),
            Unknown,
            false,
            0
        ));
        assert!(step1_known(
            &RouteRecord {
                arrived: true,
                ..given_up
            },
            Unknown,
            false,
            0
        ));
    }

    #[test]
    fn route_keys_differ_by_wallet_and_id() {
        let (a, b) = (WalletId([1; 32]), WalletId([2; 32]));
        assert_ne!(route_key(a, "r"), route_key(b, "r"));
        assert_ne!(route_key(a, "r"), route_key(a, "s"));
        assert_eq!(route_key(a, "r"), route_key(a, "r"));
    }
}
