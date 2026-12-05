//! The single writer of `dp_registration` (DASHPAY §3.4 "Registration rows",
//! ROADMAP DP1-02): every statement that writes the table is here, and the
//! asset-lock outpoint reaches the column only as a [`LockOutpoint`], the one
//! canonical text the byte-wise unique index needs.

use rusqlite::{OptionalExtension, Row, params};

use crate::{AppDb, AppDbError, Result};

/// An asset-lock outpoint in the canonical text of `dp_registration_lock`:
/// the lower-case hex txid in display order, `:`, the decimal vout
/// (`OutPoint`'s `Display`). The index is byte-wise, so `'AB…:0'` and
/// `'ab…:0'` would count as two flows: [`LockOutpoint::parse`] normalizes
/// upper-case hex and refuses every other spelling.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LockOutpoint(String);

impl LockOutpoint {
    /// `None` unless `text` is 64 hex digits (either case), one `:`, and a
    /// `u32` in plain decimal (no sign, no leading zero, no whitespace).
    pub fn parse(text: &str) -> Option<Self> {
        let (txid, vout) = text.split_once(':')?;
        if txid.len() != 64 || !txid.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        if vout.is_empty()
            || !vout.bytes().all(|b| b.is_ascii_digit())
            || (vout.len() > 1 && vout.starts_with('0'))
        {
            return None;
        }
        let vout: u32 = vout.parse().ok()?;
        Some(Self(format!("{}:{vout}", txid.to_ascii_lowercase())))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for LockOutpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// One `dp_registration` row as stored. `phase` and `funding` are the
/// engine's encodings; this crate does not interpret them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistrationRow {
    pub id: i64,
    pub identity_index: Option<u32>,
    pub identity: Option<String>,
    pub label: String,
    pub temp_label: Option<String>,
    pub funding: String,
    pub initial_profile: Option<String>,
    pub asset_lock_outpoint: Option<String>,
    pub phase: String,
    /// The failure code; set exactly when the flow failed.
    pub error: Option<String>,
    pub retryable: bool,
    /// Why the name step ended without the name, on a flow whose identity
    /// exists (it settles: the flow ends `Done`).
    pub name_error: Option<String>,
    /// Why the initial profile was not published, the same way.
    pub profile_error: Option<String>,
    pub temporary_name_outcome: Option<String>,
    /// The generation of the claim that holds the row
    /// ([`AppDb::claim_registration`]).
    pub owner: u64,
    pub created_at: u64,
    pub updated_at: u64,
}

/// A row to insert at `Draft` (or, adopting a lock, at a later phase).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewRegistration {
    pub identity_index: Option<u32>,
    pub identity: Option<String>,
    pub label: String,
    pub temp_label: Option<String>,
    pub funding: String,
    pub initial_profile: Option<String>,
    pub phase: String,
}

/// What one transition changes. `None` leaves a column as it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RegistrationChange {
    pub phase: Option<String>,
    pub identity_index: Option<u32>,
    pub identity: Option<String>,
    pub outpoint: Option<LockOutpoint>,
    /// `Some(Some((code, retryable)))` fails the flow; `Some(None)` clears
    /// a failure (a resume).
    pub failure: Option<Option<(String, bool)>>,
    /// The `ProfileCreated` step consumed it.
    pub clear_initial_profile: bool,
    /// The library dropped the lock before it reached the wire (a
    /// definitive rejection): the flow is unfunded again.
    pub clear_outpoint: bool,
    /// Records why the name step ended without the name.
    pub name_error: Option<String>,
    /// Records why the initial profile was not published.
    pub profile_error: Option<String>,
    pub temporary_name_outcome: Option<String>,
    /// Replaces the funding record (an invitation's request outcome,
    /// DP5-03 D8).
    pub funding: Option<String>,
}

/// How [`AppDb::adopt_registration_lock`] ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Adoption {
    /// A new row holds the lock.
    Inserted(i64),
    /// The row that already held the lock.
    Existing(i64),
    /// No row holds the lock, and a row of the wallet holds the new row's
    /// identity index: nothing is written.
    IndexHeld,
}

/// How a compare-and-set update ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationUpdate {
    Applied,
    /// The row is gone, or no longer in the expected phase and failure
    /// state: another writer moved it first.
    Stale,
    /// Another flow of the wallet already holds the outpoint (the unique
    /// index): one asset lock funds one flow.
    LockTaken,
}

const COLUMNS: &str = "id, identity_index, identity, label, temp_label, funding, initial_profile,
     asset_lock_outpoint, phase, error, retryable, owner, created_at, updated_at, name_error,
     profile_error, temporary_name_outcome";

fn read_row(r: &Row<'_>) -> rusqlite::Result<RegistrationRow> {
    Ok(RegistrationRow {
        id: r.get(0)?,
        identity_index: r.get::<_, Option<i64>>(1)?.map(|i| i as u32),
        identity: r.get(2)?,
        label: r.get(3)?,
        temp_label: r.get(4)?,
        funding: r.get(5)?,
        initial_profile: r.get(6)?,
        asset_lock_outpoint: r.get(7)?,
        phase: r.get(8)?,
        error: r.get(9)?,
        retryable: r.get::<_, i64>(10)? != 0,
        owner: r.get::<_, i64>(11)? as u64,
        created_at: r.get::<_, i64>(12)? as u64,
        updated_at: r.get::<_, i64>(13)? as u64,
        name_error: r.get(14)?,
        profile_error: r.get(15)?,
        temporary_name_outcome: r.get(16)?,
    })
}

fn is_lock_conflict(e: &rusqlite::Error) -> bool {
    matches!(
        e,
        rusqlite::Error::SqliteFailure(f, Some(msg))
            if f.code == rusqlite::ErrorCode::ConstraintViolation
                && msg.contains("dp_registration.asset_lock_outpoint")
    )
}

impl AppDb {
    /// Inserts a flow and returns its id (`WalletRemoved` once the wallet was
    /// removed, DEC-210).
    pub fn insert_registration(
        &self,
        wallet_id: &str,
        row: &NewRegistration,
        now: u64,
    ) -> Result<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO dp_registration
                 (wallet_id, identity_index, identity, label, temp_label, funding,
                  initial_profile, phase, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
            params![
                wallet_id,
                row.identity_index.map(i64::from),
                row.identity,
                row.label,
                row.temp_label,
                row.funding,
                row.initial_profile,
                row.phase,
                now as i64,
            ],
        )?;
        if conn.changes() == 0 {
            return Err(AppDbError::WalletRemoved(wallet_id.to_owned()));
        }
        Ok(conn.last_insert_rowid())
    }

    /// The flow that holds `outpoint`, or a new one at `row` holding it:
    /// keyed on the lock with the unique index's own predicate, so a
    /// stranded lock's row is reused, never doubled (§3.4 rule 5). A new
    /// row never takes an identity index a row of the wallet holds, in the
    /// same statement: two keys there would be one.
    pub fn adopt_registration_lock(
        &self,
        wallet_id: &str,
        outpoint: &LockOutpoint,
        row: &NewRegistration,
        now: u64,
    ) -> Result<Adoption> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let inserted: Option<i64> = tx
            .query_row(
                "INSERT INTO dp_registration
                     (wallet_id, identity_index, identity, label, temp_label, funding,
                      initial_profile, asset_lock_outpoint, phase, created_at, updated_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10
                 WHERE ?2 IS NULL OR NOT EXISTS (
                     SELECT 1 FROM dp_registration WHERE wallet_id = ?1 AND identity_index = ?2)
                 ON CONFLICT (wallet_id, asset_lock_outpoint)
                     WHERE asset_lock_outpoint IS NOT NULL
                 DO NOTHING
                 RETURNING id",
                params![
                    wallet_id,
                    row.identity_index.map(i64::from),
                    row.identity,
                    row.label,
                    row.temp_label,
                    row.funding,
                    row.initial_profile,
                    outpoint.as_str(),
                    row.phase,
                    now as i64,
                ],
                |r| r.get(0),
            )
            .optional()?;
        let adopted = match inserted {
            Some(id) => Adoption::Inserted(id),
            None => tx
                .query_row(
                    "SELECT id FROM dp_registration
                     WHERE wallet_id = ?1 AND asset_lock_outpoint = ?2",
                    params![wallet_id, outpoint.as_str()],
                    |r| r.get(0),
                )
                .optional()?
                .map_or(Adoption::IndexHeld, Adoption::Existing),
        };
        tx.commit()?;
        Ok(adopted)
    }

    /// Every flow of the wallet, oldest first.
    pub fn registration_rows(&self, wallet_id: &str) -> Result<Vec<RegistrationRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM dp_registration WHERE wallet_id = ?1 ORDER BY id"
        ))?;
        let rows = stmt.query_map([wallet_id], read_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Every flow of every wallet (DP5-03: the stash's holds are per
    /// network, not per wallet).
    pub fn all_registration_rows(&self) -> Result<Vec<RegistrationRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM dp_registration ORDER BY id"
        ))?;
        let rows = stmt.query_map([], read_row)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn registration_row(&self, wallet_id: &str, id: i64) -> Result<Option<RegistrationRow>> {
        Ok(self
            .conn()
            .query_row(
                &format!("SELECT {COLUMNS} FROM dp_registration WHERE wallet_id = ?1 AND id = ?2"),
                params![wallet_id, id],
                read_row,
            )
            .optional()?)
    }

    /// Takes the row for a new claim: raises its `owner` and returns the new
    /// generation, which every later write of the claim names. `None` if
    /// the row is gone.
    pub fn claim_registration(&self, wallet_id: &str, id: i64) -> Result<Option<u64>> {
        Ok(self
            .conn()
            .query_row(
                "UPDATE dp_registration SET owner = owner + 1
                 WHERE wallet_id = ?1 AND id = ?2
                 RETURNING owner",
                params![wallet_id, id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(|owner| owner as u64))
    }

    /// Replaces the row's `funding` with `funding` if it still reads
    /// `expected`, the row is `keys_prepared`, not failed, and still held by
    /// `owner`, and writes its `local:` markers beside it, in one
    /// transaction synced to disk before it returns: a Shielded-funded row
    /// names the identity its create makes before the create's dispatch
    /// artifact is written (C-funding F11), and the marker says the name was
    /// written on this install. Whether it was written.
    pub fn set_registration_funding_durable(
        &self,
        (wallet_id, id, owner): (&str, i64, u64),
        (expected, funding): (&str, &str),
        markers: &[(&str, &str)],
        now: u64,
    ) -> Result<bool> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            let n = tx.execute(
                "UPDATE dp_registration SET funding = ?5, updated_at = ?6
                 WHERE wallet_id = ?1 AND id = ?2 AND owner = ?3 AND funding = ?4
                     AND phase = 'keys_prepared' AND error IS NULL",
                params![wallet_id, id, owner as i64, expected, funding, now as i64],
            )?;
            if n == 0 {
                return Ok(false);
            }
            let scope = crate::local_scope(wallet_id);
            for &(marker, value) in markers {
                Self::put_setting(&tx, &scope, marker, Some(value))?;
            }
            tx.commit()?;
            Ok(true)
        })
    }

    pub fn record_temporary_name_registered(
        &self,
        wallet: &str,
        draft: i64,
        identity: &str,
        label: &str,
    ) -> Result<bool> {
        let updated = self.conn().execute(
            "UPDATE dp_registration SET temporary_name_outcome = 'registered'
             WHERE wallet_id = ?1 AND id = ?2 AND identity = ?3 AND temp_label = ?4
               AND phase IN ('contested', 'profile_created', 'done')
               AND temporary_name_outcome IS NOT 'registered'",
            params![wallet, draft, identity, label],
        )?;
        Ok(updated == 1)
    }

    /// Applies `change` if the row is still in `phase` with the failure
    /// state `failed` (compare and set), and still held by `owner`: one
    /// transition, one writer. Evidence (a lock's outpoint the library
    /// tracked) is written under the owner read with it (DEC-173).
    #[expect(
        clippy::too_many_arguments,
        reason = "the compare-and-set's expected owner, phase and failure"
    )]
    pub fn update_registration(
        &self,
        wallet_id: &str,
        id: i64,
        owner: u64,
        phase: &str,
        failed: bool,
        change: &RegistrationChange,
        now: u64,
    ) -> Result<RegistrationUpdate> {
        let (set_failure, error, retryable) = match &change.failure {
            None => (false, None, false),
            Some(None) => (true, None, false),
            Some(Some((code, retryable))) => (true, Some(code.as_str()), *retryable),
        };
        let written = self.conn().execute(
            "UPDATE dp_registration SET
                 phase = COALESCE(?4, phase),
                 identity_index = COALESCE(?5, identity_index),
                 identity = COALESCE(?6, identity),
                 asset_lock_outpoint = CASE WHEN ?14 THEN NULL ELSE COALESCE(?7, asset_lock_outpoint) END,
                 error = CASE WHEN ?8 THEN ?9 ELSE error END,
                 retryable = CASE WHEN ?8 THEN ?10 ELSE retryable END,
                 initial_profile = CASE WHEN ?11 THEN NULL ELSE initial_profile END,
                 name_error = COALESCE(?16, name_error),
                 profile_error = COALESCE(?17, profile_error),
                 funding = COALESCE(?18, funding),
                 temporary_name_outcome = COALESCE(?19, temporary_name_outcome),
                 updated_at = ?12
             WHERE wallet_id = ?1 AND id = ?2 AND phase = ?3 AND (error IS NOT NULL) = ?13
                 AND owner = ?15",
            params![
                wallet_id,
                id,
                phase,
                change.phase,
                change.identity_index.map(i64::from),
                change.identity,
                change.outpoint.as_ref().map(LockOutpoint::as_str),
                set_failure,
                error,
                retryable,
                change.clear_initial_profile,
                now as i64,
                failed,
                change.clear_outpoint,
                owner as i64,
                change.name_error,
                change.profile_error,
                change.funding,
                change.temporary_name_outcome,
            ],
        );
        match written {
            Ok(1) => Ok(RegistrationUpdate::Applied),
            Ok(_) => Ok(RegistrationUpdate::Stale),
            Err(e) if is_lock_conflict(&e) => Ok(RegistrationUpdate::LockTaken),
            Err(e) => Err(AppDbError::from(e)),
        }
    }

    /// Deletes a flow (a discard) held by `owner`, if it is still in
    /// `phase` with the lock `outpoint` it was judged on: a lock recorded
    /// since (the tap, "Finish transfers") keeps it. `false` if it was not
    /// deleted.
    pub fn delete_registration(
        &self,
        wallet_id: &str,
        id: i64,
        owner: u64,
        phase: &str,
        outpoint: Option<&str>,
    ) -> Result<bool> {
        Ok(self.conn().execute(
            "DELETE FROM dp_registration
             WHERE wallet_id = ?1 AND id = ?2 AND owner = ?3 AND phase = ?4
                 AND asset_lock_outpoint IS ?5",
            params![wallet_id, id, owner as i64, phase, outpoint],
        )? == 1)
    }
}
