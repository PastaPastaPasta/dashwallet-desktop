//! Weighted funding tallies, the passing threshold, the fundable set and
//! dash-qt's proposal statuses (research 02 §11.1, Core
//! `CGovernanceObject::CountMatchingVotes`, `GetApprovedProposals`, the
//! trigger builder's budget loop, dash-qt `Proposal::status`).
//!
//! Core counts the latest funding vote of every collateral outpoint that is
//! a masternode of the tip list, weighted 1 (regular) or 4 (evonode). The
//! SPV list carries no outpoints, so the store keeps votes by (outpoint,
//! voting key their signature recovers). The wallet cannot tell that an
//! outpoint it did not resolve is a masternode's holding that key, so
//! [`ranged_tally`] weighs each such vote between 0 and 4 and estimates it
//! by the key's masternodes (MG-02 D1, D2, D64; MG-00 D45). Outpoints the
//! wallet resolved (MG-03) count exactly.

use std::collections::{HashMap, HashSet};

use dashcore::OutPoint;

use crate::params::EVONODE_VOTE_WEIGHT;
use crate::vote::VoteOutcome;

/// Core's passing threshold: `max(min_quorum, valid_weighted / 10)`, where
/// `valid_weighted` is `GetCounts().m_valid_weighted` of the tip list.
pub fn threshold(valid_weighted: u32, min_quorum: u32) -> u32 {
    min_quorum.max(valid_weighted / 10)
}

/// Core's deletion threshold: `max(min_quorum, 2 · valid_weighted / 3)`
/// (`nAbsDeleteReq`, `UpdateSentinelVariables`; MG-02 D83).
pub fn delete_threshold(valid_weighted: u32, min_quorum: u32) -> u32 {
    min_quorum.max((2 * u64::from(valid_weighted) / 3) as u32)
}

/// A masternode's current funding vote on one object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentVote {
    pub outpoint: OutPoint,
    pub outcome: VoteOutcome,
    pub time: i64,
    /// The voting key id recovered from the signature.
    pub key_id: [u8; 20],
    /// The vote's hash (Core `CGovernanceVote::GetHash`), internal order.
    pub vote_hash: [u8; 32],
}

/// Weighted funding votes of one proposal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Tally {
    pub yes: u32,
    pub no: u32,
    pub abstain: u32,
    /// Distinct voters (Core `GetUniqueVoterCount`).
    pub regular_voters: u32,
    pub evonode_voters: u32,
}

impl Tally {
    /// Core `GetAbsoluteYesCount`.
    pub fn absolute_yes(&self) -> i64 {
        i64::from(self.yes) - i64::from(self.no)
    }
}

/// The masternodes of the tip list that hold one voting key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyWeights {
    pub count: u32,
    pub regular: u32,
    pub evonodes: u32,
    /// Holders whose type the list does not carry: revoked masternodes
    /// (MG-02 D34).
    pub unknown: u32,
}

impl KeyWeights {
    pub fn one(weight: Option<u32>) -> Self {
        let mut k = Self {
            count: 0,
            regular: 0,
            evonodes: 0,
            unknown: 0,
        };
        k.add(weight);
        k
    }

    /// Adds a holder of weight 1 or 4, or of an unknown type (`None`).
    pub fn add(&mut self, weight: Option<u32>) {
        self.count += 1;
        match weight {
            Some(EVONODE_VOTE_WEIGHT) => self.evonodes += 1,
            Some(_) => self.regular += 1,
            None => self.unknown += 1,
        }
    }

    /// The most common weight, ties to the lower; a holder of unknown type
    /// counts as regular (D34).
    pub fn common(&self) -> u32 {
        if self.evonodes > self.regular + self.unknown {
            EVONODE_VOTE_WEIGHT
        } else {
            1
        }
    }
}

/// A weight sum the list cannot pin down: its bounds and the estimate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WeightRange {
    pub min: u32,
    pub max: u32,
    pub estimate: u32,
}

impl WeightRange {
    fn add(&mut self, min: u32, max: u32, estimate: u32) {
        self.min += min;
        self.max += max;
        self.estimate += estimate;
    }
}

/// The funding votes of one proposal, attributed as well as the list
/// allows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RangedTally {
    pub yes: WeightRange,
    pub no: WeightRange,
    pub abstain: WeightRange,
    /// Outpoints voting.
    pub voters: u32,
    /// Votes whose weight is not exact.
    pub ranged_votes: u32,
    /// Of those, votes the store holds no countable copy of (MG-02 D71,
    /// D72): whatever the ranges, the row is a close call.
    pub uncounted: u32,
    /// The estimates as a [`Tally`] (statuses and the budget use it).
    pub estimate: Tally,
}

impl RangedTally {
    /// The range of `outcome`.
    fn range(&mut self, outcome: VoteOutcome) -> &mut WeightRange {
        match outcome {
            VoteOutcome::Yes => &mut self.yes,
            VoteOutcome::No => &mut self.no,
            VoteOutcome::Abstain => &mut self.abstain,
        }
    }

    /// Counts one claim; `new_voter` when it is its outpoint's first.
    fn count(&mut self, outcome: VoteOutcome, min: u32, max: u32, estimate: u32, new_voter: bool) {
        self.range(outcome).add(min, max, estimate);
        if new_voter {
            self.voters += 1;
        }
        if min != max {
            self.ranged_votes += 1;
        }
        match estimate {
            0 => {}
            EVONODE_VOTE_WEIGHT => self.estimate.evonode_voters += 1,
            _ => self.estimate.regular_voters += 1,
        }
    }

    /// Adds `votes` the store holds no countable copy of, weighing up to
    /// `max` together, to `outcome` (MG-02 D71, D72).
    pub fn widen(&mut self, outcome: VoteOutcome, max: u32, votes: u32) {
        let r = self.range(outcome);
        r.max = r.max.saturating_add(max);
        self.ranged_votes += votes;
        self.uncounted += votes;
    }

    /// The smallest and largest net yes the ranges allow.
    pub fn net_yes_bounds(&self) -> (i64, i64) {
        (
            i64::from(self.yes.min) - i64::from(self.no.max),
            i64::from(self.yes.max) - i64::from(self.no.min),
        )
    }
}

/// Attributes `votes` to masternodes: `resolved` gives the exact weight of
/// an outpoint the wallet resolved, `holders` the masternodes of a voting
/// key. A vote for an outpoint the wallet did not resolve weighs between 0
/// and an evonode's weight, whatever its key (MG-02 D64): the wallet cannot
/// tell that the outpoint is a masternode's holding that key, and Core
/// counts nothing for one that is not, while a re-signed copy of another
/// masternode's vote (the hash leaves the signature out) stands for a vote
/// of up to 4. Its estimate, per key with `n` masternodes not otherwise
/// accounted for and `c` unresolved outpoints claimed with it: if `c ≤ n`
/// the key's most common weight; if `c > n` that for the `n` newest and 0
/// for the rest. An outpoint claimed by several keys (a key holder signing
/// for an outpoint not theirs) counts once as a voter, and its estimate goes
/// to the one claim whose key has `c ≤ n`, if exactly one has, else to
/// none.
pub fn ranged_tally<'a>(
    votes: impl IntoIterator<Item = &'a CurrentVote>,
    holders: impl Fn(&[u8; 20]) -> Option<KeyWeights>,
    resolved: impl Fn(&OutPoint) -> Option<u32>,
) -> RangedTally {
    let mut t = RangedTally::default();
    for (v, c) in attribute(votes, holders, resolved) {
        t.count(
            v.outcome,
            c.weight.min,
            c.weight.max,
            c.weight.estimate,
            c.new_voter,
        );
    }
    t.estimate.yes = t.yes.estimate;
    t.estimate.no = t.no.estimate;
    t.estimate.abstain = t.abstain.estimate;
    t
}

/// One vote's weight as [`attribute`] sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Claim {
    pub weight: WeightRange,
    /// The vote's outpoint was resolved to its masternode.
    pub exact: bool,
    /// The first claim counted for its outpoint.
    pub new_voter: bool,
}

/// The weight of each vote, by the rules of [`ranged_tally`]. Votes whose
/// key no masternode holds are left out.
pub fn attribute<'a>(
    votes: impl IntoIterator<Item = &'a CurrentVote>,
    holders: impl Fn(&[u8; 20]) -> Option<KeyWeights>,
    resolved: impl Fn(&OutPoint) -> Option<u32>,
) -> Vec<(&'a CurrentVote, Claim)> {
    let unverified = |estimate, new_voter| Claim {
        weight: WeightRange {
            min: 0,
            max: EVONODE_VOTE_WEIGHT,
            estimate,
        },
        exact: false,
        new_voter,
    };
    let mut out = Vec::new();
    let mut claims: HashMap<OutPoint, Vec<&CurrentVote>> = HashMap::new();
    let mut resolved_per_key: HashMap<[u8; 20], u32> = HashMap::new();
    let mut claimed_per_key: HashMap<[u8; 20], u32> = HashMap::new();
    for v in votes {
        match resolved(&v.outpoint) {
            Some(w) => {
                out.push((
                    v,
                    Claim {
                        weight: WeightRange {
                            min: w,
                            max: w,
                            estimate: w,
                        },
                        exact: true,
                        new_voter: true,
                    },
                ));
                *resolved_per_key.entry(v.key_id).or_default() += 1;
            }
            None => {
                *claimed_per_key.entry(v.key_id).or_default() += 1;
                claims.entry(v.outpoint).or_default().push(v);
            }
        }
    }
    // Masternodes of the key not taken by a resolved outpoint, and whether
    // the key claims no more outpoints than that.
    let free = |key: &[u8; 20], k: &KeyWeights| {
        k.count
            .saturating_sub(resolved_per_key.get(key).copied().unwrap_or(0))
    };
    let fits = |key: &[u8; 20], k: &KeyWeights| {
        claimed_per_key.get(key).copied().unwrap_or(0) <= free(key, k)
    };
    let mut by_key: HashMap<[u8; 20], Vec<&CurrentVote>> = HashMap::new();
    for (_, group) in claims {
        if let [v] = group[..] {
            by_key.entry(v.key_id).or_default().push(v);
            continue;
        }
        let known: Vec<(&CurrentVote, KeyWeights)> = group
            .iter()
            .filter_map(|v| holders(&v.key_id).map(|k| (*v, k)))
            .collect();
        let fitting: Vec<usize> = (0..known.len())
            .filter(|&i| fits(&known[i].0.key_id, &known[i].1))
            .collect();
        let chosen = match fitting[..] {
            [i] => Some(i),
            _ => None,
        };
        for (i, (v, k)) in known.iter().enumerate() {
            let estimate = if chosen == Some(i) { k.common() } else { 0 };
            out.push((*v, unverified(estimate, i == 0)));
        }
    }
    for (key, mut group) in by_key {
        let Some(k) = holders(&key) else { continue };
        let n = if fits(&key, &k) {
            usize::MAX
        } else {
            free(&key, &k) as usize
        };
        group.sort_by(|a, b| b.time.cmp(&a.time).then(a.vote_hash.cmp(&b.vote_hash)));
        for (i, v) in group.into_iter().enumerate() {
            let estimate = if i < n { k.common() } else { 0 };
            out.push((v, unverified(estimate, true)));
        }
    }
    out
}

/// A proposal in the budget computation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetCandidate {
    /// Display order (the tie-break compares it as Core's `uint256`).
    pub hash: String,
    pub payment_amount: u64,
    pub absolute_yes: i64,
}

/// The budget the passing proposals fit into: Core's trigger builder over
/// `GetApprovedProposals` (absolute yes ≥ threshold, most yes first, ties by
/// the larger hash), each added while the running total stays within
/// `budget`. The caller picks the candidates (MG-02 D65).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Fundable {
    pub hashes: Vec<String>,
    pub allocated: u64,
}

pub fn fundable(candidates: &[BudgetCandidate], threshold: u32, budget: u64) -> Fundable {
    let mut approved: Vec<&BudgetCandidate> = candidates
        .iter()
        .filter(|c| c.absolute_yes >= i64::from(threshold))
        .collect();
    approved.sort_by(|a, b| {
        b.absolute_yes
            .cmp(&a.absolute_yes)
            .then_with(|| b.hash.cmp(&a.hash))
    });
    let mut out = Fundable::default();
    for c in approved {
        if out.allocated.saturating_add(c.payment_amount) > budget {
            continue;
        }
        out.allocated += c.payment_amount;
        out.hashes.push(c.hash.clone());
    }
    out
}

/// A budget candidate with the range of its absolute yes count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RangedCandidate {
    /// Display order, as [`BudgetCandidate::hash`].
    pub hash: String,
    pub payment_amount: u64,
    pub estimate: i64,
    pub low: i64,
    pub high: i64,
}

/// The [`fundable`] set with each candidate at the yes count `count` gives.
pub fn fundable_at(
    candidates: &[RangedCandidate],
    threshold: u32,
    budget: u64,
    count: impl Fn(&RangedCandidate) -> i64,
) -> HashSet<String> {
    let c: Vec<BudgetCandidate> = candidates
        .iter()
        .map(|r| BudgetCandidate {
            hash: r.hash.clone(),
            payment_amount: r.payment_amount,
            absolute_yes: count(r),
        })
        .collect();
    fundable(&c, threshold, budget).hashes.into_iter().collect()
}

/// The candidates whose place in the [`fundable`] set the vote ranges
/// could change (MG-00 D45): those not shown funded, or shown unfunded, at
/// every count the ranges allow. The greedy loop skips what does not fit,
/// so no handful of scenarios bounds a candidate's place (MG-02 D48, D67);
/// this over-approximates instead, and may mark more than could change.
/// With candidate X at its low and the others at their highs, those that
/// may rank above X and are not surely unfunded take at most their cost:
/// if X still fits, and its low passes, it is surely funded. With X at its
/// high, the surely funded ones that surely rank above it take at least
/// theirs: if X no longer fits, it is surely unfunded. Each answer feeds
/// the others until none changes. Candidates that cannot reach `threshold`
/// take part in no scenario and are left out.
pub fn budget_close_calls(
    candidates: &[RangedCandidate],
    threshold: u32,
    budget: u64,
) -> HashSet<String> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Place {
        Open,
        Funded,
        Unfunded,
    }
    let thr = i64::from(threshold);
    let budget = u128::from(budget);
    let reachable: Vec<&RangedCandidate> = candidates.iter().filter(|r| r.high >= thr).collect();
    let mut place: Vec<Place> = reachable
        .iter()
        .map(|r| {
            if u128::from(r.payment_amount) > budget {
                Place::Unfunded
            } else {
                Place::Open
            }
        })
        .collect();
    loop {
        let costs = |of: fn(Place) -> bool, count: fn(&RangedCandidate) -> i64| {
            CostsAbove::new(
                reachable
                    .iter()
                    .zip(&place)
                    .filter(|(_, p)| of(**p))
                    .map(|(r, _)| ((count(r), r.hash.as_str()), r.payment_amount)),
            )
        };
        let may = costs(|p| p != Place::Unfunded, |r| r.high);
        let sure = costs(|p| p == Place::Funded, |r| r.low);
        let mut changed = false;
        for (r, p) in reachable.iter().zip(&mut place) {
            if *p != Place::Open {
                continue;
            }
            let cost = u128::from(r.payment_amount);
            let (low, high) = ((r.low, r.hash.as_str()), (r.high, r.hash.as_str()));
            // `may` counts the candidate itself unless its range is a point.
            let itself = if high > low { cost } else { 0 };
            if r.low >= thr && may.above(low) - itself + cost <= budget {
                *p = Place::Funded;
            } else if sure.above(high) + cost > budget {
                *p = Place::Unfunded;
            } else {
                continue;
            }
            changed = true;
        }
        if !changed {
            break;
        }
    }
    reachable
        .iter()
        .zip(&place)
        .filter(|(_, p)| **p == Place::Open)
        .map(|(r, _)| r.hash.clone())
        .collect()
}

/// Candidates' costs by their rank (a yes count, ties by the larger hash,
/// as [`fundable`] orders them), summed over those ranking above a rank.
struct CostsAbove<'a> {
    ranks: Vec<(i64, &'a str)>,
    /// `sums[i]`: the cost of `ranks[i..]`.
    sums: Vec<u128>,
}

impl<'a> CostsAbove<'a> {
    fn new(items: impl Iterator<Item = ((i64, &'a str), u64)>) -> Self {
        let mut items: Vec<_> = items.collect();
        items.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let mut sums = vec![0u128; items.len() + 1];
        for i in (0..items.len()).rev() {
            sums[i] = sums[i + 1] + u128::from(items[i].1);
        }
        Self {
            ranks: items.into_iter().map(|(rank, _)| rank).collect(),
            sums,
        }
    }

    fn above(&self, rank: (i64, &str)) -> u128 {
        self.sums[self.ranks.partition_point(|r| *r <= rank)]
    }
}

/// dash-qt `ProposalStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Status {
    Funded,
    Lapsed,
    Confirming,
    Pending,
    Passing,
    Failing,
    Voting,
    Unfunded,
}

impl Status {
    /// dash-qt's sort group (`ProposalModel::data`, `EditRole`).
    pub fn sort_group(self) -> u8 {
        match self {
            Self::Funded => 0,
            Self::Passing => 1,
            Self::Unfunded => 2,
            Self::Voting => 3,
            Self::Confirming => 4,
            Self::Pending => 5,
            Self::Failing => 6,
            Self::Lapsed => 7,
        }
    }
}

/// What dash-qt's status rule reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatusInput {
    pub funded_height: Option<u32>,
    /// `now ≥ end_epoch`.
    pub lapsed: bool,
    pub collateral_confirmations: u32,
    pub required_confirmations: u32,
    /// Relayed to the network (a synced object, or a submitted one).
    pub broadcast: bool,
    pub in_maturity_window: bool,
    pub absolute_yes: i64,
    pub threshold: u32,
    pub fundable: bool,
}

/// dash-qt `Proposal::status`, in its evaluation order.
pub fn status(i: &StatusInput) -> Status {
    if i.funded_height.is_some() {
        Status::Funded
    } else if i.lapsed {
        Status::Lapsed
    } else if i.collateral_confirmations < i.required_confirmations {
        Status::Confirming
    } else if !i.broadcast {
        Status::Pending
    } else if i.in_maturity_window {
        if i.fundable {
            Status::Passing
        } else {
            Status::Failing
        }
    } else if i.absolute_yes < i64::from(i.threshold) {
        Status::Voting
    } else if i.fundable {
        Status::Passing
    } else {
        Status::Unfunded
    }
}

/// dash-qt's list order: status group, then the vote deficit (smallest
/// first) clamped to 16 bits.
pub fn sort_key(status: Status, absolute_yes: i64, threshold: u32) -> i64 {
    let deficit = (i64::from(threshold) - absolute_yes).clamp(-32768, 32767);
    (i64::from(status.sort_group()) << 16) + deficit
}
