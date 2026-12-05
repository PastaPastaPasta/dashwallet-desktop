//! Coin selection and fee planning for a payment, as pure functions.
//!
//! The plan fixes the input set, every output amount, the change and the fee
//! before anything is reserved or signed. `prepare` then hands key-wallet's
//! `TransactionBuilder` exactly that input set plus the change as an explicit
//! output, which makes the builder reproduce the plan instead of re-deciding
//! it; the caller checks the built transaction
//! against the plan.
//!
//! Sizes follow key-wallet's builder estimate (`calculate_base_size`):
//! 8 bytes of version/type/locktime, 1 byte of input count, the output-count
//! varint, every output (`8 + varint(len) + script`), 148 bytes per P2PKH
//! input, and a budgeted change output, which the builder always counts
//! because `prepare` always sets a change address.
//!
//! Policy (dash-qt / Dash Core `CreateTransaction`):
//! - automatic selection uses key-wallet's branch-and-bound selector over the
//!   candidate set; coin control (`UseAll`) spends every chosen coin;
//! - change is kept only when it is above the dust threshold of its script
//!   (`3 × (output size + 148)`, 546 duffs for P2PKH); otherwise it goes to
//!   the fee;
//! - with "subtract fee from amount" the recipients that ticked it pay the
//!   size-based fee, split equally, the first of them paying the remainder;
//!   a dust remainder that cannot become change goes to the fee first, and
//!   they pay only the rest of it (Core's `to_reduce`);
//! - selection for a subtract-fee payment targets the amounts alone, because
//!   the fee comes out of them.

use dashcore::ScriptBuf;
use key_wallet::Utxo;
use key_wallet::wallet::managed_wallet_info::coin_selection::{
    CoinSelector, SelectionError, SelectionStrategy,
};
use key_wallet::wallet::managed_wallet_info::fee::FeeRate;

/// Bytes key-wallet budgets for one signed P2PKH input.
pub(crate) const INPUT_SIZE: usize = 148;
/// key-wallet refuses transactions with more inputs (relay size cap).
pub(crate) const MAX_INPUTS: usize = 500;
/// Dash Core `MAX_MONEY`: 21 million DASH in duffs.
pub(crate) const MAX_MONEY: u64 = 21_000_000 * 100_000_000;

/// One recipient output of a plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlanOutput {
    pub script: ScriptBuf,
    pub amount: u64,
    pub subtract_fee: bool,
}

/// Which inputs a plan may use.
#[derive(Debug, Clone, Copy)]
pub(crate) enum InputChoice<'a> {
    /// Choose from these candidates (automatic coin selection).
    Select(&'a [Utxo]),
    /// Spend exactly these coins (coin control).
    UseAll(&'a [Utxo]),
}

/// A complete payment: inputs, outputs, change and fee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    /// The coins to spend, in selection order.
    pub inputs: Vec<Utxo>,
    /// Recipient amounts in recipient order, after any fee subtraction.
    pub amounts: Vec<u64>,
    /// Change output value; `None` when the remainder went to the fee.
    pub change: Option<u64>,
    /// What the transaction pays: inputs − outputs.
    pub fee: u64,
    /// The builder's size estimate of the transaction, in bytes.
    pub estimated_size: usize,
}

impl Plan {
    pub fn total_in(&self) -> u64 {
        self.inputs.iter().map(Utxo::value).sum()
    }

    pub fn total_sent(&self) -> u64 {
        self.amounts.iter().sum()
    }

    /// The fee beyond `rate` for the transaction's size: a dust remainder,
    /// and a CoinJoin payment's change (U-06b).
    pub fn left_over(&self, rate: FeeRate) -> u64 {
        fee_for(rate, self.estimated_size).map_or(0, |f| self.fee.saturating_sub(f))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum PlanError {
    /// The recipients alone need more than the candidates hold.
    #[error("amount exceeds the available {available}")]
    AmountExceedsBalance { available: u64 },
    /// The recipients fit, but not with the fee.
    #[error("amount with fee {fee} exceeds the available {available}")]
    AmountWithFeeExceedsBalance { fee: u64, available: u64 },
    /// A subtract-fee recipient would be left with dust or nothing.
    #[error("recipient {index} is too small to pay its share of the fee")]
    AmountTooSmallAfterFee { index: usize },
    /// More inputs than one standard transaction may carry.
    #[error("{count} inputs exceed the limit of {MAX_INPUTS}")]
    TooManyInputs { count: usize },
    /// An amount sum or a fee does not fit in 64 bits.
    #[error("amount or fee overflows")]
    Overflow,
}

/// Bitcoin compact-size length of `n`.
pub(crate) fn varint_size(n: usize) -> usize {
    match n {
        0..=0xFC => 1,
        0xFD..=0xFFFF => 3,
        0x1_0000..=0xFFFF_FFFF => 5,
        _ => 9,
    }
}

/// Serialized size of an output paying a script of `script_len` bytes.
pub(crate) fn output_size(script_len: usize) -> usize {
    8 + varint_size(script_len) + script_len
}

/// Dash Core's dust threshold for an output paying a script of
/// `script_len` bytes at the 3000 duff/kB dust relay fee.
pub(crate) fn dust_threshold(script_len: usize) -> u64 {
    3 * (output_size(script_len) as u64 + INPUT_SIZE as u64)
}

/// `rate × size`, rounded up, in duffs; `None` on overflow.
pub(crate) fn fee_for(rate: FeeRate, size: usize) -> Option<u64> {
    rate.as_sat_per_kb()
        .checked_mul(size as u64)
        .map(|v| v.div_ceil(1000))
}

/// Transaction size without inputs and without the change budget, for
/// `outputs` explicit outputs (script lengths). The output-count varint
/// still counts the budgeted change output, as the builder's does.
fn base_without_budget(outputs: &[usize]) -> usize {
    8 + 1 + varint_size(outputs.len() + 1) + outputs.iter().map(|l| output_size(*l)).sum::<usize>()
}

/// What [`plan`] computes for a fixed input set: the shapes with and
/// without a change output.
struct Shapes {
    /// Size with the change output as an explicit output.
    with_change: usize,
    /// Size with no change output.
    without_change: usize,
}

fn shapes(outputs: &[usize], change_len: usize, inputs: usize) -> Shapes {
    let mut with = outputs.to_vec();
    with.push(change_len);
    Shapes {
        with_change: base_without_budget(&with) + INPUT_SIZE * inputs,
        without_change: base_without_budget(outputs) + INPUT_SIZE * inputs,
    }
}

/// Plans a payment, with `no_change` for a payment that makes no change output (a
/// CoinJoin payment): its remainder is fee from the start, so with
/// subtract fee it pays the fee first and the recipients only what is left
/// of it (Dash Core's CoinJoin send page).
pub(crate) fn plan_with(
    choice: InputChoice<'_>,
    outputs: &[PlanOutput],
    rate: FeeRate,
    change_len: usize,
    height: u32,
    no_change: bool,
) -> Result<Plan, PlanError> {
    let total_out = outputs
        .iter()
        .try_fold(0u64, |acc, o| acc.checked_add(o.amount))
        .ok_or(PlanError::Overflow)?;
    let subtract = outputs.iter().any(|o| o.subtract_fee);
    let lens: Vec<usize> = outputs.iter().map(|o| o.script.len()).collect();

    // A payment with no change output pays whatever is left over as fee:
    // first try the coins that pay the least fee, before branch-and-bound.
    let least = match choice {
        InputChoice::Select(candidates) if no_change => {
            let spendable: Vec<&Utxo> = candidates
                .iter()
                .filter(|u| u.is_spendable(height))
                .collect();
            let base = base_without_budget(&lens);
            least_over(&spendable, total_out, subtract, |n| {
                fee_for(rate, base + INPUT_SIZE * n)
            })
        }
        _ => None,
    };
    // A subtract-fee recipient the chosen set leaves with dust may still be
    // paid from the set branch-and-bound picks.
    if let Some(found) = least {
        match use_all(
            found, outputs, &lens, total_out, rate, change_len, no_change,
        ) {
            Err(PlanError::AmountTooSmallAfterFee { .. }) => {}
            planned => return planned,
        }
    }
    let inputs: Vec<Utxo> = match choice {
        InputChoice::UseAll(coins) => {
            let available = coins.iter().map(Utxo::value).sum::<u64>();
            if total_out > available {
                return Err(PlanError::AmountExceedsBalance { available });
            }
            coins.to_vec()
        }
        InputChoice::Select(candidates) => {
            let spendable: Vec<&Utxo> = candidates
                .iter()
                .filter(|u| u.is_spendable(height))
                .collect();
            let available = spendable.iter().map(|u| u.value()).sum::<u64>();
            if total_out > available {
                return Err(PlanError::AmountExceedsBalance { available });
            }
            // A subtract-fee payment needs only the amounts: the fee comes
            // out of them.
            let selection_rate = if subtract { FeeRate::new(0) } else { rate };
            // As key-wallet's builder calls the selector: the base budgets
            // the change output at its serialized size.
            let change_size = output_size(change_len);
            let base = base_without_budget(&lens) + change_size;
            let selected = CoinSelector::new(SelectionStrategy::BranchAndBound)
                .select_coins_with_size(
                    spendable.iter().copied(),
                    total_out,
                    selection_rate,
                    height,
                    base,
                    change_size,
                );
            match selected {
                Ok(selection) => selection.selected,
                Err(SelectionError::InsufficientFunds { .. })
                | Err(SelectionError::NoUtxosAvailable) => {
                    let all = shapes(&lens, change_len, spendable.len());
                    let fee = fee_for(rate, all.without_change).ok_or(PlanError::Overflow)?;
                    return Err(PlanError::AmountWithFeeExceedsBalance { fee, available });
                }
                Err(other) => {
                    // The remaining selector errors are not reachable for
                    // branch-and-bound; report them as a shortfall of the
                    // candidates rather than inventing a figure.
                    tracing::warn!(error = %other, "coin selection failed");
                    return Err(PlanError::AmountExceedsBalance { available });
                }
            }
        }
    };
    if inputs.len() > MAX_INPUTS {
        return Err(PlanError::TooManyInputs {
            count: inputs.len(),
        });
    }
    use_all(
        inputs, outputs, &lens, total_out, rate, change_len, no_change,
    )
}

/// Nodes [`least_over`] visits before it settles for the best set found.
const LEAST_OVER_BUDGET: u32 = 100_000;

/// For a payment with no change output (a CoinJoin payment), whose left-over
/// is all fee: the candidates that cover `total_out` (and, without
/// `subtract`, the size fee `fee_of` input count) at the lowest fee paid,
/// fewer inputs on a tie. The fee paid is the left-over, or the size fee
/// when the left-over is smaller and the recipients pay the rest. Branch-and-
/// bound only accepts a surplus up to the cost of a change output, which a
/// set of denominations (1 duff per 0.001 Dash above the round amount)
/// rarely meets, and its fallback takes the largest coins. Equal values are
/// tried once per count. `None` when nothing covers it within the budget.
fn least_over(
    candidates: &[&Utxo],
    total_out: u64,
    subtract: bool,
    fee_of: impl Fn(usize) -> Option<u64>,
) -> Option<Vec<Utxo>> {
    struct Search<'a, F> {
        coins: Vec<&'a Utxo>,
        suffix: Vec<u64>,
        total_out: u64,
        subtract: bool,
        fee_of: F,
        budget: u32,
        picked: Vec<usize>,
        best: Option<(u64, Vec<usize>)>,
    }
    impl<F: Fn(usize) -> Option<u64>> Search<'_, F> {
        fn beaten(&self, cost: u64, inputs: usize) -> bool {
            self.best
                .as_ref()
                .is_some_and(|(c, b)| (*c, b.len()) <= (cost, inputs))
        }

        fn run(&mut self, i: usize, sum: u64) {
            if self.budget == 0 {
                return;
            }
            self.budget -= 1;
            let n = self.picked.len();
            let Some(fee) = (self.fee_of)(n) else { return };
            // Every further input adds to the size fee: nothing deeper can
            // pay less than this branch already must.
            if self.beaten(fee, n) {
                return;
            }
            let need = self
                .total_out
                .saturating_add(if self.subtract { 0 } else { fee });
            if n > 0 && sum >= need {
                let cost = (sum - self.total_out).max(fee);
                if !self.beaten(cost, n) {
                    self.best = Some((cost, self.picked.clone()));
                }
                return;
            }
            if i == self.coins.len()
                || n == MAX_INPUTS
                || sum.saturating_add(self.suffix[i]) < self.total_out
            {
                return;
            }
            let value = self.coins[i].value();
            self.picked.push(i);
            self.run(i + 1, sum.saturating_add(value));
            self.picked.pop();
            let mut next = i + 1;
            while next < self.coins.len() && self.coins[next].value() == value {
                next += 1;
            }
            self.run(next, sum);
        }
    }
    let mut coins = candidates.to_vec();
    coins.sort_by_key(|u| std::cmp::Reverse(u.value()));
    let mut suffix = vec![0u64; coins.len() + 1];
    for i in (0..coins.len()).rev() {
        suffix[i] = suffix[i + 1].saturating_add(coins[i].value());
    }
    let mut search = Search {
        coins,
        suffix,
        total_out,
        subtract,
        fee_of,
        budget: LEAST_OVER_BUDGET,
        picked: Vec::new(),
        best: None,
    };
    search.run(0, 0);
    let (_, picked) = search.best?;
    Some(
        picked
            .into_iter()
            .map(|i| search.coins[i].clone())
            .collect(),
    )
}

/// Plans spending every coin of `inputs`.
fn use_all(
    inputs: Vec<Utxo>,
    outputs: &[PlanOutput],
    lens: &[usize],
    total_out: u64,
    rate: FeeRate,
    change_len: usize,
    no_change: bool,
) -> Result<Plan, PlanError> {
    let total_in = inputs
        .iter()
        .try_fold(0u64, |acc, u| acc.checked_add(u.value()))
        .ok_or(PlanError::Overflow)?;
    let s = shapes(lens, change_len, inputs.len());
    let fee_with = fee_for(rate, s.with_change).ok_or(PlanError::Overflow)?;
    let fee_without = fee_for(rate, s.without_change).ok_or(PlanError::Overflow)?;
    let dust = dust_threshold(change_len);
    let mut amounts: Vec<u64> = outputs.iter().map(|o| o.amount).collect();

    if !outputs.iter().any(|o| o.subtract_fee) {
        if let Some(change) = total_in
            .checked_sub(total_out)
            .and_then(|r| r.checked_sub(fee_with))
            .filter(|c| *c > dust && !no_change)
        {
            return Ok(Plan {
                inputs,
                amounts,
                change: Some(change),
                fee: fee_with,
                estimated_size: s.with_change,
            });
        }
        if total_in < total_out.saturating_add(fee_without) {
            return Err(PlanError::AmountWithFeeExceedsBalance {
                fee: fee_without,
                available: total_in,
            });
        }
        return Ok(Plan {
            inputs,
            amounts,
            change: None,
            fee: total_in - total_out,
            estimated_size: s.without_change,
        });
    }

    // Subtract-fee: the recipients pay the size-based fee; whatever the
    // inputs hold beyond the amounts is change, or fee when it is dust.
    // A dust remainder already pays part of the fee, so the recipients pay
    // only the rest (Dash Core v24 wallet/spend.cpp:1073), never less than
    // nothing: a remainder above the fee stays fee, no amount is raised.
    let remainder = total_in
        .checked_sub(total_out)
        .ok_or(PlanError::AmountExceedsBalance {
            available: total_in,
        })?;
    let (fee_share, change, size) = if remainder > dust && !no_change {
        (fee_with, Some(remainder), s.with_change)
    } else {
        (
            fee_without.saturating_sub(remainder),
            None,
            s.without_change,
        )
    };
    let payers: Vec<usize> = outputs
        .iter()
        .enumerate()
        .filter(|(_, o)| o.subtract_fee)
        .map(|(i, _)| i)
        .collect();
    let count = payers.len() as u64;
    for (n, &i) in payers.iter().enumerate() {
        let mut share = fee_share / count;
        if n == 0 {
            share += fee_share % count;
        }
        let after = amounts[i]
            .checked_sub(share)
            .filter(|a| *a >= dust_threshold(lens[i]))
            .ok_or(PlanError::AmountTooSmallAfterFee { index: i })?;
        amounts[i] = after;
    }
    let fee = fee_share + change.map_or(remainder, |_| 0);
    Ok(Plan {
        inputs,
        amounts,
        change,
        fee,
        estimated_size: size,
    })
}
