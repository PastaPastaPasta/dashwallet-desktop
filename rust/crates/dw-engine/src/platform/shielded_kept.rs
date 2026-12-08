//! Shielded rows this device recorded, kept across restarts (issue 1963).
//!
//! The library keeps its activity in memory only, and the engine rebuilds a
//! dispatched spend's row after a restart only while the spend is open
//! ([`super::shielded_pool::keep_spend_rows`]). An executed spend's row was
//! left to the scan, which dates nothing and groups notes by the batch that
//! found them: two payments one batch found read as one undated spend, the
//! second one's change outweighing what the first one spent.
//!
//! So the engine keeps each row the library recorded in `app.sqlite`, and a
//! read adds back the rows the library no longer holds, in place of the
//! scan's rows that hold their notes, as the library itself prefers a live
//! row to the scan's. Display only: nothing here writes the library's store
//! or reads a balance.

use std::collections::{BTreeMap, HashMap, HashSet};

use dashcore::ScriptBuf;
use dpp::balances::credits::CREDITS_PER_DUFF;
use platform_wallet::wallet::shielded::{
    ShieldedActivityEntry, ShieldedActivityKind as Kind, ShieldedActivityStatus as Status,
    ShieldedDirection as Direction, sort_activity_for_display,
};
use serde::{Deserialize, Serialize};

use super::shielded_restored::scanned;
use crate::WalletId;

const PREFIX: &str = "shielded.history_row.";

fn key(id: &[u8; 32]) -> String {
    format!("{PREFIX}{}", hex::encode(id))
}

/// A kept row as `app.sqlite` stores it, its bytes in hex.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Stored {
    kind: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
    direction: u8,
    amount: u64,
    fee: Option<u64>,
    counterparty: Option<String>,
    memo: Option<String>,
    block_height: Option<u64>,
    status: u8,
    created_at_ms: u64,
    note_cmxs: Vec<String>,
    spent_nullifiers: Vec<String>,
}

fn identity_of(kind: &Kind) -> Option<[u8; 32]> {
    match kind {
        Kind::IdentityCreate { identity_id }
        | Kind::ShieldFromIdentity { identity_id }
        | Kind::IdentityTopUp { identity_id } => Some(*identity_id),
        Kind::TokenUnshield { identity_id } => *identity_id,
        _ => None,
    }
}

fn hex32(s: &str) -> Option<[u8; 32]> {
    hex::decode(s).ok()?.try_into().ok()
}

impl Stored {
    fn of(e: &ShieldedActivityEntry) -> Self {
        Self {
            kind: e.kind.tag(),
            identity: identity_of(&e.kind).map(hex::encode),
            direction: match e.direction {
                Direction::In => 0,
                Direction::Out => 1,
                Direction::SelfTransfer => 2,
            },
            amount: e.amount,
            fee: e.fee,
            counterparty: e.counterparty.as_ref().map(hex::encode),
            memo: e.memo.as_ref().map(hex::encode),
            block_height: e.block_height,
            status: match e.status {
                Status::Pending => 0,
                Status::Confirmed => 1,
                Status::Failed => 2,
                Status::Unknown => 3,
            },
            created_at_ms: e.created_at_ms,
            note_cmxs: e.note_cmxs.iter().map(hex::encode).collect(),
            spent_nullifiers: e.spent_nullifiers.iter().map(hex::encode).collect(),
        }
    }

    fn entry(self, id: [u8; 32]) -> Option<ShieldedActivityEntry> {
        let identity = self.identity.as_deref().map(hex32);
        let bytes = |s: Option<String>| s.map(hex::decode).transpose().ok();
        Some(ShieldedActivityEntry {
            id,
            kind: Kind::from_tag(
                self.kind,
                identity.flatten().unwrap_or_default(),
                identity.is_some(),
            ),
            direction: match self.direction {
                0 => Direction::In,
                1 => Direction::Out,
                2 => Direction::SelfTransfer,
                _ => return None,
            },
            amount: self.amount,
            fee: self.fee,
            counterparty: bytes(self.counterparty)?,
            memo: bytes(self.memo)?,
            block_height: self.block_height,
            status: match self.status {
                0 => Status::Pending,
                1 => Status::Confirmed,
                2 => Status::Failed,
                _ => Status::Unknown,
            },
            created_at_ms: self.created_at_ms,
            min_note_position: None,
            note_cmxs: (self.note_cmxs.iter().map(|c| hex32(c))).collect::<Option<_>>()?,
            spent_nullifiers: (self.spent_nullifiers.iter().map(|n| hex32(n)))
                .collect::<Option<_>>()?,
        })
    }
}

/// `row`, a row the library holds, with what `kept` knows of it that the
/// row lacks: after a restart the engine rebuilds an open spend's row with
/// no recipient, memo or kind of its own ([`super::shielded_pool::keep_spend_rows`]).
/// The status and the height are the library's.
fn refine(kept: &ShieldedActivityEntry, row: &ShieldedActivityEntry) -> ShieldedActivityEntry {
    let pick = |k: &[[u8; 32]], r: &[[u8; 32]]| if k.is_empty() { r } else { k }.to_vec();
    ShieldedActivityEntry {
        id: row.id,
        kind: if kept.kind == Kind::ShieldedSpend {
            row.kind.clone()
        } else {
            kept.kind.clone()
        },
        direction: kept.direction,
        amount: if kept.amount == 0 {
            row.amount
        } else {
            kept.amount
        },
        fee: kept.fee.or(row.fee),
        counterparty: kept
            .counterparty
            .clone()
            .or_else(|| row.counterparty.clone()),
        memo: kept.memo.clone().or_else(|| row.memo.clone()),
        block_height: row.block_height.or(kept.block_height),
        status: row.status,
        created_at_ms: if kept.created_at_ms == 0 {
            row.created_at_ms
        } else {
            kept.created_at_ms
        },
        min_note_position: row.min_note_position,
        note_cmxs: pick(&kept.note_cmxs, &row.note_cmxs),
        spent_nullifiers: pick(&kept.spent_nullifiers, &row.spent_nullifiers),
    }
}

/// The rows of `entries` to keep: those the library recorded (not the
/// scan's), [`refine`]d by what `kept` holds of them, that `kept` lacks or
/// holds differently. A kept confirmed row stays confirmed. A row kept in
/// another status than confirmed or pending is never put back ([`merge`]).
pub(crate) fn to_keep(
    entries: &[ShieldedActivityEntry],
    kept: &[ShieldedActivityEntry],
) -> Vec<ShieldedActivityEntry> {
    let kept: BTreeMap<[u8; 32], &ShieldedActivityEntry> = kept.iter().map(|k| (k.id, k)).collect();
    (entries.iter())
        .filter(|e| !scanned(e))
        .filter_map(|e| {
            let Some(k) = kept.get(&e.id) else {
                return Some(e.clone());
            };
            let mut row = refine(k, e);
            if k.status == Status::Confirmed {
                row.status = Status::Confirmed;
            }
            (Stored::of(k) != Stored::of(&row)).then_some(row)
        })
        .collect()
}

/// `entries` (the library's rows) as the engine shows them: each row the
/// library recorded [`refine`]d by what `kept` holds of it, and each `kept`
/// row the library no longer records put back: a confirmed one, or a
/// pending one whose spend `executed` names (it went through while the app
/// was closed, or before its row read confirmed). A scan row that holds a
/// note or a nullifier of a row put back, or has its id (a payment the scan
/// found on its own), is that row's spend seen by the scan, and is left
/// out, as the library leaves out a scan's cluster a recorded row holds.
/// Sorted for display.
pub(crate) fn merge(
    entries: Vec<ShieldedActivityEntry>,
    kept: Vec<ShieldedActivityEntry>,
    executed: &HashSet<[u8; 32]>,
) -> Vec<ShieldedActivityEntry> {
    if kept.is_empty() {
        return entries;
    }
    let kept: BTreeMap<[u8; 32], ShieldedActivityEntry> =
        kept.into_iter().map(|k| (k.id, k)).collect();
    let recorded: HashSet<[u8; 32]> = (entries.iter())
        .filter(|e| !scanned(e))
        .map(|e| e.id)
        .collect();
    let back: Vec<ShieldedActivityEntry> = (kept.values())
        .filter(|k| !recorded.contains(&k.id))
        .filter_map(|k| match k.status {
            Status::Confirmed => Some(k.clone()),
            Status::Pending if executed.contains(&k.id) => Some(ShieldedActivityEntry {
                status: Status::Confirmed,
                ..k.clone()
            }),
            _ => None,
        })
        .collect();
    let ids: HashSet<[u8; 32]> = back.iter().map(|k| k.id).collect();
    let cmxs: HashSet<[u8; 32]> = back.iter().flat_map(|k| k.note_cmxs.clone()).collect();
    let nullifiers: HashSet<[u8; 32]> = (back.iter())
        .flat_map(|k| k.spent_nullifiers.clone())
        .collect();
    let seen_by_scan = |e: &ShieldedActivityEntry| {
        scanned(e)
            && (ids.contains(&e.id)
                || e.note_cmxs.iter().any(|c| cmxs.contains(c))
                || e.spent_nullifiers.iter().any(|n| nullifiers.contains(n)))
    };
    let mut rows: Vec<ShieldedActivityEntry> = (entries.into_iter())
        .filter(|e| !seen_by_scan(e))
        .map(|e| match kept.get(&e.id) {
            Some(k) if !scanned(&e) => refine(k, &e),
            _ => e,
        })
        .chain(back)
        .collect();
    sort_activity_for_display(&mut rows);
    rows
}

/// `wallet`'s kept rows. A row that cannot be read is skipped.
pub(crate) fn read(
    db: &dw_appdb::AppDb,
    wallet: WalletId,
) -> Result<Vec<ShieldedActivityEntry>, dw_appdb::AppDbError> {
    let scope = dw_appdb::local_scope(&wallet.to_string());
    Ok((db.settings_with_prefix(&scope, PREFIX)?.into_iter())
        .filter_map(|(key, value)| {
            let id = hex32(&key[PREFIX.len()..])?;
            serde_json::from_str::<Stored>(&value).ok()?.entry(id)
        })
        .collect())
}

/// The most Core takes from a withdrawal's amount for its asset unlock, in
/// duffs: the unlock pays the amount less at most this.
const UNLOCK_FEE_MAX: u64 = 100_000;

/// The Shielded withdrawals the wallets of this install kept (staged before
/// each spend is sent): the script each paid and the duffs it withdrew,
/// another wallet's apart from this wallet's own.
#[derive(Debug, Clone, Default)]
pub(crate) struct KeptWithdrawals {
    others: HashMap<ScriptBuf, Vec<u64>>,
    own: HashMap<ScriptBuf, Vec<u64>>,
}

impl KeptWithdrawals {
    /// Whether an asset unlock paying `value` to `script` is another
    /// wallet's withdrawal and none of this wallet's own: a payment from
    /// that wallet, not an own move (issue 2090).
    pub(crate) fn paid_by_another_wallet(&self, script: &ScriptBuf, value: u64) -> bool {
        let pays = |rows: &HashMap<ScriptBuf, Vec<u64>>| {
            (rows.get(script).into_iter().flatten())
                .any(|&duffs| value <= duffs && duffs - value <= UNLOCK_FEE_MAX)
        };
        pays(&self.others) && !pays(&self.own)
    }
}

/// [`Stored`]'s status of a failed row.
const FAILED: u8 = 2;

/// What [`KeptWithdrawals`] reads of a kept row.
#[derive(Deserialize)]
struct KeptWithdrawal {
    kind: u8,
    amount: u64,
    status: u8,
    counterparty: Option<String>,
}

/// The Shielded withdrawals every wallet of this install kept, `wallet`'s
/// own apart. A failed one paid nothing; a row that cannot be read is
/// skipped.
pub(crate) fn kept_withdrawals(
    db: &dw_appdb::AppDb,
    wallet: WalletId,
) -> Result<KeptWithdrawals, dw_appdb::AppDbError> {
    let this = wallet.to_string();
    let mut kept = KeptWithdrawals::default();
    for (owner, _, value) in db.local_settings_with_prefix(PREFIX)? {
        let Some((script, credits)) = serde_json::from_str::<KeptWithdrawal>(&value)
            .ok()
            .filter(|r| r.kind == Kind::Withdrawal.tag() && r.status != FAILED)
            .and_then(|r| Some((hex::decode(r.counterparty?).ok()?, r.amount)))
        else {
            continue;
        };
        let rows = if owner == this {
            &mut kept.own
        } else {
            &mut kept.others
        };
        (rows.entry(ScriptBuf::from(script)).or_default()).push(credits / CREDITS_PER_DUFF);
    }
    Ok(kept)
}

/// Keeps `rows` for `wallet`, durably, replacing what it kept of each.
pub(crate) fn write(
    db: &dw_appdb::AppDb,
    wallet: WalletId,
    rows: &[ShieldedActivityEntry],
) -> Result<(), dw_appdb::AppDbError> {
    if rows.is_empty() {
        return Ok(());
    }
    let values: Vec<(String, String)> = (rows.iter())
        .filter_map(|e| {
            let value = serde_json::to_string(&Stored::of(e)).ok()?;
            Some((key(&e.id), value))
        })
        .collect();
    let writes: Vec<(&str, Option<&str>)> = (values.iter())
        .map(|(k, v)| (k.as_str(), Some(v.as_str())))
        .collect();
    db.set_settings_durable(&dw_appdb::local_scope(&wallet.to_string()), &writes)
}

/// Keeps `row`, a spend's row as the library holds it before its first
/// send, by the rule of [`to_keep`]: what is kept of it already is only
/// refined.
pub(crate) fn stage(
    db: &dw_appdb::AppDb,
    wallet: WalletId,
    row: ShieldedActivityEntry,
) -> Result<(), dw_appdb::AppDbError> {
    let scope = dw_appdb::local_scope(&wallet.to_string());
    let kept: Vec<ShieldedActivityEntry> = (db.setting(&scope, &key(&row.id))?)
        .and_then(|v| serde_json::from_str::<Stored>(&v).ok()?.entry(row.id))
        .into_iter()
        .collect();
    write(db, wallet, &to_keep(&[row], &kept))
}

/// The activity ids of `wallet`'s spends the journal settled executed.
pub(crate) fn executed(artifacts: &[dw_appdb::dispatch::ShieldedArtifact]) -> HashSet<[u8; 32]> {
    (artifacts.iter())
        .filter(|a| a.status == dw_appdb::dispatch::ArtifactStatus::Executed)
        .map(|a| a.activity)
        .collect()
}
