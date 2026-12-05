//! Transaction history read model (QT-086…094, IOS-027/028/031).
//!
//! [`HistoryStore`] keeps every wallet transaction in memory: the raw
//! transaction, the latest context platform-wallet reported for it, and the
//! values of the wallet's own inputs. It is filled at session open from the
//! persisted records in `wallet.sqlite` and kept current from wallet events.
//! (platform-wallet evicts chainlocked records from its own in-memory map, so
//! the store is the only complete in-memory history.)
//!
//! Records are computed on demand by [`decompose`], which follows dash-qt's
//! `TransactionRecord::decomposeTransaction`: one record per received output,
//! one per non-change output of a send with the fee on the first, a single
//! record for self-sends, CoinJoin internals, masternode and asset-lock
//! transactions, and `Other` for mixed debit transactions.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::{Arc, OnceLock, RwLock};

use dashcore::blockdata::transaction::special_transaction::TransactionPayload;
use dashcore::blockdata::transaction::special_transaction::TransactionType as SpecialType;
use dashcore::{Address, Network, OutPoint, ScriptBuf, Transaction, Txid};
use dw_protx::payloads::resolve_collateral;
use key_wallet::managed_account::transaction_record::{OutputRole, TransactionRecord};
use key_wallet::transaction_checking::{BlockInfo, TransactionContext};
use key_wallet::wallet::managed_wallet_info::ManagedWalletInfo;
use key_wallet::wallet::managed_wallet_info::wallet_info_interface::WalletInfoInterface;

use crate::platform::Counterparty;
use crate::platform::attribution::Payees;
use crate::{EngineError, WalletId};

/// Confirmations dash-qt recommends before a transaction counts as
/// confirmed (`TransactionRecord::RecommendedNumConfirmations`).
pub const RECOMMENDED_CONFIRMATIONS: u32 = 6;
/// Coinbase outputs are spendable after this many confirmations plus one
/// (Dash Core `COINBASE_MATURITY`).
pub const COINBASE_MATURITY: u32 = 100;
/// Largest page `history_page` returns.
pub const MAX_PAGE: u32 = 500;
/// Longest search text accepted by the history filter.
pub const MAX_SEARCH_TEXT: usize = 256;

/// CoinJoin denominations in duffs, largest first (research 02 §9.1).
pub const COINJOIN_DENOMINATIONS: [u64; 5] =
    [1_000_010_000, 100_001_000, 10_000_100, 1_000_010, 100_001];
/// CoinJoin collateral range: smallest denomination / 10 up to four times that.
pub const COINJOIN_COLLATERAL_MIN: u64 = 10_000;
pub const COINJOIN_COLLATERAL_MAX: u64 = 40_000;

pub fn is_denominated_amount(value: u64) -> bool {
    COINJOIN_DENOMINATIONS.contains(&value)
}

pub fn is_collateral_amount(value: u64) -> bool {
    (COINJOIN_COLLATERAL_MIN..=COINJOIN_COLLATERAL_MAX).contains(&value)
}

/// dash-qt `TransactionRecord::Type`, same order (research 02 §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum TxType {
    Other,
    Generated,
    SendToAddress,
    SendToOther,
    RecvWithAddress,
    RecvFromOther,
    SendToSelf,
    RecvWithCoinJoin,
    CoinJoinMixing,
    CoinJoinCollateralPayment,
    CoinJoinMakeCollaterals,
    CoinJoinCreateDenominations,
    CoinJoinSend,
    PlatformTransfer,
    DustReceive,
    DataTransaction,
    MasternodeRegistration,
    MasternodeUpdate,
    AssetLock,
}

/// iOS history filter categories (IOS-028).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TxCategory {
    Sent,
    Received,
    Reward,
    Masternode,
    InternalTransfer,
    CoinJoin,
    Platform,
    Other,
}

impl TxType {
    pub fn category(self) -> TxCategory {
        match self {
            TxType::Generated => TxCategory::Reward,
            TxType::SendToAddress
            | TxType::SendToOther
            | TxType::CoinJoinSend
            | TxType::DataTransaction => TxCategory::Sent,
            TxType::RecvWithAddress
            | TxType::RecvFromOther
            | TxType::RecvWithCoinJoin
            | TxType::DustReceive => TxCategory::Received,
            TxType::SendToSelf => TxCategory::InternalTransfer,
            TxType::CoinJoinMixing
            | TxType::CoinJoinCollateralPayment
            | TxType::CoinJoinMakeCollaterals
            | TxType::CoinJoinCreateDenominations => TxCategory::CoinJoin,
            TxType::PlatformTransfer | TxType::AssetLock => TxCategory::Platform,
            TxType::MasternodeRegistration | TxType::MasternodeUpdate => TxCategory::Masternode,
            TxType::Other => TxCategory::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TxStatusKind {
    Unconfirmed,
    Confirming,
    Confirmed,
    Conflicted,
    Abandoned,
    Immature,
    NotAccepted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxStatus {
    pub kind: TxStatusKind,
    pub confirmations: u32,
    pub instant_locked: bool,
    pub chain_locked: bool,
    pub matures_in: Option<u32>,
    /// Set on an `Abandoned` transaction this app dropped itself, as one
    /// that can never confirm, rather than one the user abandoned.
    pub dropped: Option<TxDrop>,
}

/// Why this app dropped a transaction as one that can never confirm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DropCause {
    /// It spends what a transaction that was never valid paid (#739).
    InvalidSource,
    /// It is that never-valid transaction: it spends a coin of the wallet
    /// its owner never signed for.
    InvalidClaim,
    /// It spends what a payment another transaction beat paid (#170 cases
    /// 3 and 4).
    Replaced,
}

/// Where the wallet's own coins a dropped transaction spent are. The
/// variants are in precedence order, lowest first: a row takes the highest
/// state any of its coins needs ([`row_state`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum DropState {
    /// Each is back: unspent in the wallet, or spent by a block or by
    /// another transaction the wallet counts.
    Released,
    /// One is not back yet, and a scan that brings it back is running.
    Releasing,
    /// One is not back, and no scan is running that would bring it back:
    /// a rescan from the wallet's birth would.
    RescanNeeded,
    /// One is not back and its funding block is below the wallet's birth:
    /// the birth must be lowered to `height` (the lowest such block) or
    /// below.
    RescanFromHeight { height: u32 },
    /// One came from a transaction that is not in a block yet: it is back
    /// once that confirms.
    AwaitingFunding,
    /// The drop holds some for good: the wallet can't tell whether they
    /// were spent elsewhere.
    Held,
}

/// A transaction this app dropped as one that can never confirm.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TxDrop {
    pub cause: DropCause,
    pub state: DropState,
}

/// What the history keeps of a transaction this app dropped: why, and the
/// coins its drop holds for good.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DropInfo {
    pub cause: DropCause,
    pub held: BTreeSet<OutPoint>,
}

impl DropInfo {
    pub(crate) fn new(cause: DropCause) -> Self {
        Self {
            cause,
            held: BTreeSet::new(),
        }
    }
}

/// The resolved drop of each dropped transaction a view shows.
pub(crate) type DropStates = BTreeMap<Txid, TxDrop>;

/// What a view shows of the transactions this app dropped: each one's
/// resolved drop, and the own inputs of those listed from their marks
/// alone (shown, never spent or released by them).
#[derive(Debug, Default)]
pub(crate) struct Drops {
    pub states: DropStates,
    pub inputs: BTreeMap<Txid, crate::tx_actions::OwnInputs>,
}

/// No record locked only by an unverified stored row.
pub(crate) static NO_UNVERIFIED: BTreeSet<Txid> = BTreeSet::new();

/// What [`drop_states`] reads of key-wallet and the scan.
pub(crate) struct DropFacts<'a> {
    /// A coin key-wallet holds unspent in a funding account.
    pub unspent: &'a dyn Fn(&OutPoint) -> bool,
    /// A coin key-wallet saw a block spend.
    pub block_spent: &'a dyn Fn(&OutPoint) -> bool,
    /// The checkpoint of the wallet's running scan: one below its target
    /// and not cancelled. It brings back a coin funded above it.
    pub scan_at: Option<u32>,
    /// A drop's batch has not finished, or the wallet is opening: the
    /// rewinds they owe are not made yet.
    pub pending: bool,
    /// The wallet's birth height: a rescan from it finds no coin funded
    /// below it.
    pub birth: u32,
}

/// What [`DropFacts`] says of the scan, from the wallet's scan state and
/// whether a drop's batch is in progress (`batch`): the checkpoint of a
/// scan that is running (below its target and not cancelled), and whether
/// rewinds are owed and not made yet (the batch, or the wallet opening).
pub(crate) fn scan_facts(
    state: Option<&crate::events::WalletState>,
    batch: bool,
) -> (Option<u32>, bool) {
    let scan_at = state
        .filter(|s| s.replay_cancelled.is_none() && s.synced_height < s.scan_target)
        .map(|s| s.synced_height);
    (scan_at, batch || state.is_some_and(|s| s.loading))
}

/// The state one coin a dropped transaction waits for needs, when it is
/// not back: its funding transaction's block height (`None` when it is in
/// none).
pub(crate) fn coin_state(funded_at: Option<u32>, facts: &DropFacts<'_>) -> DropState {
    match funded_at {
        None => DropState::AwaitingFunding,
        Some(h) if facts.scan_at.is_some_and(|c| c < h) => DropState::Releasing,
        Some(h) if h < facts.birth => DropState::RescanFromHeight { height: h },
        Some(_) if facts.pending => DropState::Releasing,
        Some(_) => DropState::RescanNeeded,
    }
}

/// A dropped row's one state: `Held` when its drop holds coins for good,
/// else the highest state of those of its coins not back (`Released` when
/// all are), with the lowest height among `RescanFromHeight` ones.
pub(crate) fn row_state(held: bool, coins: impl IntoIterator<Item = DropState>) -> DropState {
    if held {
        return DropState::Held;
    }
    let coins: Vec<DropState> = coins.into_iter().collect();
    let lowest = (coins.iter())
        .filter_map(|c| match c {
            DropState::RescanFromHeight { height } => Some(*height),
            _ => None,
        })
        .min();
    match coins.into_iter().max() {
        Some(DropState::RescanFromHeight { .. }) => DropState::RescanFromHeight {
            height: lowest.unwrap_or_default(),
        },
        Some(state) => state,
        None => DropState::Released,
    }
}

/// The state of each of `drops` whose transaction `txs` holds abandoned.
/// The coins a drop waits for are its inputs that pay an `owned` script of
/// a transaction the history holds, counts (not abandoned) and did not
/// drop, or that settled (a block or an InstantSend lock) since its drop:
/// what an unsettled dropped or never-valid parent paid never comes back. A coin
/// is back when it is unspent, spent by a block, or spent by another
/// transaction of the history that is not abandoned. One pass over the
/// history's inputs only when some coin is not found otherwise.
pub(crate) fn drop_states(
    txs: &HashMap<Txid, TxEntry>,
    drops: &HashMap<Txid, DropInfo>,
    owned: &HashMap<ScriptBuf, Owned>,
    facts: &DropFacts<'_>,
) -> DropStates {
    let waited = |e: &TxEntry| -> Vec<OutPoint> {
        (e.tx.input.iter())
            .map(|i| i.previous_output)
            .filter(|o| {
                (txs.get(&o.txid)).is_some_and(|f| {
                    !(drops.contains_key(&o.txid)
                        && f.context.block_info().is_none()
                        && !instant_locked(f))
                        && !f.is_abandoned()
                        && (f.tx.output.get(o.vout as usize))
                            .is_some_and(|out| owned.contains_key(&out.script_pubkey))
                })
            })
            .collect()
    };
    let mut spent_by_live: Option<HashSet<OutPoint>> = None;
    let mut out = DropStates::new();
    for (t, info) in drops {
        let Some(e) = txs.get(t).filter(|e| e.is_abandoned()) else {
            continue;
        };
        let mut missing: Vec<OutPoint> = (waited(e).into_iter())
            .filter(|o| !(facts.unspent)(o) && !(facts.block_spent)(o))
            .collect();
        if !missing.is_empty() {
            let live = spent_by_live.get_or_insert_with(|| {
                (txs.values())
                    .filter(|e| !e.is_abandoned())
                    .flat_map(|e| e.tx.input.iter().map(|i| i.previous_output))
                    .collect()
            });
            missing.retain(|o| !live.contains(o));
        }
        let coins = missing.iter().map(|o| {
            let funded_at =
                (txs.get(&o.txid)).and_then(|f| f.context.block_info().map(|b| b.height()));
            coin_state(funded_at, facts)
        });
        let state = row_state(!info.held.is_empty(), coins);
        out.insert(
            *t,
            TxDrop {
                cause: info.cause,
                state,
            },
        );
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxRecord {
    pub txid: String,
    pub record_index: u32,
    pub tx_type: TxType,
    pub category: TxCategory,
    pub status: TxStatus,
    pub timestamp: Option<u64>,
    pub block_height: Option<u32>,
    pub amount: i64,
    pub fee: Option<u64>,
    pub address: Option<String>,
    pub label: Option<String>,
    pub counts_toward_balance: bool,
    pub involves_watch_only: bool,
    /// The DashPay identity on the other side of a contact payment, sent
    /// or received (DP3-02, `platform/attribution.rs`).
    pub counterparty: Option<Counterparty>,
    /// The price the transaction was first seen at (MP-01); `None` when it
    /// was not stamped (no back-fill).
    pub fiat_then: Option<crate::rates::TxFiat>,
    /// What an asset lock of the wallet was for, from the registration
    /// flows it keeps; `None` for every other transaction.
    pub purpose: Option<TxPurpose>,
    /// The longest chain of wallet transactions with this one's time that
    /// it spends from: on a tie of time a payment sorts after the coins it
    /// spends, as a restore gives a block's transactions one time.
    pub spend_depth: u32,
}

/// What a Dash Platform funding transaction paid for, read from the
/// wallet's registration and dispatch-journal records (never from the chain).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TxPurpose {
    /// The lock funded the registration of this username.
    UsernameRegistration { username: String },
    /// The lock funded a transfer into Shielded (`shield/<k>/funding`).
    Shield,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WatchOnlyFilter {
    All,
    Yes,
    No,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryFilter {
    pub types: Vec<TxType>,
    pub categories: Vec<TxCategory>,
    pub statuses: Vec<TxStatusKind>,
    pub date_from: Option<u64>,
    pub date_to: Option<u64>,
    pub text: Option<String>,
    pub min_amount: Option<u64>,
    pub watch_only: WatchOnlyFilter,
}

impl Default for HistoryFilter {
    fn default() -> Self {
        Self {
            types: Vec::new(),
            categories: Vec::new(),
            statuses: Vec::new(),
            date_from: None,
            date_to: None,
            text: None,
            min_amount: None,
            watch_only: WatchOnlyFilter::All,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HistorySort {
    NewestFirst,
    OldestFirst,
    AmountDescending,
    AmountAscending,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryQuery {
    pub filter: HistoryFilter,
    pub sort: HistorySort,
    pub cursor: Option<String>,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryPage {
    pub records: Vec<TxRecord>,
    pub next_cursor: Option<String>,
    pub total_matching: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxInputDetail {
    /// Txid (display order) and vout of the spent output.
    pub previous_txid: String,
    pub previous_vout: u32,
    pub address: Option<String>,
    pub amount: Option<u64>,
    pub is_mine: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxOutputDetail {
    pub vout: u32,
    pub address: Option<String>,
    pub amount: u64,
    pub is_mine: bool,
    pub is_change: bool,
    pub data_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TxDetail {
    pub txid: String,
    pub records: Vec<TxRecord>,
    pub status: TxStatus,
    pub timestamp: Option<u64>,
    pub block_height: Option<u32>,
    pub block_hash: Option<String>,
    pub fee: Option<u64>,
    pub size_bytes: u32,
    pub inputs: Vec<TxInputDetail>,
    pub outputs: Vec<TxOutputDetail>,
    pub message: Option<String>,
    pub label: Option<String>,
    pub raw_hex: String,
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/// One wallet transaction as the store keeps it.
#[derive(Debug, Clone)]
pub(crate) struct TxEntry {
    pub tx: Transaction,
    /// Latest context platform-wallet reported (see [`merge_context`]).
    pub context: TransactionContext,
    /// An InstantSend lock was seen for this transaction at some point.
    pub instant_locked: bool,
    /// UNIX seconds this device first saw the transaction; `None` for
    /// transactions only known from storage.
    pub first_seen: Option<u64>,
    /// Values and addresses of the wallet's own inputs, by input index,
    /// from platform-wallet's records.
    pub own_inputs: BTreeMap<u32, (u64, Address)>,
    /// The user abandoned it (`abandon_transaction`). Shown as `Abandoned`
    /// while it stays out of a block.
    pub abandoned: bool,
}

impl TxEntry {
    /// Abandoned as Dash Core counts it: the user's abandon stands only
    /// while the transaction is in no block and not InstantSend-locked
    /// (`status_of`'s `Abandoned`; a lock outranks the abandon).
    pub(crate) fn is_abandoned(&self) -> bool {
        self.abandoned
            && self.context.block_info().is_none()
            && !self.instant_locked
            && !matches!(self.context, TransactionContext::InstantSend(_))
    }
}

fn context_rank(c: &TransactionContext) -> u8 {
    match c {
        TransactionContext::Mempool => 0,
        TransactionContext::InstantSend(_) => 1,
        TransactionContext::InBlock(_) => 2,
        TransactionContext::InChainLockedBlock(_) => 3,
    }
}

/// The context to keep when a record reports `new` for a transaction known
/// with `old`. Newer reports win (a reorg moves a block transaction back to
/// the mempool), except that a ChainLocked block is final and an InstantSend
/// lock does not fall back to plain mempool.
fn merge_context(old: &TransactionContext, new: &TransactionContext) -> TransactionContext {
    match (old, new) {
        (TransactionContext::InChainLockedBlock(_), n) if context_rank(n) < 3 => old.clone(),
        (TransactionContext::InstantSend(_), TransactionContext::Mempool) => old.clone(),
        _ => new.clone(),
    }
}

/// A ChainLock covers the block `context` names: the record says so, or the
/// block is at or below the best ChainLock (key-wallet's own rule).
pub(crate) fn chain_locked(context: &TransactionContext, chainlock_height: Option<u32>) -> bool {
    let height = context.block_info().map(|b| b.height());
    matches!(context, TransactionContext::InChainLockedBlock(_))
        || matches!((height, chainlock_height), (Some(h), Some(cl)) if cl >= h)
}

/// Whether `rival`, in a block `counts` accepts, beats a transaction it
/// double-spends: one InstantSend-locked (`locked`) only when a ChainLock
/// covers that block (DIP-10, key-wallet's order). A final block is
/// ChainLocked already, but the ChainLock may be read before its proof.
pub(crate) fn block_beats(
    rival: &TransactionContext,
    locked: bool,
    chainlock: Option<u32>,
    counts: impl FnOnce(&BlockInfo) -> bool,
) -> bool {
    rival.block_info().is_some_and(counts) && (!locked || chain_locked(rival, chainlock))
}

/// Whether another transaction in a block the SPV header chain proves
/// final ([`proven_final`] under the wallet's own `chainlock`, `active`
/// the chain's block hash at each height it has) spends one of `txid`'s
/// inputs: a ChainLock outranks an InstantSend lock (DIP-10, as
/// key-wallet's conflict sweep orders them), so `txid` can never confirm.
/// A record's ChainLocked context can come from its height alone, and a
/// record of a block a fork replaced comes back from wallet.sqlite after a
/// restart.
pub(crate) fn chainlock_beaten(
    txs: &HashMap<Txid, TxEntry>,
    txid: &Txid,
    chainlock: Option<(u32, dashcore::BlockHash)>,
    active: &HashMap<u32, dashcore::BlockHash>,
) -> bool {
    let Some(e) = txs.get(txid) else {
        return false;
    };
    let inputs: HashSet<OutPoint> = e.tx.input.iter().map(|i| i.previous_output).collect();
    (txs.iter()).any(|(w, we)| {
        w != txid
            && (we.context.block_info())
                .is_some_and(|b| proven_final((b.height(), b.block_hash()), chainlock, active))
            && (we.tx.input.iter()).any(|i| inputs.contains(&i.previous_output))
    })
}

/// Heights of the blocks holding a transaction that spends an input of a
/// transaction out of a block: the headers [`chainlock_beaten`] reads.
pub(crate) fn rival_heights(txs: &HashMap<Txid, TxEntry>) -> BTreeSet<u32> {
    let unmined: HashSet<OutPoint> = (txs.values())
        .filter(|e| e.context.block_info().is_none())
        .flat_map(|e| e.tx.input.iter().map(|i| i.previous_output))
        .collect();
    (txs.values())
        .filter_map(|e| Some((e, e.context.block_info()?.height())))
        .filter(|(e, _)| (e.tx.input.iter()).any(|i| unmined.contains(&i.previous_output)))
        .map(|(_, h)| h)
        .collect()
}

/// The outpoints the wallet's transactions spend by Dash Core's
/// `CWallet::IsSpent` (v24.0.0-rc.6 8d195f18 wallet/wallet.cpp:755-770): the
/// spender is in a block, or out of one (depth 0, :4072-4082) and not
/// abandoned. A conflicted spender (depth < 0) does not count. The store has
/// no conflict state: a spender out of a block is conflicted when another
/// transaction in a block spends one of its inputs, and so are its
/// descendants out of a block, as `MarkConflicted` marks them through
/// `RecursiveUpdateTxState` (:1388-1458). A block spending one of its
/// inputs that is not the wallet's is not seen (BIP158 filters match the
/// wallet's scripts only): such a spender holds its other inputs until it
/// is abandoned. `may_beat` checks the rival's evidence on the active
/// chain: only a ChainLocked block can beat an InstantSend-locked spend.
pub(crate) fn spent_outpoints(
    txs: &HashMap<Txid, TxEntry>,
    may_beat: impl Fn(&Txid, &TxEntry, bool) -> bool,
) -> HashSet<OutPoint> {
    let conflicted = conflicts_by(txs, &BTreeMap::new(), |_| false, may_beat);
    (txs.iter())
        .filter(|(t, e)| {
            e.context.block_info().is_some() || !(e.is_abandoned() || conflicted.contains_key(*t))
        })
        .flat_map(|(_, e)| e.tx.input.iter().map(|i| i.previous_output))
        .collect()
}

/// [`conflicted`] also reading `swept_by` (`swept_by:` conflict-sweep notes,
/// #953): a non-claim swept parent that isn't live in `txs` participates as
/// an unmined ancestor, beaten by its winning block `note.block` (when
/// `counts` accepts it), by a mined copy of `note.winner` in `txs`, or by a
/// mined spend of one of `note.tx`'s inputs in `txs`.
///
/// Seeds are propagated from the lowest `(height, hash)` first so every
/// descendant is visited at most once (#982).
pub(crate) fn conflicted_with_swept(
    txs: &HashMap<Txid, TxEntry>,
    swept_by: &BTreeMap<Txid, SweptBy>,
    chainlock: Option<u32>,
    counts: impl Fn(&BlockInfo) -> bool,
) -> HashMap<Txid, (u32, dashcore::BlockHash)> {
    conflicts_by(txs, swept_by, &counts, |_, rival, locked| {
        block_beats(&rival.context, locked, chainlock, &counts)
    })
}

/// [`conflicted_with_swept`] with `may_beat` choosing whether a mined
/// rival beats a transaction out of a block (`true` when that transaction
/// is InstantSend-locked) and `counts` the blocks a swept note names.
fn conflicts_by(
    txs: &HashMap<Txid, TxEntry>,
    swept_by: &BTreeMap<Txid, SweptBy>,
    counts: impl Fn(&BlockInfo) -> bool,
    may_beat: impl Fn(&Txid, &TxEntry, bool) -> bool,
) -> HashMap<Txid, (u32, dashcore::BlockHash)> {
    let block = |e: &TxEntry| e.context.block_info().map(|b| (b.height(), b.block_hash()));
    let mut in_block: HashMap<OutPoint, Vec<(Txid, &TxEntry)>> = HashMap::new();
    for (t, e) in txs.iter().filter(|(_, e)| block(e).is_some()) {
        for i in &e.tx.input {
            in_block.entry(i.previous_output).or_default().push((*t, e));
        }
    }
    let mut children: HashMap<Txid, Vec<Txid>> = HashMap::new();
    let mut seeds: Vec<(Txid, (u32, dashcore::BlockHash))> = Vec::new();
    for (t, e) in txs.iter().filter(|(_, e)| block(e).is_none()) {
        let locked = instant_locked(e);
        let mut best: Option<(u32, dashcore::BlockHash)> = None;
        for i in &e.tx.input {
            if !locked {
                children.entry(i.previous_output.txid).or_default().push(*t);
            }
            let beaten = (in_block.get(&i.previous_output).into_iter().flatten())
                .filter(|(b, be)| b != t && may_beat(b, be, locked))
                .filter_map(|(_, be)| block(be))
                .min();
            if let Some(b) = beaten {
                best = Some(best.map_or(b, |prev| prev.min(b)));
            }
        }
        if let Some(b) = best {
            seeds.push((*t, b));
        }
    }
    for (t, note) in swept_by
        .iter()
        .filter(|(t, note)| !note.claim && !txs.get(*t).is_some_and(|e| !e.is_abandoned()))
    {
        let mut best: Option<(u32, dashcore::BlockHash)> = note
            .block
            .filter(|(h, hash)| counts(&BlockInfo::new(*h, *hash, 0)));
        if let Some(winner) = txs.get(&note.winner)
            && may_beat(&note.winner, winner, false)
            && let Some(b) = block(winner)
        {
            best = Some(best.map_or(b, |prev| prev.min(b)));
        }
        for i in &note.tx.input {
            children.entry(i.previous_output.txid).or_default().push(*t);
            let beaten = (in_block.get(&i.previous_output).into_iter().flatten())
                .filter(|(b, be)| b != t && may_beat(b, be, false))
                .filter_map(|(_, be)| block(be))
                .min();
            if let Some(b) = beaten {
                best = Some(best.map_or(b, |prev| prev.min(b)));
            }
        }
        if let Some(b) = best {
            seeds.push((*t, b));
        }
    }
    seeds.sort_unstable_by_key(|(_, b)| *b);
    let mut conflicted: HashMap<Txid, (u32, dashcore::BlockHash)> = HashMap::new();
    let mut stack = Vec::new();
    for (root, b) in seeds {
        if conflicted.contains_key(&root) {
            continue;
        }
        stack.push(root);
        while let Some(t) = stack.pop() {
            if conflicted.contains_key(&t) {
                continue;
            }
            conflicted.insert(t, b);
            if let Some(kids) = children.get(&t) {
                stack.extend(kids.iter().copied().filter(|c| !conflicted.contains_key(c)));
            }
        }
    }
    conflicted
}

/// What proves a block final ([`proven_final`]): the best ChainLock, when
/// the SPV header chain holds its block, and that chain's block hash at
/// each height read. The default proves nothing.
#[derive(Debug, Clone, Default)]
pub(crate) struct Finality {
    pub chainlock: Option<(u32, dashcore::BlockHash)>,
    pub active: HashMap<u32, dashcore::BlockHash>,
}

impl Finality {
    pub(crate) fn proves(&self, block: &BlockInfo) -> bool {
        proven_final(
            (block.height(), block.block_hash()),
            self.chainlock,
            &self.active,
        )
    }

    /// Whether the header chain may still make `block` final: it proves
    /// it, or no ChainLock reaches its height yet and the block is not
    /// [`Self::replaced`] (#967).
    pub(crate) fn may_hold(&self, block: &BlockInfo) -> bool {
        match self.chainlock {
            Some((h, _)) if block.height() <= h => self.proves(block),
            _ => !self.replaced(block),
        }
    }

    /// Whether the header chain was read at `block`'s height and holds
    /// another block there: a fork replaced it (#967). An unread header
    /// proves nothing either way.
    pub(crate) fn replaced(&self, block: &BlockInfo) -> bool {
        (self.active.get(&block.height())).is_some_and(|b| *b != block.block_hash())
    }

    /// Whether the ChainLock covers `height` on the header chain and that
    /// chain's block there was read: a block the history holds at `height`
    /// that [`Self::may_hold`] is then proven final.
    pub(crate) fn proves_height(&self, height: u32) -> bool {
        self.active
            .get(&height)
            .is_some_and(|hash| self.proves(&BlockInfo::new(height, *hash, 0)))
    }
}

/// Heights at or below `at_most` of blocks that can actually beat an unmined
/// transaction of `txs`, a non-claim swept parent of `swept_by` (#953), or a
/// signed operation/session input in `extra` that may not be in `txs` yet
/// (#982): only mined transactions spending an input with a competing spend
/// (plus winning blocks recorded on `swept_by` notes) are collected, never
/// unrelated normal spends in history.
pub(crate) fn rival_spender_heights(
    txs: &[&HashMap<Txid, TxEntry>],
    swept_by: &[&BTreeMap<Txid, SweptBy>],
    extra: &[(Option<Txid>, OutPoint)],
    at_most: u32,
) -> BTreeSet<u32> {
    let mut heights = BTreeSet::new();
    // Each contested outpoint maps to `Some(only_txid)` when only one target
    // spends it, or `None` when more than one (or an anonymous target) does.
    let mut targets: HashMap<OutPoint, Option<Txid>> = HashMap::new();
    let mut add_target = |o: OutPoint, owner: Option<Txid>| {
        targets
            .entry(o)
            .and_modify(|existing| {
                if *existing != owner {
                    *existing = None;
                }
            })
            .or_insert(owner);
    };
    for (t, e) in txs
        .iter()
        .flat_map(|h| h.iter())
        .filter(|(_, e)| e.context.block_info().is_none())
    {
        for i in &e.tx.input {
            add_target(i.previous_output, Some(*t));
        }
    }
    for (t, note) in swept_by.iter().flat_map(|m| m.iter()).filter(|(t, note)| {
        !note.claim
            && !txs
                .iter()
                .any(|h| h.get(*t).is_some_and(|e| !e.is_abandoned()))
    }) {
        if let Some((h, _)) = note.block
            && h <= at_most
        {
            heights.insert(h);
        }
        for w in txs.iter().filter_map(|h| h.get(&note.winner)) {
            if let Some(h) = w.context.block_info().map(|b| b.height())
                && h <= at_most
            {
                heights.insert(h);
            }
        }
        for i in &note.tx.input {
            add_target(i.previous_output, Some(*t));
        }
    }
    for (owner, o) in extra {
        add_target(*o, *owner);
    }
    if targets.is_empty() {
        return heights;
    }
    for (t, e) in txs.iter().flat_map(|h| h.iter()) {
        let Some(h) = e.context.block_info().map(|b| b.height()) else {
            continue;
        };
        if h <= at_most
            && e.tx.input.iter().any(|i| {
                targets
                    .get(&i.previous_output)
                    .is_some_and(|only| *only != Some(*t))
            })
        {
            heights.insert(h);
        }
    }
    heights
}

/// The wallet's coins that the payments this app sent
/// ([`crate::tx_actions::load_sent`]) spend while they are out of a block
/// and not abandoned, each with its payment: key-wallet's spent-output
/// claims (`restore_spent_outpoints`), which it rebuilds from no stored
/// record (#88). A coin is claimed only when the app signed it for that
/// payment and the payment's transaction spends it. A payment that another
/// transaction beats on any input claims nothing: its coins are the
/// winner's or free. Key-wallet's finality order decides the beat: a block
/// or an InstantSend lock beats a payment without a lock, and only a block
/// `proves_final` checks can beat an InstantSend-locked one.
pub(crate) fn unmined_own_spends(
    txs: &HashMap<Txid, TxEntry>,
    sent: &crate::tx_actions::Sent,
    proves_final: impl Fn(&TxEntry) -> bool,
) -> Vec<(OutPoint, Txid)> {
    if sent.is_empty() {
        return Vec::new();
    }
    let candidates: Vec<(&Txid, &BTreeSet<OutPoint>, &TxEntry)> = (sent.iter())
        .filter_map(|(t, mark)| Some((t, &mark.coins, txs.get(t)?)))
        .filter(|(_, _, e)| e.context.block_info().is_none() && !e.is_abandoned())
        .collect();
    let mut spenders: HashMap<OutPoint, Vec<(&Txid, &TxEntry)>> = HashMap::new();
    for (w, we) in txs {
        for i in &we.tx.input {
            spenders.entry(i.previous_output).or_default().push((w, we));
        }
    }
    let beaten = |t: &Txid, e: &TxEntry, mined_only: bool| {
        let wins = |rival: &TxEntry| {
            if instant_locked(e) {
                proves_final(rival)
            } else {
                beats(rival, e, None)
            }
        };
        (e.tx.input.iter()).any(|i| {
            (spenders.get(&i.previous_output)).is_some_and(|v| {
                v.iter().any(|(w, we)| {
                    *w != t && (!mined_only || we.context.block_info().is_some()) && wins(we)
                })
            })
        })
    };
    // A beaten payment's descendants out of a block can never confirm either
    // (#170 case 4), as `spent_outpoints` treats them; an InstantSend-locked
    // one stays live, since only a ChainLocked block can beat it. A locked
    // payment a ChainLock beat keeps its children's claims: Abandon owns
    // it (#170 case 14).
    let unmined = |e: &TxEntry| e.context.block_info().is_none() && !e.is_abandoned();
    let mut children: HashMap<Txid, Vec<Txid>> = HashMap::new();
    for (t, e) in txs.iter().filter(|(_, e)| unmined(e) && !instant_locked(e)) {
        for i in &e.tx.input {
            children.entry(i.previous_output.txid).or_default().push(*t);
        }
    }
    let mut todo: Vec<Txid> = (txs.iter())
        .filter(|(t, e)| unmined(e) && !instant_locked(e) && beaten(t, e, true))
        .map(|(t, _)| *t)
        .collect();
    let mut dead = HashSet::new();
    while let Some(t) = todo.pop() {
        if dead.insert(t) {
            todo.extend(children.get(&t).into_iter().flatten());
        }
    }
    (candidates.into_iter())
        .filter(|(t, _, e)| !dead.contains(*t) && !beaten(t, e, false))
        .flat_map(|(t, coins, e)| {
            (e.tx.input.iter())
                .map(|i| i.previous_output)
                .filter(|o| coins.contains(o))
                .map(move |o| (o, *t))
        })
        .chain(
            // A payment whose stored copy does not read back keeps its coins
            // out, unlisted, until a record of it settles it.
            (sent.iter())
                .filter(|(t, m)| m.kept && m.tx.is_none() && !txs.contains_key(*t))
                .flat_map(|(t, m)| m.coins.iter().map(move |o| (*o, *t))),
        )
        .collect()
}

/// Key-wallet's finality order: a block or an InstantSend lock beats a
/// payment without a lock, and only a block `chainlock` covers beats an
/// InstantSend-locked one.
fn beats(winner: &TxEntry, payment: &TxEntry, chainlock: Option<u32>) -> bool {
    match instant_locked(payment) {
        true => chain_locked(&winner.context, chainlock),
        false => winner.context.block_info().is_some() || instant_locked(winner),
    }
}

/// What beat a transaction out of a block, as far as the wallet knows: the
/// winner's txid, and the height of the block that spent one of the
/// loser's coins when the wallet processed it. Its inputs are known when
/// the history holds it, or when it is mined: key-wallet observes every
/// spend of a block it processes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Winner {
    pub txid: Option<Txid>,
    pub mined: Option<u32>,
}

/// The payments out of a block and not abandoned that key-wallet holds no
/// record of (`recorded`), so its conflict handling cannot reach them
/// (#170 case 3), beaten on an input by [`beats`]'s order: by another
/// transaction of the history that is mined or that key-wallet holds (a
/// restored lock may itself have lost to a ChainLock, #170 case 14), or by
/// a block key-wallet processed
/// (`observed`). Each with what beat it; an InstantSend-locked one only
/// under a ChainLock, which the drop leaves to Abandon all the same (#170
/// case 14). Only those paying the wallet (`pays_wallet`): key-wallet keeps
/// no record of a payment without change mined after a restart, and the
/// block `observed` names is then its own.
pub(crate) fn beaten_unrecorded(
    txs: &HashMap<Txid, TxEntry>,
    recorded: impl Fn(&Txid) -> bool,
    observed: &BTreeMap<OutPoint, u32>,
    chainlock: Option<u32>,
    mut pays_wallet: impl FnMut(&Transaction) -> bool,
) -> Vec<(Txid, Winner)> {
    let candidates: Vec<(&Txid, &TxEntry)> = (txs.iter())
        .filter(|(t, e)| e.context.block_info().is_none() && !e.is_abandoned() && !recorded(t))
        .collect();
    if candidates.is_empty() {
        return Vec::new();
    }
    let wanted: HashSet<OutPoint> = (candidates.iter())
        .flat_map(|(_, e)| e.tx.input.iter().map(|i| i.previous_output))
        .collect();
    let mut spenders: HashMap<OutPoint, Vec<(&Txid, &TxEntry)>> = HashMap::new();
    for (w, we) in txs {
        for i in we
            .tx
            .input
            .iter()
            .filter(|i| wanted.contains(&i.previous_output))
        {
            spenders.entry(i.previous_output).or_default().push((w, we));
        }
    }
    let mut beaten = Vec::new();
    for (t, e) in candidates {
        let in_history = (e.tx.input.iter()).find_map(|i| {
            let (w, we) = (spenders.get(&i.previous_output)?.iter()).find(|(w, we)| {
                *w != t
                    && (we.context.block_info().is_some() || recorded(w))
                    && beats(we, e, chainlock)
            })?;
            Some(Winner {
                txid: Some(**w),
                mined: we.context.block_info().map(|b| b.height()),
            })
        });
        let in_block = || {
            (e.tx.input.iter()).find_map(|i| {
                let h = *observed.get(&i.previous_output)?;
                (!instant_locked(e) || chainlock.is_some_and(|cl| cl >= h)).then_some(Winner {
                    txid: None,
                    mined: Some(h),
                })
            })
        };
        if let Some(w) = in_history.or_else(in_block)
            && pays_wallet(&e.tx)
        {
            beaten.push((*t, w));
        }
    }
    beaten
}

/// The transactions of the history out of a block, neither abandoned nor
/// InstantSend-locked, that descend from `parents` by any output: they can
/// never confirm once `parents` cannot.
pub(crate) fn unmined_children(txs: &HashMap<Txid, TxEntry>, parents: &[Txid]) -> BTreeSet<Txid> {
    let open: Vec<(&Txid, &TxEntry)> = (txs.iter())
        .filter(|(_, e)| {
            e.context.block_info().is_none() && !e.is_abandoned() && !instant_locked(e)
        })
        .collect();
    let mut dead: HashSet<Txid> = parents.iter().copied().collect();
    let mut todo = parents.to_vec();
    let mut children = BTreeSet::new();
    while let Some(p) = todo.pop() {
        for (t, e) in &open {
            if !dead.contains(*t) && e.tx.input.iter().any(|i| i.previous_output.txid == p) {
                dead.insert(**t);
                children.insert(**t);
                todo.push(**t);
            }
        }
    }
    children
}

/// The stored transactions (`stored`) out of a block, neither abandoned nor
/// InstantSend-locked, that spend a coin of the wallet whose transaction
/// the store holds no row of and the history no live entry of (#170 case
/// 4): its parent was swept or dropped, so they can never confirm. The
/// store keeps every row once final, so a missing one is not a pruned
/// funding. One that spends a transaction the store dropped as an unsigned
/// claim, or one key-wallet swept as a claim (`orphan_exempt`), is the claim
/// rule's to judge (#739), and is left.
pub(crate) fn orphaned_unmined(
    txs: &HashMap<Txid, TxEntry>,
    stored: &HashSet<Txid>,
    orphan_exempt: &HashSet<Txid>,
) -> Vec<Txid> {
    let gone = |p: &Txid| !stored.contains(p) && !txs.get(p).is_some_and(|e| !e.is_abandoned());
    let exempt =
        |e: &TxEntry| (e.tx.input.iter()).any(|i| orphan_exempt.contains(&i.previous_output.txid));
    (txs.iter())
        .filter(|(t, e)| {
            stored.contains(*t)
                && e.context.block_info().is_none()
                && !e.is_abandoned()
                && !instant_locked(e)
                && !exempt(e)
                && (e.own_inputs.keys())
                    .filter_map(|i| e.tx.input.get(*i as usize))
                    .any(|i| gone(&i.previous_output.txid))
        })
        .map(|(t, _)| *t)
        .collect()
}

/// The parents of the `orphans` ([`orphaned_unmined`]) that are gone: no
/// stored row and no live entry, the evidence that they never confirm.
pub(crate) fn gone_parents(
    txs: &HashMap<Txid, TxEntry>,
    stored: &HashSet<Txid>,
    orphans: &[Txid],
) -> BTreeSet<Txid> {
    let gone = |p: &Txid| !stored.contains(p) && !txs.get(p).is_some_and(|e| !e.is_abandoned());
    (orphans.iter().filter_map(|t| txs.get(t)))
        .flat_map(|e| (e.own_inputs.keys()).filter_map(|i| e.tx.input.get(*i as usize)))
        .map(|i| i.previous_output.txid)
        .filter(gone)
        .collect()
}

/// What the coins the drops still hold (`held`, [`still_held`]) add up to,
/// as the wallet's balances report them (#749): the sum of those whose
/// value it knows, and how many are held whose value it does not. A
/// coin's value comes from the output that made it when the history holds
/// that transaction and the wallet owns the output (`owns`), else from a
/// held payment's record of its own inputs. A coin known neither way is
/// counted as of unknown value, never guessed, and only when an input
/// spending it in the history is signed with a key of the wallet
/// ([`p2pkh_signer`]): a beaten incoming payment, or the other inputs of a
/// beaten mix, hold coins that are not the wallet's.
pub(crate) fn held_total(
    held: &BTreeSet<OutPoint>,
    txs: &HashMap<Txid, TxEntry>,
    owns: impl Fn(&ScriptBuf) -> bool,
) -> (u64, u32) {
    let mut own_inputs: HashMap<OutPoint, u64> = HashMap::new();
    let mut signed_by_own = HashSet::new();
    for e in txs.values() {
        for i in &e.tx.input {
            if held.contains(&i.previous_output)
                && p2pkh_signer(&i.script_sig).is_some_and(|s| owns(&s))
            {
                signed_by_own.insert(i.previous_output);
            }
        }
        for (index, (value, _)) in &e.own_inputs {
            if let Some(i) =
                (e.tx.input.get(*index as usize)).filter(|i| held.contains(&i.previous_output))
            {
                own_inputs.insert(i.previous_output, *value);
            }
        }
    }
    let (mut sum, mut unvalued) = (0u64, 0u32);
    for o in held {
        let output = (txs.get(&o.txid)).and_then(|e| e.tx.output.get(o.vout as usize));
        match (output, own_inputs.get(o)) {
            (Some(out), _) if owns(&out.script_pubkey) => sum = sum.saturating_add(out.value),
            (_, Some(value)) => sum = sum.saturating_add(*value),
            (Some(_), None) => {}
            (None, None) if signed_by_own.contains(o) => unvalued += 1,
            (None, None) => {}
        }
    }
    (sum, unvalued)
}

/// Of the coins the drops hold (`holds`), those still held: none a
/// processed block (`observed`) or a mined transaction of the history
/// spent, or that `left_out` names (a final spend's note, or an output of
/// a parent a load found gone).
pub(crate) fn still_held(
    holds: &BTreeSet<OutPoint>,
    txs: &HashMap<Txid, TxEntry>,
    observed: &BTreeMap<OutPoint, u32>,
    left_out: impl Fn(&OutPoint) -> bool,
) -> BTreeSet<OutPoint> {
    let mined: HashSet<OutPoint> = (txs.values())
        .filter(|e| e.context.block_info().is_some())
        .flat_map(|e| e.tx.input.iter().map(|i| i.previous_output))
        .filter(|o| holds.contains(o))
        .collect();
    (holds.iter())
        .filter(|o| !observed.contains_key(*o) && !mined.contains(*o) && !left_out(o))
        .copied()
        .collect()
}

/// What a drop noted of what beat its transactions (`drop_winner:`), to
/// judge when the coins it holds are settled ([`held_awaiting`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DropOrigin {
    /// The transaction that beat the drop's roots, when known.
    pub winner: Option<Txid>,
    /// The coins the winner took from them: the inputs of the drop's
    /// roots, and of the payments a sweep took for it that the history
    /// held.
    pub contested: BTreeSet<OutPoint>,
    /// The parents a load found gone (#170 case 4): an orphan's drop, which
    /// nothing beat. Their outputs never exist.
    pub gone: BTreeSet<Txid>,
}

impl DropOrigin {
    /// `winner|contested|gone`, each list comma-separated.
    pub(crate) fn encode(&self) -> String {
        let join = |i: Vec<String>| i.join(",");
        format!(
            "{}|{}|{}",
            self.winner.map(|w| w.to_string()).unwrap_or_default(),
            join(self.contested.iter().map(|o| o.to_string()).collect()),
            join(self.gone.iter().map(|t| t.to_string()).collect()),
        )
    }

    /// `None` for a value [`Self::encode`] did not write.
    pub(crate) fn decode(value: &str) -> Option<Self> {
        use std::str::FromStr;
        let mut parts = value.split('|');
        let (Some(winner), Some(contested), Some(gone), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return None;
        };
        fn items(list: &str) -> impl Iterator<Item = &str> {
            list.split(',').filter(|i| !i.is_empty())
        }
        Some(Self {
            winner: match winner {
                "" => None,
                w => Some(Txid::from_str(w).ok()?),
            },
            contested: (items(contested).map(OutPoint::from_str))
                .collect::<Result<_, _>>()
                .ok()?,
            gone: (items(gone).map(Txid::from_str))
                .collect::<Result<_, _>>()
                .ok()?,
        })
    }
}

/// By dropped transaction, the coins its `drop_holds:` note holds and its
/// origin, when its `drop_winner:` note reads.
pub(crate) type HeldDrops = BTreeMap<Txid, (BTreeSet<OutPoint>, Option<DropOrigin>)>;

/// The origin of a drop with no `drop_winner:` note (an older drop, #749
/// Q81c C2): its winner unknown, and as what it
/// contested the inputs of its roots, read from the bytes (`copy_of`) of
/// its transaction `t` and of each dead transaction (`dead`: dropped or
/// swept) it descends from. An input made by a dead transaction is never
/// spent on chain, and is left out. With no bytes, it contests nothing, so
/// it awaits.
pub(crate) fn older_origin<'a>(
    t: Txid,
    copy_of: impl Fn(&Txid) -> Option<&'a Transaction>,
    dead: impl Fn(&Txid) -> bool,
) -> DropOrigin {
    let mut origin = DropOrigin::default();
    let (mut todo, mut seen) = (vec![t], HashSet::from([t]));
    while let Some(t) = todo.pop() {
        for i in copy_of(&t).into_iter().flat_map(|tx| &tx.input) {
            let parent = i.previous_output.txid;
            match dead(&parent) {
                true if seen.insert(parent) => todo.push(parent),
                true => {}
                false => {
                    origin.contested.insert(i.previous_output);
                }
            }
        }
    }
    origin
}

/// A block's spend of a coin the drops hold or contest (`drop_spent:`),
/// noted while key-wallet still observed it: it counts once the SPV header
/// chain proves the block final ([`proven_final`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SpendNote {
    pub height: u32,
    pub block: dashcore::BlockHash,
    /// The spending transaction, when the history holds it.
    pub spender: Option<Txid>,
}

impl SpendNote {
    /// `height,block,spender`, the spender empty when unknown.
    pub(crate) fn encode(&self) -> String {
        let spender = self.spender.map(|t| t.to_string()).unwrap_or_default();
        format!("{},{},{spender}", self.height, self.block)
    }

    /// `None` for a value [`Self::encode`] did not write.
    pub(crate) fn decode(value: &str) -> Option<Self> {
        use std::str::FromStr;
        let mut parts = value.split(',');
        let (Some(height), Some(block), Some(spender), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return None;
        };
        Some(Self {
            height: height.parse().ok()?,
            block: dashcore::BlockHash::from_str(block).ok()?,
            spender: match spender {
                "" => None,
                t => Some(Txid::from_str(t).ok()?),
            },
        })
    }
}

/// How a sweep removed a transaction (`swept_by:`, #749 Q81d S1-S5): with
/// the transaction's bytes, read before the history forgot them, its
/// winner, and the winner's block once a block names it. Only a conflict
/// sweep's final winner proves the transaction dead ([`dead_for_good`]):
/// in a claim sweep the winner's finality proves nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SweptBy {
    pub claim: bool,
    pub winner: Txid,
    /// The winner's block: from the sweep's event or a block record of the
    /// winner, never from an InstantSend lock.
    pub block: Option<(u32, dashcore::BlockHash)>,
    pub tx: Transaction,
}

impl SweptBy {
    /// `kind|winner|height,block|hex`, the block empty when unknown.
    pub(crate) fn encode(&self) -> String {
        let block = (self.block)
            .map(|(h, b)| format!("{h},{b}"))
            .unwrap_or_default();
        format!(
            "{}|{}|{block}|{}",
            if self.claim { "claim" } else { "conflict" },
            self.winner,
            dashcore::consensus::encode::serialize_hex(&self.tx),
        )
    }

    /// `None` for a value [`Self::encode`] did not write, or whose
    /// transaction is not `txid`: such a note counts as absent.
    pub(crate) fn decode(txid: &Txid, value: &str) -> Option<Self> {
        use std::str::FromStr;
        let mut parts = value.split('|');
        let (Some(kind), Some(winner), Some(block), Some(hex), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return None;
        };
        let claim = match kind {
            "claim" => true,
            "conflict" => false,
            _ => return None,
        };
        let block = match block.split_once(',') {
            None if block.is_empty() => None,
            None => return None,
            Some((h, b)) => Some((h.parse().ok()?, dashcore::BlockHash::from_str(b).ok()?)),
        };
        let bytes = hex::decode(hex).ok()?;
        let tx: Transaction = dashcore::consensus::encode::deserialize(&bytes).ok()?;
        (tx.txid() == *txid).then_some(Self {
            claim,
            winner: Txid::from_str(winner).ok()?,
            block,
            tx,
        })
    }
}

/// The block a conflict sweep's note (`note`) keeps for its winner (Q81d
/// S4, S5): none once the header chain (`headers`) names another block at
/// its height or a fork truncated at or below it (`fork`); filled from a
/// block record of the winner (`mined`) the header chain doesn't
/// contradict. A claim sweep's note keeps none.
pub(crate) fn swept_by_block(
    note: &SweptBy,
    mined: Option<(u32, dashcore::BlockHash)>,
    headers: &HashMap<u32, dashcore::BlockHash>,
    fork: Option<u32>,
) -> Option<(u32, dashcore::BlockHash)> {
    let stands = |(h, b): &(u32, dashcore::BlockHash)| {
        headers.get(h).is_none_or(|x| x == b) && fork.is_none_or(|f| f > *h)
    };
    match note.claim {
        true => None,
        false => (note.block.filter(stands)).or(mined.filter(stands)),
    }
}

/// What can prove a dropped or swept transaction dead for good
/// ([`dead_for_good`]).
#[derive(Debug, Default)]
pub(crate) struct Deaths {
    /// The transactions whose `dropped:` mark is a never-valid verdict, as
    /// the strict reader reads it at this evaluation.
    pub never_valid: BTreeSet<Txid>,
    /// Each swept transaction's `swept_by:` note that reads.
    pub swept_by: BTreeMap<Txid, SweptBy>,
    /// Each abandoned transaction's copy that reads back.
    pub copies: BTreeMap<Txid, Transaction>,
}

impl Deaths {
    /// The inputs of `t`, from its abandoned copy or its sweep's note.
    pub(crate) fn inputs_of(&self, t: &Txid) -> impl Iterator<Item = OutPoint> + '_ {
        (self.copies.get(t).or(self.swept_by.get(t).map(|s| &s.tx)))
            .into_iter()
            .flat_map(|tx| tx.input.iter().map(|i| i.previous_output))
    }
}

/// Whether `parent`, a gone parent of an orphan's drop or a transaction of
/// a drop's chain ([`chain_dead_for_good`]), is dead for good (#749 Q81c
/// §2, Q81d): it is not live in the history, and (a) its
/// `dropped:` mark is a never-valid verdict, (b) a conflict sweep removed
/// it for a winner whose block the header chain proves final (`proven`),
/// or (c) another transaction spent one of its inputs
/// ([`Deaths::inputs_of`]) in a block the header chain proves final: a
/// spend note naming that spender (`spent`), or a transaction of the
/// history. A claim sweep's parent dies only by (a) (S3). Its abandoned
/// mark alone proves nothing, nor does a note with no spender: a mined
/// parent spends its own inputs.
pub(crate) fn dead_for_good(
    parent: &Txid,
    deaths: &Deaths,
    txs: &HashMap<Txid, TxEntry>,
    spent: &BTreeMap<OutPoint, SpendNote>,
    proven: impl Fn((u32, dashcore::BlockHash)) -> bool,
) -> bool {
    if txs.get(parent).is_some_and(|e| !e.is_abandoned()) {
        return false;
    }
    if deaths.never_valid.contains(parent) {
        return true;
    }
    let swept = deaths.swept_by.get(parent);
    if swept.is_some_and(|s| s.claim) {
        return false;
    }
    let spent_finally = |o: OutPoint| {
        (spent.get(&o))
            .is_some_and(|n| n.spender.is_some_and(|s| s != *parent) && proven((n.height, n.block)))
            || (txs.iter()).any(|(t, e)| {
                t != parent
                    && !e.is_abandoned()
                    && (e.context.block_info())
                        .is_some_and(|b| proven((b.height(), b.block_hash())))
                    && e.tx.input.iter().any(|i| i.previous_output == o)
            })
    };
    swept.is_some_and(|s| s.block.is_some_and(&proven))
        || deaths.inputs_of(parent).any(spent_finally)
}

/// Whether `t` is a parent a drop's chain walks through: a dropped
/// transaction (a key of `drops`) or a swept one (a `swept_by:` note).
pub(crate) fn chain_parent(t: &Txid, drops: &HeldDrops, deaths: &Deaths) -> bool {
    drops.contains_key(t) || deaths.swept_by.contains_key(t)
}

/// Every transaction the drops' chains hold: each drop key of `drops`, and
/// each parent it builds on through [`Deaths::inputs_of`] that is a
/// [`chain_parent`], to a fixpoint. What [`chain_dead_for_good`] can walk.
pub(crate) fn drop_chains(drops: &HeldDrops, deaths: &Deaths) -> BTreeSet<Txid> {
    let mut seen = BTreeSet::new();
    let mut next: Vec<Txid> = drops.keys().copied().collect();
    while let Some(u) = next.pop() {
        if seen.insert(u) {
            next.extend(
                (deaths.inputs_of(&u).map(|o| o.txid)).filter(|p| chain_parent(p, drops, deaths)),
            );
        }
    }
    seen
}

/// Whether the dropped transaction `t` can never confirm: it, or a
/// transaction it builds on through a chain of parents `ancestor` names
/// (dropped or swept, [`Deaths::inputs_of`]), is dead for good (`dead`,
/// [`dead_for_good`]). The walk stops at a parent `ancestor` doesn't name.
pub(crate) fn chain_dead_for_good(
    t: &Txid,
    deaths: &Deaths,
    ancestor: impl Fn(&Txid) -> bool,
    dead: impl Fn(&Txid) -> bool,
) -> bool {
    let mut seen = BTreeSet::new();
    let mut next = vec![*t];
    while let Some(u) = next.pop() {
        if !seen.insert(u) {
            continue;
        }
        if dead(&u) {
            return true;
        }
        next.extend((deaths.inputs_of(&u).map(|o| o.txid)).filter(|p| ancestor(p)));
    }
    false
}

/// What [`held_awaiting`] reads beside the drops and the history.
pub(crate) struct HeldEvidence<'a> {
    /// The header chain proves a transaction's block final
    /// ([`proven_final`]): a stored context or a height alone never does,
    /// since a record of a block a fork replaced comes back after a
    /// restart.
    pub chain_final: &'a dyn Fn(&TxEntry) -> bool,
    /// A key-wallet record spends the coin.
    pub spent_by_record: &'a dyn Fn(&OutPoint) -> bool,
    /// An InstantSend lock of a transaction the wallet holds no copy of may
    /// spend the coin: one heard this session, or noted
    /// (`drop_locked:`, Q81c C1).
    pub unknown_lock: &'a dyn Fn(&OutPoint) -> bool,
    /// A gone parent of an orphan's drop is dead for good
    /// ([`dead_for_good`]).
    pub dead_for_good: &'a dyn Fn(&Txid) -> bool,
    /// A dropped transaction can never confirm ([`chain_dead_for_good`]).
    pub drop_dead: &'a dyn Fn(&Txid) -> bool,
}

/// Whether a coin the drops still hold (`held`, [`still_held`]) awaits
/// what spends it (#749, Q81b S2): the way out is offered only when none
/// does. Judged per coin, from each drop that holds it (`drops`: what each
/// dropped transaction's note holds, and its origin's note): a coin is
/// settled when no live transaction of the history or key-wallet record
/// spends it, no InstantSend lock of a transaction the wallet holds no
/// copy of may spend it, and every drop holding it is settled. A drop
/// whose winner the history holds is settled when the winner's block is
/// proven final (`chain_final`) or the drop's own transaction can never
/// confirm (`drop_dead`); one whose winner the history doesn't hold, or
/// is unknown, only when that drop's own chain can never confirm
/// (`drop_dead`). A spend by the transaction itself, or by another root
/// that shares its origin, does not settle it (#938). An orphan's drop,
/// which nothing beat, is settled once each parent
/// a load found gone is dead for good (Q81c §2). A drop with no origin note
/// awaits.
pub(crate) fn held_awaiting(
    held: &BTreeSet<OutPoint>,
    drops: &HeldDrops,
    txs: &HashMap<Txid, TxEntry>,
    evidence: &HeldEvidence<'_>,
) -> bool {
    let mut live = HashSet::new();
    for e in txs.values().filter(|e| !e.is_abandoned()) {
        for o in e.tx.input.iter().map(|i| i.previous_output) {
            if held.contains(&o) {
                live.insert(o);
            }
        }
    }
    let settled_drop = |t: &Txid, origin: &DropOrigin| match origin {
        DropOrigin {
            winner: None, gone, ..
        } if !gone.is_empty() => gone.iter().all(evidence.dead_for_good),
        _ => match (origin.winner.and_then(|w| txs.get(&w))).filter(|e| !e.is_abandoned()) {
            Some(winner) => (evidence.chain_final)(winner) || (evidence.drop_dead)(t),
            // No winner in the history: this drop's own chain. Its own
            // spend, and a spend of another root's coin, settle nothing.
            None => (evidence.drop_dead)(t),
        },
    };
    held.iter().any(|coin| {
        live.contains(coin)
            || (evidence.spent_by_record)(coin)
            || (evidence.unknown_lock)(coin)
            || (drops.iter())
                .filter(|(_, (holds, _))| holds.contains(coin))
                .any(|(t, (_, origin))| !origin.as_ref().is_some_and(|o| settled_drop(t, o)))
    })
}

/// The P2PKH script of the key a `[signature, key]` input script pushes.
fn p2pkh_signer(script: &dashcore::Script) -> Option<ScriptBuf> {
    use dashcore::blockdata::script::Instruction;
    let mut pushes = script.instructions();
    let (Some(Ok(Instruction::PushBytes(_))), Some(Ok(Instruction::PushBytes(key))), None) =
        (pushes.next(), pushes.next(), pushes.next())
    else {
        return None;
    };
    let key = dashcore::PublicKey::from_slice(key.as_bytes()).ok()?;
    Some(ScriptBuf::new_p2pkh(&key.pubkey_hash()))
}

/// Whether the history knows an InstantSend lock of `e`: its flag or its
/// context.
pub(crate) fn instant_locked(e: &TxEntry) -> bool {
    e.instant_locked || matches!(e.context, TransactionContext::InstantSend(_))
}

/// A record key-wallet holds out of a block stays InstantSend-locked when a
/// fork drops the block the history had, only with lock evidence. `evidence`
/// is the record's InstantSend context, the history's lock, key-wallet's
/// lock table, and this session's lock, in that order. Otherwise it was a
/// plain mempool transaction and goes back unlocked.
pub(crate) fn out_of_block_stays_locked(evidence: [bool; 4]) -> bool {
    evidence.into_iter().any(|held| held)
}

/// The payments of `claims` the history holds InstantSend-locked.
pub(crate) fn locked_claimants(
    txs: &HashMap<Txid, TxEntry>,
    claims: &[(OutPoint, Txid)],
) -> HashSet<Txid> {
    (claims.iter().map(|c| c.1))
        .filter(|t| txs.get(t).is_some_and(instant_locked))
        .collect()
}

/// The payments this app sent whose marks may go, each with its stored
/// block: gone from the history (`None`) while their mark keeps no
/// transaction to restore or the store settled them (`stored`: a record,
/// or a height-only row with a height), or in a block at or below the
/// wallet's own ChainLock height. Every other payment keeps its mark, an
/// abandoned or unmined one too, and one whose saved copy does not read
/// back ([`proven_settled`] decides the rest).
pub(crate) fn settled_candidates(
    txs: &HashMap<Txid, TxEntry>,
    sent: &crate::tx_actions::Sent,
    stored: &HashSet<Txid>,
    chainlock_height: Option<u32>,
) -> Vec<(Txid, Option<(u32, dashcore::BlockHash)>)> {
    (sent.iter())
        .filter_map(|(t, mark)| match txs.get(t) {
            None => (!mark.kept || stored.contains(t)).then_some((*t, None)),
            Some(e) => {
                let b = e.context.block_info()?;
                (b.height() <= chainlock_height?)
                    .then_some((*t, Some((b.height(), b.block_hash()))))
            }
        })
        .collect()
}

/// The `candidates` whose marks go: gone from the history, or in the block
/// the header chain holds at their height while it holds the ChainLock's
/// block too. A stored context, a height or a missing header proves
/// nothing: a stored block a reorg replaced is not marked, and a later lock
/// or reorg can make the payment live again.
pub(crate) fn proven_settled(
    candidates: Vec<(Txid, Option<(u32, dashcore::BlockHash)>)>,
    chainlock: Option<(u32, dashcore::BlockHash)>,
    headers: &HashMap<u32, dashcore::BlockHash>,
) -> Vec<Txid> {
    (candidates.into_iter())
        .filter(|(_, block)| block.is_none_or(|b| proven_final(b, chainlock, headers)))
        .map(|(t, _)| t)
        .collect()
}

/// A ChainLock that beat an abandoned payment (#1225): the winner and the
/// block that holds it. Intake sweeps the payment again while no header
/// shows that block replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Defeat {
    pub winner: Txid,
    pub height: u32,
    pub hash: dashcore::BlockHash,
}

/// Whether the SPV header chain `headers` proves the block `(height, hash)`
/// final: it holds that block, at or below the block of the wallet's own
/// `chainlock`, which it holds too. A stored context, a height or a
/// missing header proves nothing.
pub(crate) fn proven_final(
    (height, hash): (u32, dashcore::BlockHash),
    chainlock: Option<(u32, dashcore::BlockHash)>,
    headers: &HashMap<u32, dashcore::BlockHash>,
) -> bool {
    chainlock.is_some_and(|(cl_height, cl_hash)| {
        height <= cl_height && headers.get(&cl_height) == Some(&cl_hash)
    }) && headers.get(&height) == Some(&hash)
}

#[derive(Debug, Default)]
pub(crate) struct WalletHistory {
    pub txs: HashMap<Txid, TxEntry>,
    /// The transactions this app dropped as ones that can never confirm,
    /// from their `dropped:` marks and as each drop runs.
    pub drops: HashMap<Txid, DropInfo>,
    /// Claims proved invalid whose drop has yet to commit.
    pub(crate) checking_claims: BTreeSet<Txid>,
    /// The own inputs of dropped transactions listed from their abandoned
    /// marks alone, as their `dropped:` marks keep them: what their rows
    /// show, which nothing spends or releases.
    pub drop_inputs: BTreeMap<Txid, crate::tx_actions::OwnInputs>,
    /// Transactions a conflict sweep removed this session: a load whose
    /// marks were read before the sweep restores none of them.
    pub swept: HashSet<Txid>,
    /// Transactions an Abandon took this session. key-wallet dismissed
    /// them, which it keeps in memory only, so a mempool event of one is
    /// one queued before the Abandon.
    pub abandoned_here: HashSet<Txid>,
    /// ChainLock defeats kept with the abandoned marks (#1225), from those
    /// marks at load and as an override abandon records one.
    pub defeats: HashMap<Txid, Defeat>,
    /// Of `defeats`, those whose sweep the store holds: their abandon
    /// ended, so they stay abandoned whatever lock comes back (#1561). An
    /// abandon cut before its sweep leaves its defeat out.
    pub(crate) defeats_swept: HashSet<Txid>,
    /// Payments whose first hand-off this session was definitely not sent
    /// but whose sent marks could not be dropped (`Held`): in memory only,
    /// like the hold itself.
    pub held_here: HashSet<Txid>,
    /// Payments whose spend claims a load restored this session, from their
    /// sent marks: their marks may be all that holds those coins.
    pub claimed_at_load: HashSet<Txid>,
    /// The sent marks the last load chose its spend claims from, when it
    /// restored them: a lock the wallet learns of later chooses again from
    /// them ([`HistoryStore::note_instant_lock`]).
    pub claim_marks: Option<crate::tx_actions::Sent>,
    /// The wallet's coins each payment restored from its sent mark
    /// (`add_unrecorded_sends`) signed, which a later record of it may not
    /// name.
    pub marked: HashMap<Txid, BTreeSet<OutPoint>>,
    /// The coins abandons and drops gave back that wait for their rescan
    /// (`crate::rescan_hold`), from their marks at the open and as each
    /// gives one back; one released goes.
    pub rescan_holds: BTreeMap<OutPoint, crate::rescan_hold::RescanHold>,
    /// Transactions key-wallet held this session: its records when the
    /// history was filled at open and each one its events named since.
    /// Records only read from storage are not among them (platform-wallet
    /// rebuilds no records at load).
    pub session_held: HashSet<Txid>,
    /// Verified locks whose transaction or one of its inputs belongs to
    /// this wallet, or whose input is an output of a transaction the
    /// history holds. In memory only.
    pub(crate) session_locks: HashSet<Txid>,
    session_lock_parents: HashMap<Txid, Vec<Txid>>,
    /// Of [`Self::session_locks`], those a fork took out of their block
    /// that key-wallet removed: the history keeps them out of a block,
    /// locked, and the coins key-wallet gave back for them stay out of
    /// spending (`crate::withhold`) until key-wallet records them again.
    pub(crate) fork_kept_locks: HashSet<Txid>,
    /// Inputs of removed ancestors of locked transactions, held for this session.
    pub(crate) fork_kept_ancestor_inputs: HashMap<Txid, Vec<OutPoint>>,
    /// Own spends removed by a fork after the early-lock buffer evicted
    /// evidence. Their inputs stay held for this session irrespective of
    /// later changes to the history entry.
    pub(crate) uncertain_fork_spends: HashMap<Txid, BTreeSet<OutPoint>>,
    /// Inputs restored by a fork whose hold cannot rely on a spender row.
    pub(crate) restored_fork_inputs: BTreeSet<OutPoint>,
    /// Stored records a fork replaced the block of, with that block
    /// (`crate::fork_marks`), as the last load read them: one still there,
    /// or out of a block, is withheld (`crate::withhold`).
    pub(crate) fork_replaced: crate::fork_marks::ForkMarks,
    /// Of [`Self::fork_replaced`], the records the load took out of their
    /// block, with the context they were stored with and whether they were
    /// InstantSend-locked before their mark.
    pub(crate) fork_demoted: BTreeMap<Txid, (TransactionContext, bool)>,
    /// Of [`Self::fork_replaced`], the records locked only by an
    /// unverified stored lock row (#1311): they count as locked, but list
    /// without a lock and offer Abandon, as on the sweep path (#859).
    pub(crate) fork_unverified: BTreeSet<Txid>,
    /// Coins forks this session restored or found unspent. A verified lock
    /// arriving after the fork can identify a restored coin in this set.
    detected_fork_coins: HashSet<OutPoint>,
    pub(crate) fork_restores: crate::fork_restore::ForkRestores,
    /// Own spends a fork removed before the wallet knew their lock.
    /// A later verified lock can restore the pending row and its hold.
    fork_removed_spends: HashMap<Txid, ForkRemovedSpend>,
    /// The last load of the history missed a stored record or mark.
    pub load_incomplete: bool,
    /// Stored records a database error kept from the last load (#1221).
    pub unreadable_records: HashSet<Txid>,
    /// Coins of sent payments among [`Self::unreadable_records`]: a send
    /// that would spend one is refused until a load reads the record.
    pub unread_holds: BTreeSet<OutPoint>,
    /// A stored transaction row's key did not decode at the last load.
    pub listing_gap: bool,
    /// The sent marks could not be read at the last load: every send waits
    /// for a restart.
    pub marks_unread: bool,
    /// The claims the store's repair put back pending, as the last load
    /// read them ([`crate::store_repair::store_restored`]).
    pub put_back: HashSet<Txid>,
    /// The last load could not read [`Self::put_back`]: any transaction
    /// may be one.
    pub put_back_unread: bool,
    /// A load filled the history: until then it may lack any record.
    pub loaded: bool,
    /// The coins an unmined transaction spent at this session's first
    /// load: the session may have missed a lock on them, so no drop's hold
    /// on them is released ([`crate::tx_actions`] `release_proved_holds`).
    pub(crate) carried_spends: HashSet<OutPoint>,
    /// Forks applied before the load filled the history (#1318): the
    /// lowest height one truncated to, and the transactions key-wallet
    /// said they removed. The load treats a stored record of one, or one
    /// mined above that height that key-wallet no longer holds, as removed
    /// by the fork, as the truncation would have had the history held it.
    pre_load_fork: Option<(u32, HashSet<Txid>)>,
    /// Transactions with a verified InstantSend lock stored and no record
    /// at the last load, by the transactions their lock names inputs of.
    pub lock_parents: HashMap<Txid, Vec<Txid>>,
    /// The same locks, by the coins each names (#611).
    pub(crate) lock_inputs: HashMap<Txid, Vec<OutPoint>>,
    /// The spend claims restored this session, by coin, with the payment
    /// each names.
    pub claimed: HashMap<OutPoint, Txid>,
    /// A ProRegTx, or an output one names as its collateral, was merged
    /// since the masternode follower last locked this wallet's collaterals
    /// (MG-00 D9).
    collateral_pending: bool,
    /// The collateral outpoint of every ProRegTx merged, so a coin that
    /// arrives after its ProRegTx (a restore past the gap) marks the wallet
    /// as its ProRegTx did. Unchecked: a mark for an outpoint the lock step
    /// then refuses locks nothing. Never pruned: a stale entry costs at most
    /// one follower step that locks nothing.
    named_collaterals: HashSet<OutPoint>,
    /// The txids of the coins the wallet held when its history last loaded
    /// with every stored record read, whose transaction was stored (with
    /// its record or as a height-only row): their events came before the
    /// load, so no later one is awaited for them. Empty after a load that
    /// failed to read a record, or read one missing or another's. A
    /// contact's record comes only from a store written before
    /// platform-wallet stopped persisting those; a contact's ProRegTx is
    /// never left to this hold alone: its collateral is locked from
    /// `hidden_registrations`.
    loaded_coins: HashSet<Txid>,
    /// The ProRegTxs whose record is a DashPay contact account's, which
    /// [`Self::upsert`] skips: the history shows none of them, yet each
    /// still names a collateral, locked as an own ProRegTx's is
    /// ([`HistoryStore::registration_collaterals`]).
    hidden_registrations: HashMap<Txid, Transaction>,
    /// The wallet's outputs of each transaction, by index, with their
    /// values and whether each pays a change address, from
    /// platform-wallet's records.
    pub(crate) own_outputs: HashMap<Txid, BTreeMap<u32, (u64, bool)>>,
    /// The restore holds (`restore_gate`), with the inputs each names.
    pub(crate) restore_holds: BTreeMap<Txid, BTreeSet<OutPoint>>,
    /// This session's load wrote the restore holds while the restored mark
    /// was set (H3).
    pub(crate) restore_holds_built: bool,
    /// The last load could not read the restore holds.
    pub(crate) restore_holds_unread: bool,
}

#[derive(Debug)]
struct ForkRemovedSpend {
    entry: TxEntry,
    own_outputs: BTreeMap<u32, (u64, bool)>,
}

impl WalletHistory {
    pub(crate) fn invalid_mark(&self, txid: &Txid) -> Option<DropCause> {
        let cause = self.drops.get(txid)?.cause;
        matches!(cause, DropCause::InvalidClaim | DropCause::InvalidSource).then_some(cause)
    }

    /// A claim or descendant dropped as invalid that has not since settled.
    pub(crate) fn dead_claim(&self, txid: &Txid) -> Option<DropCause> {
        let cause = self.invalid_mark(txid)?;
        (!self
            .txs
            .get(txid)
            .is_some_and(|e| e.context.block_info().is_some() || self.knows_instant_lock(txid, e)))
        .then_some(cause)
    }

    pub(crate) fn knows_instant_lock(&self, txid: &Txid, entry: &TxEntry) -> bool {
        instant_locked(entry) || (!entry.abandoned && self.session_locks.contains(txid))
    }

    /// [`Self::knows_instant_lock`] for Abandon: a record locked only by
    /// an unverified stored row ([`Self::fork_unverified`]) can be
    /// abandoned unless this session verified its lock.
    pub(crate) fn lock_refuses_abandon(&self, txid: &Txid, entry: &TxEntry) -> bool {
        (instant_locked(entry) && !self.fork_unverified.contains(txid))
            || (!entry.abandoned && self.session_locks.contains(txid))
    }

    fn owns_output(&self, o: &OutPoint) -> bool {
        self.own_outputs
            .get(&o.txid)
            .is_some_and(|out| out.contains_key(&o.vout))
    }

    fn spends_wallet_coin(&self, txid: &Txid, entry: &TxEntry) -> bool {
        entry.tx.input.iter().enumerate().any(|(n, input)| {
            let coin = input.previous_output;
            entry.own_inputs.contains_key(&(n as u32))
                || self.owns_output(&coin)
                || self.claimed.contains_key(&coin)
                || self
                    .marked
                    .get(txid)
                    .is_some_and(|marked| marked.contains(&coin))
        })
    }

    /// Applies the forks noted before this load filled the history
    /// ([`Self::pre_load_fork`]) to the stored records it just merged:
    /// each one they removed, or mined above their height, that key-wallet
    /// does not hold (`held`) goes as [`Self::truncate`] takes it.
    pub(crate) fn apply_pre_load_forks(
        &mut self,
        records: &[TransactionRecord],
        held: &HashSet<Txid>,
        lock_overflow: bool,
    ) {
        let Some((height, removed)) = self.pre_load_fork.take() else {
            return;
        };
        let forked: Vec<Txid> = (records.iter())
            .filter(|r| !held.contains(&r.txid))
            .filter(|r| {
                removed.contains(&r.txid)
                    || r.context.block_info().is_some_and(|b| b.height() > height)
            })
            .map(|r| r.txid)
            .collect();
        self.truncate(&forked, &[], &[], lock_overflow);
    }

    pub(crate) fn awaiting_after_fork(&self, txid: &Txid) -> bool {
        self.fork_kept_locks.contains(txid)
            || self.uncertain_fork_spends.contains_key(txid)
            || self.fork_removed_spends.contains_key(txid)
    }

    pub(crate) fn remember_if_buffered(&mut self, txid: &Txid, locks: &EarlyInstantLocks) {
        if let Some(inputs) = locks.inputs.get(txid)
            && self.txs.contains_key(txid)
        {
            self.remember_session_lock(*txid, inputs);
        }
        let outputs = self.txs.get(txid).map_or(0, |e| e.tx.output.len());
        let spenders: Vec<Txid> = (0..outputs as u32)
            .filter_map(|vout| locks.spends.get(&OutPoint::new(*txid, vout)))
            .flatten()
            .copied()
            .collect();
        for spender in spenders {
            self.remember_session_lock(spender, &locks.inputs[&spender]);
        }
    }

    fn holds_output(&self, o: &OutPoint) -> bool {
        self.txs
            .get(&o.txid)
            .is_some_and(|e| (o.vout as usize) < e.tx.output.len())
    }

    fn remember_session_lock(&mut self, txid: Txid, inputs: &[OutPoint]) {
        self.session_locks.insert(txid);
        self.fork_unverified.remove(&txid);
        self.session_lock_parents
            .entry(txid)
            .or_insert_with(|| inputs.iter().map(|o| o.txid).collect());
    }

    pub(crate) fn lock_parent_links(&self) -> impl Iterator<Item = (&Txid, &[Txid])> {
        let live = self.session_lock_parents.iter().filter(|&(t, _)| {
            self.txs
                .get(t)
                .is_none_or(|e| self.knows_instant_lock(t, e))
        });
        self.lock_parents
            .iter()
            .chain(live)
            .map(|(t, parents)| (t, parents.as_slice()))
    }

    pub(crate) fn upsert_with_locks(
        &mut self,
        record: &TransactionRecord,
        seen_at: Option<u64>,
        locks: &EarlyInstantLocks,
    ) -> bool {
        let new = self.upsert(record, seen_at);
        if !is_wallets(record) {
            return new;
        }
        self.remember_if_buffered(&record.txid, locks);
        new
    }

    /// Sets the coins the wallet held at a load (empty when the load failed
    /// to read a record, or read one missing or another's).
    pub fn set_loaded_coins(&mut self, txids: HashSet<Txid>) {
        self.loaded_coins = txids;
    }

    /// Names the collateral of `record`'s transaction, when it is a
    /// ProRegTx, for the follower's next lock step. Returns whether it is.
    fn name_registration_collateral(&mut self, record: &TransactionRecord) -> bool {
        let Some(TransactionPayload::ProviderRegistrationPayloadType(p)) =
            &record.transaction.special_transaction_payload
        else {
            return false;
        };
        (self.named_collaterals).insert(resolve_collateral(record.txid, p.collateral_outpoint));
        self.collateral_pending = true;
        true
    }

    /// Keeps a skipped (contact's) record that is a ProRegTx out of sight,
    /// its collateral named and marked as an own ProRegTx's is.
    fn hide_registration(&mut self, record: &TransactionRecord) {
        if self.name_registration_collateral(record) {
            (self.hidden_registrations).insert(record.txid, record.transaction.clone());
        }
    }

    /// Drops a transaction upstream deleted, seen or kept out of sight.
    pub fn forget(&mut self, txid: &Txid) {
        self.txs.remove(txid);
        self.drops.remove(txid);
        self.defeats.remove(txid);
        self.defeats_swept.remove(txid);
        self.drop_inputs.remove(txid);
        self.own_outputs.remove(txid);
        self.hidden_registrations.remove(txid);
        self.lock_parents.remove(txid);
        self.lock_inputs.remove(txid);
        self.session_lock_parents.remove(txid);
        self.fork_kept_locks.remove(txid);
        self.fork_kept_ancestor_inputs.remove(txid);
        self.fork_removed_spends.remove(txid);
    }

    /// The ProRegTxs kept out of sight that the history has no own entry
    /// for.
    pub(crate) fn hidden(&self) -> impl Iterator<Item = (&Txid, &Transaction)> {
        (self.hidden_registrations.iter()).filter(|(t, _)| !self.txs.contains_key(*t))
    }
}

/// Whether `record` is the wallet's own. A DashPay contact's account
/// (`AccountType::is_contact_owned`, key-wallet `account_type.rs:257-300`)
/// watches the contact's coins: its records (the contact spending what we
/// paid them, or the output side of our payment) are never the wallet's
/// activity. Our payment to a contact shows from the paying account's record.
pub(crate) fn is_wallets(record: &TransactionRecord) -> bool {
    !record.account_type.is_contact_owned()
}

impl WalletHistory {
    /// Merges a platform-wallet record. `seen_at` is set as the first-seen
    /// time when the transaction is new to the store. Returns whether it was
    /// new; a contact's record ([`is_wallets`]) is skipped (false), a
    /// ProRegTx among them kept out of sight for its collateral only.
    pub fn upsert(&mut self, record: &TransactionRecord, seen_at: Option<u64>) -> bool {
        if !is_wallets(record) {
            self.hide_registration(record);
            return false;
        }
        let new = !self.txs.contains_key(&record.txid);
        self.fork_kept_locks.remove(&record.txid);
        self.fork_removed_spends.remove(&record.txid);
        let entry = self.txs.entry(record.txid).or_insert_with(|| TxEntry {
            tx: record.transaction.clone(),
            context: record.context.clone(),
            instant_locked: false,
            first_seen: seen_at,
            own_inputs: BTreeMap::new(),
            abandoned: false,
        });
        entry.context = merge_context(&entry.context, &record.context);
        if matches!(record.context, TransactionContext::InstantSend(_)) {
            entry.instant_locked = true;
        }
        for input in &record.input_details {
            entry
                .own_inputs
                .insert(input.index, (input.value, input.address.clone()));
        }
        let outputs = self.own_outputs.entry(record.txid).or_default();
        for o in &record.output_details {
            if matches!(o.role, OutputRole::Received | OutputRole::Change)
                && outputs
                    .insert(o.index, (o.value, matches!(o.role, OutputRole::Change)))
                    .is_none()
            {
                self.fork_restores
                    .note_output(OutPoint::new(record.txid, o.index));
            }
        }
        self.name_registration_collateral(record);
        if (record.output_details.iter())
            .any(|o| (self.named_collaterals).contains(&OutPoint::new(record.txid, o.index)))
        {
            self.collateral_pending = true;
        }
        if self.held_defeat(&record.txid) {
            self.hold_defeats();
        }
        new
    }

    /// Marks the transactions the app database holds abandoned: gone from
    /// wallet.sqlite, they are kept there so the history still shows them.
    pub fn mark_abandoned(&mut self, abandoned: &[(Txid, Transaction)]) {
        for (txid, tx) in abandoned {
            self.txs
                .entry(*txid)
                .or_insert_with(|| TxEntry {
                    tx: tx.clone(),
                    context: TransactionContext::Mempool,
                    instant_locked: false,
                    first_seen: None,
                    own_inputs: Default::default(),
                    abandoned: true,
                })
                .abandoned = true;
        }
    }

    /// Notes, for each abandoned entry listed from its mark alone (so with no
    /// own inputs), those its drop mark keeps: its row shows the payment it
    /// was. Its entry stays without them, so nothing releases them.
    pub(crate) fn fill_dropped_inputs(
        &mut self,
        inputs: &BTreeMap<Txid, crate::tx_actions::OwnInputs>,
    ) {
        for (txid, own) in inputs {
            if (self.txs.get(txid)).is_some_and(|e| e.abandoned && e.own_inputs.is_empty()) {
                self.drop_inputs.insert(*txid, own.clone());
            }
        }
    }

    /// Adds a pending entry for each payment of `sent` whose mark holds its
    /// transaction and that neither the history nor the store (`stored`)
    /// holds: one the app signed, and may have handed to the network,
    /// before it quit with no record stored (#170 case 1). Its inputs the
    /// app signed are its own ones, resolved from their funding entries.
    pub fn add_unrecorded_sends(
        &mut self,
        sent: &crate::tx_actions::Sent,
        stored: &HashSet<Txid>,
        network: Network,
    ) {
        for (txid, mark) in sent {
            if self.swept.contains(txid) {
                continue;
            }
            self.marked.insert(*txid, mark.coins.clone());
            let from_mark = |o: &OutPoint| {
                let (value, address) = mark.inputs.get(o)?;
                let address = address.parse::<Address<_>>().ok()?;
                Some((*value, address.require_network(network).ok()?))
            };
            // A record of it read back (a relay after the restart) may name
            // none of its inputs: the mark's fill in what it lacks.
            if let Some(e) = self.txs.get_mut(txid) {
                for (n, i) in e.tx.input.iter().enumerate() {
                    if mark.coins.contains(&i.previous_output)
                        && !e.own_inputs.contains_key(&(n as u32))
                        && let Some(own) = from_mark(&i.previous_output)
                    {
                        e.own_inputs.insert(n as u32, own);
                    }
                }
                continue;
            }
            let Some(tx) = &mark.tx else { continue };
            if stored.contains(txid) {
                continue;
            }
            let own_inputs = (tx.input.iter().enumerate())
                .filter(|(_, i)| mark.coins.contains(&i.previous_output))
                .filter_map(|(n, i)| {
                    let o = i.previous_output;
                    let own = from_mark(&o).or_else(|| {
                        let out = self.txs.get(&o.txid)?.tx.output.get(o.vout as usize)?;
                        Some((
                            out.value,
                            Address::from_script(&out.script_pubkey, network).ok()?,
                        ))
                    })?;
                    Some((n as u32, own))
                })
                .collect::<BTreeMap<_, _>>();
            self.txs.insert(
                *txid,
                TxEntry {
                    tx: tx.clone(),
                    context: TransactionContext::Mempool,
                    instant_locked: false,
                    first_seen: None,
                    own_inputs,
                    abandoned: false,
                },
            );
        }
    }

    pub fn set_instant_locked(&mut self, txid: &Txid) -> bool {
        if self.held_defeat(txid) {
            return false;
        }
        match self.txs.get_mut(txid) {
            Some(e) if !e.instant_locked => {
                e.instant_locked = true;
                true
            }
            _ => false,
        }
    }

    /// An abandoned payment a ChainLock beat stays unlocked out of a block
    /// while its swept defeat stands: no lock can make it confirm (DIP-10),
    /// so no lock a writer copies or hears counts it again (#1561).
    pub(crate) fn hold_defeats(&mut self) {
        let Self {
            defeats,
            defeats_swept,
            txs,
            fork_kept_locks,
            ..
        } = self;
        for txid in defeats.keys().filter(|t| defeats_swept.contains(*t)) {
            if let Some(e) = txs.get_mut(txid)
                && e.abandoned
                && e.context.block_info().is_none()
            {
                e.instant_locked = false;
                if matches!(e.context, TransactionContext::InstantSend(_)) {
                    e.context = TransactionContext::Mempool;
                }
                fork_kept_locks.remove(txid);
            }
        }
    }

    /// Whether `txid`'s ChainLock defeat stands and its sweep ended.
    pub(crate) fn held_defeat(&self, txid: &Txid) -> bool {
        self.defeats.contains_key(txid) && self.defeats_swept.contains(txid)
    }

    fn restore_fork_removed_spend(&mut self, txid: Txid) -> bool {
        let Some(ForkRemovedSpend {
            mut entry,
            own_outputs,
        }) = self.fork_removed_spends.remove(&txid)
        else {
            return false;
        };
        entry.context = TransactionContext::Mempool;
        entry.instant_locked = true;
        entry.abandoned = false;
        self.txs.insert(txid, entry);
        self.own_outputs.insert(txid, own_outputs);
        self.fork_kept_locks.insert(txid);
        true
    }

    /// A fork replaced the blocks above the wallet's truncation height:
    /// `removed` are gone, and `unconfirmed` (InstantSend-locked, so the
    /// network mines them again) are out of a block, locked. A removed one
    /// a verified lock named this session is kept as unconfirmed too
    /// ([`Self::fork_kept_locks`]). Returns the transactions that changed.
    pub fn truncate(
        &mut self,
        removed: &[Txid],
        unconfirmed: &[Txid],
        unlocked: &[Txid],
        lock_overflow: bool,
    ) -> Vec<Txid> {
        let mut changed = Vec::new();
        for txid in removed {
            if lock_overflow
                && !self.session_locks.contains(txid)
                && let Some(entry) = self.txs.get(txid)
            {
                (self.restored_fork_inputs)
                    .extend(entry.tx.input.iter().map(|i| i.previous_output));
                if self.spends_wallet_coin(txid, entry) {
                    self.uncertain_fork_spends
                        .entry(*txid)
                        .or_default()
                        .extend(entry.tx.input.iter().map(|input| input.previous_output));
                }
            }
            if self.session_locks.contains(txid)
                && let Some(entry) = self.txs.get_mut(txid)
            {
                entry.context = TransactionContext::Mempool;
                entry.instant_locked = true;
                self.fork_kept_locks.insert(*txid);
                changed.push(*txid);
                continue;
            }
            if self.uncertain_fork_spends.contains_key(txid)
                && let Some(entry) = self.txs.get_mut(txid)
            {
                entry.context = TransactionContext::Mempool;
                entry.instant_locked = false;
                entry.abandoned = false;
                changed.push(*txid);
                continue;
            }
            self.hidden_registrations.remove(txid);
            let own_outputs = self.own_outputs.remove(txid);
            if let Some(entry) = self.txs.remove(txid) {
                if self.spends_wallet_coin(txid, &entry) {
                    self.fork_removed_spends.insert(
                        *txid,
                        ForkRemovedSpend {
                            entry,
                            own_outputs: own_outputs.unwrap_or_default(),
                        },
                    );
                }
                changed.push(*txid);
            }
        }
        for txid in unconfirmed {
            if let Some(e) = self.txs.get_mut(txid) {
                e.context = TransactionContext::Mempool;
                e.instant_locked = true;
                changed.push(*txid);
            }
        }
        for txid in unlocked {
            if let Some(e) = self.txs.get_mut(txid) {
                e.context = TransactionContext::Mempool;
                e.instant_locked = false;
                changed.push(*txid);
            }
        }
        changed
    }

    /// Applies the marks of records a fork replaced the block of, at a
    /// load: a record still in its marked block loads out of a block, as
    /// key-wallet left it, InstantSend-locked when its mark says so or
    /// `locked` (the locks the store holds) has it, and
    /// is kept in [`Self::fork_replaced`]. One locked only by unverified
    /// rows is also kept in [`Self::fork_unverified`]. Returns the marks no record
    /// needs any more: one in another block, or gone.
    pub(crate) fn replaced_by_forks(
        &mut self,
        marks: crate::fork_marks::ForkMarks,
        locked: &crate::history_ops::StoredLocks,
    ) -> Vec<Txid> {
        let mut stale = Vec::new();
        self.fork_replaced.clear();
        self.fork_demoted.clear();
        self.fork_unverified.clear();
        for (txid, replaced) in marks {
            let Some(entry) = self.txs.get_mut(&txid) else {
                stale.push(txid);
                continue;
            };
            let block = entry.context.block_info().map(|b| b.block_hash());
            if !crate::fork_marks::still_replaced(replaced.block, block) {
                stale.push(txid);
                continue;
            }
            let was_locked = instant_locked(entry);
            if block.is_some() {
                let stored = std::mem::replace(&mut entry.context, TransactionContext::Mempool);
                self.fork_demoted
                    .insert(txid, (stored, entry.instant_locked));
            }
            let verified = replaced.locked || locked.verified.contains(&txid);
            if verified || locked.unverified.contains(&txid) {
                entry.instant_locked = true;
            }
            if !was_locked && !verified && locked.unverified.contains(&txid) {
                self.fork_unverified.insert(txid);
            }
            self.fork_replaced.insert(txid, replaced);
        }
        stale
    }

    /// The records a load took out of their block, with that block's
    /// height and hash, while still out of a block.
    pub(crate) fn fork_demoted_blocks(&self) -> Vec<(Txid, u32, dashcore::BlockHash)> {
        (self.fork_demoted.iter())
            .filter(|(t, _)| {
                self.txs
                    .get(*t)
                    .is_some_and(|e| e.context.block_info().is_none())
            })
            .filter_map(|(t, (c, _))| c.block_info().map(|b| (*t, b.height(), b.block_hash())))
            .collect()
    }

    /// The record `txid`, which a load took out of its block, is in that
    /// block on the active chain after all: it goes back into it and is
    /// no longer withheld. Returns whether it was still out of a block.
    pub(crate) fn back_in_its_block(&mut self, txid: &Txid) -> bool {
        self.fork_replaced.remove(txid);
        self.fork_unverified.remove(txid);
        let Some((stored, was_locked)) = self.fork_demoted.remove(txid) else {
            return false;
        };
        match self.txs.get_mut(txid) {
            Some(e) if e.context.block_info().is_none() => {
                e.context = stored;
                e.instant_locked = was_locked;
                true
            }
            _ => false,
        }
    }

    /// Upgrades a transaction in a block to ChainLocked.
    pub fn set_chain_locked(&mut self, txid: &Txid) -> bool {
        match self.txs.get_mut(txid) {
            Some(e) => match &e.context {
                TransactionContext::InBlock(info) => {
                    e.context = TransactionContext::InChainLockedBlock(*info);
                    true
                }
                _ => false,
            },
            None => false,
        }
    }
}

/// In-memory history of every wallet of a session.
#[derive(Debug, Default)]
pub(crate) struct HistoryStore {
    wallets: RwLock<HashMap<WalletId, WalletHistory>>,
    early_locks: RwLock<EarlyInstantLocks>,
    #[cfg(test)]
    pub(crate) pause_after_lock_match:
        std::sync::Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    /// Woken when a wallet's collaterals become pending.
    collateral_wake: Arc<tokio::sync::Notify>,
}

pub(crate) const EARLY_LOCK_LIMIT: usize = 4096;
const EARLY_LOCK_INPUT_LIMIT: usize = 65_536;

#[derive(Clone, Copy)]
pub(crate) enum ForkRestorations<'a> {
    /// Exact outpoints returned in a wallet event.
    Reported(&'a [OutPoint]),
    /// Currently unspent coins to check when detection has no event.
    Detected {
        core: &'a ManagedWalletInfo,
        prior: u32,
    },
}

#[derive(Debug, Default)]
pub(crate) struct EarlyInstantLocks {
    order: VecDeque<Txid>,
    pub(crate) inputs: HashMap<Txid, Vec<OutPoint>>,
    pub(crate) spends: HashMap<OutPoint, HashSet<Txid>>,
    input_count: usize,
    pub(crate) overflow: bool,
}

impl EarlyInstantLocks {
    fn hold_restorations(&self, history: &mut WalletHistory, restored: &[OutPoint]) -> bool {
        let before = history.restored_fork_inputs.len();
        for coin in restored {
            let mut matched = self.spends.get(coin).into_iter().flatten();
            let covered = matched.clone().any(|t| history.fork_kept_locks.contains(t));
            if !covered && (matched.next().is_some() || self.overflow) {
                history.restored_fork_inputs.insert(*coin);
            }
        }
        history.restored_fork_inputs.len() != before
    }

    fn remember(&mut self, txid: Txid, inputs: &[OutPoint]) {
        if self.inputs.contains_key(&txid) {
            return;
        }
        if inputs.len() > EARLY_LOCK_INPUT_LIMIT {
            self.overflow = true;
            return;
        }
        while self.order.len() >= EARLY_LOCK_LIMIT
            || self.input_count + inputs.len() > EARLY_LOCK_INPUT_LIMIT
        {
            let oldest = self
                .order
                .pop_front()
                .expect("a full buffer has an oldest lock");
            let old_inputs = self
                .inputs
                .remove(&oldest)
                .expect("every queued lock has inputs");
            self.input_count -= old_inputs.len();
            for o in old_inputs {
                if let std::collections::hash_map::Entry::Occupied(mut spenders) =
                    self.spends.entry(o)
                {
                    spenders.get_mut().remove(&oldest);
                    if spenders.get().is_empty() {
                        spenders.remove();
                    }
                }
            }
            self.overflow = true;
        }
        self.order.push_back(txid);
        self.inputs.insert(txid, inputs.to_vec());
        for o in inputs {
            self.spends.entry(*o).or_default().insert(txid);
        }
        self.input_count += inputs.len();
    }
}

fn forked_ancestor_inputs(
    wallets: &HashMap<WalletId, WalletHistory>,
    wallet: WalletId,
    height: u32,
    removed: &[Txid],
    unconfirmed: &[Txid],
) -> Vec<(Txid, Vec<OutPoint>)> {
    let mut held = Vec::new();
    if removed.is_empty() {
        return held;
    }
    let removed: HashSet<_> = removed.iter().copied().collect();
    let mut parents: Vec<_> = wallets
        .values()
        .flat_map(|h| {
            let links = h.lock_parent_links().flat_map(|(_, p)| p.iter().copied());
            let locked = (h.txs.values())
                .filter(|e| {
                    instant_locked(e)
                        && !e.is_abandoned()
                        && e.context.block_info().is_none_or(|b| b.height() > height)
                })
                .flat_map(|e| e.tx.input.iter().map(|i| i.previous_output.txid));
            let kept = (h.fork_kept_ancestor_inputs.values().flatten()).map(|o| o.txid);
            links.chain(locked).chain(kept)
        })
        .chain(
            wallets
                .get(&wallet)
                .into_iter()
                .flat_map(|h| unconfirmed.iter().filter_map(move |t| h.txs.get(t)))
                .flat_map(|e| e.tx.input.iter().map(|i| i.previous_output.txid)),
        )
        .collect();
    let mut walked = HashSet::new();
    while let Some(parent) = parents.pop() {
        if !walked.insert(parent) {
            continue;
        }
        let forked = removed.contains(&parent);
        // Any wallet's record links its inputs, whatever its status, as do
        // the inputs a wallet kept for a record it already removed.
        let inputs = wallets.values().find_map(|h| {
            (h.fork_kept_ancestor_inputs.get(&parent).cloned()).or_else(|| {
                (h.txs.get(&parent)).map(|e| e.tx.input.iter().map(|i| i.previous_output).collect())
            })
        });
        if let Some(inputs) = inputs {
            parents.extend(inputs.iter().map(|o| o.txid));
            if forked {
                held.push((parent, inputs));
            }
        }
    }
    held
}

/// The fork-removed own spends `inputs` descend from, with their inputs,
/// by the loaded wallet that removed each. A verified lock naming `inputs`
/// proves them, so their restored coins stay held for the session. The
/// walk follows any known transaction not in a ChainLocked block, as
/// another wallet may not have heard the fork yet.
fn fork_removed_ancestors(
    wallets: &HashMap<WalletId, WalletHistory>,
    skip: &impl Fn(&WalletId) -> bool,
    inputs: &[OutPoint],
) -> Vec<(WalletId, Txid, Vec<OutPoint>)> {
    if wallets.values().all(|h| h.fork_removed_spends.is_empty()) {
        return Vec::new();
    }
    let mut parents: Vec<_> = inputs.iter().map(|o| o.txid).collect();
    let mut walked = HashSet::new();
    let mut held = Vec::new();
    while let Some(parent) = parents.pop() {
        if !walked.insert(parent) {
            continue;
        }
        for (id, h) in wallets.iter().filter(|(id, _)| !skip(id)) {
            let spent: Vec<_> = if let Some(removed) = h.fork_removed_spends.get(&parent) {
                let spent: Vec<_> = (removed.entry.tx.input.iter())
                    .map(|i| i.previous_output)
                    .collect();
                held.push((*id, parent, spent.clone()));
                spent
            } else if let Some(kept) = h.fork_kept_ancestor_inputs.get(&parent) {
                kept.clone()
            } else if let Some(entry) = h.txs.get(&parent)
                && !matches!(entry.context, TransactionContext::InChainLockedBlock(_))
            {
                (entry.tx.input.iter()).map(|i| i.previous_output).collect()
            } else {
                continue;
            };
            parents.extend(spent.iter().map(|o| o.txid));
        }
    }
    held
}

impl HistoryStore {
    pub fn with_wallet<R>(&self, wallet: WalletId, f: impl FnOnce(&mut WalletHistory) -> R) -> R {
        let mut map = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        let h = map.entry(wallet).or_default();
        let pending = h.collateral_pending;
        let r = f(h);
        h.hold_defeats();
        if !pending && h.collateral_pending {
            self.collateral_wake.notify_one();
        }
        r
    }

    /// Hold history and lock evidence in the same order as `note_instant_lock`,
    /// so a truncation cannot see a record before its buffered match.
    pub(crate) fn with_wallet_records<R>(
        &self,
        wallet: WalletId,
        f: impl FnOnce(&mut WalletHistory, &EarlyInstantLocks) -> R,
    ) -> R {
        self.with_wallet(wallet, |history| {
            let locks = self.early_locks.read().unwrap_or_else(|p| p.into_inner());
            f(history, &locks)
        })
    }

    pub(crate) fn truncate(
        &self,
        wallet: WalletId,
        height: u32,
        removed: &[Txid],
        unconfirmed: &[Txid],
        unlocked: &[Txid],
        restored: ForkRestorations<'_>,
    ) -> Vec<Txid> {
        let mut wallets = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        let locks = self.early_locks.read().unwrap_or_else(|p| p.into_inner());
        let history = wallets.entry(wallet).or_default();
        for txid in removed {
            if let Some(inputs) = locks.inputs.get(txid)
                && (history.txs.contains_key(txid)
                    || inputs
                        .iter()
                        .any(|o| history.txs.contains_key(&o.txid) || history.owns_output(o)))
            {
                history.remember_session_lock(*txid, inputs);
            }
        }
        let held = forked_ancestor_inputs(&wallets, wallet, height, removed, unconfirmed);
        let history = wallets.entry(wallet).or_default();
        history.fork_kept_ancestor_inputs.extend(held);
        if !history.loaded {
            let (lowest, txids) = history
                .pre_load_fork
                .get_or_insert_with(|| (height, HashSet::new()));
            *lowest = (*lowest).min(height);
            txids.extend(removed.iter().copied());
        }
        let changed = history.truncate(removed, unconfirmed, unlocked, locks.overflow);
        match restored {
            ForkRestorations::Reported(coins) => {
                history.fork_restores.note_event_fork(height);
                history.detected_fork_coins.extend(coins);
                locks.hold_restorations(history, coins);
            }
            ForkRestorations::Detected { core, prior } => {
                let unspent = crate::fork_restore::unspent_outpoints(core);
                if locks.overflow {
                    history
                        .fork_restores
                        .infer(prior, height, core.birth_height(), &unspent);
                }
                history
                    .restored_fork_inputs
                    .extend(unspent.iter().filter(|coin| {
                        (locks.spends.get(*coin).into_iter().flatten())
                            .any(|txid| !history.txs.contains_key(txid))
                    }));
                history.detected_fork_coins.extend(unspent);
            }
        }
        history.hold_defeats();
        changed
    }

    pub(crate) fn hold_fork_restorations(&self, wallet: WalletId, restored: &[OutPoint]) -> bool {
        !restored.is_empty()
            && self.with_wallet_records(wallet, |h, locks| {
                h.detected_fork_coins.extend(restored);
                locks.hold_restorations(h, restored)
            })
    }

    pub(crate) fn lock_buffer_overflowed(&self) -> bool {
        self.early_locks
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .overflow
    }

    /// The wallets with a ProRegTx, or a coin one names, merged since the
    /// last call, cleared.
    pub fn take_collateral_pending(&self) -> Vec<WalletId> {
        let mut map = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        map.iter_mut()
            .filter_map(|(id, h)| std::mem::take(&mut h.collateral_pending).then_some(*id))
            .collect()
    }

    /// Marks `wallet`'s collaterals pending again, for the next poll; no
    /// wake.
    pub fn rearm_collateral(&self, wallet: WalletId) {
        let mut map = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        map.entry(wallet).or_default().collateral_pending = true;
    }

    pub fn collateral_wake(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.collateral_wake)
    }

    /// Runs `f` over every wallet's entries together, under the store's
    /// read lock.
    pub fn read_all<R>(&self, f: impl FnOnce(&[&HashMap<Txid, TxEntry>]) -> R) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        f(&map.values().map(|h| &h.txs).collect::<Vec<_>>())
    }

    pub(crate) fn read_wallets<R>(
        &self,
        f: impl FnOnce(&HashMap<WalletId, WalletHistory>) -> R,
    ) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        f(&map)
    }

    /// A copy of one wallet's entries (empty when unknown).
    pub fn snapshot(&self, wallet: &WalletId) -> HashMap<Txid, TxEntry> {
        self.read(wallet, HashMap::clone)
    }

    /// Runs `f` over one wallet's entries under the store's read lock, with
    /// no copy (empty when unknown).
    pub fn read<R>(&self, wallet: &WalletId, f: impl FnOnce(&HashMap<Txid, TxEntry>) -> R) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        match map.get(wallet) {
            Some(h) => f(&h.txs),
            None => f(&HashMap::new()),
        }
    }

    /// The collaterals the wallet's ProRegTxs name, with the amount each
    /// type needs: every ProRegTx the history counts (not abandoned), and
    /// every one it keeps out of sight (a contact's record) with no own
    /// entry.
    pub fn registration_collaterals(&self, wallet: &WalletId) -> Vec<(OutPoint, u64)> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let Some(h) = map.get(wallet) else {
            return Vec::new();
        };
        crate::masternodes::registration_collaterals(
            (h.txs.values())
                .filter(|e| !e.is_abandoned())
                .map(|e| &e.tx)
                .chain(h.hidden().map(|(_, tx)| tx)),
        )
    }

    /// The ProRegTxs [`Self::registration_collaterals`] counts, by the
    /// collateral each names.
    pub fn registrations_by_collateral(
        &self,
        wallet: &WalletId,
    ) -> HashMap<OutPoint, BTreeSet<Txid>> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let Some(h) = map.get(wallet) else {
            return HashMap::new();
        };
        crate::masternodes::registrations_by_collateral(
            (h.txs.values())
                .filter(|e| !e.is_abandoned())
                .map(|e| &e.tx)
                .chain(h.hidden().map(|(_, tx)| tx)),
        )
    }

    /// The collaterals the ProRegTxs kept out of sight (a contact's record)
    /// with no own entry name.
    pub fn hidden_registration_collaterals(&self, wallet: &WalletId) -> Vec<(OutPoint, u64)> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        (map.get(wallet)).map_or_else(Vec::new, |h| {
            crate::masternodes::registration_collaterals(h.hidden().map(|(_, tx)| tx))
        })
    }

    /// The collateral of `pro_tx_hash`, a ProRegTx kept out of sight with
    /// no own entry, when it names one.
    pub fn hidden_registration_collateral(
        &self,
        wallet: &WalletId,
        pro_tx_hash: &Txid,
    ) -> Option<OutPoint> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let (_, tx) = map.get(wallet)?.hidden().find(|(t, _)| *t == pro_tx_hash)?;
        let collaterals = crate::masternodes::registration_collaterals([tx]);
        collaterals.first().map(|(o, _)| *o)
    }

    /// Runs `f` over one wallet's entries and the txids of the coins it held
    /// at its last clean load ([`WalletHistory`]'s `loaded_coins`), under the
    /// store's read lock.
    pub fn read_with_loaded<R>(
        &self,
        wallet: &WalletId,
        f: impl FnOnce(&HashMap<Txid, TxEntry>, &HashSet<Txid>) -> R,
    ) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        match map.get(wallet) {
            Some(h) => f(&h.txs, &h.loaded_coins),
            None => f(&HashMap::new(), &HashSet::new()),
        }
    }

    /// One transaction of a wallet.
    pub fn get(&self, wallet: &WalletId, txid: &Txid) -> Option<TxEntry> {
        self.wallets
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .get(wallet)
            .and_then(|h| h.txs.get(txid).cloned())
    }

    /// Whether any loaded wallet owns one of `coins` (a received or change
    /// output it still records).
    pub(crate) fn any_wallet_owns(&self, coins: &BTreeSet<OutPoint>) -> bool {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        (map.values()).any(|h| coins.iter().any(|o| h.owns_output(o)))
    }

    /// Runs `f` over every wallet's history with the verified-lock buffer,
    /// both read in [`Self::with_wallet_records`]' order.
    pub(crate) fn read_wallets_with_locks<R>(
        &self,
        f: impl FnOnce(&HashMap<WalletId, WalletHistory>, &EarlyInstantLocks) -> R,
    ) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let locks = self.early_locks.read().unwrap_or_else(|p| p.into_inner());
        f(&map, &locks)
    }

    /// Of `txids`, those this session knows or fears an InstantSend lock
    /// of for `wallet`: on its record, among its session locks, buffered,
    /// or held by a fork as possibly locked (an evicted lock).
    pub(crate) fn locked_of(&self, wallet: &WalletId, txids: &[Txid]) -> HashSet<Txid> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let locks = self.early_locks.read().unwrap_or_else(|p| p.into_inner());
        let h = map.get(wallet);
        (txids.iter())
            .filter(|t| {
                locks.inputs.contains_key(*t)
                    || h.is_some_and(|h| {
                        h.fork_kept_locks.contains(*t)
                            || h.uncertain_fork_spends.contains_key(*t)
                            || h.txs.get(*t).is_some_and(|e| h.knows_instant_lock(t, e))
                    })
            })
            .copied()
            .collect()
    }

    /// Runs `f` over one wallet's history under the store's read lock
    /// (empty when unknown).
    pub fn read_wallet<R>(&self, wallet: &WalletId, f: impl FnOnce(&WalletHistory) -> R) -> R {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        match map.get(wallet) {
            Some(h) => f(h),
            None => f(&WalletHistory::default()),
        }
    }

    /// Marks `txid` InstantSend-locked in each loaded history but those of
    /// `skip` that holds it out of a block without a known lock: key-wallet
    /// tells only the wallets holding its record or coins (#828).
    /// Returns the wallets whose history or balances changed. Only a
    /// verified network lock supplies inputs for the reorg fallback, even
    /// if no load currently needs a claim rerun. Each history that holds
    /// `txid`, or owns one of those inputs or holds the transaction of one,
    /// keeps it among its [`WalletHistory::session_locks`]; those wallets
    /// but those of `fork_skip`, and any whose fork holds changed, are
    /// returned second. Fork-removed spends and their inputs are held for
    /// every wallet but those of `fork_skip`.
    pub(crate) fn note_instant_lock(
        &self,
        txid: &Txid,
        verified_inputs: Option<&[OutPoint]>,
        skip: impl Fn(&WalletId) -> bool,
        fork_skip: impl Fn(&WalletId) -> bool,
    ) -> (Vec<WalletId>, Vec<WalletId>) {
        let owns_lock = |history: &WalletHistory| {
            verified_inputs.is_some_and(|inputs| {
                history.txs.contains_key(txid)
                    || (inputs.iter()).any(|o| history.owns_output(o) || history.holds_output(o))
            })
        };
        let wants_lock = |id: &WalletId, h: &WalletHistory| {
            !skip(id)
                && h.loaded
                && !h.held_defeat(txid)
                && h.txs
                    .get(txid)
                    .is_some_and(|e| e.context.block_info().is_none() && !instant_locked(e))
        };
        let holds_fork = |id: &WalletId, h: &WalletHistory, inputs: &[OutPoint]| {
            !fork_skip(id)
                && (!h.fork_removed_spends.is_empty()
                    || inputs.iter().any(|c| h.detected_fork_coins.contains(c)))
        };
        let buffer = || self.early_locks.write().unwrap_or_else(|p| p.into_inner());
        let needs_write = {
            let wallets = self.wallets.read().unwrap_or_else(|p| p.into_inner());
            match verified_inputs {
                Some(inputs) => {
                    let mut buffer = buffer();
                    buffer.remember(*txid, inputs);
                    (wallets.iter()).any(|(id, h)| owns_lock(h) || holds_fork(id, h, inputs))
                }
                None => wallets.iter().any(|(id, history)| wants_lock(id, history)),
            }
        };
        #[cfg(test)]
        let pause = self.pause_after_lock_match.lock().unwrap().take();
        #[cfg(test)]
        if let Some((reached, resume)) = pause {
            let _ = reached.send(());
            let _ = resume.recv_timeout(std::time::Duration::from_secs(20));
        }
        if !needs_write {
            return (Vec::new(), Vec::new());
        }

        let mut map = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        let _buffer = verified_inputs.map(|_| buffer());
        let mut ancestors = (verified_inputs)
            .map(|inputs| fork_removed_ancestors(&map, &fork_skip, inputs))
            .unwrap_or_default();
        let mut marked = Vec::new();
        let mut withheld = Vec::new();
        for (id, h) in map.iter_mut() {
            let forks = verified_inputs.filter(|_| !fork_skip(id));
            let restored = forks.is_some() && h.restore_fork_removed_spend(*txid);
            let mut held = restored;
            if let Some(inputs) = verified_inputs
                && owns_lock(h)
            {
                h.remember_session_lock(*txid, inputs);
                held |= !fork_skip(id);
            }
            if let Some(inputs) = forks {
                let recorded = h.txs.contains_key(txid);
                for (_, parent, spent) in ancestors.extract_if(.., |(owner, ..)| owner == id) {
                    if let std::collections::hash_map::Entry::Vacant(v) =
                        h.fork_kept_ancestor_inputs.entry(parent)
                    {
                        v.insert(spent);
                        held = true;
                    }
                }
                if !recorded {
                    for coin in inputs {
                        if h.detected_fork_coins.contains(coin) {
                            held |= h.restored_fork_inputs.insert(*coin);
                        }
                    }
                }
                if held {
                    withheld.push(*id);
                }
            }
            if restored || (wants_lock(id, h) && h.set_instant_locked(txid)) {
                marked.push(*id);
            }
            h.hold_defeats();
        }
        (marked, withheld)
    }

    /// Forgets a load's claims of `txids` once their marks are gone or
    /// they're abandoned (WalletHistory's `claimed_at_load`).
    pub(crate) fn drop_claims(&self, wallet: &WalletId, txids: impl IntoIterator<Item = Txid>) {
        let mut map = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        if let Some(h) = map.get_mut(wallet) {
            for t in txids {
                h.claimed_at_load.remove(&t);
            }
        }
    }

    /// Removes `wallet`'s history, handing `retire` the history under the
    /// same lock first.
    pub(crate) fn remove_wallet_with(
        &self,
        wallet: &WalletId,
        retire: impl FnOnce(&WalletHistory),
    ) {
        let mut wallets = self.wallets.write().unwrap_or_else(|p| p.into_inner());
        if let Some(h) = wallets.get(wallet) {
            retire(h);
        }
        wallets.remove(wallet);
    }

    /// Txids of the wallet's transactions whose status can still change with
    /// a new block: unconfirmed or fewer than [`RECOMMENDED_CONFIRMATIONS`],
    /// and coinbase outputs that have not matured.
    pub fn young_txids(&self, wallet: &WalletId, tip: u32) -> Vec<Txid> {
        let map = self.wallets.read().unwrap_or_else(|p| p.into_inner());
        let Some(h) = map.get(wallet) else {
            return Vec::new();
        };
        h.txs
            .iter()
            .filter(|(_, e)| {
                let depth = depth(&e.context, tip);
                if e.tx.is_coin_base() {
                    depth <= COINBASE_MATURITY + 1
                } else {
                    depth <= RECOMMENDED_CONFIRMATIONS
                        && !matches!(e.context, TransactionContext::InChainLockedBlock(_))
                }
            })
            .map(|(t, _)| *t)
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Ownership and chain context
// ---------------------------------------------------------------------------

/// Which chain of the wallet an owned script belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AddressChain {
    Receiving,
    Change,
}

/// One script the wallet owns.
#[derive(Debug, Clone)]
pub(crate) struct Owned {
    pub address: Address,
    pub chain: AddressChain,
    /// Owned by a CoinJoin account (dash-qt treats those outputs as change).
    pub coinjoin: bool,
    /// `address` as text, encoded once per view: a history read shows one
    /// owned address on many records (H-06).
    text: OnceLock<String>,
}

impl Owned {
    pub(crate) fn new(address: Address, chain: AddressChain, coinjoin: bool) -> Self {
        Self {
            address,
            chain,
            coinjoin,
            text: OnceLock::new(),
        }
    }

    /// `address` as text.
    pub(crate) fn text(&self) -> &str {
        self.text.get_or_init(|| self.address.to_string())
    }
}

/// Inputs to [`decompose`] beyond the transaction itself.
pub(crate) struct ChainView<'a> {
    pub owned: &'a HashMap<ScriptBuf, Owned>,
    /// Every transaction of the wallet, for input values.
    pub history: &'a HashMap<Txid, TxEntry>,
    /// Height of the wallet's best processed block.
    pub tip: u32,
    /// Height of the best ChainLock, if any.
    pub chainlock_height: Option<u32>,
    pub network: Network,
    /// Who the wallet's DashPay payments are with.
    pub payees: &'a Payees,
    /// The transactions this app dropped, resolved ([`drop_states`]).
    pub drops: &'a Drops,
    /// [`WalletHistory::fork_unverified`]: listed without a lock, and
    /// Abandon is offered.
    pub lock_unverified: &'a BTreeSet<Txid>,
}

fn depth(context: &TransactionContext, tip: u32) -> u32 {
    match context.block_info() {
        Some(info) if tip >= info.height() => tip - info.height() + 1,
        Some(_) => 1,
        None => 0,
    }
}

/// One wallet input: its value and address when the wallet owns it.
/// The cached record wins; otherwise the parent output must pay an owned script.
pub(crate) fn resolve_own_input(
    cached: Option<&(u64, Address)>,
    prev: Option<&OutPoint>,
    history: &HashMap<Txid, TxEntry>,
    owned: &HashMap<ScriptBuf, Owned>,
) -> Option<(u64, Address)> {
    if let Some((v, a)) = cached {
        return Some((*v, a.clone()));
    }
    let prev = prev?;
    let funding = history.get(&prev.txid)?;
    let out = funding.tx.output.get(prev.vout as usize)?;
    let owned = owned.get(&out.script_pubkey)?;
    Some((out.value, owned.address.clone()))
}

fn own_input(view: &ChainView<'_>, entry: &TxEntry, index: usize) -> Option<(u64, Address)> {
    let marked = || {
        (entry.abandoned && entry.own_inputs.is_empty() && !view.drops.inputs.is_empty())
            .then(|| {
                view.drops
                    .inputs
                    .get(&entry.tx.txid())?
                    .get(&(index as u32))
            })
            .flatten()
    };
    resolve_own_input(
        entry.own_inputs.get(&(index as u32)).or_else(marked),
        entry
            .tx
            .input
            .get(index)
            .map(|input| &input.previous_output),
        view.history,
        view.owned,
    )
}

/// Status of a transaction (dash-qt `TransactionRecord::updateStatus`).
pub(crate) fn status_of(
    entry: &TxEntry,
    view: &ChainView<'_>,
    all_from_me: bool,
) -> (TxStatus, bool) {
    let depth = depth(&entry.context, view.tip);
    let chain_locked = chain_locked(&entry.context, view.chainlock_height);
    let instant_locked =
        entry.instant_locked || matches!(entry.context, TransactionContext::InstantSend(_));
    let mut matures_in = None;
    let kind = if entry.tx.is_coin_base() && depth <= COINBASE_MATURITY {
        if depth == 0 {
            TxStatusKind::NotAccepted
        } else {
            matures_in = Some(COINBASE_MATURITY + 1 - depth);
            TxStatusKind::Immature
        }
    } else if entry.is_abandoned() {
        TxStatusKind::Abandoned
    } else if depth == 0 {
        TxStatusKind::Unconfirmed
    } else if depth < RECOMMENDED_CONFIRMATIONS && !chain_locked {
        TxStatusKind::Confirming
    } else {
        TxStatusKind::Confirmed
    };
    let counts = !matches!(
        kind,
        TxStatusKind::Immature | TxStatusKind::NotAccepted | TxStatusKind::Abandoned
    ) && (depth > 0 || instant_locked || all_from_me);
    (
        TxStatus {
            kind,
            confirmations: depth,
            instant_locked,
            chain_locked,
            matures_in,
            dropped: None,
        },
        counts,
    )
}

/// The display time of a transaction: the earlier of first-seen and block
/// time, so a live payment keeps the time it arrived and a rescanned one
/// shows its block time (dash-qt `nTimeSmart` in spirit).
pub(crate) fn timestamp_of(entry: &TxEntry) -> Option<u64> {
    let block = entry.context.block_info().map(|b| u64::from(b.timestamp()));
    match (entry.first_seen, block) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// Record parts before status, labels and txid are attached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Part {
    pub tx_type: TxType,
    pub address: Option<String>,
    pub amount: i64,
    /// The output the record is about: a received output or a payee.
    pub vout: Option<u32>,
}

/// The transaction-level facts [`decompose`] derives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Decomposed {
    pub parts: Vec<Part>,
    pub fee: Option<u64>,
    pub all_from_me: bool,
}

fn to_i64(v: u64) -> i64 {
    i64::try_from(v).unwrap_or(i64::MAX)
}

/// The wallet's side of a transaction: credit (outputs paying the wallet),
/// debit (the wallet's inputs) and how many inputs are the wallet's.
pub(crate) fn amounts(entry: &TxEntry, view: &ChainView<'_>) -> (u64, u64, usize) {
    let credit = entry
        .tx
        .output
        .iter()
        .filter(|o| view.owned.contains_key(&o.script_pubkey))
        .map(|o| o.value)
        .sum();
    let own: Vec<u64> = (0..entry.tx.input.len())
        .filter_map(|i| own_input(view, entry, i).map(|(v, _)| v))
        .collect();
    (credit, own.iter().sum(), own.len())
}

/// Confirmation depth of a transaction at `tip` (0 = unconfirmed).
pub(crate) fn depth_of(entry: &TxEntry, tip: u32) -> u32 {
    depth(&entry.context, tip)
}

/// dash-qt `TransactionRecord::decomposeTransaction` over one transaction.
pub(crate) fn decompose(entry: &TxEntry, view: &ChainView<'_>) -> Decomposed {
    decompose_with(entry, view, false)
}

fn decompose_with(entry: &TxEntry, view: &ChainView<'_>, marked_coinjoin_send: bool) -> Decomposed {
    let tx = &entry.tx;
    let inputs: Vec<Option<(u64, Address)>> = (0..tx.input.len())
        .map(|i| own_input(view, entry, i))
        .collect();
    let outputs: Vec<Option<&Owned>> = tx
        .output
        .iter()
        .map(|o| view.owned.get(&o.script_pubkey))
        .collect();

    let from_me = inputs.iter().filter(|i| i.is_some()).count();
    let to_me = outputs.iter().filter(|o| o.is_some()).count();
    let all_from_me = !tx.input.is_empty() && from_me == tx.input.len() && !tx.is_coin_base();
    let all_to_me = !tx.output.is_empty() && to_me == tx.output.len();
    let debit: u64 = inputs.iter().flatten().map(|(v, _)| *v).sum();
    let credit: u64 = tx
        .output
        .iter()
        .zip(&outputs)
        .filter(|(_, o)| o.is_some())
        .map(|(o, _)| o.value)
        .sum();
    let net = to_i64(credit) - to_i64(debit);
    let value_out: u64 = tx.output.iter().map(|o| o.value).sum();
    let fee = (all_from_me && debit >= value_out).then(|| debit - value_out);

    let address_of = |vout: usize| {
        Address::from_script(&tx.output[vout].script_pubkey, view.network)
            .ok()
            .map(|a| a.to_string())
    };
    let single = |tx_type: TxType, amount: i64| Decomposed {
        parts: vec![Part {
            tx_type,
            address: None,
            amount,
            vout: None,
        }],
        fee,
        all_from_me,
    };

    if from_me == 0 && to_me == 0 {
        return Decomposed {
            parts: Vec::new(),
            fee: None,
            all_from_me: false,
        };
    }

    match tx.tx_type() {
        SpecialType::ProviderRegistration => return single(TxType::MasternodeRegistration, net),
        SpecialType::ProviderUpdateService
        | SpecialType::ProviderUpdateRegistrar
        | SpecialType::ProviderUpdateRevocation => return single(TxType::MasternodeUpdate, net),
        SpecialType::AssetLock if from_me > 0 => return single(TxType::AssetLock, net),
        _ => {}
    }
    let platform_transfer = matches!(tx.tx_type(), SpecialType::AssetUnlock);

    let mut parts = Vec::new();
    if net > 0 || tx.is_coin_base() || platform_transfer {
        for (vout, owned) in outputs.iter().enumerate() {
            let Some(owned) = owned else { continue };
            let tx_type = if tx.is_coin_base() {
                TxType::Generated
            } else if platform_transfer {
                TxType::PlatformTransfer
            } else {
                TxType::RecvWithAddress
            };
            parts.push(Part {
                tx_type,
                address: Some(owned.text().to_owned()),
                amount: to_i64(tx.output[vout].value),
                vout: Some(vout as u32),
            });
        }
        return Decomposed {
            parts,
            fee,
            all_from_me,
        };
    }

    let own_input_values = || inputs.iter().flatten().map(|(v, _)| *v);
    let all_from_me_denom = from_me > 0 && own_input_values().all(is_denominated_amount);
    let all_to_me_denom = to_me > 0
        && tx
            .output
            .iter()
            .zip(&outputs)
            .filter(|(_, o)| o.is_some())
            .all(|(o, _)| is_denominated_amount(o.value));

    if all_from_me_denom && all_to_me_denom {
        return Decomposed {
            parts: vec![Part {
                tx_type: TxType::CoinJoinMixing,
                address: None,
                amount: net,
                vout: None,
            }],
            fee,
            all_from_me,
        };
    }

    if all_from_me && all_to_me {
        let change: u64 = tx
            .output
            .iter()
            .zip(&outputs)
            .filter_map(|(o, owned)| {
                owned
                    .filter(|w| w.chain == AddressChain::Change || w.coinjoin)
                    .map(|_| o.value)
            })
            .sum();
        let mut tx_type = TxType::SendToSelf;
        if tx.input.len() == 1
            && tx.output.len() == 1
            && is_collateral_amount(debit)
            && is_collateral_amount(credit)
            && net < 0
            && is_collateral_amount(net.unsigned_abs())
        {
            tx_type = TxType::CoinJoinCollateralPayment;
        } else {
            let make_collateral = match tx.output.as_slice() {
                [a, b] => {
                    let (a, b) = (a.value, b.value);
                    (a == COINJOIN_COLLATERAL_MAX
                        && !is_denominated_amount(b)
                        && b >= COINJOIN_COLLATERAL_MIN)
                        || (b == COINJOIN_COLLATERAL_MAX
                            && !is_denominated_amount(a)
                            && a >= COINJOIN_COLLATERAL_MIN)
                        || (a == b && is_collateral_amount(a))
                }
                [a] => is_collateral_amount(a.value),
                _ => false,
            };
            if make_collateral {
                tx_type = TxType::CoinJoinMakeCollaterals;
            } else if tx.output.iter().any(|o| is_denominated_amount(o.value)) {
                tx_type = TxType::CoinJoinCreateDenominations;
            }
        }
        let debit_part = -(to_i64(debit) - to_i64(change));
        let credit_part = to_i64(credit) - to_i64(change);
        return Decomposed {
            parts: vec![Part {
                tx_type,
                address: None,
                amount: credit_part + debit_part,
                vout: None,
            }],
            fee,
            all_from_me,
        };
    }

    if all_from_me {
        if tx.input.len() == 1
            && tx.output.len() == 1
            && is_collateral_amount(debit)
            && credit == 0
            && net < 0
            && is_collateral_amount(net.unsigned_abs())
        {
            return single(TxType::CoinJoinCollateralPayment, -to_i64(debit));
        }
        // A payment from the CoinJoin send page (QT-051): marked when sent
        // from this wallet (`DS=1`), or every input a denomination of the
        // CoinJoin account.
        let coinjoin_send = marked_coinjoin_send
            || inputs.iter().flatten().all(|(v, a)| {
                is_denominated_amount(*v)
                    && view
                        .owned
                        .get(&a.script_pubkey())
                        .is_some_and(|o| o.coinjoin)
            });
        let mut remaining_fee = fee.unwrap_or(0);
        for (vout, out) in tx.output.iter().enumerate() {
            if outputs[vout].is_some() {
                // Change back to the wallet.
                continue;
            }
            let (tx_type, address) = if out.script_pubkey.is_op_return() {
                (TxType::DataTransaction, None)
            } else {
                match address_of(vout) {
                    Some(a) if coinjoin_send => (TxType::CoinJoinSend, Some(a)),
                    Some(a) => (TxType::SendToAddress, Some(a)),
                    None => (TxType::SendToOther, None),
                }
            };
            let mut value = to_i64(out.value);
            if remaining_fee > 0 {
                value += to_i64(remaining_fee);
                remaining_fee = 0;
            }
            parts.push(Part {
                tx_type,
                address,
                amount: -value,
                vout: Some(vout as u32),
            });
        }
        return Decomposed {
            parts,
            fee,
            all_from_me,
        };
    }

    // Mixed debit transaction: payees cannot be broken down.
    Decomposed {
        parts: vec![Part {
            tx_type: TxType::Other,
            address: None,
            amount: net,
            vout: None,
        }],
        fee,
        all_from_me,
    }
}

/// What dw-appdb adds to the history: transaction labels by txid, address
/// labels by address, price stamps by txid (MP-01).
#[derive(Debug, Default, Clone)]
pub(crate) struct Labels {
    pub tx: HashMap<String, String>,
    pub address: HashMap<String, String>,
    pub fiat: HashMap<String, crate::rates::TxFiat>,
    pub purpose: HashMap<String, TxPurpose>,
    pub coinjoin_sends: HashSet<String>,
}

/// The asset-lock txids of registrations that took a username, by txid.
/// Only flows whose name step succeeded count: a lock of a nameless flow, or
/// of one that failed before or at its name, stays the generic Platform
/// funding. A later step's error (the profile, the inviter's request) does not
/// undo a name already on Platform. A contested name goes to a vote the
/// registration records no outcome of, and its temporary name may not have
/// been taken either, so neither is named.
pub(crate) fn username_purposes(rows: &[dw_appdb::RegistrationRow]) -> HashMap<String, TxPurpose> {
    use crate::platform::registration_flow::{name_taken, outpoint_of};
    use dash_sdk::platform::dpns_usernames::is_contested_username;
    rows.iter()
        .filter(|r| !r.label.is_empty() && !is_contested_username(&r.label) && name_taken(r))
        .filter_map(|r| {
            let outpoint = outpoint_of(r)?;
            Some((
                outpoint.txid.to_string(),
                TxPurpose::UsernameRegistration {
                    username: r.label.clone(),
                },
            ))
        })
        .collect()
}

/// How many wallet transactions with `txid`'s time lie, at most, on a chain
/// of spends below it: 0 when it spends none of them.
pub(crate) fn spend_depth(txid: &Txid, history: &HashMap<Txid, TxEntry>) -> u32 {
    let Some(time) = history.get(txid).map(timestamp_of) else {
        return 0;
    };
    let parents = |t: &Txid| -> Vec<Txid> {
        (history[t].tx.input.iter())
            .map(|i| i.previous_output.txid)
            .filter(|p| history.get(p).is_some_and(|e| timestamp_of(e) == time))
            .collect()
    };
    if parents(txid).is_empty() {
        return 0;
    }
    let mut depth: HashMap<Txid, u32> = HashMap::new();
    let mut open: HashSet<Txid> = HashSet::new();
    let mut stack = vec![*txid];
    while let Some(&t) = stack.last() {
        if depth.contains_key(&t) {
            stack.pop();
            continue;
        }
        let up = parents(&t);
        if open.insert(t) {
            let pending: Vec<Txid> = (up.iter())
                .filter(|p| !depth.contains_key(*p) && !open.contains(*p))
                .copied()
                .collect();
            if !pending.is_empty() {
                stack.extend(pending);
                continue;
            }
        }
        let d = (up.iter())
            .filter_map(|p| depth.get(p))
            .map(|d| d + 1)
            .max();
        depth.insert(t, d.unwrap_or(0));
        stack.pop();
    }
    depth[txid]
}

/// Every record of one transaction.
pub(crate) fn records_of(
    txid: &Txid,
    entry: &TxEntry,
    view: &ChainView<'_>,
    labels: &Labels,
) -> (Vec<TxRecord>, Decomposed, TxStatus) {
    let txid_s = txid.to_string();
    let d = decompose_with(entry, view, labels.coinjoin_sends.contains(&txid_s));
    let (mut status, counts) = status_of(entry, view, d.all_from_me);
    status.instant_locked &= !view.lock_unverified.contains(txid);
    if status.kind == TxStatusKind::Abandoned {
        status.dropped = view.drops.states.get(txid).copied();
    }
    let tx_label = labels.tx.get(&txid_s).cloned();
    let sides = view.payees.sides(txid, &entry.tx, &d.parts);
    let spend_depth = spend_depth(txid, view.history);
    let records = d
        .parts
        .iter()
        .zip(&sides)
        .enumerate()
        .map(|(i, (p, side))| TxRecord {
            txid: txid_s.clone(),
            record_index: i as u32,
            tx_type: p.tx_type,
            category: p.tx_type.category(),
            status: status.clone(),
            timestamp: timestamp_of(entry),
            block_height: entry.context.block_info().map(|b| b.height()),
            amount: p.amount,
            fee: d.fee,
            address: p.address.clone(),
            label: tx_label.clone().or_else(|| {
                p.address
                    .as_ref()
                    .and_then(|a| labels.address.get(a).cloned())
            }),
            counts_toward_balance: counts,
            involves_watch_only: false,
            counterparty: side.and_then(|s| view.payees.counterparty(&s.contact)),
            fiat_then: labels.fiat.get(&txid_s).cloned(),
            purpose: labels.purpose.get(&txid_s).cloned(),
            spend_depth,
        })
        .collect();
    (records, d, status)
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

fn matches(r: &TxRecord, f: &HistoryFilter, text: Option<&str>) -> bool {
    if !f.types.is_empty() && !f.types.contains(&r.tx_type) {
        return false;
    }
    if !f.categories.is_empty() && !f.categories.contains(&r.category) {
        return false;
    }
    if !f.statuses.is_empty() && !f.statuses.contains(&r.status.kind) {
        return false;
    }
    if f.date_from.is_some() || f.date_to.is_some() {
        let Some(ts) = r.timestamp else { return false };
        if f.date_from.is_some_and(|from| ts < from) || f.date_to.is_some_and(|to| ts >= to) {
            return false;
        }
    }
    if let Some(min) = f.min_amount
        && r.amount.unsigned_abs() < min
    {
        return false;
    }
    match f.watch_only {
        WatchOnlyFilter::All => {}
        WatchOnlyFilter::Yes if !r.involves_watch_only => return false,
        WatchOnlyFilter::No if r.involves_watch_only => return false,
        _ => {}
    }
    if let Some(text) = text {
        let hit = r.txid.contains(text)
            || r.address
                .as_deref()
                .is_some_and(|a| a.to_lowercase().contains(text))
            || r.label
                .as_deref()
                .is_some_and(|l| l.to_lowercase().contains(text))
            || r.purpose.as_ref().is_some_and(|p| match p {
                TxPurpose::UsernameRegistration { username } => {
                    username.to_lowercase().contains(text)
                }
                TxPurpose::Shield => "added to shielded".contains(text),
            });
        if !hit {
            return false;
        }
    }
    true
}

/// Total order of one sort: primary key, then spend depth (time sorts
/// only), then txid, then record index.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SortKey {
    primary: i128,
    depth: u32,
    txid: String,
    index: u32,
}

/// A key as (primary, spend depth, txid, record index).
type KeyParts<'a> = (i128, u32, &'a str, u32);

impl SortKey {
    fn parts(&self) -> KeyParts<'_> {
        (self.primary, self.depth, &self.txid, self.index)
    }
}

fn primary_of(r: &TxRecord, sort: HistorySort) -> i128 {
    match sort {
        // Unknown times sort as newest: they are fresh mempool arrivals.
        HistorySort::NewestFirst | HistorySort::OldestFirst => {
            i128::from(r.timestamp.unwrap_or(u64::MAX))
        }
        HistorySort::AmountDescending | HistorySort::AmountAscending => i128::from(r.amount),
    }
}

/// On a tie of time, a spend is newer than what it spends.
fn tie_depth_of(r: &TxRecord, sort: HistorySort) -> u32 {
    match sort {
        HistorySort::NewestFirst | HistorySort::OldestFirst => r.spend_depth,
        HistorySort::AmountDescending | HistorySort::AmountAscending => 0,
    }
}

fn key_of(r: &TxRecord, sort: HistorySort) -> SortKey {
    SortKey {
        primary: primary_of(r, sort),
        depth: tie_depth_of(r, sort),
        txid: r.txid.clone(),
        index: r.record_index,
    }
}

/// The sort's order of two keys: primary and depth in the sort's
/// direction, then txid and record index ascending.
fn order(sort: HistorySort, a: KeyParts<'_>, b: KeyParts<'_>) -> Ordering {
    let primary = match sort {
        HistorySort::NewestFirst | HistorySort::AmountDescending => (b.0, b.1).cmp(&(a.0, a.1)),
        HistorySort::OldestFirst | HistorySort::AmountAscending => (a.0, a.1).cmp(&(b.0, b.1)),
    };
    primary
        .then_with(|| a.2.cmp(b.2))
        .then_with(|| a.3.cmp(&b.3))
}

/// `r`'s key in `sort`, borrowed.
fn parts_of(r: &TxRecord, sort: HistorySort) -> KeyParts<'_> {
    (
        primary_of(r, sort),
        tie_depth_of(r, sort),
        &r.txid,
        r.record_index,
    )
}

/// FNV-1a over the query shape, so a cursor is only accepted by the query
/// that produced it.
fn query_tag(filter: &HistoryFilter, sort: HistorySort) -> u64 {
    let text = format!("{filter:?}|{sort:?}");
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn encode_cursor(tag: u64, key: &SortKey) -> String {
    format!(
        "v2.{tag:016x}.{}.{}.{}.{}",
        key.primary, key.depth, key.txid, key.index
    )
}

fn decode_cursor(cursor: &str, tag: u64) -> Result<SortKey, EngineError> {
    let mut it = cursor.split('.');
    let (Some("v2"), Some(t), Some(p), Some(d), Some(txid), Some(i), None) = (
        it.next(),
        it.next(),
        it.next(),
        it.next(),
        it.next(),
        it.next(),
        it.next(),
    ) else {
        return Err(EngineError::StaleCursor);
    };
    if u64::from_str_radix(t, 16).ok() != Some(tag) {
        return Err(EngineError::StaleCursor);
    }
    Ok(SortKey {
        primary: p.parse().map_err(|_| EngineError::StaleCursor)?,
        depth: d.parse().map_err(|_| EngineError::StaleCursor)?,
        txid: txid.to_string(),
        index: i.parse().map_err(|_| EngineError::StaleCursor)?,
    })
}

pub(crate) fn validate_query(q: &HistoryQuery) -> Result<(), EngineError> {
    if q.limit == 0 || q.limit > MAX_PAGE {
        return Err(EngineError::InvalidQuery(format!(
            "limit {} outside 1..={MAX_PAGE}",
            q.limit
        )));
    }
    validate_filter(&q.filter)
}

/// Checks a filter's date range and search text.
pub(crate) fn validate_filter(filter: &HistoryFilter) -> Result<(), EngineError> {
    let q = HistoryQuery {
        filter: filter.clone(),
        sort: HistorySort::NewestFirst,
        cursor: None,
        limit: 1,
    };
    if let (Some(from), Some(to)) = (q.filter.date_from, q.filter.date_to)
        && from > to
    {
        return Err(EngineError::InvalidQuery(format!(
            "date_from {from} is after date_to {to}"
        )));
    }
    if q.filter
        .text
        .as_ref()
        .is_some_and(|t| t.chars().count() > MAX_SEARCH_TEXT)
    {
        return Err(EngineError::InvalidQuery(format!(
            "search text longer than {MAX_SEARCH_TEXT} characters"
        )));
    }
    Ok(())
}

/// Filters, sorts and pages `records`.
///
/// Cursors are keyset cursors: they name the last record returned, so
/// transactions arriving between pages never invalidate them; a page simply
/// continues after that record. A cursor from a different filter or sort is
/// `StaleCursor`.
///
/// Pure: it pages `records` for `q` and touches no state.
/// `NetworkSession::history_page` runs it over a wallet's records; dw-app's
/// shared history vectors run it over a fixed set.
pub fn page(records: Vec<TxRecord>, q: &HistoryQuery) -> Result<HistoryPage, EngineError> {
    validate_query(q)?;
    let tag = query_tag(&q.filter, q.sort);
    let after = q
        .cursor
        .as_deref()
        .map(|c| decode_cursor(c, tag))
        .transpose()?;
    let kept = matching(records, &q.filter);
    let total = u32::try_from(kept.len()).ok();
    // Only the page is sorted: the records after the cursor are selected
    // by index and only the page's are copied out, so a large history is
    // neither sorted nor moved (H-06).
    let part = |i: usize| parts_of(&kept[i], q.sort);
    let by = |a: &usize, b: &usize| order(q.sort, part(*a), part(*b));
    let mut rest: Vec<usize> = (0..kept.len())
        .filter(|&i| {
            (after.as_ref()).is_none_or(|k| order(q.sort, part(i), k.parts()) == Ordering::Greater)
        })
        .collect();
    let limit = q.limit as usize;
    let more = rest.len() > limit;
    if more {
        rest.select_nth_unstable_by(limit - 1, by);
        rest.truncate(limit);
    }
    rest.sort_unstable_by(by);
    let next_cursor = more
        .then(|| {
            rest.last()
                .map(|&i| encode_cursor(tag, &key_of(&kept[i], q.sort)))
        })
        .flatten();
    Ok(HistoryPage {
        records: rest.iter().map(|&i| kept[i].clone()).collect(),
        next_cursor,
        total_matching: total,
    })
}

/// The records `filter` keeps, in their order.
fn matching(mut records: Vec<TxRecord>, filter: &HistoryFilter) -> Vec<TxRecord> {
    let text = filter
        .text
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_lowercase);
    records.retain(|r| matches(r, filter, text.as_deref()));
    records
}

/// Every record `filter` keeps, in `sort` order (the CSV export's rows).
pub(crate) fn filtered(
    records: Vec<TxRecord>,
    filter: &HistoryFilter,
    sort: HistorySort,
) -> Result<Vec<TxRecord>, EngineError> {
    validate_filter(filter)?;
    let mut records = matching(records, filter);
    records.sort_by(|a, b| order(sort, parts_of(a, sort), parts_of(b, sort)));
    Ok(records)
}

/// Push data of an `OP_RETURN` script, hex.
pub(crate) fn op_return_payload(script: &ScriptBuf) -> Option<String> {
    use dashcore::blockdata::script::Instruction;
    if !script.is_op_return() {
        return None;
    }
    let mut data = Vec::new();
    for ins in script.instructions().skip(1) {
        match ins {
            Ok(Instruction::PushBytes(b)) => data.extend_from_slice(b.as_bytes()),
            Ok(Instruction::Op(_)) => {}
            Err(_) => break,
        }
    }
    Some(hex::encode(data))
}

/// The detail view of one transaction.
pub(crate) fn detail_of(
    txid: &Txid,
    entry: &TxEntry,
    view: &ChainView<'_>,
    labels: &Labels,
    message: Option<String>,
) -> TxDetail {
    use dashcore::consensus::encode::serialize_hex;
    let (records, d, status) = records_of(txid, entry, view, labels);
    let inputs = entry
        .tx
        .input
        .iter()
        .enumerate()
        .map(|(i, input)| {
            let own = own_input(view, entry, i);
            let funding_out = view
                .history
                .get(&input.previous_output.txid)
                .and_then(|f| f.tx.output.get(input.previous_output.vout as usize));
            TxInputDetail {
                previous_txid: input.previous_output.txid.to_string(),
                previous_vout: input.previous_output.vout,
                address: own.as_ref().map(|(_, a)| a.to_string()).or_else(|| {
                    funding_out.and_then(|o| {
                        Address::from_script(&o.script_pubkey, view.network)
                            .ok()
                            .map(|a| a.to_string())
                    })
                }),
                amount: own
                    .as_ref()
                    .map(|(v, _)| *v)
                    .or(funding_out.map(|o| o.value)),
                is_mine: own.is_some(),
            }
        })
        .collect();
    let outputs = entry
        .tx
        .output
        .iter()
        .enumerate()
        .map(|(vout, o)| {
            let owned = view.owned.get(&o.script_pubkey);
            TxOutputDetail {
                vout: vout as u32,
                address: Address::from_script(&o.script_pubkey, view.network)
                    .ok()
                    .map(|a| a.to_string()),
                amount: o.value,
                is_mine: owned.is_some(),
                is_change: owned.is_some_and(|w| w.chain == AddressChain::Change || w.coinjoin),
                data_hex: op_return_payload(&o.script_pubkey),
            }
        })
        .collect();
    TxDetail {
        txid: txid.to_string(),
        records,
        status,
        timestamp: timestamp_of(entry),
        block_height: entry.context.block_info().map(|b| b.height()),
        block_hash: entry
            .context
            .block_info()
            .map(|b| b.block_hash().to_string()),
        fee: d.fee,
        size_bytes: u32::try_from(entry.tx.size()).unwrap_or(u32::MAX),
        inputs,
        outputs,
        message,
        label: labels.tx.get(&txid.to_string()).cloned(),
        raw_hex: serialize_hex(&entry.tx),
    }
}

#[cfg(test)]
impl HistoryStore {}
