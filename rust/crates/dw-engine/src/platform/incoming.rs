//! Money on its way between the wallet's own balances: what has left one
//! balance the engine reports and is not in another yet
//! (`DashPay::incoming_transfers`). Home adds it to its total, so a wallet
//! that has just moved everything does not read zero.
//!
//! Built at each read from the engine's own durable records of what this
//! wallet started; nothing here signs, selects, holds or sends, and the
//! only thing it writes is a display mark ([`LANDED_PREFIX`]).
//!
//! **Routes.** Each entry is one record, by the id of the row that record
//! already gives the screens:
//! - Platform → Core: a "Move to Dash wallet" ([`MoveKind::ToCore`], an exit
//!   too), its `PlatformActivity.id`.
//! - Platform → Shielded: a shield from the Platform addresses
//!   ([`MoveKind::ToShielded`]), its `PlatformActivity.id`.
//! - Shielded → Platform: an unshield to the wallet's own Platform address
//!   ([`FromShieldedSource::Unshield`]), its `PlatformActivity.id`
//!   (`from-shielded-…`).
//! - Shielded → Core: a withdrawal of the wallet's notes to one of its own
//!   Core addresses (a kept row, `shielded_kept`), its shielded history
//!   row's id.
//!
//! Core → Shielded and Core → Platform are not here: their asset locks are
//! listed by `ShieldedStatus.pendingShields`, `pending_platform_funds` and
//! the unfinished transfers, which the screens already add.
//!
//! **When an entry appears.** As soon as the source the engine reports
//! may have dropped:
//! - from the Platform addresses: once the move is `done`, or while it may
//!   still execute (`pending`, or `failed` by height) once the cached
//!   balances `platform_addresses` reads show every input fallen by what the
//!   move takes from it ([`debited`]). Of the records signed at one set of
//!   inputs and nonces (a held record and its exit or retry) at most one
//!   executes, so one is listed: the `done` one, else the newest
//!   ([`one_per_key`]);
//! - from the shielded notes: from the record the spend writes before its
//!   first send (the library holds the notes out of `balance` from then).
//!
//! **When it leaves.** Once the destination the engine reports holds it:
//! - Core: an asset unlock output in the wallet's history pays the
//!   record's own address the expected amount, paired one payout to one
//!   record, the oldest first (`shielded_kept::paid`); Core's balance
//!   counts a transaction in its history, unconfirmed too;
//! - Platform: the record is `done`, a proved read has seen the rise
//!   (`unseen` 0), and the cached balance of its address is at least the
//!   baseline that read stored, so the cache has caught up with it;
//! - Shielded: the move is `done`, and a shielded pass that began after
//!   the engine first read it done has completed (only a pass finds the
//!   note).
//!
//! The last two are then marked durably ([`LANDED_PREFIX`]): what a later
//! move does to that balance, or a restart, never lists them again.
//!
//! A record that can never land leaves at once and the money shows where it
//! is: a move `failed` without `may_land` or `replaced`, an unshield
//! `failed` (its artifact read not executed), a withdrawal row `failed`,
//! settled not executed, or with no dispatch artifact (refused before one
//! was written, or released unsent). Nothing ages out by time: each entry
//! is bounded by its record's outcome (the payout on Core, the proved rise,
//! the shielded pass).
//!
//! **Overlaps and gaps.** Where the engine cannot tell whether the source
//! still counts it, or whether the destination does yet, it lists it, so
//! most windows are overlaps (counted twice): a move proved `done` before
//! the library's cache shows its inputs fallen; an unshield or shield
//! executed before its record or pass says so; a payout on Core before
//! the move reads `done`. Each ends with the next read of that balance.
//! The gaps it cannot close without a proof it does not have:
//! - a deposit to an input of a move still able to execute hides the
//!   drop from [`debited`] until a proved read settles the move `done`; so
//!   does a record from before `before` was kept (`before` 0);
//! - between the library holding an unshield's notes and the hook arming
//!   its record (the hook's own write), and between a Shielded
//!   withdrawal's spend and its dispatch artifact;
//! - a shield marked landed by a pass that read from a node behind the
//!   one that proved it, until the next pass;
//! - a move of a group whose proof does not say which member executed
//!   (`group`, `unattributed`) is not listed: what landed where is unknown.
//!
//! The screens read four calls, not one snapshot: a balance read before a
//! transfer leaves it and this list read after can still count it twice,
//! or the reverse can miss it, for the time between the two reads.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};

use dashcore::ScriptBuf;
use dashcore::address::NetworkUnchecked;
use dpp::balances::credits::CREDITS_PER_DUFF;
use platform_wallet::PlatformWallet;
use serde::{Deserialize, Serialize};

use super::DashPay;
use super::errors::{CreditsError, PlatformError};
use super::platform_addresses::PlatformActivityState as State;
use super::platform_moves::{
    self, FromShieldedRecord, FromShieldedSource, MoveKind, MoveRecord, Snapshot,
};
use super::shielded_kept::{self, Awaited, OwnWithdrawal, Unlock};
use crate::events::unix_now;
use crate::session::Manager;
use crate::{NetworkSession, WalletId};

/// A durable mark, per record, that the destination the engine reports
/// holds it: a shielded pass found a move's note, the cache caught up with
/// an unshield's rise. Display only: once landed it is never listed again,
/// whatever later moves do to that balance or a restart forgets.
const LANDED_PREFIX: &str = "incoming.landed.";

/// One of the wallet's balances.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Pool {
    /// The Dash (Core) wallet.
    Core,
    /// The shielded notes.
    Shielded,
    /// The Platform addresses.
    Platform,
}

/// Money on its way from one of the wallet's balances to another: out of
/// `from` as the engine reports it, not yet in `to`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IncomingTransfer {
    /// The id of the source record's own row: a move's or an unshield's
    /// `PlatformActivity.id`, a withdrawal's shielded history row id.
    pub id: String,
    pub from: Pool,
    pub to: Pool,
    /// What `to` is expected to gain, in credits (a fee taken on arrival
    /// aside: an asset unlock may pay up to its Core fee less).
    pub credits: u64,
    /// `credits` in whole duffs, rounded down.
    pub duffs: u64,
    /// UNIX seconds the engine recorded the transfer.
    pub since: u64,
}

impl IncomingTransfer {
    fn new(id: String, (from, to): (Pool, Pool), credits: u64, since: u64) -> Self {
        Self {
            id,
            from,
            to,
            credits,
            duffs: credits / CREDITS_PER_DUFF,
            since,
        }
    }
}

/// Where the shielded passes stand for one wallet.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Pass {
    /// A pass runs now.
    pub(crate) running: bool,
    /// When the last completed pass was stamped (UNIX seconds); `None`
    /// before one, while the wallet's ledger is not established (its notes
    /// are not scanned), or while its last pass failed.
    pub(crate) last: Option<u64>,
}

fn guard<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// When this process first read each move to Shielded done with no
/// shielded pass running: a pass completed after it found the note.
#[derive(Default)]
pub(crate) struct Handovers {
    since: Mutex<HashMap<(WalletId, String), u64>>,
}

impl Handovers {
    /// Whether a shielded pass that began after `id` was first read done
    /// has completed. The first read with no pass running starts the
    /// watch: a pass running then may have scanned before the move
    /// executed.
    fn passed(&self, wallet: WalletId, id: &str, pass: Pass, now: u64) -> bool {
        let mut since = guard(&self.since);
        let key = (wallet, id.to_owned());
        match since.get(&key) {
            Some(&at) => pass.last.is_some_and(|last| last > at),
            None => {
                if !pass.running {
                    since.insert(key, now);
                }
                false
            }
        }
    }

    /// Keeps only `wallet`'s watches of `ids`.
    fn keep(&self, wallet: WalletId, ids: &HashSet<&str>) {
        guard(&self.since).retain(|(w, id), _| *w != wallet || ids.contains(id.as_str()));
    }

    pub(crate) fn forget(&self, wallet: &WalletId) {
        guard(&self.since).retain(|(w, _), _| w != wallet);
    }
}

/// What [`incoming`] reads.
pub(crate) struct Records<'a> {
    pub(crate) moves: &'a [MoveRecord],
    pub(crate) from_shielded: &'a [FromShieldedRecord],
    /// The wallet's own Shielded withdrawals to its own Core addresses.
    pub(crate) withdrawals: &'a [OwnWithdrawal],
    /// The asset unlock outputs paying the wallet.
    pub(crate) unlocks: Vec<Unlock>,
    /// The cached Platform balances `platform_addresses` reads.
    pub(crate) cache: &'a Snapshot,
    /// The balances of the engine's last proved read of the addresses.
    pub(crate) baseline: Option<&'a Snapshot>,
}

/// One whose own payout or note the history names: not one of a group
/// whose proof does not say which member executed.
fn attributed(m: &MoveRecord) -> bool {
    m.group.is_none() && !m.unattributed
}

/// The cached balances show every input of `m` fallen by what it takes.
fn debited(m: &MoveRecord, cache: &Snapshot) -> bool {
    !m.inputs.is_empty()
        && (m.inputs.iter()).all(|i| {
            let now = cache.get(&i.address).copied().unwrap_or(0);
            now.saturating_add(i.credits) <= i.before
        })
}

/// It may still execute or has: `done`, `pending`, or `failed` by height.
fn may_execute(m: &MoveRecord) -> bool {
    match m.state {
        State::Done | State::Pending => true,
        State::Failed => m.can_land,
        State::Replaced => false,
    }
}

/// It has left the Platform balance the engine reports, or may have: done,
/// or still able to execute with the cached balances showing its inputs
/// fallen.
fn left_platform(m: &MoveRecord, cache: &Snapshot) -> bool {
    attributed(m) && (m.state == State::Done || (may_execute(m) && debited(m, cache)))
}

/// Of the records signed at one set of inputs and nonces (a held record,
/// its exit, its cancel, its retry), at most one executes: the one settled
/// `done`, else one that is listed if it executes (a move to Core or
/// Shielded beats a cancel or a top-up beside it: an overlap if the other
/// executed, never a gap), else the newest.
fn one_per_key(moves: &[MoveRecord]) -> Vec<&MoveRecord> {
    let mut by_key: HashMap<Vec<(String, u32)>, &MoveRecord> = HashMap::new();
    for m in moves.iter().filter(|m| may_execute(m)) {
        let listable = |m: &MoveRecord| matches!(m.kind, MoveKind::ToCore | MoveKind::ToShielded);
        let rank = |m: &MoveRecord| (m.state == State::Done, listable(m), m.at, m.id.clone());
        by_key
            .entry(m.key())
            .and_modify(|kept| {
                if rank(m) > rank(kept) {
                    *kept = m;
                }
            })
            .or_insert(m);
    }
    let mut kept: Vec<&MoveRecord> = by_key.into_values().collect();
    kept.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
    kept
}

/// What the shield's note holds: what its inputs give (the fee is kept on
/// input 0 on top of its claim).
fn note_value(m: &MoveRecord) -> u64 {
    m.given()
}

fn core_script(address: &str) -> Option<ScriptBuf> {
    let address = address
        .parse::<dashcore::Address<NetworkUnchecked>>()
        .ok()?;
    Some(address.assume_checked().script_pubkey())
}

/// The cached balance of `to` holds the rise a proved read saw: it is at
/// least what that read stored for it.
fn cache_caught_up(to: &str, cache: &Snapshot, baseline: Option<&Snapshot>) -> bool {
    let read = baseline.and_then(|b| b.get(to)).copied().unwrap_or(0);
    cache.get(to).copied().unwrap_or(0) >= read
}

/// [`incoming`]'s answer: the list, and the records seen landing in this
/// read, to mark ([`LANDED_PREFIX`]) so a later read does not ask again.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Reading {
    pub(crate) list: Vec<IncomingTransfer>,
    pub(crate) landed: Vec<String>,
}

/// What is on its way between the wallet's balances (module doc), the
/// oldest first. `marked`: the records a read already saw land. `arrived`
/// says whether a move to Shielded, read `done` and not marked, has reached
/// the shielded balance; it is asked of no other.
pub(crate) fn incoming(
    r: Records<'_>,
    marked: &HashSet<String>,
    mut arrived: impl FnMut(&MoveRecord) -> bool,
) -> Reading {
    let moves: Vec<&MoveRecord> = (one_per_key(r.moves).into_iter())
        .filter(|m| attributed(m))
        .collect();
    let to_core: Vec<(&MoveRecord, ScriptBuf)> = (moves.iter())
        .filter(|m| m.kind == MoveKind::ToCore)
        .filter_map(|m| Some((*m, core_script(&m.to)?)))
        .collect();
    let mut awaited: Vec<Awaited> = (to_core.iter())
        .map(|(m, script)| Awaited {
            script: script.clone(),
            duffs: m.expected_duffs,
            withdrawn: false,
            at: m.at,
        })
        .collect();
    awaited.extend(r.withdrawals.iter().map(|w| Awaited {
        script: w.script.clone(),
        duffs: w.duffs,
        withdrawn: true,
        at: w.at,
    }));
    let paid = shielded_kept::paid(&awaited, r.unlocks);
    let (moves_paid, withdrawals_paid) = paid.split_at(to_core.len());

    let mut out = Reading::default();
    for ((m, _), paid) in to_core.iter().zip(moves_paid) {
        if !paid && left_platform(m, r.cache) {
            let credits = m.expected_duffs.saturating_mul(CREDITS_PER_DUFF);
            let route = (Pool::Platform, Pool::Core);
            out.list
                .push(IncomingTransfer::new(m.id.clone(), route, credits, m.at));
        }
    }
    for (w, paid) in r.withdrawals.iter().zip(withdrawals_paid) {
        if !paid {
            let route = (Pool::Shielded, Pool::Core);
            let id = hex::encode(w.id);
            out.list
                .push(IncomingTransfer::new(id, route, w.credits, w.at));
        }
    }
    for m in moves.iter().filter(|m| m.kind == MoveKind::ToShielded) {
        if !left_platform(m, r.cache) || marked.contains(&m.id) {
            continue;
        }
        if m.state == State::Done && arrived(m) {
            out.landed.push(m.id.clone());
            continue;
        }
        let route = (Pool::Platform, Pool::Shielded);
        out.list.push(IncomingTransfer::new(
            m.id.clone(),
            route,
            note_value(m),
            m.at,
        ));
    }
    for f in (r.from_shielded.iter())
        .filter(|f| f.armed && matches!(f.source, FromShieldedSource::Unshield))
        .filter(|f| matches!(f.state, State::Pending | State::Done))
    {
        let id = f.id();
        if marked.contains(&id) {
            continue;
        }
        if f.state == State::Done && f.unseen == 0 && cache_caught_up(&f.to, r.cache, r.baseline) {
            out.landed.push(id);
            continue;
        }
        let route = (Pool::Shielded, Pool::Platform);
        out.list
            .push(IncomingTransfer::new(id, route, f.credits, f.at));
    }
    out.list
        .sort_by(|a, b| (a.since, &a.id).cmp(&(b.since, &b.id)));
    out
}

impl DashPay {
    /// Money on its way between the wallet's own balances: out of the one
    /// the engine reports it left, not yet in the one it goes to (module
    /// doc), the oldest first. Reads only.
    pub async fn incoming_transfers(&self) -> Result<Vec<IncomingTransfer>, CreditsError> {
        let wallet_id = self.wallet_id;
        self.on_wallet(move |session, manager, wallet| async move {
            read(&session, &manager, &wallet, wallet_id).await
        })
        .await
    }
}

/// `DashPay::incoming_transfers`: [`incoming`] over the stored records, the
/// wallet's history, the cached Platform balances and the shielded passes.
pub(crate) async fn read(
    session: &Arc<NetworkSession>,
    manager: &Manager,
    wallet: &PlatformWallet,
    wallet_id: WalletId,
) -> Result<Vec<IncomingTransfer>, CreditsError> {
    let network = session.vault.network();
    let (moves, from_shielded, baseline) =
        platform_moves::incoming_records(session, wallet_id).await?;
    let withdrawals =
        (shielded_kept::own_withdrawals(session, wallet_id).await).map_err(PlatformError::from)?;
    let scripts: BTreeSet<ScriptBuf> = withdrawals.iter().map(|w| w.script.clone()).collect();
    let (unlocks, owned) = (session.with_view(manager, wallet_id, move |view| {
        let owned: HashSet<ScriptBuf> = (scripts.into_iter())
            .filter(|s| view.owned.contains_key(s))
            .collect();
        (crate::history::unlocks_of(view), owned)
    }))
    .await
    .map_err(PlatformError::from)?;
    let withdrawals: Vec<OwnWithdrawal> = (withdrawals.into_iter())
        .filter(|w| owned.contains(&w.script))
        .collect();
    let cache = platform_moves::cached_balances(wallet, network).await;
    let done_shields: Vec<String> = (moves.iter())
        .filter(|m| m.kind == MoveKind::ToShielded && m.state == State::Done)
        .map(|m| m.id.clone())
        .collect();
    let marked = landed_marks(session, wallet_id).await?;
    let sync = manager.shielded_sync();
    let pass = Pass {
        running: sync.is_syncing(),
        // Only a ledger a pass or a status read established scans for this
        // wallet's notes.
        last: (session.hub.shielded_established(wallet_id)
            && !session.hub.shielded_pass_failed(wallet_id))
        .then(|| sync.last_sync_unix_seconds())
        .flatten(),
    };
    let now = unix_now();
    let handovers = &session.platform.incoming;
    let reading = incoming(
        Records {
            moves: &moves,
            from_shielded: &from_shielded,
            withdrawals: &withdrawals,
            unlocks,
            cache: &cache,
            baseline: baseline.as_ref(),
        },
        &marked,
        |m| handovers.passed(wallet_id, &m.id, pass, now),
    );
    let watched: HashSet<&str> = (done_shields.iter())
        .filter(|id| !marked.contains(*id))
        .map(String::as_str)
        .collect();
    handovers.keep(wallet_id, &watched);
    mark_landed(session, wallet_id, reading.landed).await;
    Ok(reading.list)
}

/// The records marked landed.
pub(super) async fn landed_marks(
    session: &NetworkSession,
    wallet: WalletId,
) -> Result<HashSet<String>, PlatformError> {
    let scope = dw_appdb::local_scope(&wallet.to_string());
    let marks = (session.appdb_op(move |db| db.settings_with_prefix(&scope, LANDED_PREFIX)))
        .await
        .map_err(PlatformError::from)?;
    Ok((marks.into_iter())
        .filter_map(|(key, _)| Some(key.strip_prefix(LANDED_PREFIX)?.to_owned()))
        .collect())
}

/// Marks `ids` landed; one not written is decided again by the next read
/// (a move to Shielded: after a restart, by a pass again, a brief overlap).
pub(super) async fn mark_landed(session: &NetworkSession, wallet: WalletId, ids: Vec<String>) {
    if ids.is_empty() {
        return;
    }
    let scope = dw_appdb::local_scope(&wallet.to_string());
    let written = session
        .appdb_op(move |db| {
            let keys: Vec<String> = ids
                .iter()
                .map(|id| format!("{LANDED_PREFIX}{id}"))
                .collect();
            let writes: Vec<(&str, Option<&str>)> =
                keys.iter().map(|k| (k.as_str(), Some("1"))).collect();
            db.set_settings_durable(&scope, &writes)
        })
        .await;
    if let Err(e) = written {
        tracing::warn!(wallet_id = %wallet, error = %e, "an incoming transfer's landed mark was not kept");
    }
}

#[cfg(test)]
#[path = "incoming_tests.rs"]
mod tests;
