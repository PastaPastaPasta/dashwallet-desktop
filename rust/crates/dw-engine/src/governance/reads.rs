//! The read calls (mg-engine §2.2, §2.3): the clock and the budget from the
//! tip, proposal rows and votes from the store. Memory only.

use dw_governance::clock;
use dw_governance::object::{atoi_u32, display_hex, outpoint_short, parse_display_hex};
use dw_governance::params::{GovernanceParams, PROPOSAL_FEE_CONFIRMATIONS, governance_params};
use dw_governance::store::{GovernanceStore, ObjectKind};
use dw_governance::tally::{self, RangedCandidate, StatusInput};
use dw_governance::vote::SentinelSignal;

use super::records::{
    CurrentVoteRow, GovernanceClock, GovernanceInfo, ProposalCounts, ProposalDetail, ProposalQuery,
    ProposalRow, ProposalScope, ProposalStatus, SignalTallies, SuperblockDate, VoteSignal,
};
use super::sync::{GovernanceRuntime, ListSnapshot};
use super::{Governance, GovernanceError, superblock_budget};
use crate::events::unix_now;

/// How far ahead an estimated cutoff counts as soon: two days (MG-06 D13).
const CUTOFF_SOON_SECS: u64 = 2 * 24 * 60 * 60;

/// Whether a cutoff estimated at `cutoff` is at most two days after `now`.
fn cutoff_soon(cutoff: u64, now: u64) -> bool {
    cutoff <= now.saturating_add(CUTOFF_SOON_SECS)
}

/// Now in the store's seconds.
pub(super) fn now() -> i64 {
    i64::try_from(unix_now()).unwrap_or(i64::MAX)
}

/// Most superblocks [`Governance::upcoming_superblocks`] lists.
pub const MAX_UPCOMING_SUPERBLOCKS: u32 = 24;

/// The tip a read is answered for.
#[derive(Debug, Clone, Copy)]
pub(super) struct Tip {
    pub height: u32,
    /// The ETA base: the tip's time, or now when that is older.
    pub eta_base: u64,
}

/// Every proposal row with what the counts need.
struct Table {
    rows: Vec<ProposalRow>,
    threshold: u32,
    budget: u64,
    allocated: u64,
}

impl Governance {
    pub(super) fn runtime(&self) -> Result<&GovernanceRuntime, GovernanceError> {
        self.session.live()?;
        Ok(&self.session.governance)
    }

    pub(super) fn params(&self) -> GovernanceParams {
        governance_params(self.session.network.core_network())
    }

    pub(super) fn tip(&self) -> Result<Tip, GovernanceError> {
        let rt = self.runtime()?;
        let (height, time) = {
            let t = self.session.hub.tracker();
            (t.tip_height(), t.snapshot().tip_time)
        };
        let Some(height) = height else {
            return Err(GovernanceError::NotSynced {
                phase: rt.shared.progress().phase.into(),
            });
        };
        let now = unix_now();
        Ok(Tip {
            height,
            eta_base: time.map_or(now, |t| t.max(now)),
        })
    }

    /// The runtime of a call that stores and relays votes: sync on, and a
    /// run reached `synced` (D40).
    pub(super) fn require_relaying(&self) -> Result<&GovernanceRuntime, GovernanceError> {
        if !self.runtime()?.enabled() {
            return Err(GovernanceError::SyncDisabled);
        }
        self.require_synced()
    }

    /// `governance.not_synced{phase}` until a run reached `synced` (MG-00
    /// D21).
    pub(super) fn require_synced(&self) -> Result<&GovernanceRuntime, GovernanceError> {
        let rt = self.runtime()?;
        let p = rt.shared.progress();
        if p.last_synced_at.is_none() {
            return Err(GovernanceError::NotSynced {
                phase: p.phase.into(),
            });
        }
        drop(p);
        Ok(rt)
    }

    /// The governance clock for the tip (QT-026).
    pub fn clock(&self) -> Result<GovernanceClock, GovernanceError> {
        let tip = self.tip()?;
        Ok(clock_at(&self.params(), tip))
    }

    /// Core's `getgovernanceinfo` numbers, the budget, the threshold and,
    /// once synced, the proposal counts.
    pub fn info(&self) -> Result<GovernanceInfo, GovernanceError> {
        let tip = self.tip()?;
        let rt = self.runtime()?;
        let p = self.params();
        let clock = clock_at(&p, tip);
        let list = rt.list();
        let (valid_masternodes, valid_evonodes, valid_weight) = valid_counts(&list);
        let synced = rt.shared.progress().last_synced_at.is_some();
        let now = now();
        let table = {
            let store = rt.shared.store();
            build_table(&self.session.network, &store, tip.height, now)
        };
        let (proposals, allocated, unallocated) = if synced {
            let mut c = ProposalCounts {
                passing: 0,
                failing: 0,
                unfunded: 0,
                total: 0,
                close_call: 0,
            };
            for r in table.rows.iter().filter(|r| r.end_epoch > now) {
                c.total += 1;
                match r.status {
                    ProposalStatus::Passing | ProposalStatus::Funded => c.passing += 1,
                    ProposalStatus::Failing | ProposalStatus::Voting => c.failing += 1,
                    ProposalStatus::Unfunded => c.unfunded += 1,
                    _ => {}
                }
                c.close_call += u32::from(r.close_call);
            }
            (
                Some(c),
                Some(table.allocated),
                Some(table.budget.saturating_sub(table.allocated)),
            )
        } else {
            (None, None, None)
        };
        Ok(GovernanceInfo {
            clock,
            superblock_cycle: p.superblock_cycle,
            maturity_window: p.maturity_window,
            target_spacing: p.target_spacing_secs,
            proposal_fee: p.proposal_fee,
            budget: table.budget,
            passing_threshold: table.threshold,
            valid_masternodes,
            valid_evonodes,
            valid_weight,
            proposals,
            allocated_estimate: allocated,
            unallocated_estimate: unallocated,
        })
    }

    /// The next `count` superblocks (at most 24) with their ETAs and budgets.
    pub fn upcoming_superblocks(&self, count: u32) -> Result<Vec<SuperblockDate>, GovernanceError> {
        if count > MAX_UPCOMING_SUPERBLOCKS {
            return Err(crate::EngineError::InvalidArgument(format!(
                "count must be at most {MAX_UPCOMING_SUPERBLOCKS}"
            ))
            .into());
        }
        let tip = self.tip()?;
        let network = &self.session.network;
        let params = self.params();
        Ok(clock::upcoming_superblocks(&params, tip.height, count)
            .into_iter()
            .map(|height| {
                let cutoff = height.saturating_sub(params.maturity_window);
                let cutoff_estimate = clock::estimated_time(tip.height, tip.eta_base, cutoff);
                SuperblockDate {
                    height,
                    estimated_time: clock::estimated_time(tip.height, tip.eta_base, height),
                    budget: superblock_budget(network, height),
                    voting_cutoff_height: cutoff,
                    voting_cutoff_estimate: cutoff_estimate,
                    cutoff_soon: cutoff_soon(cutoff_estimate, unix_now()),
                }
            })
            .collect())
    }

    /// The confirmed proposals (MG-02 D3) in dash-qt's order.
    pub fn proposals(&self, query: ProposalQuery) -> Result<Vec<ProposalRow>, GovernanceError> {
        let rt = self.require_synced()?;
        let tip = self.tip()?;
        let now = now();
        let needle = query.text.map(|t| t.to_lowercase());
        let table = build_table(&self.session.network, &rt.shared.store(), tip.height, now);
        Ok(table
            .rows
            .into_iter()
            .filter(|r| query.scope == ProposalScope::All || r.end_epoch > now)
            .filter(|r| {
                needle.as_ref().is_none_or(|n| {
                    r.name.to_lowercase().contains(n) || r.url.to_lowercase().contains(n)
                })
            })
            .collect())
    }

    /// One confirmed proposal with its object's fields.
    pub fn proposal(&self, hash: String) -> Result<ProposalDetail, GovernanceError> {
        let rt = self.require_synced()?;
        let tip = self.tip()?;
        let key = parse_hash(&hash)?;
        let store = rt.shared.store();
        let Some(o) = store
            .object(&key)
            .filter(|o| matches!(o.kind, ObjectKind::Proposal(_)))
        else {
            return Err(GovernanceError::ProposalNotFound { hash });
        };
        let table = build_table(&self.session.network, &store, tip.height, now());
        let row = table
            .rows
            .into_iter()
            .find(|r| r.hash == o.hash_hex)
            .ok_or(GovernanceError::ProposalNotFound { hash })?;
        let signal = |s| store.signal_tally(&key, s).into();
        Ok(ProposalDetail {
            row,
            collateral_txid: display_hex(&o.object.collateral_hash),
            created_at: o.object.time,
            data_json: o.object.data_text(),
            signals: SignalTallies {
                valid: signal(SentinelSignal::Valid),
                delete: signal(SentinelSignal::Delete),
                endorsed: signal(SentinelSignal::Endorsed),
            },
            deletion_marked_at: store.deletion_mark(&key),
        })
    }

    /// Core's `gobject getcurrentvotes`: the current votes of every signal
    /// on a proposal (MG-02 D86), optionally of one outpoint
    /// (`"<txid>-<n>"`, read as Core reads its txid and vout arguments,
    /// MG-05 D10), each with its weight range.
    pub fn current_votes(
        &self,
        hash: String,
        outpoint: Option<String>,
    ) -> Result<Vec<CurrentVoteRow>, GovernanceError> {
        let rt = self.require_synced()?;
        let key = parse_hash(&hash)?;
        let outpoint = outpoint
            .as_deref()
            .map(parse_vote_outpoint)
            .transpose()?
            .flatten();
        let store = rt.shared.store();
        if !is_proposal(&store, &key) {
            return Err(GovernanceError::ProposalNotFound { hash });
        }
        Ok(vote_rows(&store, &key)
            .into_iter()
            .filter(|r| outpoint.as_ref().is_none_or(|o| &r.outpoint == o))
            .collect())
    }
}

/// The current votes on `key` with the weights its tallies give them
/// (MG-02 D72, D82), in Core's order: by outpoint as `COutPoint` compares
/// (the txid's internal bytes, then the index), then by signal (D86).
fn vote_rows(store: &GovernanceStore, key: &[u8; 32]) -> Vec<CurrentVoteRow> {
    let mut votes: Vec<_> = tally::attribute(
        store.votes_on(key),
        |k| store.key_weights(k),
        |o| store.exact_weight(key, o),
    )
    .into_iter()
    .map(|vc| (VoteSignal::Funding, vc))
    .collect();
    for signal in SentinelSignal::ALL {
        votes.extend(
            tally::attribute(
                store.signal_votes_of(key, signal),
                |k| store.key_weights(k),
                |o| store.resolved(o).map(|r| r.weight),
            )
            .into_iter()
            .map(|vc| (signal.into(), vc)),
        );
    }
    votes.sort_by(|(sa, (a, _)), (sb, (b, _))| {
        (a.outpoint, sa, a.time).cmp(&(b.outpoint, sb, b.time))
    });
    votes
        .into_iter()
        .map(|(signal, (v, c))| CurrentVoteRow {
            outpoint: outpoint_short(&v.outpoint),
            signal,
            time: v.time,
            outcome: v.outcome.into(),
            weight: c.weight.into(),
            exact: c.exact,
        })
        .collect()
}

/// Whether `hash` is a proposal the store holds (not a trigger).
pub(super) fn is_proposal(store: &GovernanceStore, hash: &[u8; 32]) -> bool {
    store
        .object(hash)
        .is_some_and(|o| matches!(o.kind, ObjectKind::Proposal(_)))
}

/// `current_votes`' outpoint `"<txid>-<n>"` as Core's `getcurrentvotes`
/// reads its two arguments (MG-05 D10): the txid by `ParseHashV` (64 hex
/// characters, any case), the index by `LocaleIndependentAtoi<uint32_t>`
/// (so `"<txid>-x"` is index 0). In `outpoint_short` form, which every
/// vote row uses, so the filter compares values. `None` for the null
/// outpoint (a zero txid, index `u32::MAX`), which Core's
/// `GetCurrentVotes` takes as no filter.
fn parse_vote_outpoint(text: &str) -> Result<Option<String>, GovernanceError> {
    let bad = || {
        GovernanceError::from(crate::EngineError::InvalidArgument(format!(
            "not an outpoint \"<txid>-<n>\": {text:?}"
        )))
    };
    let (txid, vout) = text.split_once('-').ok_or_else(bad)?;
    let txid = parse_display_hex(txid).ok_or_else(bad)?;
    let outpoint = dashcore::OutPoint::new(dashcore::Txid::from_byte_array(txid), atoi_u32(vout));
    Ok((!outpoint.is_null()).then(|| outpoint_short(&outpoint)))
}

pub(super) fn parse_hash(hash: &str) -> Result<[u8; 32], GovernanceError> {
    parse_display_hex(hash).ok_or_else(|| {
        crate::EngineError::InvalidArgument(format!("not a 64-hex object hash: {hash:?}")).into()
    })
}

fn clock_at(p: &GovernanceParams, tip: Tip) -> GovernanceClock {
    let c = clock::clock(p, tip.height, tip.eta_base);
    GovernanceClock {
        tip_height: tip.height,
        cycle_progress: c.cycle_progress,
        last_superblock: c.last_superblock,
        next_superblock: c.next_superblock,
        blocks_to_superblock: c.blocks_to_superblock,
        superblock_eta: c.superblock_eta,
        voting_cutoff_estimate: clock::estimated_time(tip.height, tip.eta_base, c.voting_cutoff),
        voting_cutoff_height: c.voting_cutoff,
        voting_open: c.voting_open,
    }
}

/// Valid masternodes, valid evonodes and their weight (Core
/// `m_valid_weighted`).
fn valid_counts(list: &ListSnapshot) -> (u32, u32, u32) {
    let valid = list.entries.iter().filter(|e| e.is_valid);
    let (mut regular, mut evo, mut weight) = (0u32, 0u32, 0u32);
    for e in valid {
        if e.is_evonode {
            evo += 1;
        } else {
            regular += 1;
        }
        weight += ListSnapshot::weight(e);
    }
    (regular + evo, evo, weight)
}

/// Every confirmed proposal's row: the ranged tally, the fundable set on
/// the estimates, dash-qt's status, and whether the ranges could change it
/// (MG-00 D45).
fn build_table(network: &crate::DashNetwork, store: &GovernanceStore, tip: u32, now: i64) -> Table {
    let p = governance_params(network.core_network());
    let threshold = tally::threshold(store.valid_weight(), p.min_quorum);
    let (_, next) = clock::nearest_superblocks(&p, tip);
    let budget = superblock_budget(network, next);
    let maturity = clock::in_maturity_window(&p, tip);

    let tallied: Vec<_> = store
        .proposals()
        .map(|(o, d)| {
            let t = store.tally(&o.object.hash());
            (o, d, t)
        })
        .collect();
    // The fundable set is dash-qt's (`getFundableProposalHashes`) over the
    // current proposals: the wallet keeps no lapsed one, which Core's
    // trigger builder would not pay (MG-02 D65, D69). An amount
    // `ParsePaymentAmount` refuses is skipped, as the builder does.
    let candidates: Vec<RangedCandidate> = tallied
        .iter()
        .filter(|(_, d, _)| d.end_epoch.is_none_or(|e| e > now))
        .filter_map(|(o, d, t)| {
            let (low, high) = t.net_yes_bounds();
            Some(RangedCandidate {
                hash: o.hash_hex.clone(),
                payment_amount: d.payable_amount?,
                estimate: t.estimate.absolute_yes(),
                low,
                high,
            })
        })
        .collect();
    let estimate = tally::fundable_at(&candidates, threshold, budget, |r| r.estimate);
    let budget_close = tally::budget_close_calls(&candidates, threshold, budget);
    let allocated = tallied
        .iter()
        .filter(|(o, _, _)| estimate.contains(&o.hash_hex))
        .filter_map(|(_, d, _)| d.payable_amount)
        .sum();

    let mut keyed: Vec<(i64, ProposalRow)> = tallied
        .into_iter()
        .map(|(o, d, t)| {
            let lapsed = d.end_epoch.is_some_and(|e| now >= e);
            let funded_height = store.funded_height(&o.hash_hex, tip);
            let absolute_yes = t.estimate.absolute_yes();
            let fundable = estimate.contains(&o.hash_hex);
            let status = tally::status(&StatusInput {
                funded_height,
                lapsed,
                // Core relays a proposal only once its collateral matured.
                collateral_confirmations: PROPOSAL_FEE_CONFIRMATIONS,
                required_confirmations: PROPOSAL_FEE_CONFIRMATIONS,
                broadcast: true,
                in_maturity_window: maturity,
                absolute_yes,
                threshold,
                fundable,
            });
            let (min_net, max_net) = t.net_yes_bounds();
            let thr = i64::from(threshold);
            let close_call = !lapsed
                && funded_height.is_none()
                && ((min_net >= thr) != (max_net >= thr)
                    || budget_close.contains(&o.hash_hex)
                    || t.uncounted > 0);
            let row = ProposalRow {
                hash: o.hash_hex.clone(),
                name: d.name.clone().unwrap_or_default(),
                url: d.url.clone().unwrap_or_default(),
                payment_address: d.payment_address.clone().unwrap_or_default(),
                payment_amount: d.payment_amount.unwrap_or(0),
                start_epoch: d.start_epoch.unwrap_or(0),
                end_epoch: d.end_epoch.unwrap_or(0),
                payments_requested: d.payments_requested(&p),
                status: status.into(),
                close_call,
                tally: t.into(),
                funded_height,
            };
            (tally::sort_key(status, absolute_yes, threshold), row)
        })
        .collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.hash.cmp(&b.1.hash)));
    Table {
        rows: keyed.into_iter().map(|(_, r)| r).collect(),
        threshold,
        budget,
        allocated,
    }
}
