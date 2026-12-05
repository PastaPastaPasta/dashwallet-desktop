//! The single writer of `shared_mn_sessions` (MG-04b §9.1): a wallet's
//! shared-masternode sessions. Every delete is `... AND out_at IS NULL`, so
//! a row whose signed bytes may have left the wallet is never deleted
//! (MG-04b §9.2, MG-04 D6); every write a crash must not lose is synced
//! ([`AppDb::durably`]). A session's coins are persistent manual locks
//! written, replaced and released in the same transaction as its row
//! (MG-04 D53): the outpoints are the `reserved` column's, a JSON array of
//! `"txid:vout"`, which is the only record of what the session locked.

use rusqlite::{Connection, OptionalExtension, Row, params};

use crate::{AppDb, AppDbError, Holder, Result, sql_u64};

/// One `shared_mn_sessions` row. `kind`, `role` and the JSON columns are
/// the engine's encodings; this crate interprets only `reserved`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedSessionRow {
    /// 64 lower-case hex.
    pub id: String,
    /// `registration`, `dissolve_together` or `key_change`.
    pub kind: String,
    /// `coordinator` or `participant`.
    pub role: String,
    /// The latest canonical message JSON.
    pub envelope: String,
    /// JSON: share index to keychain owner index.
    pub my_shares: String,
    /// JSON: this wallet's recorded inputs, their total and its change.
    pub contribution: Option<String>,
    /// JSON array of `"txid:vout"`: the outpoints locked for the session.
    pub reserved: String,
    pub approved_terms: Option<String>,
    pub base_keys: Option<String>,
    pub signed_tx: Option<Vec<u8>>,
    pub txid: Option<String>,
    pub out_at: Option<u64>,
    pub abandon_txid: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_error: Option<String>,
    /// Consensus bytes of the latest abandon spend, `abandon_txid`'s.
    pub abandon_tx: Option<Vec<u8>>,
    /// JSON array: every abandon spend the session signed, oldest first.
    pub abandon_log: Option<String>,
    /// A spend back must take the whole `reserved` (an older build's abandon).
    pub legacy_bound: bool,
    /// A resend of the session's own bytes was handed off.
    pub resend_marked: bool,
}

/// What one hand-off of an abandon spend says about its bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbandonOutcome {
    Sent,
    /// A definite refusal: the bytes didn't leave.
    NotSent,
    MaybeSent,
}

impl AbandonOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::NotSent => "not_sent",
            Self::MaybeSent => "maybe_sent",
        }
    }

    fn of(text: &str) -> Option<Self> {
        [Self::Sent, Self::NotSent, Self::MaybeSent]
            .into_iter()
            .find(|o| o.as_str() == text)
    }
}

/// The codes an older build stored on an out row that read as a refusal:
/// the migration rewrites each to `send.broadcast_unknown`.
pub const INHERITED_REFUSED_CODES: &[&str] = &[
    "send.no_peers",
    "send.broadcast_rejected",
    "send.prepared_tx_spent",
    "send.cancelled",
    "network_not_open",
    "wallet_not_found",
];

/// The `last_error` a resend of the session's own bytes holds until its
/// outcome is written.
pub const RESEND_IN_PROGRESS: &str = "send.resend_in_progress";

/// The mutable fields [`AppDb::update_shared_session_durable`] writes.
/// Every field replaces the stored one, except `signed_tx` and `txid`: a
/// `None` there keeps what is stored, so a write that does not know the
/// bytes cannot lose them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedSessionUpdate {
    pub envelope: String,
    pub my_shares: String,
    pub contribution: Option<String>,
    pub approved_terms: Option<String>,
    pub signed_tx: Option<Vec<u8>>,
    pub txid: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: u64,
}

const COLUMNS: &str = "id, kind, role, envelope, my_shares, contribution, reserved, \
     approved_terms, base_keys, signed_tx, txid, out_at, abandon_txid, created_at, updated_at, \
     last_error, abandon_tx, abandon_log, legacy_bound, resend_marked";

fn opt_u64(v: Option<i64>) -> Option<u64> {
    v.and_then(|v| u64::try_from(v).ok())
}

fn read_row(r: &Row<'_>) -> rusqlite::Result<SharedSessionRow> {
    Ok(SharedSessionRow {
        id: r.get(0)?,
        kind: r.get(1)?,
        role: r.get(2)?,
        envelope: r.get(3)?,
        my_shares: r.get(4)?,
        contribution: r.get(5)?,
        reserved: r.get(6)?,
        approved_terms: r.get(7)?,
        base_keys: r.get(8)?,
        signed_tx: r.get(9)?,
        txid: r.get(10)?,
        out_at: opt_u64(r.get(11)?),
        abandon_txid: r.get(12)?,
        created_at: u64::try_from(r.get::<_, i64>(13)?).unwrap_or(0),
        updated_at: u64::try_from(r.get::<_, i64>(14)?).unwrap_or(0),
        last_error: r.get(15)?,
        abandon_tx: r.get(16)?,
        abandon_log: r.get(17)?,
        legacy_bound: r.get::<_, i64>(18)? != 0,
        resend_marked: r.get::<_, i64>(19)? != 0,
    })
}

fn corrupt(what: &str, value: &str) -> AppDbError {
    AppDbError::Corrupt(format!("shared_mn_sessions.{what} {value}"))
}

/// The outpoints of a `reserved` value: a JSON array of `"txid:vout"`.
fn outpoints(conn: &Connection, reserved: &str) -> Result<Vec<(String, u32)>> {
    let kind: Option<String> = conn
        .query_row("SELECT json_type(?1)", [reserved], |r| r.get(0))
        .map_err(|_| corrupt("reserved", reserved))?;
    if kind.as_deref() != Some("array") {
        return Err(corrupt("reserved", reserved));
    }
    let mut stmt = conn.prepare("SELECT value FROM json_each(?1)")?;
    let items: Vec<String> = stmt
        .query_map([reserved], |r| r.get(0))
        .map_err(|_| corrupt("reserved", reserved))?
        .collect::<rusqlite::Result<_>>()
        .map_err(|_| corrupt("reserved", reserved))?;
    items
        .into_iter()
        .map(|item| {
            let (txid, vout) = item
                .rsplit_once(':')
                .ok_or_else(|| corrupt("reserved", &item))?;
            let vout = vout.parse().map_err(|_| corrupt("reserved", &item))?;
            Ok((txid.to_owned(), vout))
        })
        .collect()
}

/// Unlocks the outpoints of session `id`'s `reserved`, inside a caller's
/// transaction, but those another row holds (BL-346).
fn unlock_reserved(
    conn: &Connection,
    wallet_id: &str,
    id: &str,
    reserved: &str,
    now: u64,
) -> Result<()> {
    for (txid, vout) in outpoints(conn, reserved)? {
        AppDb::release_lock_on(conn, wallet_id, Holder::Session(id), &txid, vout, now)?;
    }
    Ok(())
}

/// Locks the outpoints of `reserved`, inside a caller's transaction.
fn lock_reserved(conn: &Connection, wallet_id: &str, reserved: &str, now: u64) -> Result<()> {
    for (txid, vout) in outpoints(conn, reserved)? {
        AppDb::lock_manual_on(conn, wallet_id, &txid, vout, now)?;
    }
    Ok(())
}

/// The `abandon_log` index and outcome of session `id`'s entry for `txid`.
fn abandon_entry(
    conn: &Connection,
    wallet_id: &str,
    id: &str,
    txid: &str,
) -> Result<Option<(i64, Option<AbandonOutcome>)>> {
    let found: Option<(i64, Option<String>)> = conn
        .query_row(
            "SELECT e.key, json_extract(e.value, '$.outcome')
             FROM shared_mn_sessions s, json_each(COALESCE(s.abandon_log, '[]')) e
             WHERE s.wallet_id = ?1 AND s.id = ?2 AND s.out_at IS NOT NULL
               AND json_extract(e.value, '$.txid') = ?3
             ORDER BY e.key LIMIT 1",
            params![wallet_id, id, txid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    found
        .map(|(index, outcome)| match outcome {
            None => Ok((index, None)),
            Some(text) => AbandonOutcome::of(&text)
                .map(|o| (index, Some(o)))
                .ok_or_else(|| corrupt("abandon_log", &text)),
        })
        .transpose()
}

fn set_entry_outcome(
    conn: &Connection,
    wallet_id: &str,
    id: &str,
    index: i64,
    outcome: AbandonOutcome,
    code: Option<&str>,
    now: u64,
) -> Result<()> {
    conn.execute(
        "UPDATE shared_mn_sessions SET abandon_log = json_set(abandon_log,
             '$[' || ?3 || '].outcome', ?4, '$[' || ?3 || '].code', ?5),
             updated_at = MAX(updated_at, ?6)
         WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NOT NULL",
        params![wallet_id, id, index, outcome.as_str(), code, sql_u64(now)],
    )?;
    Ok(())
}

/// The outcome an entry moves to after one hand-off, `None` to keep it.
fn fold(
    current: Option<AbandonOutcome>,
    attempt: AbandonOutcome,
    first: bool,
) -> Option<AbandonOutcome> {
    use AbandonOutcome::{MaybeSent, NotSent, Sent};
    match (current, attempt) {
        (None, NotSent) if first => Some(NotSent),
        (None | Some(NotSent), MaybeSent) | (None | Some(NotSent) | Some(MaybeSent), Sent) => {
            Some(attempt)
        }
        _ => None,
    }
}

impl AppDb {
    /// Inserts a new session and locks the outpoints of its `reserved`
    /// column (locked by the user), in one synced transaction: neither the
    /// row nor a lock is ever kept without the other (MG-04 D53). The
    /// row's `out_at` must be null. A second session with the same id is an
    /// error and writes nothing.
    pub fn insert_shared_session_durable(
        &self,
        wallet_id: &str,
        row: &SharedSessionRow,
        now: u64,
    ) -> Result<()> {
        debug_assert!(row.out_at.is_none());
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            lock_reserved(&tx, wallet_id, &row.reserved, now)?;
            tx.execute(
                &format!(
                    "INSERT INTO shared_mn_sessions (wallet_id, {COLUMNS})
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                             ?16, ?17, ?18, ?19, ?20, ?21)"
                ),
                params![
                    wallet_id,
                    row.id,
                    row.kind,
                    row.role,
                    row.envelope,
                    row.my_shares,
                    row.contribution,
                    row.reserved,
                    row.approved_terms,
                    row.base_keys,
                    row.signed_tx,
                    row.txid,
                    row.out_at.map(sql_u64),
                    row.abandon_txid,
                    sql_u64(row.created_at),
                    sql_u64(row.updated_at),
                    row.last_error,
                    row.abandon_tx,
                    row.abandon_log,
                    row.legacy_bound,
                    row.resend_marked,
                ],
            )?;
            Ok(tx.commit()?)
        })
    }

    /// The wallet's sessions, newest first (by `updated_at`, then id).
    pub fn shared_sessions(&self, wallet_id: &str) -> Result<Vec<SharedSessionRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM shared_mn_sessions WHERE wallet_id = ?1
             ORDER BY updated_at DESC, id"
        ))?;
        let rows = stmt.query_map([wallet_id], read_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn shared_session(&self, wallet_id: &str, id: &str) -> Result<Option<SharedSessionRow>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                &format!(
                    "SELECT {COLUMNS} FROM shared_mn_sessions WHERE wallet_id = ?1 AND id = ?2"
                ),
                params![wallet_id, id],
                read_row,
            )
            .optional()?)
    }

    /// Writes a session's mutable fields, synced (see
    /// [`SharedSessionUpdate`]). `false`, and nothing written, when the
    /// session is gone, or is out and the write would give it other signed
    /// bytes than the ones that may have left.
    pub fn update_shared_session_durable(
        &self,
        wallet_id: &str,
        id: &str,
        update: &SharedSessionUpdate,
    ) -> Result<bool> {
        self.durably(|conn| {
            Ok(conn.execute(
                "UPDATE shared_mn_sessions SET envelope = ?3, my_shares = ?4, contribution = ?5,
                     approved_terms = ?6, signed_tx = COALESCE(?7, signed_tx),
                     txid = COALESCE(?8, txid), last_error = ?9, updated_at = ?10
                 WHERE wallet_id = ?1 AND id = ?2
                   AND (out_at IS NULL OR ?7 IS NULL OR signed_tx = ?7)",
                params![
                    wallet_id,
                    id,
                    update.envelope,
                    update.my_shares,
                    update.contribution,
                    update.approved_terms,
                    update.signed_tx,
                    update.txid,
                    update.last_error,
                    sql_u64(update.updated_at),
                ],
            )? == 1)
        })
    }

    /// Replaces a session's reservation (MG-04b D33, `set_shared_fee`, and
    /// a participant's join), in one synced transaction: the old outpoints
    /// are unlocked, the new ones (`reserved`, a JSON array of
    /// `"txid:vout"`) locked, and the row's `reserved`, `contribution`,
    /// `my_shares` and `envelope` replaced. An
    /// outpoint in both stays locked. `false`, and nothing written, when
    /// the session is gone or is out: its coins are never released then.
    #[expect(clippy::too_many_arguments, reason = "one replaced reservation")]
    pub fn replace_shared_session_reservation_durable(
        &self,
        wallet_id: &str,
        id: &str,
        reserved: &str,
        contribution: Option<&str>,
        my_shares: &str,
        envelope: &str,
        updated_at: u64,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let old: Option<String> = tx
                .query_row(
                    "SELECT reserved FROM shared_mn_sessions
                     WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NULL",
                    params![wallet_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(old) = old else {
                return Ok(false);
            };
            unlock_reserved(&tx, wallet_id, id, &old, now)?;
            lock_reserved(&tx, wallet_id, reserved, now)?;
            tx.execute(
                "UPDATE shared_mn_sessions SET reserved = ?3, contribution = ?4, my_shares = ?5,
                     envelope = ?6, updated_at = ?7
                 WHERE wallet_id = ?1 AND id = ?2",
                params![
                    wallet_id,
                    id,
                    reserved,
                    contribution,
                    my_shares,
                    envelope,
                    sql_u64(updated_at)
                ],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Marks a session out, synced, before its signed bytes can leave the
    /// wallet: `signed_tx`, `txid` and `out_at` are written together. The
    /// first `out_at` stays; writing the same bytes again is a no-op that
    /// returns `true`. `false`, and nothing written, when the session is
    /// gone or already out with other bytes.
    pub fn mark_shared_session_out_durable(
        &self,
        wallet_id: &str,
        id: &str,
        signed_tx: &[u8],
        txid: &str,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            Ok(conn.execute(
                "UPDATE shared_mn_sessions SET signed_tx = ?3, txid = ?4,
                     out_at = COALESCE(out_at, ?5), updated_at = MAX(updated_at, ?5)
                 WHERE wallet_id = ?1 AND id = ?2 AND (out_at IS NULL OR signed_tx = ?3)",
                params![wallet_id, id, signed_tx, txid, sql_u64(now)],
            )? == 1)
        })
    }

    /// Records how a hand-off of a session's bytes ended: `error`, its
    /// failure's code, or `None`. `false` when the session is gone.
    pub fn record_shared_session_attempt(
        &self,
        wallet_id: &str,
        id: &str,
        error: Option<&str>,
    ) -> Result<bool> {
        Ok(self.conn().execute(
            "UPDATE shared_mn_sessions SET last_error = ?3 WHERE wallet_id = ?1 AND id = ?2",
            params![wallet_id, id, error],
        )? == 1)
    }

    /// Records an out session's abandon spend (MG-04b §9.3, MG-10 §4.4),
    /// synced, before its bytes can leave: `abandon_txid` and `abandon_tx`
    /// set and an entry appended to `abandon_log` with no outcome. A txid
    /// already logged keeps its entry, whose missing or `not_sent` outcome
    /// becomes `maybe_sent`: its bytes leave again, after a hand-off that may
    /// be out or that a crash may follow. That entry takes `fee` and
    /// `inputs` where it has none (an older build's legacy entry): the same
    /// txid is the same spend. `legacy_bound` is cleared when
    /// `inputs`, a JSON array of `"txid:vout"`, hold every outpoint of the
    /// stored `reserved`. `Some(logged)`, whether the txid was already
    /// logged; `None`, and nothing written, when the session is gone or isn't
    /// out.
    #[expect(clippy::too_many_arguments, reason = "one abandon spend")]
    pub fn set_shared_session_abandon_durable(
        &self,
        wallet_id: &str,
        id: &str,
        txid: &str,
        signed_tx: &[u8],
        fee: u64,
        inputs: &str,
        now: u64,
    ) -> Result<Option<bool>> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let reserved: Option<String> = tx
                .query_row(
                    "SELECT reserved FROM shared_mn_sessions
                     WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NOT NULL",
                    params![wallet_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(reserved) = reserved else {
                return Ok(None);
            };
            let spent = outpoints(&tx, inputs)?;
            let whole = outpoints(&tx, &reserved)?.iter().all(|o| spent.contains(o));
            let entry = abandon_entry(&tx, wallet_id, id, txid)?;
            let logged = entry.is_some();
            tx.execute(
                "UPDATE shared_mn_sessions SET abandon_txid = ?3, abandon_tx = ?4,
                     abandon_log = CASE WHEN ?8 THEN abandon_log ELSE json_insert(
                         COALESCE(abandon_log, '[]'), '$[#]',
                         json_object('txid', ?3, 'fee', ?5, 'inputs', json(?6),
                             'signed_at', ?7, 'outcome', NULL, 'code', NULL,
                             'legacy', json('false'))) END,
                     legacy_bound = CASE WHEN ?9 THEN 0 ELSE legacy_bound END,
                     updated_at = MAX(updated_at, ?7)
                 WHERE wallet_id = ?1 AND id = ?2",
                params![
                    wallet_id,
                    id,
                    txid,
                    signed_tx,
                    sql_u64(fee),
                    inputs,
                    sql_u64(now),
                    logged,
                    whole
                ],
            )?;
            if let Some((index, _)) = entry {
                tx.execute(
                    "UPDATE shared_mn_sessions SET abandon_log = json_set(abandon_log,
                         '$[' || ?3 || '].fee', COALESCE(
                             json_extract(abandon_log, '$[' || ?3 || '].fee'), ?4),
                         '$[' || ?3 || '].inputs', json(CASE
                             WHEN json_array_length(abandon_log, '$[' || ?3 || '].inputs') > 0
                             THEN json_extract(abandon_log, '$[' || ?3 || '].inputs')
                             ELSE ?5 END))
                     WHERE wallet_id = ?1 AND id = ?2",
                    params![wallet_id, id, index, sql_u64(fee), inputs],
                )?;
            }
            if let Some((index, None | Some(AbandonOutcome::NotSent))) = entry {
                set_entry_outcome(
                    &tx,
                    wallet_id,
                    id,
                    index,
                    AbandonOutcome::MaybeSent,
                    None,
                    now,
                )?;
            }
            tx.commit()?;
            Ok(Some(logged))
        })
    }

    /// Before a replay of a logged abandon spend, synced: its entry's
    /// missing outcome becomes `maybe_sent` (a replay's refusal can't show
    /// the first hand-off never left). Any recorded outcome stays. `false`
    /// when the session or the entry is gone or the session isn't out.
    pub fn mark_shared_abandon_replay_durable(
        &self,
        wallet_id: &str,
        id: &str,
        txid: &str,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let Some((index, outcome)) = abandon_entry(conn, wallet_id, id, txid)? else {
                return Ok(false);
            };
            if outcome.is_none() {
                set_entry_outcome(
                    conn,
                    wallet_id,
                    id,
                    index,
                    AbandonOutcome::MaybeSent,
                    None,
                    now,
                )?;
            }
            Ok(true)
        })
    }

    /// Folds one hand-off of the logged abandon spend `txid` into its entry
    /// and writes `code` as `last_error`, synced. Forward only: a missing
    /// outcome becomes `not_sent` only on the spend's `first` hand-off;
    /// `maybe_sent` and `sent` replace a missing or `not_sent` one, `sent` a
    /// `maybe_sent` one. Any other result (a replay's refusal among them)
    /// leaves the entry as it is. `false` when the session or the entry is
    /// gone or the session isn't out.
    #[expect(clippy::too_many_arguments, reason = "one hand-off's result")]
    pub fn record_shared_abandon_outcome_durable(
        &self,
        wallet_id: &str,
        id: &str,
        txid: &str,
        outcome: AbandonOutcome,
        code: Option<&str>,
        first: bool,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let Some((index, current)) = abandon_entry(&tx, wallet_id, id, txid)? else {
                return Ok(false);
            };
            if let Some(next) = fold(current, outcome, first) {
                set_entry_outcome(&tx, wallet_id, id, index, next, code, now)?;
            }
            tx.execute(
                "UPDATE shared_mn_sessions SET last_error = ?3, updated_at = MAX(updated_at, ?4)
                 WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NOT NULL",
                params![wallet_id, id, code, sql_u64(now)],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Immediately before a resend of an out session's own bytes is handed
    /// off, synced: `last_error` becomes [`RESEND_IN_PROGRESS`] and
    /// `resend_marked` is set for good, so a crash in the hand-off never
    /// reads as the earlier attempt's refusal. `false` when the session is
    /// gone or isn't out.
    pub fn mark_shared_session_resend_durable(&self, wallet_id: &str, id: &str) -> Result<bool> {
        self.durably(|conn| {
            Ok(conn.execute(
                "UPDATE shared_mn_sessions SET last_error = ?3, resend_marked = 1
                 WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NOT NULL",
                params![wallet_id, id, RESEND_IN_PROGRESS],
            )? == 1)
        })
    }

    /// Deletes a session nothing of which may be out and unlocks its
    /// coins, in one synced transaction: `false` (and nothing deleted or
    /// unlocked) when its `out_at` is set or it is gone.
    pub fn delete_unsent_shared_session_durable(
        &self,
        wallet_id: &str,
        id: &str,
        now: u64,
    ) -> Result<bool> {
        self.delete_shared_session_where(
            "DELETE FROM shared_mn_sessions
             WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NULL RETURNING reserved",
            params![wallet_id, id],
            wallet_id,
            id,
            now,
        )
    }

    /// Deletes a session marked out with `txid` whose bytes the caller has
    /// found were never handed off, and unlocks its coins, in one synced
    /// transaction: `false` (and nothing deleted or unlocked) when it isn't
    /// out, is out with another txid, or is gone.
    pub fn delete_out_shared_session_durable(
        &self,
        wallet_id: &str,
        id: &str,
        txid: &str,
        now: u64,
    ) -> Result<bool> {
        self.delete_shared_session_where(
            "DELETE FROM shared_mn_sessions
             WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NOT NULL AND txid = ?3
             RETURNING reserved",
            params![wallet_id, id, txid],
            wallet_id,
            id,
            now,
        )
    }

    fn delete_shared_session_where(
        &self,
        delete: &str,
        params: &[&dyn rusqlite::ToSql],
        wallet_id: &str,
        id: &str,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let reserved: Option<String> = tx.query_row(delete, params, |r| r.get(0)).optional()?;
            let Some(reserved) = reserved else {
                return Ok(false);
            };
            unlock_reserved(&tx, wallet_id, id, &reserved, now)?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Ends a session nothing of which is out by its own choice (MG-04b
    /// D102, a key change abandoned before its send): its coins unlocked,
    /// `reserved` emptied and `contribution` replaced (the record of the
    /// abandon), the row kept, in one synced transaction. `false`, and
    /// nothing written, when the session is gone or out.
    pub fn abandon_unsent_shared_session_durable(
        &self,
        wallet_id: &str,
        id: &str,
        contribution: &str,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let reserved: Option<String> = tx
                .query_row(
                    "SELECT reserved FROM shared_mn_sessions
                     WHERE wallet_id = ?1 AND id = ?2 AND out_at IS NULL",
                    params![wallet_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(reserved) = reserved else {
                return Ok(false);
            };
            unlock_reserved(&tx, wallet_id, id, &reserved, now)?;
            tx.execute(
                "UPDATE shared_mn_sessions SET reserved = '[]', contribution = ?3, updated_at = ?4
                 WHERE wallet_id = ?1 AND id = ?2",
                params![wallet_id, id, contribution, sql_u64(now)],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }

    /// Unlocks a session's coins and forgets that it held them (`reserved`
    /// becomes `[]`), keeping the row, in one synced transaction: for a
    /// session that is confirmed, conflicted or dead. `expected` is the
    /// `reserved` value the caller judged the session by: when the row's
    /// is another now (a fee change re-reserved it since), nothing is
    /// unlocked or written. Idempotent; `false` when the session is gone
    /// or its `reserved` isn't `expected`.
    pub fn release_shared_session_locks_durable(
        &self,
        wallet_id: &str,
        id: &str,
        expected: &str,
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let reserved: Option<String> = tx
                .query_row(
                    "SELECT reserved FROM shared_mn_sessions WHERE wallet_id = ?1 AND id = ?2",
                    params![wallet_id, id],
                    |r| r.get(0),
                )
                .optional()?;
            if reserved.as_deref() != Some(expected) {
                return Ok(false);
            }
            unlock_reserved(&tx, wallet_id, id, expected, now)?;
            tx.execute(
                "UPDATE shared_mn_sessions SET reserved = '[]' WHERE wallet_id = ?1 AND id = ?2",
                params![wallet_id, id],
            )?;
            tx.commit()?;
            Ok(true)
        })
    }
}
