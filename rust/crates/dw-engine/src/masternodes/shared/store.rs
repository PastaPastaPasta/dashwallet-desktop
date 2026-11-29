//! A `shared_mn_sessions` row as the engine reads it (MG-04b §9): the
//! envelope parsed back into dw-protx's `Session`, this wallet's recorded
//! contribution (§4, m-1), and the view whose stage is derived on every read
//! from the row, the wallet's history and its coins (§9.2, D27).

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::OnceLock;

use dashcore::{OutPoint, Txid};
use dw_appdb::SharedSessionRow;
use dw_protx::shared::SpecialTx;
use dw_protx::shared::envelope::EnvelopeError;
use dw_protx::shared::json::Json;
use dw_protx::shared::netinfo::parse_core_service;
use dw_protx::shared::session::consent::{FundingMismatch, OwnSide};
use dw_protx::shared::session::funding::{
    decode_frozen, service_entries, verify_consent_signature,
};
use dw_protx::shared::session::merge::Refusal;
use dw_protx::shared::session::{
    Change, Contribution, Input, Session, Share, Stage, is_session_id,
};
use key_wallet::transaction_checking::TransactionContext;
use serde::{Deserialize, Serialize};

use super::super::MasternodesError;
use super::super::protx::ops::{FinalBeats, ProvisionalBeats};
use super::super::shared_records::{
    DeadReason, KeyBase, ShareRow, ShareTermsView, SharedKind, SharedNext, SharedRole,
    SharedSession, SharedStage, SharedWarning, UnreadableSession,
};
use super::{key_change, together};
use crate::EngineError;
use crate::history::TxEntry;

/// `nSequence` of every input the wallet contributes (D16).
pub(crate) const FINAL_SEQUENCE: u32 = u32::MAX;

/// This wallet's side of a session as it recorded it at `start_shared` or
/// `join_shared` (§4, m-1): its row, its reserved inputs and their total
/// `I`, its change `C`, and the coordinator's fee. The base of every later
/// consent and funding check; never re-selected (D17) except by the
/// coordinator's draft-only `set_shared_fee` (D33). The `contribution`
/// column's JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Recorded {
    pub share_index: usize,
    /// The keychain owner key index 0–19 of the share (D10).
    pub owner_index: u32,
    pub label: String,
    pub amount: u64,
    pub owner_address: String,
    pub refund_address: String,
    /// `""`: rewards go to the refund address.
    pub reward_address: String,
    /// `"txid:vout"`, in the contribution's order.
    pub inputs: Vec<String>,
    pub input_total: u64,
    pub change: Option<RecordedChange>,
    /// The registration fee it pays: the coordinator's (D9).
    pub fee: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RecordedChange {
    pub address: String,
    pub amount: u64,
}

impl Recorded {
    pub fn outpoints(&self) -> Vec<OutPoint> {
        decode_outpoints(&self.inputs)
    }

    pub fn row(&self) -> Share {
        Share {
            label: self.label.clone(),
            amount: self.amount as i64,
            owner_address: self.owner_address.clone(),
            refund_address: self.refund_address.clone(),
            reward_address: self.reward_address.clone(),
        }
    }

    /// The envelope's contribution: the inputs as `Input`s (display txid,
    /// final sequence), the change.
    pub fn contribution(&self) -> Contribution {
        Contribution {
            label: self.label.clone(),
            inputs: self
                .outpoints()
                .iter()
                .map(|o| Input {
                    txid: o.txid.to_string(),
                    vout: o.vout,
                    sequence: FINAL_SEQUENCE,
                })
                .collect(),
            change: self.change.as_ref().map(|c| Change {
                address: c.address.clone(),
                amount: c.amount as i64,
            }),
            change_index: -1,
        }
    }

    pub fn own_side(&self) -> OwnSide {
        OwnSide {
            share_index: self.share_index,
            row: self.row(),
            contribution: self.contribution(),
            input_total: self.input_total,
            fee: self.fee,
        }
    }

    /// `I − C`.
    pub fn debit(&self) -> u64 {
        self.input_total
            .saturating_sub(self.change.as_ref().map_or(0, |c| c.amount))
    }
}

/// The `approved_terms` column: what this wallet last approved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Approved {
    pub terms: ShareTermsView,
    pub consent_hash: String,
}

/// The inputs of the session's own transaction whose signed bytes `row`
/// saved (the registration sent, this wallet's signed copy, or a refused
/// copy marked possibly out), when they parse.
pub(crate) fn signed_inputs(row: &SharedSessionRow) -> Option<Vec<OutPoint>> {
    let tx = SpecialTx::from_bytes(row.signed_tx.as_deref()?).ok()?;
    Some(tx.input.iter().map(|i| i.previous_output).collect())
}

/// The reserved coins whose spend conflicts with the session's own
/// transaction, read from `row`'s columns: with its signed bytes saved,
/// those they spend ([`Loaded::conflict_inputs`]'s rule).
pub(crate) fn conflict_coins(row: &SharedSessionRow) -> Vec<OutPoint> {
    let reserved = reserved_of(row);
    match signed_inputs(row) {
        Some(spent) => reserved.into_iter().filter(|o| spent.contains(o)).collect(),
        None => reserved,
    }
}

/// `"txid:vout"` strings, as `reserved` and [`Recorded::inputs`] hold them.
pub(crate) fn encode_outpoints(outpoints: &[OutPoint]) -> Vec<String> {
    outpoints
        .iter()
        .map(|o| format!("{}:{}", o.txid, o.vout))
        .collect()
}

pub(crate) fn decode_outpoints(items: &[String]) -> Vec<OutPoint> {
    items
        .iter()
        .filter_map(|s| {
            let (txid, vout) = s.rsplit_once(':')?;
            Some(OutPoint {
                txid: Txid::from_str(txid).ok()?,
                vout: vout.parse().ok()?,
            })
        })
        .collect()
}

pub(crate) fn reserved_of(row: &SharedSessionRow) -> Vec<OutPoint> {
    decode_outpoints(&serde_json::from_str::<Vec<String>>(&row.reserved).unwrap_or_default())
}

pub(crate) fn json<T: Serialize>(value: &T) -> Result<String, MasternodesError> {
    serde_json::to_string(value)
        .map_err(|e| EngineError::Internal(format!("encoding a shared session: {e}")).into())
}

/// The `kind` column read back: anything unknown is a registration.
pub(crate) fn kind_of(column: &str) -> SharedKind {
    match column {
        "dissolve_together" => SharedKind::DissolveTogether,
        "key_change" => SharedKind::KeyChange,
        _ => SharedKind::Registration,
    }
}

/// Whether the row's envelope parses as its kind's session (D57).
pub(crate) fn parses(row: &SharedSessionRow, network: dashcore::Network) -> bool {
    let row = row.clone();
    match row.kind.as_str() {
        together::KIND => together::Together::of(row, network).is_ok(),
        key_change::KIND => key_change::KeyChange::of(row, network).is_ok(),
        _ => Loaded::of(row, network).is_ok(),
    }
}

/// `shared_session`'s refusal of a row whose envelope no longer parses.
pub(crate) fn unparsed() -> MasternodesError {
    EngineError::Internal("a stored shared session does not parse".into()).into()
}

/// A row whose envelope no longer parses, listed from its columns (D57).
/// `discardable` is the rule every discard of an unparsed row applies:
/// `may_discard` for registrations and key changes, and together's
/// parse-failure branch, which is the same `out_at` test. `abandonable`
/// is the call's guards before its coin test, which
/// `unreadable_listing` adds with the charge.
pub(crate) fn unreadable_view(row: &SharedSessionRow, chain: &ChainView) -> UnreadableSession {
    let code: String = row.id.chars().take(6).collect();
    let kind = kind_of(&row.kind);
    UnreadableSession {
        id: row.id.clone(),
        code: code.to_ascii_uppercase(),
        kind,
        role: role_of(&row.role),
        discardable: may_discard(row),
        abandonable: row.out_at.is_some()
            && kind != SharedKind::DissolveTogether
            && settled_by_columns(row, chain).is_none()
            && chain.holds_any(&conflict_coins(row)),
        abandon_charge: None,
        reserved: serde_json::from_str::<Vec<String>>(&row.reserved).unwrap_or_default(),
        updated_at: row.updated_at,
    }
}

/// The `role` column read back: anything but `coordinator` is a
/// participant.
pub(crate) fn role_of(column: &str) -> SharedRole {
    match column {
        "coordinator" => SharedRole::Coordinator,
        _ => SharedRole::Participant,
    }
}

/// The stage of a session that may be out (`out_at` set), with nothing of
/// it in a block: the coordinator's hand-off, a participant's Signed
/// Contribution.
pub(crate) fn out_stage(role: SharedRole) -> SharedStage {
    match role {
        SharedRole::Coordinator => SharedStage::Sent,
        SharedRole::Participant => SharedStage::FundingSigned,
    }
}

pub(crate) fn role_name(role: SharedRole) -> &'static str {
    match role {
        SharedRole::Coordinator => "coordinator",
        SharedRole::Participant => "participant",
    }
}

/// The snake-case name `SharedStage{stage}` carries.
pub(crate) fn stage_name(stage: SharedStage) -> &'static str {
    match stage {
        SharedStage::Invited => "invited",
        SharedStage::Draft => "draft",
        SharedStage::Signing => "signing",
        SharedStage::Combined => "combined",
        SharedStage::FundingSigned => "funding_signed",
        SharedStage::Sent => "sent",
        SharedStage::Confirmed { .. } => "confirmed",
        SharedStage::Conflicted => "conflicted",
        SharedStage::Stale => "stale",
        SharedStage::Dead { .. } => "dead",
    }
}

pub(crate) fn stage_refusal(stage: SharedStage) -> MasternodesError {
    MasternodesError::SharedStage {
        stage: stage_name(stage).into(),
    }
}

/// D17's rule for a registration or key-change session: `discard_shared_session`
/// deletes it only while nothing of it may be out, and `SharedSession.discardable`
/// reads this same rule.
pub(crate) fn may_discard(row: &SharedSessionRow) -> bool {
    row.out_at.is_none()
}

pub(crate) fn message_refusal(reason: &str) -> MasternodesError {
    MasternodesError::SharedMessage {
        reason: reason.into(),
        share: None,
    }
}

pub(crate) fn bad_signature(share: Option<u16>) -> MasternodesError {
    MasternodesError::SharedMessage {
        reason: "bad_signature".into(),
        share,
    }
}

pub(crate) fn funding_refusal(reason: &str) -> MasternodesError {
    MasternodesError::SharedFundingMismatch {
        reason: reason.into(),
        needed: None,
    }
}

/// An envelope's refusal (§10): the reason only, never the text.
pub(crate) fn envelope_refusal(e: EnvelopeError) -> MasternodesError {
    match e {
        EnvelopeError::NotShared => message_refusal("not_shared"),
        EnvelopeError::TooLarge => message_refusal("too_large"),
        EnvelopeError::Parse(_) => message_refusal("parse"),
        EnvelopeError::Network => message_refusal("network"),
        EnvelopeError::Labels => message_refusal("labels"),
        EnvelopeError::BadSignature { share } => bad_signature(Some(share)),
    }
}

/// A merge step's refusal: a change to this wallet's own row, contribution
/// or inputs is a consent failure; the rest are the message's.
pub(crate) fn merge_refusal(e: Refusal) -> MasternodesError {
    match e {
        Refusal::OtherSession => message_refusal("other_session"),
        Refusal::TermsChanged => message_refusal("terms_changed"),
        Refusal::Older => message_refusal("older"),
        Refusal::Conflict => message_refusal("conflict"),
        Refusal::RowChanged => funding_refusal("row_changed"),
        Refusal::ContributionChanged => funding_refusal("contribution_changed"),
        Refusal::ForeignInput => funding_refusal("foreign_input"),
        Refusal::BadSignature { share } => bad_signature(Some(share)),
    }
}

pub(crate) fn consent_refusal(e: FundingMismatch) -> MasternodesError {
    funding_refusal(match e {
        FundingMismatch::Template => "template",
        FundingMismatch::TimeLock => "time_lock",
        FundingMismatch::RowChanged => "row_changed",
        FundingMismatch::ContributionChanged => "contribution_changed",
        FundingMismatch::ForeignInput => "foreign_input",
        FundingMismatch::Overdraw => "overdraw",
    })
}

/// A session id: 64 lower-case hex (D28). The refusal repeats nothing.
pub(crate) fn check_session_id(id: &str) -> Result<(), MasternodesError> {
    if is_session_id(id) {
        Ok(())
    } else {
        Err(
            EngineError::InvalidArgument("not a shared session id (64 lower-case hex)".into())
                .into(),
        )
    }
}

/// A stored session, read back.
#[derive(Debug, Clone)]
pub(crate) struct Loaded {
    pub row: SharedSessionRow,
    pub session: Session,
    pub role: SharedRole,
    pub recorded: Option<Recorded>,
    pub approved: Option<Approved>,
}

impl Loaded {
    /// Parses `row`. The stored envelope is the wallet's own rendering, so
    /// a failure is corruption (named without the text).
    pub fn of(row: SharedSessionRow, network: dashcore::Network) -> Result<Self, MasternodesError> {
        let corrupt = || {
            MasternodesError::from(EngineError::Internal(
                "a stored shared session does not parse".into(),
            ))
        };
        let json = Json::read(row.envelope.as_bytes()).ok_or_else(corrupt)?;
        let mut session = Session::from_json(&json, network).map_err(|_| corrupt())?;
        let role = role_of(&row.role);
        let recorded: Option<Recorded> = match &row.contribution {
            Some(c) => Some(serde_json::from_str(c).map_err(|_| corrupt())?),
            None => None,
        };
        let approved = row
            .approved_terms
            .as_deref()
            .and_then(|a| serde_json::from_str(a).ok());
        if let (Some(rec), Some(signed)) = (&recorded, &row.signed_tx) {
            overlay_own_signatures(&mut session, rec, signed);
        }
        Ok(Self {
            row,
            session,
            role,
            recorded,
            approved,
        })
    }

    pub fn own_inputs(&self) -> Vec<OutPoint> {
        self.recorded
            .as_ref()
            .map(Recorded::outpoints)
            .unwrap_or_default()
    }

    /// The own inputs whose spend conflicts with the session's transaction:
    /// with its signed bytes saved, those they spend (a refused copy marked
    /// possibly out may spend fewer than a side restored from an older
    /// backup records, MG-10 §4.4).
    pub fn conflict_inputs(&self) -> Vec<OutPoint> {
        let own = self.own_inputs();
        match signed_inputs(&self.row) {
            Some(spent) => own.into_iter().filter(|o| spent.contains(o)).collect(),
            None => own,
        }
    }

    pub fn out(&self) -> bool {
        self.row.out_at.is_some()
    }

    /// Whether this wallet's consent signature is in the session, and
    /// verifies over the frozen registration.
    pub fn own_approval(&self) -> bool {
        let Some(r) = &self.recorded else {
            return false;
        };
        let index = r.share_index as i32;
        let Some(sig) = self.session.signature_for(index) else {
            return false;
        };
        decode_frozen(&self.session)
            .is_ok_and(|frozen| verify_consent_signature(&frozen, index, &sig.signature))
    }
}

/// A participant's signed copy written by `sign_shared_funding` (out first,
/// then the envelope): a crash between the two writes leaves the envelope
/// without this wallet's scriptSigs, so they are taken from `signed_tx`.
fn overlay_own_signatures(session: &mut Session, rec: &Recorded, signed: &[u8]) {
    if session.stage < Stage::Combined {
        return;
    }
    let (Ok(signed), Ok(mut frozen)) = (SpecialTx::from_bytes(signed), decode_frozen(session))
    else {
        return;
    };
    let own = rec.outpoints();
    let mut changed = false;
    for (input, theirs) in frozen.tx.input.iter_mut().zip(&signed.input) {
        if input.previous_output == theirs.previous_output
            && own.contains(&input.previous_output)
            && input.script_sig.is_empty()
            && !theirs.script_sig.is_empty()
        {
            input.script_sig.clone_from(&theirs.script_sig);
            changed = true;
        }
    }
    if changed {
        session.protx = hex::encode(frozen.tx.to_bytes());
        if frozen.tx.input.iter().all(|i| !i.script_sig.is_empty()) {
            session.stage = session.stage.max(Stage::FundingSigned);
        }
    }
}

/// What the wallet sees of the chain for a session's state (§9.2): its
/// paired history and finality proof ([`FinalBeats`]), unspent coins, and
/// lazily-built provisional conflicts and registration index scanned at most
/// once per listing (#982).
pub(crate) struct ChainView {
    pub beats: FinalBeats,
    pub unspent: HashSet<OutPoint>,
    /// Provisional conflicts ("may still become final"): display/recovery
    /// progress only, never releases.
    seen_conflicted: OnceLock<HashMap<Txid, (u32, dashcore::BlockHash)>>,
    /// Transactions in history indexed by their first input outpoint, built
    /// once per listing and shared across every frozen registration (#982).
    by_first_input: OnceLock<HashMap<OutPoint, Vec<Txid>>>,
    /// The coins this wallet's pending spends hold, an abandon's among them.
    pub pending: HashSet<OutPoint>,
}

impl ChainView {
    pub(crate) fn new(
        beats: FinalBeats,
        unspent: HashSet<OutPoint>,
        pending: HashSet<OutPoint>,
    ) -> Self {
        Self {
            beats,
            unspent,
            seen_conflicted: OnceLock::new(),
            by_first_input: OnceLock::new(),
            pending,
        }
    }

    pub(crate) fn history(&self) -> &HashMap<Txid, TxEntry> {
        self.beats.history()
    }

    pub(crate) fn provisional(&self) -> ProvisionalBeats<'_> {
        self.beats.provisional_with(&self.seen_conflicted)
    }

    /// [`FinalBeats::beaten_height`] of the transaction `txid` spending `inputs`.
    pub(crate) fn beaten(&self, inputs: &[OutPoint], txid: Option<&Txid>) -> Option<u32> {
        self.beats.beaten_height(inputs, txid)
    }

    /// Whether one of `coins` is unspent and free of every pending spend:
    /// a coin `abandon_session` may spend.
    pub(crate) fn holds_any(&self, coins: &[OutPoint]) -> bool {
        coins
            .iter()
            .any(|o| self.unspent.contains(o) && !self.pending.contains(o))
    }

    pub(crate) fn confirmed_height(&self, txid: &Txid) -> Option<u32> {
        self.history()
            .get(txid)
            .and_then(|e| e.context.block_info())
            .filter(|b| !self.beats.replaced(b))
            .map(|b| b.height())
    }

    /// The session's registration in the wallet's history: the
    /// transaction spending exactly the frozen template's inputs, in order,
    /// to its outputs, whatever its scriptSigs. Uses a single-scan index by
    /// first input shared across all sessions in a listing (#982).
    fn registration_of_tx(
        &self,
        template: &dw_protx::shared::SpecialTx,
        sent: Option<&Txid>,
    ) -> Option<Txid> {
        let first = template.input.first()?.previous_output;
        let history = self.history();
        let index = self.by_first_input.get_or_init(|| {
            let mut map: HashMap<OutPoint, Vec<Txid>> = HashMap::new();
            for (id, e) in history {
                if let Some(inp) = e.tx.input.first() {
                    map.entry(inp.previous_output).or_default().push(*id);
                }
            }
            map
        });
        let bucket = index.get(&first)?;
        bucket
            .iter()
            .filter_map(|id| Some((id, history.get(id)?)))
            .filter(|(_, e)| {
                e.tx.input.len() == template.input.len()
                    && (e.tx.input.iter().zip(&template.input))
                        .all(|(a, b)| a.previous_output == b.previous_output)
                    && e.tx.output == template.output
            })
            .min_by_key(|(id, e)| copy_rank(id, &e.context, sent))
            .map(|(id, _)| *id)
    }

    fn registration(&self, session: &Session, sent: Option<&Txid>) -> Option<Txid> {
        if session.stage < Stage::Frozen {
            return None;
        }
        let template = decode_frozen(session).ok()?.tx;
        self.registration_of_tx(&template, sent)
    }
}

/// How [`ChainView::registration`] ranks a registration's copies, best
/// first: a copy in a ChainLocked block, final; then a copy in a block
/// before one outside; then `sent`, since two copies in blocks without a
/// ChainLock mean a reorg left one record stale, and the copy the
/// coordinator handed off stays its registration rather than whichever
/// record is lower (validator r1 of the 1b fix round, NIT-4); then the
/// lowest block, then the lowest txid.
pub(super) fn copy_rank(
    id: &Txid,
    context: &TransactionContext,
    sent: Option<&Txid>,
) -> (bool, bool, bool, Option<u32>, Txid) {
    let height = context.block_info().map(|b| b.height());
    (
        !matches!(context, TransactionContext::InChainLockedBlock(_)),
        height.is_none(),
        Some(id) != sent,
        height,
        *id,
    )
}

/// Whether the follower releases a session's locks (§11, D17): its
/// registration confirmed; its inputs spent while it isn't out (dead); or,
/// out, another transaction spending one of them in a block `buried` says a
/// reorg won't undo (Opus-h NIT-4: a shallower conflict may yet give way to
/// the registration). A row that no longer parses is judged by its stored
/// `txid`, `reserved` and `out_at` (BL-346 (c)).
pub(crate) fn releasable(
    row: &SharedSessionRow,
    network: dashcore::Network,
    chain: &ChainView,
    buried: impl Fn(u32) -> bool,
) -> bool {
    let stored = row.txid.as_deref().and_then(|t| Txid::from_str(t).ok());
    let (txid, inputs) = match Loaded::of(row.clone(), network) {
        Ok(l) => match derive_stage(&l, chain) {
            SharedStage::Confirmed { .. } | SharedStage::Dead { .. } => return true,
            SharedStage::Conflicted => (session_hash(&l, chain).or(stored), l.conflict_inputs()),
            _ => return false,
        },
        Err(_) => return releasable_by_columns(row, chain, buried),
    };
    chain.beaten(&inputs, txid.as_ref()).is_some_and(buried)
}

/// A row whose envelope no longer parses, judged by its stored columns
/// alone (BL-346 (c)): its stored transaction in a block releases it; not
/// out, a spent reserved coin does (it can no longer be signed); out, a
/// buried spend of a [`conflict_coins`] coin does. Registrations and key
/// changes alike, so no unreadable session holds its coins with no way out.
pub(crate) fn releasable_by_columns(
    row: &SharedSessionRow,
    chain: &ChainView,
    buried: impl Fn(u32) -> bool,
) -> bool {
    let stored = stored_txid(row);
    let confirmed = stored.and_then(|t| chain.confirmed_height(&t));
    if kind_of(&row.kind) == SharedKind::KeyChange {
        if confirmed.is_some_and(&buried) {
            return true;
        }
    } else if confirmed.is_some() {
        return true;
    }
    if row.out_at.is_none() {
        return reserved_of(row).iter().any(|o| !chain.unspent.contains(o));
    }
    chain
        .beaten(&conflict_coins(row), stored.as_ref())
        .is_some_and(buried)
}

/// A row whose envelope no longer parses, settled by its stored columns:
/// its stored transaction in a block (`confirmed`), or its transaction
/// beaten by [`ChainView::beaten`]'s rule: a [`conflict_coins`] coin spent
/// in a final block by another, or a beaten parent (`conflicted`).
pub(crate) fn settled_by_columns(row: &SharedSessionRow, chain: &ChainView) -> Option<SharedStage> {
    let stored = stored_txid(row);
    if let Some(height) = stored.and_then(|t| chain.confirmed_height(&t)) {
        return Some(SharedStage::Confirmed { height });
    }
    chain
        .beaten(&conflict_coins(row), stored.as_ref())
        .map(|_| SharedStage::Conflicted)
}

fn stored_txid(row: &SharedSessionRow) -> Option<Txid> {
    row.txid.as_deref().and_then(|t| Txid::from_str(t).ok())
}

/// The registration's txid, once every input is signed: its ProTx hash.
pub(crate) fn complete_txid(session: &Session) -> Option<Txid> {
    if session.stage < Stage::Combined {
        return None;
    }
    let frozen = decode_frozen(session).ok()?;
    complete_txid_of(session, &frozen)
}

fn complete_txid_of(
    session: &Session,
    frozen: &dw_protx::shared::session::funding::Frozen,
) -> Option<Txid> {
    (session.stage >= Stage::Combined && frozen.tx.input.iter().all(|i| !i.script_sig.is_empty()))
        .then(|| frozen.tx.txid())
}

/// The session's ProTx hash: the registration in the wallet's history
/// ([`ChainView::registration`], so a copy mined under another txid is
/// still this session's, review r1 of 1b, m-2), else its complete
/// registration's txid from the envelope. [`derive_stage`], [`releasable`]
/// (and with them `conflict_height`'s exception), `shared_confirmed` and
/// `held_shares` all read it.
pub(crate) fn session_hash(l: &Loaded, chain: &ChainView) -> Option<Txid> {
    let complete = complete_txid(&l.session);
    chain
        .registration(&l.session, complete.as_ref())
        .or(complete)
}

fn session_hash_with(
    l: &Loaded,
    frozen: Option<&dw_protx::shared::session::funding::Frozen>,
    chain: &ChainView,
) -> Option<Txid> {
    let frozen = frozen?;
    let complete = complete_txid_of(&l.session, frozen);
    if l.session.stage >= Stage::Frozen {
        chain
            .registration_of_tx(&frozen.tx, complete.as_ref())
            .or(complete)
    } else {
        complete
    }
}

/// The session's stage (§3, §9.2), first match: confirmed, conflicted or
/// out; dead (a reserved input spent before `out_at`); then the envelope's.
pub(crate) fn derive_stage(l: &Loaded, chain: &ChainView) -> SharedStage {
    let hash = session_hash(l, chain);
    derive_stage_with(l, chain, hash)
}

fn derive_stage_with(l: &Loaded, chain: &ChainView, hash: Option<Txid>) -> SharedStage {
    let txid = hash.or_else(|| l.row.txid.as_deref().and_then(|t| Txid::from_str(t).ok()));
    if let Some(height) = txid.as_ref().and_then(|t| chain.confirmed_height(t)) {
        return SharedStage::Confirmed { height };
    }
    if l.out() {
        if chain.beaten(&l.conflict_inputs(), txid.as_ref()).is_some() {
            return SharedStage::Conflicted;
        }
        return out_stage(l.role);
    }
    let own = l.own_inputs();
    if !own.is_empty() && own.iter().any(|o| !chain.unspent.contains(o)) {
        return SharedStage::Dead {
            reason: DeadReason::InputsSpent,
        };
    }
    match l.session.stage {
        Stage::Draft if l.recorded.is_none() => SharedStage::Invited,
        Stage::Draft => SharedStage::Draft,
        Stage::Frozen | Stage::Signing => SharedStage::Signing,
        Stage::Combined => SharedStage::Combined,
        Stage::FundingSigned => SharedStage::FundingSigned,
        Stage::Broadcast => SharedStage::Sent,
    }
}

/// Whether an out session at `stage` that a final block hasn't settled is
/// beaten ([`ProvisionalBeats::beaten_height`]) by a block that may still
/// become final: it can't confirm on this branch, so nothing hands it off
/// again until that block is final (`conflicted`) or a reorg drops it (#954).
/// It releases nothing: the stage and every release read final blocks only.
pub(crate) fn contested(l: &Loaded, chain: &ChainView, stage: &SharedStage) -> bool {
    let hash = session_hash(l, chain);
    contested_with(l, chain, stage, hash)
}

fn contested_with(l: &Loaded, chain: &ChainView, stage: &SharedStage, hash: Option<Txid>) -> bool {
    let txid = hash.or_else(|| l.row.txid.as_deref().and_then(|t| Txid::from_str(t).ok()));
    l.out()
        && !matches!(
            stage,
            SharedStage::Confirmed { .. } | SharedStage::Conflicted
        )
        && chain
            .provisional()
            .beaten_height(
                &signed_inputs(&l.row).unwrap_or_else(|| l.conflict_inputs()),
                txid.as_ref(),
            )
            .is_some()
}

/// [`ShareTermsView::service_read`]: Core's reading of each entry of
/// `coreP2PAddrs` ([`parse_core_service`]), when one isn't its text.
fn service_read(text: &str) -> Option<String> {
    let read = service_entries(text)
        .map(|e| parse_core_service(e).map(|a| (e, a.to_string())))
        .collect::<Option<Vec<_>>>()?;
    read.iter().any(|(e, a)| e != a).then(|| {
        let read: Vec<_> = read.into_iter().map(|(_, a)| a).collect();
        read.join(", ")
    })
}

pub(crate) fn terms_view(session: &Session) -> ShareTermsView {
    let t = &session.terms;
    ShareTermsView {
        service: t.core_p2p_addrs.clone(),
        service_read: service_read(&t.core_p2p_addrs),
        operator_public_key: t.operator_pub_key.clone(),
        voting_address: t.voting_address.clone(),
        operator_reward: t.operator_reward,
        early_period_blocks: t.early_period_blocks,
        early_penalty: t.early_penalty,
    }
}

fn opt(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

/// Whether every input of `label`'s contribution is signed in the frozen
/// transaction.
fn contribution_signed(session: &Session, label: &str) -> bool {
    let Some(c) = session.contributions.iter().find(|c| c.label == label) else {
        return false;
    };
    let Ok(frozen) = decode_frozen(session) else {
        return false;
    };
    c.inputs.iter().all(|input| {
        frozen.tx.input.iter().any(|i| {
            i.previous_output
                .txid
                .to_string()
                .eq_ignore_ascii_case(&input.txid)
                && i.previous_output.vout == input.vout
                && !i.script_sig.is_empty()
        })
    })
}

/// Core's warnings a session carries (§8): the zero penalty, the empty
/// service (D5), the contributions this wallet can't value (D26).
fn warnings(l: &Loaded) -> Vec<SharedWarning> {
    let s = &l.session;
    let mut out = Vec::new();
    if s.terms.early_period_blocks > 0 && s.terms.early_penalty == 0 {
        out.push(SharedWarning::ZeroPenalty);
    }
    if s.terms.core_p2p_addrs.trim().is_empty() {
        out.push(SharedWarning::EmptyService);
    }
    let own_label = l.recorded.as_ref().map(|r| r.label.as_str());
    let foreign: Vec<&Contribution> = s
        .contributions
        .iter()
        .filter(|c| Some(c.label.as_str()) != own_label)
        .collect();
    if !foreign.is_empty() {
        out.push(SharedWarning::UnvaluedInputs {
            shares: foreign
                .iter()
                .filter_map(|c| s.share_index_of(&c.label))
                .map(|i| i as u16)
                .collect(),
            count: foreign.iter().map(|c| c.inputs.len() as u32).sum(),
        });
    }
    out
}

/// What this wallet does next (§3.1, §3.2).
fn next_of(l: &Loaded, stage: SharedStage) -> SharedNext {
    let s = &l.session;
    let complete = s.shares.iter().all(|r| {
        !r.owner_address.is_empty()
            && !r.refund_address.is_empty()
            && s.contributions.iter().any(|c| c.label == r.label)
    });
    match (l.role, stage) {
        (_, SharedStage::Invited) => SharedNext::Join,
        (SharedRole::Coordinator, SharedStage::Draft) if complete => SharedNext::Lock,
        (_, SharedStage::Draft) => SharedNext::Copy,
        (SharedRole::Participant, SharedStage::Signing) if !l.own_approval() => SharedNext::Approve,
        (_, SharedStage::Signing) => SharedNext::Copy,
        (SharedRole::Participant, SharedStage::Combined) => SharedNext::Sign,
        (SharedRole::Coordinator, SharedStage::Combined | SharedStage::FundingSigned) => {
            let own = l.own_inputs();
            let others_signed = decode_frozen(s).is_ok_and(|f| {
                f.tx.input
                    .iter()
                    .filter(|i| !own.contains(&i.previous_output))
                    .all(|i| !i.script_sig.is_empty())
            });
            if others_signed {
                SharedNext::Send
            } else {
                SharedNext::Copy
            }
        }
        (SharedRole::Participant, SharedStage::FundingSigned) => SharedNext::Copy,
        (_, SharedStage::Sent) => SharedNext::Wait,
        _ => SharedNext::Nothing,
    }
}

/// `next` once this wallet signed an abandon spend of the session: nothing
/// that hands its message or transaction on, so the registration doesn't
/// compete with the cancellation. A confirmed session keeps its own.
pub(crate) fn after_abandon(row: &SharedSessionRow, next: SharedNext) -> SharedNext {
    match (row.abandon_txid.is_some(), next) {
        (true, SharedNext::Copy | SharedNext::Send | SharedNext::Sign | SharedNext::Wait) => {
            SharedNext::Nothing
        }
        (_, next) => next,
    }
}

/// `shared_message`'s refusal once this wallet signed an abandon spend of
/// the session: `shared_stage{stage: "abandoning"}`.
pub(crate) fn check_no_abandon(row: &SharedSessionRow) -> Result<(), MasternodesError> {
    match row.abandon_txid {
        Some(_) => Err(MasternodesError::SharedStage {
            stage: "abandoning".into(),
        }),
        None => Ok(()),
    }
}

/// The record of a stored session, its stage derived now. Decodes the
/// frozen template and resolves the registration hash once (#982).
pub(crate) fn view(l: &Loaded, chain: &ChainView) -> SharedSession {
    let s = &l.session;
    let frozen = decode_frozen(s).ok();
    let hash = session_hash_with(l, frozen.as_ref(), chain);
    let stage = derive_stage_with(l, chain, hash);
    let mine = l.recorded.as_ref().map(|r| r.share_index);
    let rows = s
        .shares
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let approved = s.signature_for(i as i32).is_some_and(|sig| {
                frozen
                    .as_ref()
                    .is_some_and(|f| verify_consent_signature(f, i as i32, &sig.signature))
            });
            ShareRow {
                index: i as u16,
                label: r.label.clone(),
                amount: u64::try_from(r.amount).unwrap_or(0),
                owner_address: opt(&r.owner_address),
                refund_address: opt(&r.refund_address),
                reward_address: opt(&r.reward_address),
                mine: mine == Some(i),
                contributed: s.contributions.iter().any(|c| c.label == r.label),
                approved,
                funding_signed: contribution_signed(s, &r.label),
            }
        })
        .collect();
    SharedSession {
        id: s.session_id.clone(),
        code: s.session_code(),
        message_code: s.message_code(),
        kind: kind_of(&l.row.kind),
        role: l.role,
        stage,
        revision: u32::try_from(s.revision).unwrap_or(0),
        consent_hash: opt(&s.consent_hash),
        rows,
        terms: terms_view(s),
        node_run_by: s.operator_secret_holder.clone(),
        fee: l.recorded.as_ref().and_then(|r| r.fee),
        debit: l.recorded.as_ref().map(Recorded::debit),
        pro_tx_hash: hash.map(|t| t.to_string()),
        txid: l.row.txid.clone(),
        reserved: reserved_of(&l.row)
            .iter()
            .map(super::super::outpoint_string)
            .collect(),
        next: after_abandon(
            &l.row,
            match contested_with(l, chain, &stage, hash) {
                true => SharedNext::Nothing,
                false => next_of(l, stage),
            },
        ),
        discardable: may_discard(&l.row),
        abandonable: l.out()
            && !matches!(
                stage,
                SharedStage::Confirmed { .. } | SharedStage::Conflicted
            )
            && chain.holds_any(&reserved_of(&l.row)),
        warnings: warnings(l),
        approved_terms: l.approved.as_ref().map(|a| a.terms.clone()),
        base_keys: l
            .row
            .base_keys
            .as_deref()
            .and_then(|b| serde_json::from_str::<KeyBase>(b).ok()),
        key_change: None,
        actor_fee: None,
        created_at: l.row.created_at,
        updated_at: l.row.updated_at,
        last_error: l.row.last_error.clone(),
        recovery: Default::default(),
    }
}

/// The message names by stage and role (§2.3, `sharedmncreatedialog.cpp:2693-2709`).
pub(crate) fn message_name(stage: Stage, role: SharedRole) -> &'static str {
    match (stage, role) {
        (Stage::Draft, SharedRole::Coordinator) => "Invitation",
        (Stage::Draft, SharedRole::Participant) => "Details",
        (Stage::Frozen | Stage::Signing, SharedRole::Coordinator) => "Locked Terms",
        (Stage::Frozen | Stage::Signing, SharedRole::Participant) => "Approval",
        (Stage::Combined, SharedRole::Coordinator) => "Signing Request",
        (Stage::Combined | Stage::FundingSigned, _) => "Signed Contribution",
        (Stage::Broadcast, _) => "Final Record",
    }
}
