//! Post-V24 denomination promotion and demotion (Dash Core
//! `src/coinjoin/common.h` `ShouldPromoteDenoms`/`ShouldDemoteDenoms`,
//! `client.cpp` `DoAutomaticDenominating`/`SelectRebalanceInputs`,
//! `wallet/coinjoin.cpp` `GetDenominationCounts`/`SelectFullyMixedForPromotion`).
//!
//! A promotion spends ten fully mixed coins of a denomination for one coin of
//! the next larger one; a demotion spends one fully mixed coin for ten of the
//! next smaller one. Both run in a session at the smaller denomination.

use std::collections::HashSet;

use crate::client::MixCoin;
use crate::denoms::DENOMINATIONS;
use crate::messages::denomination_to_amount;

/// Coins of the smaller denomination per coin of the larger (`PROMOTION_RATIO`).
pub const PROMOTION_RATIO: usize = 10;

/// The gap is this fraction of the goal (`GAP_DIVISOR`).
pub const GAP_DIVISOR: u32 = 5;

/// The smallest gap that keeps a conversion from making the opposite one
/// worthwhile (`MIN_GAP_THRESHOLD`).
pub const MIN_GAP_THRESHOLD: u32 = (PROMOTION_RATIO as u32).div_ceil(2);

/// `FLAG_PROMOTION` of `dsa` (`CCoinJoinAccept`).
pub const FLAG_PROMOTION: u8 = 1;
/// `FLAG_DEMOTION` of `dsa`.
pub const FLAG_DEMOTION: u8 = 1 << 1;

/// `GetGapThreshold`.
pub fn gap_threshold(goal: u32) -> u32 {
    (goal / GAP_DIVISOR).max(MIN_GAP_THRESHOLD)
}

fn deficit(count: u32, goal: u32) -> u32 {
    goal.saturating_sub(count)
}

/// `ShouldPromoteDenoms`.
pub fn should_promote(smaller: u32, larger: u32, smaller_fully_mixed: u32, goal: u32) -> bool {
    if smaller < goal / 2 || (smaller_fully_mixed as usize) < PROMOTION_RATIO {
        return false;
    }
    deficit(larger, goal) > deficit(smaller, goal) + gap_threshold(goal)
}

/// `ShouldDemoteDenoms`.
pub fn should_demote(larger: u32, smaller: u32, larger_fully_mixed: u32, goal: u32) -> bool {
    if larger < goal / 2 || larger_fully_mixed < 1 {
        return false;
    }
    deficit(smaller, goal) > deficit(larger, goal) + gap_threshold(goal)
}

/// The denomination bit one step larger (`GetLargerAdjacentDenom`); `None`
/// for the largest or an invalid one.
pub fn larger_denom(denom: u32) -> Option<u32> {
    denomination_to_amount(denom)?;
    (denom > 1).then_some(denom >> 1)
}

/// Which way a conversion goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebalanceKind {
    Promotion,
    Demotion,
}

impl RebalanceKind {
    /// The `dsa` flag that declares it.
    pub fn dsa_flag(self) -> u8 {
        match self {
            Self::Promotion => FLAG_PROMOTION,
            Self::Demotion => FLAG_DEMOTION,
        }
    }

    /// Inputs of the entry.
    pub fn input_count(self) -> usize {
        match self {
            Self::Promotion => PROMOTION_RATIO,
            Self::Demotion => 1,
        }
    }

    /// Outputs of the entry.
    pub fn output_count(self) -> usize {
        match self {
            Self::Promotion => 1,
            Self::Demotion => PROMOTION_RATIO,
        }
    }
}

/// A conversion worth making: `denom` is the session denomination, the
/// smaller of the two.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rebalance {
    pub denom: u32,
    pub kind: RebalanceKind,
}

impl Rebalance {
    /// The amount of the entry's inputs.
    pub fn input_amount(&self) -> Option<u64> {
        match self.kind {
            RebalanceKind::Promotion => denomination_to_amount(self.denom),
            RebalanceKind::Demotion => denomination_to_amount(larger_denom(self.denom)?),
        }
    }

    /// The amount of the entry's outputs.
    pub fn output_amount(&self) -> Option<u64> {
        match self.kind {
            RebalanceKind::Promotion => denomination_to_amount(larger_denom(self.denom)?),
            RebalanceKind::Demotion => denomination_to_amount(self.denom),
        }
    }
}

/// Per-denomination coin counts, indexed as [`DENOMINATIONS`]
/// (`CoinJoinDenomCounts`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DenomCounts {
    pub total: [u32; 5],
    pub fully_mixed: [u32; 5],
}

/// The conversions `DoAutomaticDenominating` would look for, larger pairs
/// first and a pair's promotion before its demotion. Nothing unless V24
/// is known to be active.
pub fn opportunities(counts: &DenomCounts, goal: u32, v24_active: bool) -> Vec<Rebalance> {
    let mut out = Vec::new();
    if !v24_active {
        return out;
    }
    for i in 0..DENOMINATIONS.len() - 1 {
        let denom = 1u32 << (i + 1);
        let (larger, smaller) = (i, i + 1);
        if should_promote(
            counts.total[smaller],
            counts.total[larger],
            counts.fully_mixed[smaller],
            goal,
        ) {
            out.push(Rebalance {
                denom,
                kind: RebalanceKind::Promotion,
            });
        }
        if should_demote(
            counts.total[larger],
            counts.total[smaller],
            counts.fully_mixed[larger],
            goal,
        ) {
            out.push(Rebalance {
                denom,
                kind: RebalanceKind::Demotion,
            });
        }
    }
    out
}

/// The entry's inputs from fully mixed, spendable `coins` (shuffled by the
/// caller): for a promotion ten of the session amount, distinct
/// transactions first, then siblings (`SelectFullyMixedForPromotion`); for a
/// demotion one of the larger amount (`SelectTxDSInsByDenomination` cut to
/// one). No two inputs pay the same script. `None` when there are not
/// enough.
pub fn select_inputs(rebalance: &Rebalance, coins: &[MixCoin]) -> Option<Vec<MixCoin>> {
    let amount = rebalance.input_amount()?;
    let want = rebalance.kind.input_count();
    let mut txids = HashSet::new();
    // Dash Core refuses an entry whose inputs pay one script twice, and can
    // take the collateral for it (`IsValidInOuts`): a script counts as used
    // only once a coin paying it is picked.
    let mut scripts = HashSet::new();
    let mut picked = Vec::new();
    let mut siblings = Vec::new();
    for c in coins.iter().filter(|c| c.value == amount) {
        if !txids.contains(&c.outpoint.txid) && !scripts.contains(&c.script_pubkey) {
            txids.insert(c.outpoint.txid);
            scripts.insert(c.script_pubkey.clone());
            picked.push(c.clone());
        } else {
            siblings.push(c);
        }
    }
    if rebalance.kind == RebalanceKind::Promotion {
        for c in siblings {
            if picked.len() == want {
                break;
            }
            if scripts.insert(c.script_pubkey.clone()) {
                picked.push(c.clone());
            }
        }
    }
    picked.truncate(want);
    (picked.len() == want).then_some(picked)
}
