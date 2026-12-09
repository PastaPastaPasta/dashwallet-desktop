//! Pay ▸ a two-step payment from the Shielded or Platform balance to a Dash
//! address (dw-engine `send::route`): step 1 moves the funds to one of the
//! wallet's own fresh receiving addresses with the existing move or
//! unshield, step 2 pays the recipient from the Dash wallet once they are
//! spendable there. The engine keeps the route's record; this module quotes
//! step 1, runs it, and reads each source's evidence of it.

use std::collections::HashMap;
use std::sync::Arc;

use dw_engine::platform::{self as engine, DashPay};
use dw_engine::{
    NetworkSession, RoutePlan, RouteSource, RouteState, RouteStep1, RouteView, Step1Evidence,
    WalletId,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::flows::GrantRequest;
use crate::error::AppError;

/// A duff in credits.
const CREDITS_PER_DUFF: u64 = 1000;

/// How many quotes step 1's amount is sized in: the payout's Core fee is the
/// same at every amount, so the second quote already fits.
const QUOTE_ROUNDS: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SendRouteSource {
    Shielded,
    Platform,
}

impl From<SendRouteSource> for RouteSource {
    fn from(s: SendRouteSource) -> Self {
        match s {
            SendRouteSource::Shielded => RouteSource::Shielded,
            SendRouteSource::Platform => RouteSource::Platform,
        }
    }
}

impl From<RouteSource> for SendRouteSource {
    fn from(s: RouteSource) -> Self {
        match s {
            RouteSource::Shielded => SendRouteSource::Shielded,
            RouteSource::Platform => SendRouteSource::Platform,
        }
    }
}

/// What a two-step payment takes. Step 1 moves `step1Credits` (its fee
/// `step1FeeCredits` included) from the source; about `step1ExpectedDuffs`
/// reach the Dash wallet. Step 2 pays the recipient exactly `amountDuffs`
/// from the Dash wallet, its network fee (about `step2FeeDuffs`) out of what
/// step 1 moved; `leftOverDuffs` stays in the Dash wallet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SendRouteQuote {
    pub source: SendRouteSource,
    pub recipient: String,
    pub amount_duffs: u64,
    #[ts(type = "string")]
    #[serde(with = "crate::dto::credits")]
    pub step1_credits: u64,
    #[ts(type = "string")]
    #[serde(with = "crate::dto::credits")]
    pub step1_fee_credits: u64,
    pub step1_expected_duffs: u64,
    pub step2_fee_duffs: u64,
    pub left_over_duffs: u64,
    /// Step 1's grant: `sendRouteStart` runs it under a `platformOp` grant
    /// with these caps.
    pub grant: GrantRequest,
}

/// Where a two-step payment stands. `cancelled.moved`: step 1 went out, or
/// may have, so its funds are (or will be) in the Dash wallet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SendRouteState {
    Moving,
    Ready,
    Sent { txid: String },
    NotMoved,
    Cancelled { moved: bool },
}

impl From<RouteState> for SendRouteState {
    fn from(s: RouteState) -> Self {
        match s {
            RouteState::Moving => SendRouteState::Moving,
            RouteState::Ready => SendRouteState::Ready,
            RouteState::Sent { txid } => SendRouteState::Sent { txid },
            RouteState::NotMoved => SendRouteState::NotMoved,
            RouteState::Cancelled { moved } => SendRouteState::Cancelled { moved },
        }
    }
}

/// A two-step payment as Pay and Home show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SendRouteView {
    pub id: String,
    pub source: SendRouteSource,
    pub recipient: String,
    pub amount_duffs: u64,
    #[ts(type = "string")]
    #[serde(with = "crate::dto::credits")]
    pub step1_credits: u64,
    #[ts(type = "string")]
    #[serde(with = "crate::dto::credits")]
    pub step1_fee_credits: u64,
    pub step1_expected_duffs: u64,
    pub step2_fee_duffs: u64,
    /// The wallet's own address step 1 pays.
    pub own_address: String,
    pub created_at: u64,
    pub state: SendRouteState,
    /// What is spendable at `ownAddress` now.
    pub arrived_duffs: u64,
}

impl From<RouteView> for SendRouteView {
    fn from(v: RouteView) -> Self {
        let r = v.record;
        SendRouteView {
            id: r.id,
            source: r.source.into(),
            recipient: r.recipient,
            amount_duffs: r.amount_duffs,
            step1_credits: r.step1_credits.parse().unwrap_or(0),
            step1_fee_credits: r.step1_fee_credits.parse().unwrap_or(0),
            step1_expected_duffs: r.step1_expected_duffs,
            step2_fee_duffs: r.step2_fee_duffs,
            own_address: r.own_address,
            created_at: r.created_at,
            state: v.state.into(),
            arrived_duffs: v.arrived_duffs,
        }
    }
}

/// Step 1's quote for `credits`: what leaves the source, its fee, what
/// reaches the Dash wallet, the grant's caps and the move's held exit.
struct Step1Quote {
    input: u64,
    total: u64,
    fee: u64,
    expected: u64,
    grant: GrantRequest,
    exit_of: Option<String>,
}

async fn step1_quote(
    dashpay: &DashPay,
    source: SendRouteSource,
    credits: u64,
) -> Result<Step1Quote, AppError> {
    Ok(match source {
        SendRouteSource::Platform => {
            let q = dashpay
                .move_to_core_quote(engine::WithdrawAmount::Credits { credits })
                .await?;
            Step1Quote {
                input: credits,
                total: q.credits,
                fee: q.fee_credits,
                expected: q.expected_duffs,
                grant: q.grant.into(),
                exit_of: q.exit_of,
            }
        }
        SendRouteSource::Shielded => {
            let q = dashpay.unshield_quote(credits, None).await?;
            Step1Quote {
                input: credits,
                total: q.total_credits,
                fee: q.fee_credits,
                expected: q.expected_duffs.unwrap_or(0),
                grant: q.grant.into(),
                exit_of: None,
            }
        }
    })
}

/// Step 1 sized so that what reaches the Dash wallet covers the amount and
/// step 2's fee.
async fn sized_step1(
    dashpay: &DashPay,
    source: SendRouteSource,
    need_duffs: u64,
) -> Result<Step1Quote, AppError> {
    let mut credits = need_duffs.saturating_mul(CREDITS_PER_DUFF);
    for _ in 0..QUOTE_ROUNDS {
        let q = step1_quote(dashpay, source, credits).await?;
        if q.expected >= need_duffs {
            return Ok(q);
        }
        credits = credits.saturating_add((need_duffs - q.expected) * CREDITS_PER_DUFF);
    }
    Err(dw_engine::EngineError::Internal("step 1 of the two-step payment could not be sized".into()).into())
}

fn step2_fee() -> u64 {
    dw_engine::route_step2_fee()
}

fn refused(reason: &str) -> AppError {
    dw_engine::EngineError::from(dw_engine::SendFailure::RouteRefused {
        reason: reason.into(),
    })
    .into()
}

/// `sendRouteQuote`.
pub(crate) async fn quote(
    dashpay: &DashPay,
    source: SendRouteSource,
    recipient: String,
    amount_duffs: u64,
) -> Result<SendRouteQuote, AppError> {
    let fee2 = step2_fee();
    let q = sized_step1(dashpay, source, amount_duffs.saturating_add(fee2)).await?;
    Ok(SendRouteQuote {
        source,
        recipient,
        amount_duffs,
        step1_credits: q.total,
        step1_fee_credits: q.fee,
        step1_expected_duffs: q.expected,
        step2_fee_duffs: fee2,
        left_over_duffs: q.expected.saturating_sub(amount_duffs + fee2),
        grant: q.grant,
    })
}

/// Each source's evidence of the unnoted step 1 of `records`: whether it
/// holds a record of a move to the route's own address (the sources record
/// before they sign). A failed move that can no longer land moved nothing.
async fn evidence(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
) -> Result<HashMap<String, Step1Evidence>, AppError> {
    let records = session.route_records(wallet).await?;
    let unnoted: Vec<_> = records
        .into_iter()
        .filter(|r| r.step1 == RouteStep1::Recorded)
        .collect();
    let mut found = HashMap::new();
    if unnoted.is_empty() {
        return Ok(found);
    }
    let platform = if unnoted.iter().any(|r| r.source == RouteSource::Platform) {
        dashpay.platform_activity().await.ok()
    } else {
        None
    };
    let shielded = if unnoted.iter().any(|r| r.source == RouteSource::Shielded) {
        dashpay.shielded_history(0, 500).await.ok()
    } else {
        None
    };
    for r in unnoted {
        let seen = match r.source {
            RouteSource::Platform => platform.as_ref().map(|rows| {
                (rows.iter())
                    .filter(|a| {
                        a.kind == engine::PlatformActivityKind::MoveToCore
                            && a.to.as_deref() == Some(r.own_address.as_str())
                    })
                    .any(|a| a.state != engine::PlatformActivityState::Failed || a.may_land)
            }),
            RouteSource::Shielded => shielded.as_ref().map(|rows| {
                (rows.iter())
                    .filter(|a| {
                        a.kind == engine::ShieldedActivityKind::Withdrawal
                            && a.counterparty.as_deref() == Some(r.own_address.as_str())
                    })
                    .any(|a| a.status != engine::ShieldedActivityStatus::Failed)
            }),
        };
        let e = match seen {
            Some(true) => Step1Evidence::Seen,
            Some(false) => Step1Evidence::NotSeen,
            None => Step1Evidence::Unknown,
        };
        found.insert(r.id, e);
    }
    Ok(found)
}

/// `sendRoutes`.
pub(crate) async fn views(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
) -> Result<Vec<SendRouteView>, AppError> {
    let evidence = evidence(session, dashpay, wallet).await?;
    let views = session.route_views(wallet, &evidence).await?;
    Ok(views.into_iter().map(Into::into).collect())
}

async fn view_of(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
    id: &str,
) -> Result<SendRouteView, AppError> {
    views(session, dashpay, wallet)
        .await?
        .into_iter()
        .find(|v| v.id == id)
        .ok_or_else(|| refused("unknown"))
}

/// `sendRouteStart`: records the route, then runs step 1 to a fresh own
/// receiving address under `grant`. Step 1's outcome is noted when it says
/// the move went out; on any failure the record stays unnoted and the
/// source's evidence settles it (nothing recorded there: nothing moved).
pub(crate) async fn start(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
    (source, recipient, amount_duffs, step1_credits): (SendRouteSource, String, u64, u64),
    grant: String,
) -> Result<SendRouteView, AppError> {
    let fee2 = step2_fee();
    let q = sized_step1(dashpay, source, amount_duffs.saturating_add(fee2)).await?;
    if q.total > step1_credits {
        return Err(refused("changed"));
    }
    let own = session.next_receive_address(wallet, None).await?.address;
    let evidence = evidence(session, dashpay, wallet).await?;
    let plan = RoutePlan {
        source: source.into(),
        recipient,
        amount_duffs,
        own_address: own.clone(),
        step1_credits: q.total.to_string(),
        step1_fee_credits: q.fee.to_string(),
        step1_expected_duffs: q.expected,
    };
    let (record, running) = session.route_begin(wallet, plan, &evidence).await?;
    let id = record.id.clone();
    let moved = match source {
        SendRouteSource::Platform => dashpay
            .move_to_core(
                engine::WithdrawAmount::Credits { credits: q.input },
                own,
                q.exit_of,
                grant,
                None,
            )
            .await
            .map(|o| {
                let failed = o.state == engine::PlatformActivityState::Failed;
                (!failed).then_some(o.id)
            })
            .map_err(AppError::from),
        SendRouteSource::Shielded => dashpay
            .unshield_to_core(q.input, Some(own), grant, false, None)
            .await
            .map(|o| Some(o.unresolved.map(|u| u.activity_id).unwrap_or_default()))
            .map_err(AppError::from),
    };
    let outcome = match moved {
        Ok(Some(reference)) => {
            let reference = (!reference.is_empty()).then_some(reference);
            session
                .route_note_step1(wallet, &id, RouteStep1::Sent { reference })
                .await
                .map(|_| ())
                .map_err(AppError::from)
        }
        Ok(None) => Ok(()),
        Err(e) => Err(e),
    };
    drop(running);
    outcome?;
    view_of(session, dashpay, wallet, &id).await
}

/// `sendRouteFinish`: step 2 under `grant` (a `spend` grant).
pub(crate) async fn finish(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
    id: &str,
    grant: String,
) -> Result<SendRouteView, AppError> {
    let draft = session.route_draft(wallet, id).await?;
    session.route_send(wallet, id, draft, grant).await?;
    view_of(session, dashpay, wallet, id).await
}

/// `sendRouteCancel`.
pub(crate) async fn cancel(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
    id: &str,
) -> Result<SendRouteView, AppError> {
    let e = evidence(session, dashpay, wallet).await?;
    let e = e.get(id).copied().unwrap_or(Step1Evidence::Unknown);
    session.route_cancel(wallet, id, e).await?;
    view_of(session, dashpay, wallet, id).await
}

/// `sendRouteDismiss`.
pub(crate) async fn dismiss(
    session: &Arc<NetworkSession>,
    dashpay: &DashPay,
    wallet: WalletId,
    id: &str,
) -> Result<(), AppError> {
    let e = evidence(session, dashpay, wallet).await?;
    let e = e.get(id).copied().unwrap_or(Step1Evidence::Unknown);
    Ok(session.route_dismiss(wallet, id, e).await?)
}
