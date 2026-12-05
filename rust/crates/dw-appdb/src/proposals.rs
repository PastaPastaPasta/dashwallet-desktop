//! The wallet's own governance proposals (`mg_proposals`, MG-06 §2.4, D4):
//! one row per proposal, saved before its fee transaction is broadcast and
//! carried by a `.dwbackup` (MG-00 D18). Every statement that writes the
//! table is here. The columns are the engine's facts; this crate does not
//! interpret `data` or `fee_tx`.

use rusqlite::{Row, params};

use crate::{AppDb, AppDbError, Result};

/// One `mg_proposals` row as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposalRow {
    pub wallet_id: String,
    /// The object hash, wire order.
    pub hash: [u8; 32],
    pub revision: i32,
    /// The object's time, UNIX seconds.
    pub time: i64,
    /// The proposal JSON bytes.
    pub data: Vec<u8>,
    /// The fee transaction's txid, wire order.
    pub fee_txid: [u8; 32],
    /// The signed fee transaction, consensus bytes.
    pub fee_tx: Vec<u8>,
    /// When the row was saved, UNIX seconds.
    pub created_at: u64,
    /// When the hand-off of the fee was entered; `None` until then.
    pub fee_sent_at: Option<u64>,
    /// When a peer fetched the object; `None` until then.
    pub submitted_at: Option<u64>,
    pub last_error: Option<String>,
}

const COLUMNS: &str = "wallet_id, hash, revision, time, data, fee_txid, fee_tx, created_at,
     fee_sent_at, submitted_at, last_error";

fn corrupt(what: &str, value: impl std::fmt::Display) -> AppDbError {
    AppDbError::Corrupt(format!("mg_proposals.{what} {value}"))
}

fn to_db(what: &str, v: u64) -> Result<i64> {
    i64::try_from(v).map_err(|_| corrupt(what, v))
}

fn from_db(what: &str, v: i64) -> Result<u64> {
    u64::try_from(v).map_err(|_| corrupt(what, v))
}

fn key(what: &str, bytes: Vec<u8>) -> Result<[u8; 32]> {
    bytes
        .try_into()
        .map_err(|b: Vec<u8>| corrupt(what, format!("of {} bytes", b.len())))
}

/// One row, its values checked against their domains.
fn read_row(r: &Row<'_>) -> rusqlite::Result<Result<ProposalRow>> {
    let wallet_id: String = r.get(0)?;
    let hash: Vec<u8> = r.get(1)?;
    let revision: i64 = r.get(2)?;
    let time: i64 = r.get(3)?;
    let data: Vec<u8> = r.get(4)?;
    let fee_txid: Vec<u8> = r.get(5)?;
    let fee_tx: Vec<u8> = r.get(6)?;
    let created_at: i64 = r.get(7)?;
    let fee_sent_at: Option<i64> = r.get(8)?;
    let submitted_at: Option<i64> = r.get(9)?;
    let last_error: Option<String> = r.get(10)?;
    Ok((|| {
        Ok(ProposalRow {
            wallet_id,
            hash: key("hash", hash)?,
            revision: i32::try_from(revision).map_err(|_| corrupt("revision", revision))?,
            time,
            data,
            fee_txid: key("fee_txid", fee_txid)?,
            fee_tx,
            created_at: from_db("created_at", created_at)?,
            fee_sent_at: fee_sent_at.map(|v| from_db("fee_sent_at", v)).transpose()?,
            submitted_at: submitted_at
                .map(|v| from_db("submitted_at", v))
                .transpose()?,
            last_error,
        })
    })())
}

impl AppDb {
    /// Saves a proposal before its fee is broadcast, durably: committed
    /// under `synchronous=FULL`, since a row lost to a power cut after the
    /// broadcast burns the fee (MG-06 D4). A duplicate key is an error (the
    /// caller never saves one proposal twice); `WalletRemoved` once the
    /// wallet was removed (DEC-210).
    pub fn insert_proposal(&self, row: &ProposalRow) -> Result<()> {
        let created_at = to_db("created_at", row.created_at)?;
        let fee_sent_at = row
            .fee_sent_at
            .map(|v| to_db("fee_sent_at", v))
            .transpose()?;
        let submitted_at = row
            .submitted_at
            .map(|v| to_db("submitted_at", v))
            .transpose()?;
        self.durably(|conn| {
            conn.execute(
                &format!(
                    "INSERT INTO mg_proposals ({COLUMNS})
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"
                ),
                params![
                    row.wallet_id,
                    row.hash.as_slice(),
                    row.revision,
                    row.time,
                    row.data,
                    row.fee_txid.as_slice(),
                    row.fee_tx,
                    created_at,
                    fee_sent_at,
                    submitted_at,
                    row.last_error,
                ],
            )?;
            if conn.changes() == 0 {
                return Err(AppDbError::WalletRemoved(row.wallet_id.clone()));
            }
            Ok(())
        })
    }

    /// The proposals of `wallet_id`, or of every wallet if `None`, newest
    /// first (`created_at` descending, then `hash`).
    pub fn proposals(&self, wallet_id: Option<&str>) -> Result<Vec<ProposalRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM mg_proposals
             WHERE ?1 IS NULL OR wallet_id = ?1
             ORDER BY created_at DESC, hash, wallet_id"
        ))?;
        let rows = stmt
            .query_map(params![wallet_id], read_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().collect()
    }

    /// Records the hand-off of the fee at `at`, if none was recorded.
    /// Returns whether a row changed.
    pub fn mark_proposal_sent(&self, wallet_id: &str, hash: &[u8; 32], at: u64) -> Result<bool> {
        self.mark("fee_sent_at", wallet_id, hash, at)
    }

    /// Records a resend's hand-off at `at` (unless one is recorded) and
    /// `provisional` as its error until the attempt's outcome replaces it,
    /// in one statement: a crash before the broadcast leaves the row
    /// reading unsent (MG-06 D10, review r2 m-2). Returns whether a row
    /// changed.
    pub fn mark_proposal_resending(
        &self,
        wallet_id: &str,
        hash: &[u8; 32],
        at: u64,
        provisional: &str,
    ) -> Result<bool> {
        let at = to_db("fee_sent_at", at)?;
        Ok(self.conn().execute(
            "UPDATE mg_proposals SET fee_sent_at = COALESCE(fee_sent_at, ?3), last_error = ?4
             WHERE wallet_id = ?1 AND hash = ?2",
            params![wallet_id, hash.as_slice(), at, provisional],
        )? == 1)
    }

    /// Records that a peer fetched the object at `at`, if none was
    /// recorded. Returns whether a row changed.
    pub fn mark_proposal_submitted(
        &self,
        wallet_id: &str,
        hash: &[u8; 32],
        at: u64,
    ) -> Result<bool> {
        self.mark("submitted_at", wallet_id, hash, at)
    }

    fn mark(&self, column: &str, wallet_id: &str, hash: &[u8; 32], at: u64) -> Result<bool> {
        let at = to_db(column, at)?;
        Ok(self.conn().execute(
            &format!(
                "UPDATE mg_proposals SET {column} = ?3
                 WHERE wallet_id = ?1 AND hash = ?2 AND {column} IS NULL"
            ),
            params![wallet_id, hash.as_slice(), at],
        )? == 1)
    }

    /// Sets (or, with `None`, clears) the last failure's code. A missing
    /// row is not an error.
    pub fn set_proposal_error(
        &self,
        wallet_id: &str,
        hash: &[u8; 32],
        error: Option<&str>,
    ) -> Result<()> {
        self.conn().execute(
            "UPDATE mg_proposals SET last_error = ?3 WHERE wallet_id = ?1 AND hash = ?2",
            params![wallet_id, hash.as_slice(), error],
        )?;
        Ok(())
    }

    /// Keeps the proposals `hashes` of `wallet_id` past its removal (MG-06
    /// D23), durably, in place of what an earlier removal kept: its
    /// readmission ([`AppDb::readmit_wallet`]) copies them back, so a fee
    /// that may be out stays tied to its object.
    pub fn keep_proposals(&self, wallet_id: &str, hashes: &[[u8; 32]]) -> Result<()> {
        self.durably(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "DELETE FROM mg_proposals_kept WHERE wallet_id = ?1",
                [wallet_id],
            )?;
            let copy = format!(
                "INSERT INTO mg_proposals_kept ({COLUMNS})
                 SELECT {COLUMNS} FROM mg_proposals WHERE wallet_id = ?1 AND hash = ?2"
            );
            for hash in hashes {
                tx.execute(&copy, params![wallet_id, hash.as_slice()])?;
            }
            Ok(tx.commit()?)
        })
    }

    /// Deletes the proposal `hash` paid by `fee_txid` whose fee was never
    /// handed off (a cancelled hand-off), and the copy a removal racing it
    /// kept (D23): a row with `fee_sent_at` set stays, checked in the same
    /// transaction (MG-06 D4), and so does another create's row of the same
    /// hash (its fee differs). Returns whether a row went.
    pub fn delete_unsent_proposal(
        &self,
        wallet_id: &str,
        hash: &[u8; 32],
        fee_txid: &[u8; 32],
    ) -> Result<bool> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let mut deleted = 0;
        for table in ["mg_proposals", "mg_proposals_kept"] {
            deleted += tx.execute(
                &format!(
                    "DELETE FROM {table} WHERE wallet_id = ?1 AND hash = ?2
                     AND fee_txid = ?3 AND fee_sent_at IS NULL"
                ),
                params![wallet_id, hash.as_slice(), fee_txid.as_slice()],
            )?;
        }
        tx.commit()?;
        Ok(deleted > 0)
    }
}

/// Copies back the proposals `wallet_id`'s removal kept, inside its
/// readmission. The copies stay: a readmission rolled back by a removal
/// finds them again.
pub(crate) fn restore_kept(
    tx: &rusqlite::Transaction<'_>,
    wallet_id: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        &format!(
            "INSERT OR IGNORE INTO mg_proposals ({COLUMNS})
             SELECT {COLUMNS} FROM mg_proposals_kept WHERE wallet_id = ?1"
        ),
        [wallet_id],
    )?;
    Ok(())
}
