//! The synced governance objects and current votes, in memory (MG-02 §3,
//! §4.1).
//!
//! Objects arrive checked ([`crate::validate`]). One counts (is listed,
//! tallied, used for funded heights) once enough distinct peers announced
//! it, two by default (MG-02 D3): the wallet cannot see the collateral or a
//! trigger's operator signature, which each relaying full node checked.
//! Objects waiting for confirmation are bounded per first sender and in all,
//! by count and bytes, and dropped after [`UNCONFIRMED_TTL_SECS`]. The
//! wallet keeps no lapsed proposal (MG-02 D65): one leaves at its end epoch
//! and one that arrives lapsed is refused, both remembered among the last
//! [`MAX_EXPIRED_PROPOSALS`] so they are not fetched again (Core keeps a
//! lapsed proposal until it is voted deleted). A trigger leaves as Core's
//! `UpdateCachesAndClean` erases it, a superblock cycle after its height
//! (one paid is kept that long, `CSuperblock::IsExpired`; D17), and its hash
//! is kept, among the last [`MAX_ERASED_OBJECTS`], until two cycles after
//! its creation (`mapErasedGovernanceObjects`).
//!
//! Votes are checked in two steps so the signature recovery runs without
//! the store's lock: [`GovernanceStore::precheck`] (cheap, `&mut` to
//! remember ignored hashes), [`recover`], then
//! [`GovernanceStore::add_checked`]. Core relays votes the wallet does not
//! tally (`NONE` signals or outcomes, votes on triggers, on expired
//! proposals or on ones marked deleted): those are ignored and their hashes
//! remembered (the hash covers what made them ignored), with no penalty for
//! the sender.
//!
//! For each proposal the latest funding vote of every (collateral outpoint,
//! voting key) pair is kept. Core keeps one per outpoint and signal
//! (`mapCurrentMNVotes`), but the SPV list has no outpoints: a vote counts
//! when its signature recovers a voting key that a masternode of the tip
//! list holds, PoSe-banned ones included (Core `GetMNByCollateral` finds
//! them), or, for an outpoint the wallet resolved itself, that masternode's
//! key. Keyed by the pair, a key holder who signs for another masternode's
//! outpoint adds a competing claim the tally ranges over, and cannot
//! replace or block that masternode's own votes (MG-02 D1, D19). One key
//! gets at most `2·n + 2` unresolved outpoints per object, `n` being the
//! masternodes holding it (D11); resolved outpoints are exact and not
//! limited. Funding votes the wallet holds no countable copy of widen the
//! funding tally (D64–D81).
//!
//! A proposal's `valid`, `delete` and `endorsed` votes are its masternodes'
//! operator votes: Core takes only the operator key's BLS signature for
//! them (MG-02 D89). One per (outpoint, signal) is kept, as Core keeps them
//! (D82). A vote is checked once the wallet resolved its outpoint to a
//! masternode (D80), against that masternode's operator key, and counts
//! with the masternode's weight; until then it is parked, bounded. A
//! `delete` NO parked, or one parked and dropped unchecked, keeps its
//! proposal from being marked (D85). A proposal whose `delete` votes reach
//! Core's threshold is marked at the prune pass and leaves 10 minutes later
//! (D84).
//!
//! A vote whose object has not arrived waits as an orphan once it passed the
//! checks that need no object (Core `IsValidForUnknownParent`, MG-01 D23):
//! for 10 minutes (`GOVERNANCE_ORPHAN_EXPIRATION_TIME`), at most
//! [`MAX_ORPHAN_VOTES`] in all with the oldest evicted, at most
//! [`MAX_ORPHANS_PER_PEER`] from one peer, one per (object, outpoint, key,
//! signal).
//! Core's per-masternode minimum between vote updates
//! (`GOVERNANCE_UPDATE_MIN`, timed by the node's own receive clock) is not
//! mirrored (MG-01 D13).

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;

use dashcore::hashes::{HashEngine, sha256};
use dashcore::{Network, OutPoint};

use crate::object::{GovernanceObject, display_hex};
use crate::params::EVONODE_VOTE_WEIGHT;
use crate::params::governance_params;
use crate::proposal::{ProposalData, TriggerData};
use crate::tally::{CurrentVote, KeyWeights, RangedTally, delete_threshold, ranged_tally};
use crate::validate::{MAX_TIME_FUTURE_DEVIATION, ObjectRejection, ValidObject, check_object};
use crate::vote::{
    BLS_SIG_SIZE, COMPACT_SIG_SIZE, GovernanceVote, SIGNAL_FUNDING, SentinelSignal, VoteOutcome,
    canonical_compact, same_operator_key,
};

/// Votes kept for objects that have not arrived, in all.
pub const MAX_ORPHAN_VOTES: usize = 50_000;
/// Orphan votes kept from one peer.
pub const MAX_ORPHANS_PER_PEER: u32 = 2_000;
/// How long an orphan vote waits (Core `GOVERNANCE_ORPHAN_EXPIRATION_TIME`).
pub const ORPHAN_EXPIRY_SECS: i64 = 10 * 60;
/// Distinct peers that must announce an object before it counts (D3).
pub const DEFAULT_CONFIRMATIONS: usize = 2;
/// Unconfirmed objects kept in all, first sent by one peer, and their data
/// bytes in all (triggers have no size rule of their own).
pub const MAX_UNCONFIRMED_OBJECTS: usize = 2_000;
pub const MAX_UNCONFIRMED_PER_PEER: usize = 500;
pub const MAX_UNCONFIRMED_BYTES: usize = 32 << 20;
/// Of them, the data bytes of objects one peer sent first (MG-02 D53).
pub const MAX_UNCONFIRMED_BYTES_PER_PEER: usize = 8 << 20;
/// Objects kept in all, confirmed or not, and their data bytes: past
/// either, objects no listed key voted on make room, those not announced
/// in the current run first, then the oldest (MG-02 D47).
pub const MAX_OBJECTS: usize = 5_000;
pub const MAX_OBJECT_BYTES: usize = 64 << 20;
/// How long an object waits for its confirmations.
pub const UNCONFIRMED_TTL_SECS: i64 = 60 * 60;
/// Core's `GOVERNANCE_UPDATE_MIN`: a masternode's vote on an object is not
/// replaced within the hour.
pub const VOTE_UPDATE_MIN_SECS: i64 = 60 * 60;
/// Hashes of ignored votes remembered, oldest forgotten first.
pub const MAX_IGNORED_VOTES: usize = 100_000;
/// Copies of votes (hash and canonical signature) recovered and then not
/// kept, with why, oldest forgotten first (MG-02 D62, D63).
pub const MAX_DISMISSED_VOTES: usize = 100_000;
/// Hashes of objects every announcer's copy of was refused, oldest
/// forgotten first (MG-02 D35).
pub const MAX_REFUSED_OBJECTS: usize = 10_000;
/// Votes whose key the list does not hold yet, kept per (vote, key) for a
/// later list (MG-02 D43); oldest forgotten first.
pub const MAX_SUSPECT_VOTES: usize = 10_000;
/// Of them, at most this many from one peer.
pub const MAX_SUSPECTS_PER_PEER: u32 = 1_000;
/// How long such a vote waits for its key.
pub const SUSPECT_TTL_SECS: i64 = 60 * 60;
/// Core `GOVERNANCE_DELETION_DELAY`.
pub const DELETION_DELAY_SECS: i64 = 10 * 60;
/// Hashes of erased triggers remembered, oldest forgotten first (MG-02
/// D65).
pub const MAX_ERASED_OBJECTS: usize = 10_000;
/// Hashes of lapsed proposals remembered, oldest forgotten first (MG-02
/// D65): a forgotten one is refused again if it comes back.
pub const MAX_EXPIRED_PROPOSALS: usize = 10_000;
/// Hashes of votes the per-key cap refused (MG-02 D71) or lost (D76) kept
/// per proposal: past it, a key's refused votes count as many as it has
/// masternodes, and a lost vote's outcome as the whole list.
pub const MAX_REFUSED_PER_PROPOSAL: usize = 1_000;
/// Lost votes kept for objects the store does not hold: past twice this,
/// stale entries go and the oldest down to this (D76). The object's own
/// vote sync asks for its votes when it arrives.
pub const MAX_UNSTORED_LOST: usize = 10_000;
/// Signal and outcome ranges Core accepts (`VOTE_SIGNAL_UNKNOWN`,
/// `VOTE_OUTCOME_UNKNOWN` exclusive).
const MAX_SIGNAL: i32 = 4;
const MAX_OUTCOME: i32 = 3;
/// Operator votes waiting for their outpoint to resolve, or for a new
/// operator key, in all and from one peer; the oldest is evicted (D89).
pub const MAX_PARKED_VOTES: usize = 10_000;
pub const MAX_PARKED_PER_PEER: u32 = 2_000;
/// Doubted outpoints kept per proposal and in all (D85): past either, the
/// proposal is doubted as a whole until it leaves.
pub const MAX_DOUBTS_PER_PROPOSAL: usize = MAX_PARKED_PER_PEER as usize;
pub const MAX_DOUBTS: usize = MAX_PARKED_VOTES;

/// What an object's data says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObjectKind {
    Proposal(ProposalData),
    Trigger(TriggerData),
}

/// A synced object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredObject {
    pub object: GovernanceObject,
    pub kind: ObjectKind,
    /// Display-order hash.
    pub hash_hex: String,
    /// Distinct peers that announced or sent it (up to the confirmations
    /// needed); the first sent it.
    pub announcers: Vec<SocketAddr>,
    /// Announced by enough peers to count.
    pub confirmed: bool,
    /// When it arrived (local clock).
    pub stored_at: i64,
    /// The last [`GovernanceStore::begin_run`] it was announced or sent in.
    pub seen_in_run: u64,
}

/// Why a vote was not stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoteRejection {
    /// Already stored, waiting or ignored.
    Duplicate,
    /// A vote Core relays that the wallet does not tally: a `NONE` signal or
    /// outcome, or a vote on a trigger, an expired proposal or one marked
    /// deleted. Remembered.
    Ignored,
    /// A signature the wallet cannot take this copy on: an operator
    /// signature for an object that has not arrived, a voting-key one on a
    /// proposal's other signal (Core takes only the operator's, D89), or an
    /// operator vote that fails under its masternode's key. Dropped, not
    /// remembered (the hash leaves the signature out): another announcer's
    /// copy may be good.
    Unverifiable,
    /// A signal or outcome outside Core's ranges, or a signature of neither
    /// size; a BLS signature on a proposal's funding vote.
    Malformed,
    /// The compact signature recovers no key.
    BadSignature,
    /// The recovered key is no voting key of the tip list.
    UnknownVotingKey,
    /// The outpoint is one the wallet resolved, and the key is not its
    /// masternode's.
    WrongVotingKey,
    /// Timed more than an hour ahead of the local clock.
    TooNew,
    /// An older vote than the (outpoint, key)'s current one.
    Obsolete,
    /// Of the same time as the current one with a lower outcome (Core keeps
    /// the higher one).
    SameTimestamp,
    /// The wallet's own vote replaces a current one timed less than an hour
    /// ago (Core `GOVERNANCE_UPDATE_MIN`, D37).
    TooOften,
    /// The wallet's own vote's key is held only by banned masternodes (Core
    /// `GetValidMNByCollateral`).
    Banned,
    /// The key already votes for `2·n + 2` unresolved outpoints on this
    /// object (D11).
    KeyLimit,
    /// Valid, but its object has not arrived: waits, unless the orphan
    /// bounds refused it.
    Orphan,
    /// An operator vote held until its outpoint resolves or its masternode's
    /// operator key changes (D89).
    Parked,
}

impl VoteRejection {
    /// Whether the peer that sent it misbehaved: no honest node relays it.
    pub fn is_invalid(self) -> bool {
        matches!(self, Self::Malformed | Self::BadSignature)
    }

    /// Whether it may be honest under a different masternode list (the
    /// peer's tip may differ), but costs a signature recovery: counted
    /// against a looser bound (D10).
    pub fn is_suspect(self) -> bool {
        matches!(self, Self::UnknownVotingKey | Self::WrongVotingKey)
    }
}

/// A vote that passed [`GovernanceStore::precheck`], with the key its
/// signature recovers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedVote {
    pub vote: GovernanceVote,
    pub hash: [u8; 32],
    pub outcome: VoteOutcome,
    pub key_id: [u8; 20],
}

/// Recovers the signer of a prechecked vote; run without the store's lock.
pub fn recover(
    vote: GovernanceVote,
    outcome: VoteOutcome,
    network: Network,
) -> Result<CheckedVote, VoteRejection> {
    let key_id = vote
        .signer_key_id(network)
        .ok_or(VoteRejection::BadSignature)?;
    Ok(CheckedVote {
        hash: vote.hash(),
        vote,
        outcome,
        key_id,
    })
}

/// A masternode of the tip list as the store needs it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListEntry {
    pub voting_key_id: [u8; 20],
    /// 1 regular, 4 evonode; `None` when the list does not carry the type
    /// (a revoked masternode, D34).
    pub weight: Option<u32>,
    pub valid: bool,
}

/// An outpoint the wallet resolved to its masternode (MG-03, MG-00 D43).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedMasternode {
    /// The masternode the outpoint is the collateral of.
    pub pro_tx_hash: [u8; 32],
    pub voting_key_id: [u8; 20],
    /// The list's operator public key (48 bytes as the list carries it).
    pub operator_key: [u8; 48],
    pub weight: u32,
}

/// A proposal's `valid`, `delete` or `endorsed` vote, BLS-signed by an
/// operator (D89), as the caller checked it: `checked` is the operator key
/// [`GovernanceStore::operator_key`] gave and whether the signature
/// verified under it ([`GovernanceVote::verify_operator`], run without the
/// store's lock), `None` when the outpoint was not resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperatorVote {
    pub vote: GovernanceVote,
    pub checked: Option<([u8; 48], bool)>,
    /// Taken as held by the sync when it was parked: no other announcer's
    /// copy was asked for (D89).
    pub held: bool,
}

impl OperatorVote {
    /// `vote`, not held, checked against `operator_key`, its outpoint's
    /// ([`GovernanceStore::operator_key`]), if resolved.
    pub fn checked(vote: GovernanceVote, operator_key: Option<[u8; 48]>) -> Self {
        let checked = operator_key.map(|k| (k, vote.verify_operator(&k)));
        Self {
            vote,
            checked,
            held: false,
        }
    }

    /// A held `delete` NO, perhaps its masternode's (D85).
    fn held_delete_no(&self) -> bool {
        self.held && is_delete_no(&self.vote)
    }
}

fn is_delete_no(vote: &GovernanceVote) -> bool {
    vote.signal == SentinelSignal::Delete.code() && vote.vote_outcome() == Some(VoteOutcome::No)
}

/// An operator vote waiting to be checked (D89), unchecked.
#[derive(Debug, Clone)]
struct Parked {
    vote: OperatorVote,
    /// The operator key it failed under; `None` while its outpoint is
    /// unresolved.
    failed_under: Option<[u8; 48]>,
    from: Option<SocketAddr>,
}

/// Votes on one proposal the store holds no countable copy of, widened
/// into its tally (D71, D72).
#[derive(Debug, Default)]
struct Uncounted {
    /// (key, outcome) → votes the per-key cap refused.
    refused: HashMap<([u8; 20], VoteOutcome), Refused>,
    /// Hashes held in `refused` and `lost`.
    held: usize,
    /// Outpoint → wrong-key copies dropped while their honest copy is
    /// fetched again.
    awaited: HashMap<OutPoint, Vec<Awaited>>,
    /// Outpoint → removed copies whose hash may be a vote Core counts,
    /// fetched again (D76).
    lost: HashMap<OutPoint, Vec<Lost>>,
    /// Outcomes of lost votes past the bound, no longer held (D76).
    lost_past: HashSet<VoteOutcome>,
}

impl Uncounted {
    fn is_empty(&self) -> bool {
        self.refused.is_empty()
            && self.awaited.is_empty()
            && self.lost.is_empty()
            && self.lost_past.is_empty()
    }

    /// Whether a record stands for a vote of a valid masternode's key: an
    /// awaited copy's masternode's, or a removed copy's when it went. (A
    /// refused vote's key holds stored votes on the proposal.)
    fn by_valid_key(&self, valid_keys: &HashSet<[u8; 20]>) -> bool {
        self.awaited
            .values()
            .flatten()
            .any(|a| valid_keys.contains(&a.key))
            || self.lost.values().flatten().any(|l| l.valid)
    }

    /// Drops the lost votes at `outpoint` older than `time`: its
    /// masternode's newer vote supersedes them, as in Core (DEC-257, D77).
    fn supersede_lost(&mut self, outpoint: &OutPoint, time: i64) {
        let Some(list) = self.lost.get_mut(outpoint) else {
            return;
        };
        let before = list.len();
        list.retain(|l| l.time >= time);
        self.held -= before - list.len();
        if list.is_empty() {
            self.lost.remove(outpoint);
        }
    }

    /// Drops the lost vote of `hash` at `outpoint`; whether it was held.
    fn drop_lost(&mut self, outpoint: &OutPoint, hash: &[u8; 32]) -> bool {
        let Some(list) = self.lost.get_mut(outpoint) else {
            return false;
        };
        let before = list.len();
        list.retain(|l| &l.hash != hash);
        let settled = list.len() < before;
        if list.is_empty() {
            self.lost.remove(outpoint);
        }
        if settled {
            self.held -= 1;
        }
        settled
    }

    /// Awaits `a` at `outpoint`, once per hash.
    fn await_copy(&mut self, outpoint: OutPoint, a: Awaited) {
        let list = self.awaited.entry(outpoint).or_default();
        if list.iter().all(|b| b.hash != a.hash) {
            list.push(a);
        }
    }
}

/// A key's refused votes on one proposal: their hashes, until more than
/// the key has masternodes were refused, which no fetch can undo.
#[derive(Debug, Default)]
struct Refused {
    hashes: HashSet<[u8; 32]>,
    saturated: bool,
}

/// A dropped wrong-key copy: the vote of its hash, honest copy unseen, by
/// the outpoint's masternode `key`.
#[derive(Debug)]
struct Awaited {
    hash: [u8; 32],
    outcome: VoteOutcome,
    time: i64,
    key: [u8; 20],
}

/// A removed unresolved copy (or orphan): its hash may be a masternode's
/// vote that Core counts, whose other copies the wallet skipped as known.
#[derive(Debug)]
struct Lost {
    hash: [u8; 32],
    outcome: VoteOutcome,
    time: i64,
    /// Whether the key that signed the removed copy was a valid
    /// masternode's when it went: only then does the record keep its
    /// object from eviction, as the copy did (D47).
    valid: bool,
}

#[derive(Debug, Clone)]
struct Orphan {
    vote: CheckedVote,
    from: Option<SocketAddr>,
    at: i64,
}

/// (object, outpoint, key): the unit of a current vote.
type Slot = ([u8; 32], OutPoint, [u8; 20]);
/// (object, outpoint, key, signal): where an orphan waits.
type OrphanSlot = ([u8; 32], OutPoint, [u8; 20], i32);
/// (outpoint, key) → current funding vote, for one object.
type ObjectVotes = HashMap<(OutPoint, [u8; 20]), CurrentVote>;
/// (signal, outpoint) → current operator vote of another signal, for one
/// object (D82, D89).
type SignalSlot = (SentinelSignal, OutPoint);
type SignalVotes = HashMap<SignalSlot, CurrentVote>;

/// Core's order of two votes in one slot: an older one is obsolete, and of
/// two of the same time the higher outcome stays.
fn replaces(
    time: i64,
    outcome: VoteOutcome,
    current_time: i64,
    current_outcome: VoteOutcome,
) -> Result<(), VoteRejection> {
    match time.cmp(&current_time) {
        std::cmp::Ordering::Less => Err(VoteRejection::Obsolete),
        std::cmp::Ordering::Equal if outcome.code() <= current_outcome.code() => {
            Err(VoteRejection::SameTimestamp)
        }
        _ => Ok(()),
    }
}

/// What a vote's object is to the store.
enum Parent {
    Proposal,
    Expired,
    Trigger,
    Unknown,
}

/// Synced objects and current votes.
#[derive(Debug)]
pub struct GovernanceStore {
    network: Network,
    confirmations: usize,
    tip: Option<u32>,
    objects: HashMap<[u8; 32], StoredObject>,
    /// How many of `objects` are unconfirmed, kept as they change: read on
    /// every sync event (D60).
    unconfirmed: usize,
    /// Erased triggers → until when their hash is kept.
    erased: HashMap<[u8; 32], i64>,
    erased_order: VecDeque<[u8; 32]>,
    /// Votes whose stored copy a resolved outpoint showed signed by another
    /// key: the honest copy, of the same hash, is asked for again (D64).
    refetch: Vec<[u8; 32]>,
    /// Where the next [`Self::requeue_lost`] starts in hash order: the
    /// first hash a run left unasked, so each gets a turn (D79).
    refetch_from: Option<[u8; 32]>,
    /// Whether this pass's first unasked hash is already noted.
    refetch_deferred: bool,
    /// Object → its votes held as uncertainty (D71, D72, D76).
    uncounted: HashMap<[u8; 32], Uncounted>,
    /// (object, outpoint, hash) of lost votes noted while the object was
    /// not stored, oldest first; entries gone stale are skipped (D76).
    unstored_lost: VecDeque<([u8; 32], OutPoint, [u8; 32])>,
    /// Lapsed proposals, stored or refused.
    expired: HashMap<[u8; 32], ()>,
    expired_order: VecDeque<[u8; 32]>,
    /// object hash → (outpoint, key) → current funding vote.
    votes: HashMap<[u8; 32], ObjectVotes>,
    /// (object, key) → unresolved outpoints voting with the key.
    per_key: HashMap<([u8; 32], [u8; 20]), u32>,
    /// object hash → its operator votes of the other signals (D82, D89).
    signal_votes: HashMap<[u8; 32], SignalVotes>,
    /// Operator votes waiting to be checked, by copy (hash and signature),
    /// oldest first (D89).
    parked: HashMap<[u8; 32], Parked>,
    parked_order: VecDeque<[u8; 32]>,
    max_parked: usize,
    parked_per_peer: HashMap<SocketAddr, u32>,
    /// Proposal → outpoints whose `delete` NO the sync held but the wallet
    /// could not check → the NO's time (D85); `doubt_count` entries in all.
    doubts: HashMap<[u8; 32], HashMap<OutPoint, i64>>,
    doubt_count: usize,
    /// Proposals doubted as a whole: past [`MAX_DOUBTS_PER_PROPOSAL`] or
    /// [`MAX_DOUBTS`], until they leave (D85).
    doubted: HashSet<[u8; 32]>,
    /// Proposals whose votes a completed sync covered (D84).
    votes_synced: HashSet<[u8; 32]>,
    /// Proposals marked deleted by vote → when (D84).
    deleted: HashMap<[u8; 32], i64>,
    /// Stored vote → its object.
    seen_votes: HashMap<[u8; 32], [u8; 32]>,
    vote_count: u64,
    /// Ignored vote → its object.
    ignored: HashMap<[u8; 32], [u8; 32]>,
    ignored_order: VecDeque<[u8; 32]>,
    refused: HashMap<[u8; 32], ()>,
    refused_order: VecDeque<[u8; 32]>,
    /// [`copy_digest`] of a vote recovered and not kept → why: signatures of
    /// one canonical form recover the same key and get the same answer, so
    /// they are not recovered again while remembered (D62, D63).
    dismissed: HashMap<[u8; 32], VoteRejection>,
    dismissed_order: VecDeque<[u8; 32]>,
    orphans: HashMap<[u8; 32], Orphan>,
    /// (arrival, hash) in arrival order; entries whose orphan left or was
    /// re-queued are skipped, and compacted when they pile up.
    orphan_order: VecDeque<(i64, [u8; 32])>,
    orphan_slots: HashMap<OrphanSlot, [u8; 32]>,
    orphans_by_parent: HashMap<[u8; 32], HashSet<[u8; 32]>>,
    orphans_per_peer: HashMap<SocketAddr, u32>,
    /// Voting key → the masternodes of the tip list holding it.
    keys: HashMap<[u8; 20], KeyWeights>,
    /// Keys held by at least one valid (not banned) masternode.
    valid_keys: HashSet<[u8; 20]>,
    valid_weight: u32,
    list_size: u32,
    resolved: HashMap<OutPoint, ResolvedMasternode>,
    /// (vote, recovered key) → a vote refused for a key the list lacks.
    suspects: HashMap<([u8; 32], [u8; 20]), Orphan>,
    suspect_order: VecDeque<([u8; 32], [u8; 20])>,
    suspects_per_peer: HashMap<SocketAddr, u32>,
    /// Whether a sync has completed, after which triggers outside their
    /// creation-time window are ignored (Core's `MasternodeRateCheck`).
    synced: bool,
    /// [`MAX_OBJECTS`], lower in tests.
    max_objects: usize,
    /// [`MAX_ERASED_OBJECTS`] and [`MAX_EXPIRED_PROPOSALS`], lower in
    /// tests.
    max_erased: usize,
    max_expired: usize,
    /// [`MAX_REFUSED_PER_PROPOSAL`] and [`MAX_UNSTORED_LOST`], lower in
    /// tests.
    max_refused: usize,
    max_unstored_lost: usize,
    /// The current sync run, and how many objects announced in it the cap
    /// evicted or refused (D47).
    run: u64,
    overflow: u32,
}

/// A vote copy's identity: its hash leaves the signature out (D62); the
/// signature enters in its canonical form, so those that recover the same
/// key are one (D63).
fn copy_digest(hash: &[u8; 32], signature: &[u8]) -> [u8; 32] {
    let mut engine = sha256::Hash::engine();
    engine.input(hash);
    match canonical_compact(signature) {
        Some(c) => engine.input(&c),
        None => engine.input(signature),
    }
    sha256::Hash::from_engine(engine).to_byte_array()
}

/// Frees one of `peer`'s slots in a per-peer count.
fn release(per_peer: &mut HashMap<SocketAddr, u32>, peer: Option<SocketAddr>) {
    if let Some(p) = peer
        && let Some(n) = per_peer.get_mut(&p)
    {
        *n -= 1;
        if *n == 0 {
            per_peer.remove(&p);
        }
    }
}

/// Whether `key` may sign for `outpoint`: its resolved masternode's key, or
/// any key of the list if unresolved.
fn check_key(
    resolved: &HashMap<OutPoint, ResolvedMasternode>,
    keys: &HashMap<[u8; 20], KeyWeights>,
    outpoint: &OutPoint,
    key: &[u8; 20],
) -> Result<(), VoteRejection> {
    match resolved.get(outpoint) {
        Some(r) if &r.voting_key_id == key => Ok(()),
        Some(_) => Err(VoteRejection::WrongVotingKey),
        None if keys.contains_key(key) => Ok(()),
        None => Err(VoteRejection::UnknownVotingKey),
    }
}

/// Adds `hash` to a bounded map, forgetting the oldest past `max`.
fn remember<V>(
    map: &mut HashMap<[u8; 32], V>,
    order: &mut VecDeque<[u8; 32]>,
    max: usize,
    hash: [u8; 32],
    value: V,
) {
    if map.contains_key(&hash) {
        return;
    }
    map.insert(hash, value);
    order.push_back(hash);
    if order.len() > max
        && let Some(old) = order.pop_front()
    {
        map.remove(&old);
    }
}

impl GovernanceStore {
    pub fn new(network: Network) -> Self {
        Self {
            network,
            confirmations: DEFAULT_CONFIRMATIONS,
            tip: None,
            objects: HashMap::new(),
            unconfirmed: 0,
            erased: HashMap::new(),
            erased_order: VecDeque::new(),
            refetch: Vec::new(),
            refetch_from: None,
            refetch_deferred: false,
            uncounted: HashMap::new(),
            unstored_lost: VecDeque::new(),
            expired: HashMap::new(),
            expired_order: VecDeque::new(),
            votes: HashMap::new(),
            per_key: HashMap::new(),
            signal_votes: HashMap::new(),
            parked: HashMap::new(),
            parked_order: VecDeque::new(),
            max_parked: MAX_PARKED_VOTES,
            parked_per_peer: HashMap::new(),
            doubts: HashMap::new(),
            doubt_count: 0,
            doubted: HashSet::new(),
            votes_synced: HashSet::new(),
            deleted: HashMap::new(),
            seen_votes: HashMap::new(),
            vote_count: 0,
            ignored: HashMap::new(),
            ignored_order: VecDeque::new(),
            refused: HashMap::new(),
            refused_order: VecDeque::new(),
            dismissed: HashMap::new(),
            dismissed_order: VecDeque::new(),
            orphans: HashMap::new(),
            orphan_order: VecDeque::new(),
            orphan_slots: HashMap::new(),
            orphans_by_parent: HashMap::new(),
            orphans_per_peer: HashMap::new(),
            keys: HashMap::new(),
            valid_keys: HashSet::new(),
            valid_weight: 0,
            list_size: 0,
            resolved: HashMap::new(),
            suspects: HashMap::new(),
            suspect_order: VecDeque::new(),
            suspects_per_peer: HashMap::new(),
            synced: false,
            max_objects: MAX_OBJECTS,
            max_erased: MAX_ERASED_OBJECTS,
            max_expired: MAX_EXPIRED_PROPOSALS,
            max_refused: MAX_REFUSED_PER_PROPOSAL,
            max_unstored_lost: MAX_UNSTORED_LOST,
            run: 0,
            overflow: 0,
        }
    }

    /// Starts a sync run's object phase: objects not announced since are
    /// the first the cap evicts, and evicting or refusing one that was is
    /// overflow. A run without one keeps the last one's objects current.
    pub fn begin_run(&mut self) {
        self.run += 1;
        self.overflow = 0;
    }

    /// Starts a sync run: no proposal is marked deleted until this run's
    /// vote sync covered it, as votes cast while no run synced may be
    /// unseen (D84).
    pub fn begin_vote_sync(&mut self) {
        self.votes_synced.clear();
    }

    /// Objects announced in this run that the cap evicted or refused since
    /// the last call (D47).
    pub fn take_overflow(&mut self) -> u32 {
        std::mem::take(&mut self.overflow)
    }

    /// Notes that a sync completed, having synced the votes of `proposals`:
    /// from now on triggers are checked against their creation-time window,
    /// as Core does once synced, and those proposals may be marked deleted
    /// (D84).
    pub fn set_synced(&mut self, proposals: &[[u8; 32]]) {
        self.synced = true;
        self.votes_synced.extend(
            proposals
                .iter()
                .filter(|h| self.objects.contains_key(*h))
                .copied(),
        );
    }

    /// Sets how many distinct peers must announce an object (at least 1).
    pub fn set_confirmations(&mut self, n: usize) {
        self.confirmations = n.max(1);
        let n = self.confirmations;
        for o in self.objects.values_mut() {
            if !o.confirmed && o.announcers.len() >= n {
                o.confirmed = true;
                self.unconfirmed -= 1;
            }
        }
    }

    pub fn network(&self) -> Network {
        self.network
    }

    /// Sets the chain tip height (triggers are erased against it).
    pub fn set_tip(&mut self, height: u32) {
        self.tip = Some(height);
    }

    /// Objects stored, confirmed or not.
    pub fn object_count(&self) -> usize {
        self.objects.len()
    }

    pub fn unconfirmed_count(&self) -> usize {
        debug_assert_eq!(
            self.unconfirmed,
            self.objects.values().filter(|o| !o.confirmed).count()
        );
        self.unconfirmed
    }

    /// Current votes stored, all objects.
    pub fn vote_count(&self) -> u64 {
        self.vote_count
    }

    pub fn orphan_count(&self) -> usize {
        self.orphans.len()
    }

    /// Whether `hash` is stored, was erased, lapsed or was refused (either
    /// way it is not fetched).
    pub fn has_object(&self, hash: &[u8; 32]) -> bool {
        self.objects.contains_key(hash)
            || self.erased.contains_key(hash)
            || self.expired.contains_key(hash)
            || self.refused.contains_key(hash)
    }

    /// Remembers a lapsed proposal, dropped or refused (D65).
    fn note_expired(&mut self, hash: [u8; 32]) {
        remember(
            &mut self.expired,
            &mut self.expired_order,
            self.max_expired,
            hash,
            (),
        );
    }

    /// Remembers an object the wallet refused from every peer that sent
    /// it, so it is not fetched again and its votes are ignored (D35).
    pub fn refuse_object(&mut self, hash: [u8; 32]) {
        if !self.objects.contains_key(&hash) {
            remember(
                &mut self.refused,
                &mut self.refused_order,
                MAX_REFUSED_OBJECTS,
                hash,
                (),
            );
        }
    }

    /// Whether the vote `hash` is counted, waits for its object, or was
    /// ignored.
    pub fn has_vote(&self, hash: &[u8; 32]) -> bool {
        self.seen_votes.contains_key(hash)
            || self.orphans.contains_key(hash)
            || self.ignored.contains_key(hash)
    }

    /// The object of a vote [`Self::has_vote`] holds.
    pub fn vote_parent(&self, hash: &[u8; 32]) -> Option<[u8; 32]> {
        self.seen_votes
            .get(hash)
            .or_else(|| self.ignored.get(hash))
            .copied()
            .or_else(|| self.orphans.get(hash).map(|o| o.vote.vote.parent_hash))
    }

    /// A confirmed object.
    pub fn object(&self, hash: &[u8; 32]) -> Option<&StoredObject> {
        self.objects.get(hash).filter(|o| o.confirmed)
    }

    /// The confirmed objects.
    pub fn objects(&self) -> impl Iterator<Item = &StoredObject> {
        self.objects.values().filter(|o| o.confirmed)
    }

    /// The objects waiting for confirmations.
    pub fn unconfirmed(&self) -> impl Iterator<Item = &StoredObject> {
        self.objects.values().filter(|o| !o.confirmed)
    }

    /// The unconfirmed objects announced or sent since the last object
    /// phase began, taking each first sender's in turn (D53).
    pub fn unconfirmed_this_run(&self) -> Vec<&StoredObject> {
        let mut by: HashMap<Option<SocketAddr>, Vec<&StoredObject>> = HashMap::new();
        for o in self.unconfirmed().filter(|o| o.seen_in_run == self.run) {
            by.entry(o.announcers.first().copied()).or_default().push(o);
        }
        let mut queues: Vec<_> = by.into_values().collect();
        for q in &mut queues {
            q.sort_unstable_by(|a, b| (b.stored_at, &b.hash_hex).cmp(&(a.stored_at, &a.hash_hex)));
        }
        // Queues by their oldest object, so each round goes oldest first.
        queues.sort_unstable_by(|a, b| {
            let head = |q: &Vec<&StoredObject>| q.last().map(|o| (o.stored_at, o.hash_hex.clone()));
            head(a).cmp(&head(b))
        });
        let mut out = Vec::new();
        while !queues.is_empty() {
            queues.retain_mut(|q| match q.pop() {
                Some(o) => {
                    out.push(o);
                    true
                }
                None => false,
            });
        }
        out
    }

    /// The current funding votes on `hash`.
    pub fn votes_on(&self, hash: &[u8; 32]) -> impl Iterator<Item = &CurrentVote> {
        self.votes.get(hash).into_iter().flat_map(|m| m.values())
    }

    /// The current votes claiming `outpoint` on `hash`: one per key (more
    /// than one only when a key holder signs for an outpoint not theirs).
    pub fn votes_of(
        &self,
        hash: &[u8; 32],
        outpoint: &OutPoint,
    ) -> impl Iterator<Item = &CurrentVote> {
        self.votes_on(hash).filter(move |v| &v.outpoint == outpoint)
    }

    /// The current votes of the other signals on `hash` (D82).
    pub fn signal_votes_on(
        &self,
        hash: &[u8; 32],
    ) -> impl Iterator<Item = (SentinelSignal, &CurrentVote)> {
        self.signal_votes
            .get(hash)
            .into_iter()
            .flat_map(|m| m.iter().map(|((signal, _), v)| (*signal, v)))
    }

    /// The current votes of `signal` on `hash` (D82).
    pub fn signal_votes_of(
        &self,
        hash: &[u8; 32],
        signal: SentinelSignal,
    ) -> impl Iterator<Item = &CurrentVote> {
        self.signal_votes_on(hash)
            .filter(move |(s, _)| *s == signal)
            .map(|(_, v)| v)
    }

    /// `hash`'s tally of `signal` (D82): its operator votes, each counted
    /// with its resolved masternode's weight, so the range is exact (D89).
    pub fn signal_tally(&self, hash: &[u8; 32], signal: SentinelSignal) -> RangedTally {
        ranged_tally(
            self.signal_votes_of(hash, signal),
            |k| self.key_weights(k),
            |op| self.resolved.get(op).map(|r| r.weight),
        )
    }

    /// When `hash` was marked deleted by vote (D84).
    pub fn deletion_mark(&self, hash: &[u8; 32]) -> Option<i64> {
        self.deleted.get(hash).copied()
    }

    /// The masternodes holding `key`, if any.
    pub fn key_weights(&self, key: &[u8; 20]) -> Option<KeyWeights> {
        self.keys.get(key).copied()
    }

    /// The masternode an outpoint was resolved to.
    pub fn resolved(&self, outpoint: &OutPoint) -> Option<ResolvedMasternode> {
        self.resolved.get(outpoint).copied()
    }

    /// The collateral outpoint resolved to the masternode `pro_tx_hash`, if
    /// any: what its votes name.
    pub fn resolved_collateral(&self, pro_tx_hash: &[u8; 32]) -> Option<OutPoint> {
        self.resolved
            .iter()
            .find(|(_, r)| &r.pro_tx_hash == pro_tx_hash)
            .map(|(o, _)| *o)
    }

    /// Weight of the valid masternodes of the tip list (Core
    /// `m_valid_weighted`, for the passing threshold).
    pub fn valid_weight(&self) -> u32 {
        self.valid_weight
    }

    /// Masternodes in the tip list, banned included.
    pub fn list_size(&self) -> u32 {
        self.list_size
    }

    /// Records that `peer` announced or sent `hash`; returns whether that
    /// confirmed a stored object.
    pub fn note_announcer(&mut self, hash: &[u8; 32], peer: SocketAddr) -> bool {
        let n = self.confirmations;
        let Some(o) = self.objects.get_mut(hash) else {
            return false;
        };
        o.seen_in_run = self.run;
        if o.confirmed || o.announcers.contains(&peer) {
            return false;
        }
        o.announcers.push(peer);
        o.confirmed = o.announcers.len() >= n;
        if o.confirmed {
            self.unconfirmed -= 1;
        }
        o.confirmed
    }

    /// Checks and stores `object` sent by `from` (`None`: the wallet's
    /// own). Returns whether it was new; orphan votes waiting for it are
    /// applied.
    pub fn add_object(
        &mut self,
        object: GovernanceObject,
        from: Option<SocketAddr>,
        now: i64,
    ) -> Result<bool, ObjectRejection> {
        self.add_object_announced(object, from, &[], now)
    }

    /// [`Self::add_object`], with the other peers that announced it
    /// counting towards its confirmation at once: an object enough peers
    /// announced is stored confirmed, outside the unconfirmed bounds.
    pub fn add_object_announced(
        &mut self,
        object: GovernanceObject,
        from: Option<SocketAddr>,
        also: &[SocketAddr],
        now: i64,
    ) -> Result<bool, ObjectRejection> {
        let hash = object.hash();
        if self.has_object(&hash) {
            if let Some(peer) = from {
                self.note_announcer(&hash, peer);
            }
            return Ok(false);
        }
        let kind = match check_object(&object, self.network, now, self.synced) {
            Ok(ValidObject::Proposal(p)) => ObjectKind::Proposal(p),
            Ok(ValidObject::Trigger(t)) => ObjectKind::Trigger(t),
            Err(e) => {
                match e {
                    ObjectRejection::ProposalExpired => self.note_expired(hash),
                    e if e.is_final() => self.refuse_object(hash),
                    _ => {}
                }
                return Err(e);
            }
        };
        let mut announcers: Vec<SocketAddr> = Vec::new();
        for peer in from.iter().chain(also) {
            if announcers.len() < self.confirmations && !announcers.contains(peer) {
                announcers.push(*peer);
            }
        }
        let confirmed = from.is_none() || announcers.len() >= self.confirmations;
        if !confirmed {
            self.room_for_unconfirmed(from, object.data.len())?;
        }
        self.make_room(object.data.len())?;
        self.unconfirmed += usize::from(!confirmed);
        let old = self.objects.insert(
            hash,
            StoredObject {
                object,
                kind,
                hash_hex: display_hex(&hash),
                announcers,
                confirmed,
                stored_at: now,
                seen_in_run: self.run,
            },
        );
        if old.is_some_and(|o| !o.confirmed) {
            self.unconfirmed -= 1;
        }
        self.adopt_orphans(&hash, now);
        // Votes on a trigger are ignored: none is uncertain, and a
        // remembered `KeyLimit` verdict goes as with a removed object (D75,
        // D76).
        if matches!(self.objects[&hash].kind, ObjectKind::Trigger(_))
            && self
                .uncounted
                .remove(&hash)
                .is_some_and(|u| !u.refused.is_empty())
        {
            self.forget_dismissed();
        }
        self.refetch_lost(&hash);
        Ok(true)
    }

    /// Whether an unconfirmed object of `bytes` data bytes from `from`
    /// fits. Past its sender's share the refusal is the sender's (D53);
    /// past the bounds in all, earlier runs' objects make room, and a
    /// refusal is overflow, which fails the run (D51).
    fn room_for_unconfirmed(
        &mut self,
        from: Option<SocketAddr>,
        bytes: usize,
    ) -> Result<(), ObjectRejection> {
        let (mut count, mut total) = (0usize, bytes);
        let (mut from_peer, mut peer_bytes) = (0usize, bytes);
        for o in self.objects.values().filter(|o| !o.confirmed) {
            count += 1;
            total += o.object.data.len();
            if from.is_some() && o.announcers.first() == from.as_ref() {
                from_peer += 1;
                peer_bytes += o.object.data.len();
            }
        }
        if from_peer >= MAX_UNCONFIRMED_PER_PEER || peer_bytes > MAX_UNCONFIRMED_BYTES_PER_PEER {
            return Err(ObjectRejection::StoreFull);
        }
        let fits = |count: usize, total: usize| {
            count < MAX_UNCONFIRMED_OBJECTS && total <= MAX_UNCONFIRMED_BYTES
        };
        if fits(count, total) {
            return Ok(());
        }
        // Earlier runs' unvoted unconfirmed objects, shown nowhere, make
        // room first, oldest first: this run's senders alone, each held to
        // its share, cannot fill the bounds (D53).
        let mut stale: Vec<(i64, [u8; 32], usize)> = self
            .objects
            .iter()
            .filter(|(h, o)| !o.confirmed && o.seen_in_run != self.run && !self.weighted(h))
            .map(|(h, o)| (o.stored_at, *h, o.object.data.len()))
            .collect();
        stale.sort_unstable();
        let mut evict = Vec::new();
        for (_, h, size) in stale {
            if fits(count, total) {
                break;
            }
            evict.push(h);
            count -= 1;
            total -= size;
        }
        if !fits(count, total) {
            self.overflow += 1;
            return Err(ObjectRejection::StoreFull);
        }
        for h in evict {
            self.remove_object(&h);
        }
        Ok(())
    }

    /// Evicts objects no key of the list voted on until an object of
    /// `bytes` data bytes fits [`MAX_OBJECTS`] and [`MAX_OBJECT_BYTES`]:
    /// those not announced in this run first, then the oldest (D47).
    /// Triggers count as unvoted, the wallet tallying no votes on them.
    /// `StoreFull` when only voted objects are left. Evicting or refusing
    /// an object announced in this run is overflow, which fails the run.
    /// An evicted hash is not remembered: it is fetched again once
    /// announced.
    fn make_room(&mut self, bytes: usize) -> Result<(), ObjectRejection> {
        let max = self.max_objects;
        let mut total: usize = self.objects.values().map(|o| o.object.data.len()).sum();
        let mut count = self.objects.len();
        let fits = |count: usize, total: usize| count < max && total + bytes <= MAX_OBJECT_BYTES;
        if fits(count, total) {
            return Ok(());
        }
        let mut victims: Vec<(u64, i64, [u8; 32], usize)> = self
            .objects
            .iter()
            .filter(|(h, _)| !self.weighted(h))
            .map(|(h, o)| (o.seen_in_run, o.stored_at, *h, o.object.data.len()))
            .collect();
        victims.sort_unstable();
        let mut evict = Vec::new();
        for (run, _, h, size) in victims {
            if fits(count, total) {
                break;
            }
            evict.push((run, h));
            count -= 1;
            total -= size;
        }
        if !fits(count, total) {
            self.overflow += 1;
            return Err(ObjectRejection::StoreFull);
        }
        for (run, h) in evict {
            if run == self.run {
                self.overflow += 1;
            }
            self.remove_object(&h);
        }
        Ok(())
    }

    /// Whether a key of a valid masternode of the list voted on `hash`
    /// (Core's tally counts no banned masternode), or such a key's vote on
    /// it is held as uncertainty, which evicting it would forget (D72,
    /// D76). A trigger holds none: its records go when it is stored.
    fn weighted(&self, hash: &[u8; 32]) -> bool {
        // Evicting a marked proposal would forget the mark (D84); its
        // operator votes count as Core counts them (D89).
        self.deleted.contains_key(hash)
            || self.signal_votes.get(hash).is_some_and(|m| !m.is_empty())
            || self
                .votes
                .get(hash)
                .is_some_and(|m| m.values().any(|v| self.valid_keys.contains(&v.key_id)))
            || self
                .uncounted
                .get(hash)
                .is_some_and(|u| u.by_valid_key(&self.valid_keys))
    }

    /// Marks deleted the proposals Core would (D84), drops the proposals
    /// lapsed by `now` (D65) or marked [`DELETION_DELAY_SECS`] ago, erases
    /// the triggers Core's cleanup would by the tip, drops objects
    /// unconfirmed for [`UNCONFIRMED_TTL_SECS`] and orphans past their
    /// expiry, and forgets erased hashes whose time passed.
    pub fn prune(&mut self, now: i64) {
        self.mark_deleted(now);
        let expired: Vec<_> = self
            .suspects
            .iter()
            .filter(|(_, o)| o.at + SUSPECT_TTL_SECS <= now)
            .map(|(slot, _)| *slot)
            .collect();
        for slot in expired {
            self.remove_suspect(&slot);
        }
        let p = governance_params(self.network);
        let cycle = i64::from(p.superblock_cycle);
        let cycle_secs = cycle * i64::from(p.target_spacing_secs);
        let tip = self.tip.map(i64::from);
        let mut erase = Vec::new();
        let mut drop = Vec::new();
        let mut lapsed = Vec::new();
        for (hash, o) in &self.objects {
            let gone = match &o.kind {
                ObjectKind::Proposal(d) => {
                    d.end_epoch.is_some_and(|e| e <= now)
                        || self
                            .deleted
                            .get(hash)
                            .is_some_and(|t| t.saturating_add(DELETION_DELAY_SECS) <= now)
                }
                ObjectKind::Trigger(t) => tip.is_some_and(|tip| {
                    let h = i64::from(t.event_block_height);
                    tip > h + cycle || (self.network != Network::Mainnet && tip + 2 * cycle < h)
                }),
            };
            let proposal = matches!(o.kind, ObjectKind::Proposal(_));
            if gone && proposal {
                lapsed.push(*hash);
            } else if !o.confirmed && (gone || o.stored_at + UNCONFIRMED_TTL_SECS <= now) {
                drop.push(*hash);
            } else if gone {
                let until = o
                    .object
                    .time
                    .saturating_add(2 * cycle_secs + DELETION_DELAY_SECS);
                erase.push((*hash, until));
            }
        }
        for hash in drop {
            self.remove_object(&hash);
        }
        for hash in lapsed {
            self.remove_object(&hash);
            self.note_expired(hash);
        }
        for (hash, until) in erase {
            self.remove_object(&hash);
            remember(
                &mut self.erased,
                &mut self.erased_order,
                self.max_erased,
                hash,
                until,
            );
        }
        self.erased.retain(|_, until| *until >= now);
        if self.erased_order.len() > self.erased.len() {
            self.erased_order.retain(|h| self.erased.contains_key(h));
        }
        self.expire_orphans(now);
    }

    /// Marks deleted the proposals whose votes this run's completed sync
    /// covered and whose `delete` signal's net yes reaches Core's
    /// `nAbsDeleteReq`, with no `delete` NO doubted or held parked
    /// (`UpdateSentinelVariables`, D84, D85). A mark keeps its first time (`MarkForDeletion`).
    fn mark_deleted(&mut self, now: i64) {
        // Core leaves the flags as they are with no valid weight.
        if self.valid_weight == 0 {
            return;
        }
        let need = i64::from(delete_threshold(
            self.valid_weight,
            governance_params(self.network).min_quorum,
        ));
        // A `delete` NO held parked may be its masternode's (D85).
        let waiting: HashSet<[u8; 32]> = self
            .parked
            .values()
            .filter(|p| p.vote.held_delete_no())
            .map(|p| p.vote.vote.parent_hash)
            .collect();
        let marked: Vec<[u8; 32]> = self
            .signal_votes
            .keys()
            .filter(|h| {
                self.votes_synced.contains(*h)
                    && !self.deleted.contains_key(*h)
                    && !self.doubts.contains_key(*h)
                    && !self.doubted.contains(*h)
                    && !waiting.contains(*h)
                    && matches!(
                        self.object(h).map(|o| &o.kind),
                        Some(ObjectKind::Proposal(_))
                    )
            })
            .filter(|h| {
                self.signal_tally(h, SentinelSignal::Delete)
                    .net_yes_bounds()
                    .0
                    >= need
            })
            .copied()
            .collect();
        for h in marked {
            self.deleted.insert(h, now);
        }
    }

    fn remove_object(&mut self, hash: &[u8; 32]) {
        if self.objects.remove(hash).is_some_and(|o| !o.confirmed) {
            self.unconfirmed -= 1;
        }
        for (_, v) in self.votes.remove(hash).unwrap_or_default() {
            self.seen_votes.remove(&v.vote_hash);
            self.vote_count -= 1;
        }
        self.per_key.retain(|(object, _), _| object != hash);
        for (_, v) in self.signal_votes.remove(hash).unwrap_or_default() {
            self.seen_votes.remove(&v.vote_hash);
            self.vote_count -= 1;
        }
        self.forget_doubts(hash);
        self.doubted.remove(hash);
        let parked: Vec<[u8; 32]> = self
            .parked
            .iter()
            .filter(|(_, p)| &p.vote.vote.parent_hash == hash)
            .map(|(c, _)| *c)
            .collect();
        for c in parked {
            self.unpark(&c);
        }
        self.votes_synced.remove(hash);
        self.deleted.remove(hash);
        // A remembered `KeyLimit` verdict stood on this object's slots: an
        // object back again starts with none (D75).
        if self
            .uncounted
            .remove(hash)
            .is_some_and(|u| !u.refused.is_empty())
        {
            self.forget_dismissed();
        }
    }

    fn adopt_orphans(&mut self, parent: &[u8; 32], now: i64) {
        let waiting = self.orphans_by_parent.remove(parent).unwrap_or_default();
        for h in waiting {
            if let Some(o) = self.remove_orphan(&h) {
                let _ = self.add_checked(o.vote, o.from, now);
            }
        }
    }

    fn remove_orphan(&mut self, hash: &[u8; 32]) -> Option<Orphan> {
        let o = self.orphans.remove(hash)?;
        let v = &o.vote.vote;
        self.orphan_slots.remove(&(
            v.parent_hash,
            v.masternode_outpoint,
            o.vote.key_id,
            v.signal,
        ));
        if let Some(set) = self.orphans_by_parent.get_mut(&v.parent_hash) {
            set.remove(hash);
            if set.is_empty() {
                self.orphans_by_parent.remove(&v.parent_hash);
            }
        }
        release(&mut self.orphans_per_peer, o.from);
        Some(o)
    }

    /// Drops an orphan that was not placed: a funding vote's hash stays
    /// uncertain on its object (D76). Its object unknown, another signal's
    /// is left to the object's vote sync (D85).
    fn lose_orphan(&mut self, hash: &[u8; 32]) {
        if let Some(o) = self.remove_orphan(hash)
            && o.vote.vote.signal == SIGNAL_FUNDING
        {
            let v = &o.vote.vote;
            self.note_lost(
                v.parent_hash,
                v.masternode_outpoint,
                o.vote.key_id,
                o.vote.hash,
                o.vote.outcome,
                v.time,
            );
        }
    }

    /// Whether an `orphan_order` entry is still the orphan's own.
    fn live_entry(&self, at: i64, hash: &[u8; 32]) -> bool {
        self.orphans.get(hash).is_some_and(|o| o.at == at)
    }

    /// Drops orphans older than [`ORPHAN_EXPIRY_SECS`].
    pub fn expire_orphans(&mut self, now: i64) {
        while let Some(&(at, h)) = self.orphan_order.front() {
            if !self.live_entry(at, &h) {
                self.orphan_order.pop_front();
            } else if at + ORPHAN_EXPIRY_SECS < now {
                self.orphan_order.pop_front();
                self.lose_orphan(&h);
            } else {
                break;
            }
        }
    }

    fn evict_oldest_orphan(&mut self) {
        while let Some((at, h)) = self.orphan_order.pop_front() {
            if self.live_entry(at, &h) {
                self.lose_orphan(&h);
                return;
            }
        }
    }

    /// Drops the remembered verdicts of unkept vote copies.
    fn forget_dismissed(&mut self) {
        self.dismissed.clear();
        self.dismissed_order.clear();
    }

    /// Sets the masternodes of the tip list, PoSe-banned ones included, and
    /// drops the votes and orphans whose key no longer belongs to one (Core
    /// `RemoveInvalidVotes`). Dropped votes become unseen, so a newer one
    /// can be fetched again.
    pub fn set_masternode_list(&mut self, entries: &[ListEntry]) {
        // A key's limit and resolution follow the list (D62).
        self.forget_dismissed();
        let mut keys: HashMap<[u8; 20], KeyWeights> = HashMap::new();
        let mut valid_keys = HashSet::new();
        let mut valid_weight = 0u32;
        for e in entries {
            keys.entry(e.voting_key_id)
                .and_modify(|k| k.add(e.weight))
                .or_insert_with(|| KeyWeights::one(e.weight));
            // Revoked entries are banned, so `None` never counts here.
            if e.valid {
                valid_weight = valid_weight.saturating_add(e.weight.unwrap_or(1));
                valid_keys.insert(e.voting_key_id);
            }
        }
        self.keys = keys;
        self.valid_weight = valid_weight;
        self.list_size = entries.len() as u32;
        // A removed copy's key counts as valid by the list it was stored
        // under (D76).
        self.drop_unbacked_votes();
        self.valid_keys = valid_keys;
        self.place_suspects();
    }

    /// Sets the outpoints the wallet resolved to masternodes (MG-03); their
    /// votes are checked against that masternode's key and counted exactly.
    pub fn set_resolved(&mut self, resolved: HashMap<OutPoint, ResolvedMasternode>) {
        // A resolved outpoint is not limited (D11): its verdicts may change.
        self.forget_dismissed();
        let previous = std::mem::replace(&mut self.resolved, resolved);
        // A masternode whose voting key changed (ProUpRegTx): Core drops
        // the votes its old key signed (`RemoveInvalidVotes`), and they were
        // checked against that key, so they are no copies to fetch again.
        let rekeyed: HashSet<(OutPoint, [u8; 20])> = previous
            .iter()
            .filter(|(o, old)| {
                self.resolved
                    .get(*o)
                    .is_some_and(|new| new.voting_key_id != old.voting_key_id)
            })
            .map(|(o, old)| (*o, old.voting_key_id))
            .collect();
        // A copy re-signed by another key has the honest vote's hash, so it
        // kept the honest copy out: drop it and fetch the hash again. Until
        // the honest copy lands, the vote stays uncertain (D72).
        for (object, m) in &self.votes {
            for ((outpoint, key), v) in m {
                let Some(r) = self.resolved.get(outpoint) else {
                    continue;
                };
                if &r.voting_key_id == key || rekeyed.contains(&(*outpoint, *key)) {
                    continue;
                }
                self.refetch.push(v.vote_hash);
                // An honest vote newer than the copy supersedes it.
                if m.get(&(*outpoint, r.voting_key_id))
                    .is_none_or(|honest| honest.time <= v.time)
                {
                    let a = Awaited {
                        hash: v.vote_hash,
                        outcome: v.outcome,
                        time: v.time,
                        key: r.voting_key_id,
                    };
                    self.uncounted
                        .entry(*object)
                        .or_default()
                        .await_copy(*outpoint, a);
                }
            }
        }
        self.drop_unbacked_votes();
        self.drop_changed_operator_votes(&previous);
        // Lost votes its masternode's stored vote is newer than (D77).
        for (object, u) in &mut self.uncounted {
            let outpoints: Vec<OutPoint> = u.lost.keys().copied().collect();
            for outpoint in outpoints {
                let newest = self.resolved.get(&outpoint).and_then(|r| {
                    self.votes
                        .get(object)
                        .and_then(|m| m.get(&(outpoint, r.voting_key_id)))
                });
                if let Some(v) = newest {
                    u.supersede_lost(&outpoint, v.time);
                }
            }
        }
        self.uncounted.retain(|_, u| !u.is_empty());
        let mut per_key: HashMap<([u8; 32], [u8; 20]), u32> = HashMap::new();
        for (object, m) in &self.votes {
            for (outpoint, key) in m.keys() {
                if !self.resolved.contains_key(outpoint) {
                    *per_key.entry((*object, *key)).or_default() += 1;
                }
            }
        }
        self.per_key = per_key;
    }

    /// The votes to fetch again since the last call (D64).
    pub fn take_refetch(&mut self) -> Vec<[u8; 32]> {
        std::mem::take(&mut self.refetch)
    }

    fn key_ok(&self, outpoint: &OutPoint, key: &[u8; 20]) -> Result<(), VoteRejection> {
        check_key(&self.resolved, &self.keys, outpoint, key)
    }

    /// How many masternodes of the tip list hold `key`.
    fn holders(&self, key: &[u8; 20]) -> u32 {
        self.keys.get(key).map_or(0, |k| k.count)
    }

    fn drop_unbacked_votes(&mut self) {
        let mut dropped = Vec::new();
        for (object, per_object) in &self.votes {
            for (outpoint, key) in per_object.keys() {
                if self.key_ok(outpoint, key).is_err() {
                    dropped.push((*object, *outpoint, *key));
                }
            }
        }
        for slot in dropped {
            // A wrong-key copy of a resolved outpoint is awaited (D72); an
            // unresolved one whose key left the list is lost (D76).
            if let Some(v) = self.remove_vote(&slot)
                && !self.resolved.contains_key(&v.outpoint)
            {
                self.note_lost(slot.0, v.outpoint, slot.2, v.vote_hash, v.outcome, v.time);
            }
        }
        let stale: Vec<[u8; 32]> = self
            .orphans
            .iter()
            .filter(|(_, o)| {
                self.key_ok(&o.vote.vote.masternode_outpoint, &o.vote.key_id)
                    .is_err()
            })
            .map(|(h, _)| *h)
            .collect();
        for h in stale {
            self.lose_orphan(&h);
        }
        // Votes no key of the list could count are no uncertainty.
        let keys = &self.keys;
        let resolved = &self.resolved;
        self.uncounted.retain(|_, u| {
            u.refused.retain(|(key, _), r| {
                let keep = keys.contains_key(key);
                if !keep {
                    u.held -= r.hashes.len();
                }
                keep
            });
            u.awaited.retain(|outpoint, list| {
                list.retain(|a| check_key(resolved, keys, outpoint, &a.key).is_ok());
                !list.is_empty()
            });
            !u.is_empty()
        });
    }

    /// Drops the stored operator votes of outpoints whose masternode left
    /// the list or whose operator key changed, as Core drops them
    /// (`ClearMasternodeVotes`, `RemoveInvalidVotes`); a parked one is tried
    /// under the new key. The parked votes and doubts of an outpoint that is
    /// no masternode's go too: one whose masternode left, and, with every
    /// listed masternode resolved, any outpoint not resolved (Core: unknown
    /// masternode) (D89).
    fn drop_changed_operator_votes(&mut self, previous: &HashMap<OutPoint, ResolvedMasternode>) {
        let all_resolved = self.all_resolved();
        let resolved = &self.resolved;
        // A key compares as Core's does: the same key re-encoded (a version-1
        // entry moved to version 2) is no change (D98).
        let mut changed = HashSet::new();
        let mut reencoded = HashMap::new();
        for (o, old) in previous {
            match resolved.get(o) {
                Some(new) if new.operator_key == old.operator_key => {}
                Some(new) if same_operator_key(&new.operator_key, &old.operator_key) => {
                    reencoded.insert(*o, old.operator_key);
                }
                _ => {
                    changed.insert(*o);
                }
            }
        }
        let dropped: Vec<([u8; 32], SignalSlot)> = self
            .signal_votes
            .iter()
            .flat_map(|(h, m)| {
                m.keys()
                    .filter(|(_, o)| changed.contains(o))
                    .map(move |slot| (*h, *slot))
            })
            .collect();
        // A vote that failed under a key now re-encoded is not tried again.
        for p in self.parked.values_mut() {
            let o = p.vote.vote.masternode_outpoint;
            if p.failed_under.is_some() && reencoded.get(&o) == p.failed_under.as_ref() {
                p.failed_under = resolved.get(&o).map(|r| r.operator_key);
            }
        }
        let known =
            |o: &OutPoint| resolved.contains_key(o) || !(all_resolved || previous.contains_key(o));
        let mut gone = 0;
        self.doubts.retain(|_, d| {
            let before = d.len();
            d.retain(|o, _| known(o));
            gone += before - d.len();
            !d.is_empty()
        });
        self.doubt_count -= gone;
        let stale: Vec<[u8; 32]> = self
            .parked
            .iter()
            .filter(|(_, p)| !known(&p.vote.vote.masternode_outpoint))
            .map(|(c, _)| *c)
            .collect();
        for (h, slot) in dropped {
            self.remove_signal_vote(&h, &slot);
        }
        for c in stale {
            self.unpark(&c);
        }
    }

    /// Keeps a removed copy's vote, of `key` at `time`, as uncertainty on
    /// its object until a copy of it is stored, its masternode's newer vote
    /// is, or the object goes (D76, D77), and asks for it again if the
    /// object is stored.
    fn note_lost(
        &mut self,
        parent: [u8; 32],
        outpoint: OutPoint,
        key: [u8; 20],
        hash: [u8; 32],
        outcome: VoteOutcome,
        time: i64,
    ) {
        let max = self.max_refused;
        let u = self.uncounted.entry(parent).or_default();
        if u.lost_past.contains(&outcome)
            || u.lost
                .get(&outpoint)
                .is_some_and(|l| l.iter().any(|l| l.hash == hash))
        {
            return;
        }
        if u.held >= max {
            // An object not stored is vote-synced when it arrives; past the
            // bound, its lost votes are left to that sync.
            if self.objects.contains_key(&parent) {
                u.lost_past.insert(outcome);
            }
            return;
        }
        u.lost.entry(outpoint).or_default().push(Lost {
            hash,
            outcome,
            time,
            valid: self.valid_keys.contains(&key),
        });
        u.held += 1;
        if self.objects.contains_key(&parent) {
            self.refetch.push(hash);
            return;
        }
        self.unstored_lost.push_back((parent, outpoint, hash));
        // Past twice the bound, stale entries go, then the oldest live ones
        // down to the bound.
        let max = self.max_unstored_lost;
        if self.unstored_lost.len() > 2 * max {
            let live: VecDeque<_> = std::mem::take(&mut self.unstored_lost)
                .into_iter()
                .filter(|(p, op, h)| self.unstored_lost_live(p, op, h))
                .collect();
            self.unstored_lost = live;
            while self.unstored_lost.len() > max {
                let Some((p, op, h)) = self.unstored_lost.pop_front() else {
                    break;
                };
                self.forget_lost(&p, &op, &h);
            }
        }
    }

    /// Whether an `unstored_lost` entry still stands for a held vote of an
    /// object the store does not hold.
    fn unstored_lost_live(&self, parent: &[u8; 32], outpoint: &OutPoint, hash: &[u8; 32]) -> bool {
        !self.objects.contains_key(parent)
            && self
                .uncounted
                .get(parent)
                .and_then(|u| u.lost.get(outpoint))
                .is_some_and(|l| l.iter().any(|l| &l.hash == hash))
    }

    /// Drops the held lost vote `hash` of `parent` at `outpoint`.
    fn forget_lost(&mut self, parent: &[u8; 32], outpoint: &OutPoint, hash: &[u8; 32]) {
        if let Some(u) = self.uncounted.get_mut(parent) {
            u.drop_lost(outpoint, hash);
            if u.is_empty() {
                self.uncounted.remove(parent);
            }
        }
    }

    /// Asks again for the awaited and lost votes of a stored `object` (D72,
    /// D76).
    fn refetch_lost(&mut self, object: &[u8; 32]) {
        if let Some(u) = self.uncounted.get(object) {
            let awaited = u.awaited.values().flatten().map(|a| a.hash);
            let lost = u.lost.values().flatten().map(|l| l.hash);
            self.refetch.extend(awaited.chain(lost));
        }
    }

    /// Asks again for every awaited and lost vote of a stored object: a
    /// run's peers may have it where the last run's had not, or the last
    /// run's budget left it (D76, D77). In hash order from where the last
    /// pass left off, so a run's budget cannot keep a hash waiting past
    /// a turn of the whole set (D79).
    pub fn requeue_lost(&mut self) {
        let mut ring: Vec<[u8; 32]> = self
            .uncounted
            .iter()
            .filter(|(h, _)| self.objects.contains_key(*h))
            .flat_map(|(_, u)| {
                let awaited = u.awaited.values().flatten().map(|a| a.hash);
                awaited.chain(u.lost.values().flatten().map(|l| l.hash))
            })
            .collect();
        ring.sort_unstable();
        ring.dedup();
        if let Some(from) = self.refetch_from {
            let start = ring.partition_point(|h| *h < from);
            ring.rotate_left(start);
        }
        self.refetch = ring;
        self.refetch_deferred = false;
    }

    /// Notes `hash` as the first a run left unasked, its budget spent or no
    /// peer connected: the next [`Self::requeue_lost`] starts there (D79).
    pub fn defer_refetch(&mut self, hash: [u8; 32]) {
        if !self.refetch_deferred {
            self.refetch_from = Some(hash);
            self.refetch_deferred = true;
        }
    }

    /// Keeps a vote the per-key cap refused as uncertainty on its object:
    /// it may be a masternode's honest vote kept out by copies (D71).
    fn note_refused(
        &mut self,
        parent: [u8; 32],
        key: [u8; 20],
        outcome: VoteOutcome,
        hash: [u8; 32],
    ) {
        let n = self.holders(&key) as usize;
        let max = self.max_refused;
        let u = self.uncounted.entry(parent).or_default();
        let r = u.refused.entry((key, outcome)).or_default();
        if r.saturated || r.hashes.contains(&hash) {
            return;
        }
        if r.hashes.len() >= n || u.held >= max {
            u.held -= r.hashes.len();
            r.hashes = HashSet::new();
            r.saturated = true;
        } else {
            r.hashes.insert(hash);
            u.held += 1;
        }
    }

    /// Settles the uncertainty a vote stored at (`parent`, `outpoint`,
    /// `key`) resolves: its own refused, awaited or lost hash, and awaited
    /// votes of that masternode it supersedes (D71, D72, D76).
    fn settle_uncounted(&mut self, parent: &[u8; 32], v: &CurrentVote) {
        let Some(u) = self.uncounted.get_mut(parent) else {
            return;
        };
        if let Some(r) = u.refused.get_mut(&(v.key_id, v.outcome))
            && r.hashes.remove(&v.vote_hash)
        {
            u.held -= 1;
            if r.hashes.is_empty() && !r.saturated {
                u.refused.remove(&(v.key_id, v.outcome));
            }
        }
        if let Some(list) = u.awaited.get_mut(&v.outpoint) {
            list.retain(|a| a.key != v.key_id || (a.hash != v.vote_hash && a.time >= v.time));
            if list.is_empty() {
                u.awaited.remove(&v.outpoint);
            }
        }
        // Any copy of a lost vote, stored, counts for it (D64, D76); its
        // masternode's newer vote supersedes it. An unresolved outpoint's
        // masternode key is not known, so no other vote does (D77).
        u.drop_lost(&v.outpoint, &v.vote_hash);
        if self
            .resolved
            .get(&v.outpoint)
            .is_some_and(|r| r.voting_key_id == v.key_id)
        {
            u.supersede_lost(&v.outpoint, v.time);
        }
        if u.is_empty() {
            self.uncounted.remove(parent);
        }
    }

    /// The weight `outpoint`'s votes on `hash` count exactly: its
    /// masternode's, if resolved and no vote of it is awaited (D72) or
    /// lost (D76).
    pub fn exact_weight(&self, hash: &[u8; 32], outpoint: &OutPoint) -> Option<u32> {
        if self
            .uncounted
            .get(hash)
            .is_some_and(|u| u.awaited.contains_key(outpoint) || u.lost.contains_key(outpoint))
        {
            return None;
        }
        self.resolved.get(outpoint).map(|r| r.weight)
    }

    /// `hash`'s ranged tally ([`ranged_tally`]), widened by the votes on it
    /// the store holds no countable copy of: a key's refused votes up to an
    /// evonode's weight each, at most one per masternode holding it (D71);
    /// an awaited vote up to its masternode's weight, its outpoint's other
    /// votes counted as unresolved ones (D72); a lost vote likewise, once
    /// per outpoint, and an outcome whose lost votes are past the bound up
    /// to the whole list's weight (D76).
    pub fn tally(&self, hash: &[u8; 32]) -> RangedTally {
        let mut t = ranged_tally(
            self.votes_on(hash),
            |k| self.key_weights(k),
            |op| self.exact_weight(hash, op),
        );
        let Some(u) = self.uncounted.get(hash) else {
            return t;
        };
        for ((key, outcome), r) in &u.refused {
            let n = self.holders(key);
            let votes = if r.saturated {
                n
            } else {
                n.min(r.hashes.len() as u32)
            };
            t.widen(*outcome, votes.saturating_mul(EVONODE_VOTE_WEIGHT), votes);
        }
        for (outpoint, list) in &u.awaited {
            let w = self
                .resolved
                .get(outpoint)
                .map_or(EVONODE_VOTE_WEIGHT, |r| r.weight);
            for a in list {
                t.widen(a.outcome, w, 1);
            }
        }
        // One masternode per outpoint: its lost votes count once, up to its
        // weight for each of their outcomes (D76).
        for (outpoint, list) in &u.lost {
            let w = self
                .resolved
                .get(outpoint)
                .map_or(EVONODE_VOTE_WEIGHT, |r| r.weight);
            let outcomes: HashSet<VoteOutcome> = list.iter().map(|l| l.outcome).collect();
            for (i, outcome) in outcomes.into_iter().enumerate() {
                t.widen(outcome, w, u32::from(i == 0));
            }
        }
        // Past the bound, any masternode may be one of them.
        for outcome in &u.lost_past {
            t.widen(*outcome, self.valid_weight, 1);
        }
        t
    }

    fn remove_vote(&mut self, (object, outpoint, key): &Slot) -> Option<CurrentVote> {
        let v = self
            .votes
            .get_mut(object)
            .and_then(|m| m.remove(&(*outpoint, *key)))?;
        self.seen_votes.remove(&v.vote_hash);
        self.vote_count -= 1;
        if !self.resolved.contains_key(outpoint)
            && let Some(n) = self.per_key.get_mut(&(*object, *key))
        {
            *n -= 1;
            if *n == 0 {
                self.per_key.remove(&(*object, *key));
            }
        }
        Some(v)
    }

    fn remove_signal_vote(&mut self, object: &[u8; 32], slot: &SignalSlot) -> Option<CurrentVote> {
        let v = self
            .signal_votes
            .get_mut(object)
            .and_then(|m| m.remove(slot))?;
        self.seen_votes.remove(&v.vote_hash);
        self.vote_count -= 1;
        Some(v)
    }

    fn remember_ignored(&mut self, hash: [u8; 32], parent: [u8; 32]) {
        remember(
            &mut self.ignored,
            &mut self.ignored_order,
            MAX_IGNORED_VOTES,
            hash,
            parent,
        );
    }

    fn parent(&self, hash: &[u8; 32], now: i64) -> Parent {
        // A refused parent's votes are ignored as an erased one's are.
        // So are a deleted one's, as Core ignores them (D84).
        if self.erased.contains_key(hash)
            || self.expired.contains_key(hash)
            || self.refused.contains_key(hash)
            || self.deleted.contains_key(hash)
        {
            return Parent::Expired;
        }
        match self.objects.get(hash).map(|o| &o.kind) {
            None => Parent::Unknown,
            Some(ObjectKind::Trigger(_)) => Parent::Trigger,
            Some(ObjectKind::Proposal(p)) if p.end_epoch.is_some_and(|e| e <= now) => {
                Parent::Expired
            }
            Some(ObjectKind::Proposal(_)) => Parent::Proposal,
        }
    }

    /// The checks that need no signature recovery, in Core's order where it
    /// has one (`CGovernanceVote::IsValid`, then the object's state).
    /// Remembers ignored votes. Returns the outcome to tally.
    pub fn precheck(
        &mut self,
        vote: &GovernanceVote,
        now: i64,
    ) -> Result<VoteOutcome, VoteRejection> {
        let hash = vote.hash();
        if self.has_vote(&hash) {
            return Err(VoteRejection::Duplicate);
        }
        if let Some(r) = self.dismissed.get(&copy_digest(&hash, &vote.signature)) {
            return Err(*r);
        }
        if vote.time > now + MAX_TIME_FUTURE_DEVIATION {
            return Err(VoteRejection::TooNew);
        }
        if !(0..=MAX_SIGNAL).contains(&vote.signal)
            || !(0..=MAX_OUTCOME).contains(&vote.outcome)
            || !matches!(vote.signature.len(), COMPACT_SIG_SIZE | BLS_SIG_SIZE)
        {
            return Err(VoteRejection::Malformed);
        }
        let parent = self.parent(&vote.parent_hash, now);
        let outcome = vote.vote_outcome();
        // Core refuses a `NONE` signal (`ProcessVote`, a warning).
        if matches!(parent, Parent::Trigger | Parent::Expired)
            || vote.signal == 0
            || outcome.is_none()
        {
            self.remember_ignored(hash, vote.parent_hash);
            return Err(VoteRejection::Ignored);
        }
        let operator_signal = SentinelSignal::from_code(vote.signal).is_some();
        let bls = vote.signature.len() == BLS_SIG_SIZE;
        match (&parent, operator_signal, bls) {
            // A proposal's other signals take only its masternode's operator
            // signature (`onlyVotingKeyAllowed`, D89), checked against the
            // operator key once the outpoint is resolved.
            (Parent::Proposal, true, true) => {}
            // Its funding votes take only the voting key's.
            (Parent::Proposal, false, true) => return Err(VoteRejection::Malformed),
            // A funding vote, signed by the voting key.
            (_, false, false) => {}
            // A voting-key signature Core refuses for another signal, and
            // relays none: another announcer's copy may be the operator's
            // (D89). Not remembered: the hash leaves the signature out. Or
            // its object has not arrived: an operator signature waits for
            // the object's vote sync, which fetches it again (D58, D89).
            _ => return Err(VoteRejection::Unverifiable),
        }
        Ok(outcome.expect("checked above"))
    }

    /// [`Self::precheck`], [`recover`] and [`Self::add_checked`] in one (the
    /// recovery under the caller's borrow).
    pub fn add_vote(
        &mut self,
        vote: GovernanceVote,
        from: Option<SocketAddr>,
        now: i64,
    ) -> Result<(), VoteRejection> {
        let outcome = self.precheck(&vote, now)?;
        if SentinelSignal::from_code(vote.signal).is_some() {
            let key = self.operator_key(&vote.masternode_outpoint);
            return self.add_operator_vote(OperatorVote::checked(vote, key), from, now);
        }
        let checked = recover(vote, outcome, self.network)?;
        self.add_checked(checked, from, now)
    }

    /// Stores a recovered vote from `from` (`None`: relayed by the wallet
    /// itself) as its (outpoint, key)'s current funding vote, or queues it
    /// until its object arrives. Repeats the precheck: the store may have
    /// changed since.
    pub fn add_checked(
        &mut self,
        v: CheckedVote,
        from: Option<SocketAddr>,
        now: i64,
    ) -> Result<(), VoteRejection> {
        self.precheck(&v.vote, now)?;
        if self.key_ok(&v.vote.masternode_outpoint, &v.key_id)
            == Err(VoteRejection::UnknownVotingKey)
        {
            if self.is_current_proposal(&v.vote.parent_hash, now) {
                self.keep_suspect(v, from, now);
            }
            return Err(VoteRejection::UnknownVotingKey);
        }
        let copy = copy_digest(&v.hash, &v.vote.signature);
        let placed = self.place(v, from, now, false);
        if let Err(
            r @ (VoteRejection::Obsolete | VoteRejection::SameTimestamp | VoteRejection::KeyLimit),
        ) = placed
        {
            remember(
                &mut self.dismissed,
                &mut self.dismissed_order,
                MAX_DISMISSED_VOTES,
                copy,
                r,
            );
        }
        placed
    }

    /// Whether a vote on `parent` from `from` would wait for its object
    /// past the sender's orphan bound: refused before its signature is
    /// recovered, as Core does not check an orphan's (D62).
    pub fn orphan_bound_full(&mut self, parent: &[u8; 32], from: SocketAddr, now: i64) -> bool {
        if self.objects.contains_key(parent) {
            return false;
        }
        self.expire_orphans(now);
        self.at_orphan_bound(&from)
    }

    fn at_orphan_bound(&self, peer: &SocketAddr) -> bool {
        self.orphans_per_peer.get(peer).copied().unwrap_or(0) >= MAX_ORPHANS_PER_PEER
    }

    /// Keeps a vote whose key the list may not hold yet: peers announce a
    /// vote once, so it is placed when a later list holds the key (D43).
    /// Per recovered key, so a forged copy cannot stand in for the real one.
    fn keep_suspect(&mut self, vote: CheckedVote, from: Option<SocketAddr>, at: i64) {
        let slot = (vote.vote.hash(), vote.key_id);
        let from_peer = from.map_or(0, |p| self.suspects_per_peer.get(&p).copied().unwrap_or(0));
        if self.suspects.contains_key(&slot) || from_peer >= MAX_SUSPECTS_PER_PEER {
            return;
        }
        while self.suspects.len() >= MAX_SUSPECT_VOTES {
            let Some(old) = self.suspect_order.pop_front() else {
                break;
            };
            self.remove_suspect(&old);
        }
        if let Some(p) = from {
            *self.suspects_per_peer.entry(p).or_default() += 1;
        }
        self.suspects.insert(slot, Orphan { vote, from, at });
        self.suspect_order.push_back(slot);
        // Entries placed or expired leave stale order slots; compact them.
        if self.suspect_order.len() > 2 * MAX_SUSPECT_VOTES {
            let suspects = &self.suspects;
            self.suspect_order.retain(|s| suspects.contains_key(s));
        }
    }

    fn remove_suspect(&mut self, slot: &([u8; 32], [u8; 20])) -> Option<Orphan> {
        let o = self.suspects.remove(slot)?;
        release(&mut self.suspects_per_peer, o.from);
        Some(o)
    }

    /// Places the kept votes whose key the list now holds.
    fn place_suspects(&mut self) {
        let ready: Vec<_> = self
            .suspects
            .iter()
            .filter(|(_, o)| self.keys.contains_key(&o.vote.key_id))
            .map(|(slot, _)| *slot)
            .collect();
        for slot in ready {
            if let Some(o) = self.remove_suspect(&slot) {
                let _ = self.place(o.vote, o.from, o.at, false);
            }
        }
    }

    /// A funding vote the wallet relays for a caller (Core `voteraw`), with
    /// Core's checks in its order: the signature, the masternode (here its
    /// key: the list carries no collateral, D31), the time, then the
    /// object's (duplicate, expired, obsolete, same timestamp, the hourly
    /// update limit), then the per-key limit (D11).
    pub fn add_own_vote(&mut self, vote: GovernanceVote, now: i64) -> Result<(), VoteRejection> {
        let outcome = vote.vote_outcome().ok_or(VoteRejection::Malformed)?;
        if vote.signature.len() != COMPACT_SIG_SIZE {
            return Err(VoteRejection::BadSignature);
        }
        let checked = recover(vote, outcome, self.network)?;
        self.key_ok(&checked.vote.masternode_outpoint, &checked.key_id)?;
        if !self
            .resolved
            .contains_key(&checked.vote.masternode_outpoint)
            && !self.valid_keys.contains(&checked.key_id)
        {
            return Err(VoteRejection::Banned);
        }
        if checked.vote.time > now + MAX_TIME_FUTURE_DEVIATION {
            return Err(VoteRejection::TooNew);
        }
        self.place(checked, None, now, true)
    }

    fn place(
        &mut self,
        v: CheckedVote,
        from: Option<SocketAddr>,
        now: i64,
        rate_checked: bool,
    ) -> Result<(), VoteRejection> {
        let outcome = self.precheck(&v.vote, now)?;
        let (parent, outpoint, key) = (v.vote.parent_hash, v.vote.masternode_outpoint, v.key_id);
        let current = self
            .votes
            .get(&parent)
            .and_then(|m| m.get(&(outpoint, key)));
        self.check_slot(&v, current, rate_checked, now)?;
        self.key_ok(&outpoint, &key)?;
        let resolved = self.resolved.contains_key(&outpoint);
        if current.is_none() && !resolved {
            let n = self.holders(&key);
            let used = self.per_key.get(&(parent, key)).copied().unwrap_or(0);
            if used >= 2 * n + 2 {
                if !rate_checked {
                    self.note_refused(parent, key, outcome, v.hash);
                }
                return Err(VoteRejection::KeyLimit);
            }
        }
        if !self.objects.contains_key(&parent) {
            return Err(self.queue_orphan(v, from, now));
        }
        // A newer vote in an unresolved slot may be the slot key's holder
        // replacing a copy that stood for another masternode's vote (D76).
        let replaced = self
            .remove_vote(&(parent, outpoint, key))
            .filter(|_| !resolved);
        let stored = CurrentVote {
            outpoint,
            outcome,
            time: v.vote.time,
            key_id: key,
            vote_hash: v.hash,
        };
        self.settle_uncounted(&parent, &stored);
        self.votes
            .entry(parent)
            .or_default()
            .insert((outpoint, key), stored);
        if !resolved {
            *self.per_key.entry((parent, key)).or_default() += 1;
        }
        self.vote_count += 1;
        self.seen_votes.insert(v.hash, parent);
        if let Some(c) = replaced {
            self.note_lost(parent, outpoint, key, c.vote_hash, c.outcome, c.time);
        }
        Ok(())
    }

    /// Core's checks of `v` against its slot's current vote and the one
    /// waiting there for the object: an older vote is obsolete, of two of
    /// the same time Core keeps the higher outcome, and the wallet's own
    /// may not replace one less than an hour old.
    fn check_slot(
        &self,
        v: &CheckedVote,
        current: Option<&CurrentVote>,
        rate_checked: bool,
        now: i64,
    ) -> Result<(), VoteRejection> {
        let replaces = |t: i64, o: VoteOutcome| replaces(v.vote.time, v.outcome, t, o);
        if let Some(c) = current {
            replaces(c.time, c.outcome)?;
            // Core's last update is when the node accepted the current
            // vote; its own time stands in for it (D37).
            if rate_checked && c.time > now - VOTE_UPDATE_MIN_SECS {
                return Err(VoteRejection::TooOften);
            }
        }
        let vote = &v.vote;
        let slot = (
            vote.parent_hash,
            vote.masternode_outpoint,
            v.key_id,
            vote.signal,
        );
        if let Some(w) = self
            .orphan_slots
            .get(&slot)
            .and_then(|h| self.orphans.get(h))
        {
            replaces(w.vote.vote.time, w.vote.outcome)?;
        }
        Ok(())
    }

    /// The operator key to check `outpoint`'s operator votes against, once
    /// the wallet resolved it (D89).
    pub fn operator_key(&self, outpoint: &OutPoint) -> Option<[u8; 48]> {
        self.resolved.get(outpoint).map(|r| r.operator_key)
    }

    /// Stores an operator vote the caller checked (D89) as its (outpoint,
    /// signal)'s current vote, with Core's checks against that slot. One
    /// whose outpoint is not resolved, or that was checked under another
    /// key than its masternode's now, is parked and held: `Parked`. One that
    /// failed under its masternode's key is parked until that key changes
    /// (the wallet's list may lag the sender's) but not held:
    /// `Unverifiable`, so another announcer's copy is asked for. A `delete`
    /// NO the wallet misses is a doubt on its proposal (D85), asked for
    /// again: one held parked that fails, or one refused for its sender's
    /// bound (perhaps its only announcer's copy).
    pub fn add_operator_vote(
        &mut self,
        v: OperatorVote,
        from: Option<SocketAddr>,
        now: i64,
    ) -> Result<(), VoteRejection> {
        let outcome = self.precheck(&v.vote, now)?;
        let Some(signal) = SentinelSignal::from_code(v.vote.signal) else {
            return Err(VoteRejection::Malformed);
        };
        let outpoint = v.vote.masternode_outpoint;
        let resolved = self.resolved.get(&outpoint).copied();
        match (resolved, v.checked) {
            (Some(r), Some((key, true))) if same_operator_key(&key, &r.operator_key) => {
                self.place_signal(&v.vote, outcome, signal, &r)
            }
            (Some(r), Some((key, false))) if same_operator_key(&key, &r.operator_key) => {
                let key = r.operator_key;
                if v.held {
                    self.lose_held(&v.vote);
                }
                self.park(v, Some(key), from);
                Err(VoteRejection::Unverifiable)
            }
            // With every listed masternode resolved, an unknown outpoint
            // is no masternode's (Core: unknown masternode).
            (None, _) if self.all_resolved() => Err(VoteRejection::Unverifiable),
            _ => {
                let vote = v.vote.clone();
                if self.park(v, None, from) {
                    Err(VoteRejection::Parked)
                } else {
                    // Its sender's bound is full: perhaps its only
                    // announcer's copy, lost as one held that fails.
                    self.lose_held(&vote);
                    Err(VoteRejection::Unverifiable)
                }
            }
        }
    }

    /// An operator vote the wallet could not keep and may get from no other
    /// announcer (held parked, or refused for its sender's bound): asked
    /// for again, and a `delete` NO is a doubt on its proposal until then
    /// (D85).
    fn lose_held(&mut self, vote: &GovernanceVote) {
        if is_delete_no(vote) {
            self.doubt(vote.parent_hash, vote.masternode_outpoint, vote.time);
        }
        self.refetch.push(vote.hash());
    }

    /// Whether every masternode of the list is resolved.
    fn all_resolved(&self) -> bool {
        self.list_size > 0 && self.resolved.len() >= self.list_size as usize
    }

    /// Up to `max` parked votes, oldest first, whose outpoint now has an
    /// operator key they were not tried under, taken out: the caller checks
    /// each against [`Self::operator_key`] and hands it back to
    /// [`Self::add_operator_vote`] with the sender it came from (D89).
    pub fn take_parked_ready(&mut self, max: usize) -> Vec<(OperatorVote, Option<SocketAddr>)> {
        let ready: Vec<[u8; 32]> = self
            .parked_order
            .iter()
            .filter(|c| {
                self.parked.get(*c).is_some_and(|p| {
                    self.resolved
                        .get(&p.vote.vote.masternode_outpoint)
                        .is_some_and(|r| p.failed_under != Some(r.operator_key))
                })
            })
            .take(max)
            .copied()
            .collect();
        ready
            .iter()
            .filter_map(|c| self.unpark(c))
            .map(|p| (p.vote, p.from))
            .collect()
    }

    /// Parks an operator vote, held unless it `failed_under` its
    /// masternode's key; `false` when its sender's bound is full. The oldest
    /// goes past [`MAX_PARKED_VOTES`]: one held so is lost (D85).
    fn park(
        &mut self,
        mut v: OperatorVote,
        failed_under: Option<[u8; 48]>,
        from: Option<SocketAddr>,
    ) -> bool {
        let held = failed_under.is_none();
        let copy = copy_digest(&v.vote.hash(), &v.vote.signature);
        if let Some(p) = self.parked.get_mut(&copy) {
            p.failed_under = failed_under;
            p.vote.held |= held;
            return true;
        }
        if let Some(peer) = from
            && self.parked_per_peer.get(&peer).copied().unwrap_or(0) >= MAX_PARKED_PER_PEER
        {
            return false;
        }
        while self.parked.len() >= self.max_parked {
            let Some(old) = self.parked_order.pop_front() else {
                break;
            };
            if let Some(p) = self.unpark(&old)
                && p.vote.held
            {
                self.lose_held(&p.vote.vote);
            }
        }
        if let Some(peer) = from {
            *self.parked_per_peer.entry(peer).or_default() += 1;
        }
        // Not always the vote's own `held`: one held that failed under its
        // masternode's key is parked unheld.
        (v.checked, v.held) = (None, held);
        self.parked.insert(
            copy,
            Parked {
                vote: v,
                failed_under,
                from,
            },
        );
        self.parked_order.push_back(copy);
        if self.parked_order.len() > 2 * self.parked.len() + 1024 {
            let parked = &self.parked;
            self.parked_order.retain(|c| parked.contains_key(c));
        }
        true
    }

    fn unpark(&mut self, copy: &[u8; 32]) -> Option<Parked> {
        let p = self.parked.remove(copy)?;
        release(&mut self.parked_per_peer, p.from);
        Some(p)
    }

    /// Notes a `delete` NO of `outpoint` on `object`, timed `time`, that the
    /// sync held but the wallet could not check: the proposal is not marked
    /// until a checked `delete` vote of that outpoint as new is stored, or
    /// the outpoint is no masternode's (D85).
    /// Past [`MAX_DOUBTS_PER_PROPOSAL`] outpoints on the proposal, or
    /// [`MAX_DOUBTS`] in all, the proposal is doubted as a whole instead,
    /// until it leaves: the same refusal to mark, in bounded memory.
    fn doubt(&mut self, object: [u8; 32], outpoint: OutPoint, time: i64) {
        if !self.objects.contains_key(&object) || self.doubted.contains(&object) {
            return;
        }
        let d = self.doubts.entry(object).or_default();
        if let Some(t) = d.get_mut(&outpoint) {
            *t = (*t).max(time);
        } else if d.len() < MAX_DOUBTS_PER_PROPOSAL && self.doubt_count < MAX_DOUBTS {
            d.insert(outpoint, time);
            self.doubt_count += 1;
        } else {
            self.forget_doubts(&object);
            self.doubted.insert(object);
        }
    }

    /// Drops the proposal's doubted outpoints.
    fn forget_doubts(&mut self, object: &[u8; 32]) {
        if let Some(d) = self.doubts.remove(object) {
            self.doubt_count -= d.len();
        }
    }

    /// Stores a checked operator vote in its (outpoint, signal) slot, with
    /// Core's order against the current one (D82).
    fn place_signal(
        &mut self,
        vote: &GovernanceVote,
        outcome: VoteOutcome,
        signal: SentinelSignal,
        r: &ResolvedMasternode,
    ) -> Result<(), VoteRejection> {
        let (parent, outpoint) = (vote.parent_hash, vote.masternode_outpoint);
        let slot = (signal, outpoint);
        if let Some(c) = self.signal_votes.get(&parent).and_then(|m| m.get(&slot)) {
            replaces(vote.time, outcome, c.time, c.outcome)?;
        }
        self.remove_signal_vote(&parent, &slot);
        let hash = vote.hash();
        let stored = CurrentVote {
            outpoint,
            outcome,
            time: vote.time,
            key_id: r.voting_key_id,
            vote_hash: hash,
        };
        self.signal_votes
            .entry(parent)
            .or_default()
            .insert(slot, stored);
        self.vote_count += 1;
        self.seen_votes.insert(hash, parent);
        // The doubted NO is this vote or one it replaces.
        if signal == SentinelSignal::Delete
            && let Some(d) = self.doubts.get_mut(&parent)
        {
            let before = d.len();
            d.retain(|o, t| *o != outpoint || *t > vote.time);
            self.doubt_count -= before - d.len();
            if d.is_empty() {
                self.doubts.remove(&parent);
            }
        }
        Ok(())
    }

    fn queue_orphan(
        &mut self,
        v: CheckedVote,
        from: Option<SocketAddr>,
        now: i64,
    ) -> VoteRejection {
        self.expire_orphans(now);
        if let Some(peer) = from
            && self.at_orphan_bound(&peer)
        {
            return VoteRejection::Orphan;
        }
        let parent = v.vote.parent_hash;
        let slot = (parent, v.vote.masternode_outpoint, v.key_id, v.vote.signal);
        if let Some(older) = self.orphan_slots.get(&slot).copied() {
            self.lose_orphan(&older);
        }
        if self.orphans.len() >= MAX_ORPHAN_VOTES {
            self.evict_oldest_orphan();
        }
        if let Some(peer) = from {
            *self.orphans_per_peer.entry(peer).or_default() += 1;
        }
        let hash = v.hash;
        self.orphan_slots.insert(slot, hash);
        self.orphans_by_parent
            .entry(parent)
            .or_default()
            .insert(hash);
        self.orphan_order.push_back((now, hash));
        self.orphans.insert(
            hash,
            Orphan {
                vote: v,
                from,
                at: now,
            },
        );
        if self.orphan_order.len() > 2 * self.orphans.len() + 1024 {
            let order = std::mem::take(&mut self.orphan_order);
            self.orphan_order = order
                .into_iter()
                .filter(|(at, h)| self.live_entry(*at, h))
                .collect();
        }
        VoteRejection::Orphan
    }

    /// The highest superblock height ≤ `tip` paid by a confirmed trigger
    /// that lists `hash_hex` (node `getProposalFundedHeight` over Core's
    /// active triggers). A trigger at or below the tip is taken as
    /// executed: Core keeps those for a cycle (`CSuperblock::IsExpired`;
    /// MG-02 D17).
    pub fn funded_height(&self, hash_hex: &str, tip: u32) -> Option<u32> {
        let cycle = i64::from(governance_params(self.network).superblock_cycle);
        let tip = i64::from(tip);
        self.objects()
            .filter_map(|o| match &o.kind {
                ObjectKind::Trigger(t) => {
                    let h = i64::from(t.event_block_height);
                    (h >= 0
                        && h <= tip
                        && tip <= h + cycle
                        && t.proposal_hashes.iter().any(|x| x == hash_hex))
                    .then_some(h as u32)
                }
                ObjectKind::Proposal(_) => None,
            })
            .max()
    }

    /// The confirmed proposals, for the list.
    pub fn proposals(&self) -> impl Iterator<Item = (&StoredObject, &ProposalData)> {
        self.objects().filter_map(|o| match &o.kind {
            ObjectKind::Proposal(p) => Some((o, p)),
            ObjectKind::Trigger(_) => None,
        })
    }

    /// Hashes of the confirmed proposals whose end epoch is after `now`,
    /// not marked deleted (the ones whose votes the sync downloads; Core's
    /// `FetchGovernanceObjectVotes` skips deleted ones, D84).
    pub fn current_proposals(&self, now: i64) -> Vec<[u8; 32]> {
        let mut out: Vec<[u8; 32]> = self
            .proposals()
            .map(|(o, _)| o.object.hash())
            .filter(|h| self.is_current_proposal(h, now))
            .collect();
        out.sort();
        out
    }

    /// Whether `hash` is a confirmed proposal whose end epoch is after
    /// `now`, not marked deleted.
    pub fn is_current_proposal(&self, hash: &[u8; 32], now: i64) -> bool {
        !self.deleted.contains_key(hash)
            && matches!(
                self.object(hash).map(|o| &o.kind),
                Some(ObjectKind::Proposal(p)) if p.end_epoch.is_none_or(|e| e > now)
            )
    }
}
