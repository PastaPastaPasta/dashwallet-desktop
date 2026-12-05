//! What the changeset tap (DASHPAY §3.5, ROADMAP E0-06) writes to the
//! `dp_events` journal, and the rows it reads to classify a changeset.

use std::collections::HashSet;

use rusqlite::{OptionalExtension, params};

use crate::{AppDb, Result};

/// One `dp_events` row to write. `contact` and `reference` are `""` when the
/// event has none (the table's convention).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalEntry {
    pub identity: String,
    /// The `EventKind` name, snake case (`payment_received`).
    pub kind: &'static str,
    pub contact: String,
    pub reference: String,
    /// `Some` stores the event as read (catch-up silence, §2.7).
    pub read_at: Option<u64>,
    /// Skip the event when the identity already has a row of one of these
    /// kinds for the same contact (once-per-relationship events).
    pub unless_any: &'static [&'static str],
}

/// One `dp_events` row as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalRow {
    pub id: i64,
    pub identity: String,
    pub kind: String,
    pub contact: String,
    pub reference: String,
    pub at: u64,
    pub read_at: Option<u64>,
}

/// One `dp_contest_watch` row: an own contested label being watched until
/// its vote resolves (DP1-04).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContestWatch {
    pub identity: String,
    pub label: String,
    /// When the vote ends, UNIX seconds; 0 while not known.
    pub ends_at: u64,
    /// What the watch last saw (the engine's text); `None` before its first
    /// look.
    pub last_state: Option<String>,
}

/// [`AppDb::journal_page`]'s query: it walks `dp_events_page` from the
/// cursor down, so a page reads only the rows it returns and the ignored
/// ones it skips.
const PAGE_SQL: &str = "SELECT id, identity, kind, contact, ref, at, read_at FROM dp_events
     WHERE wallet_id = ?1 AND identity = ?2 AND id < ?3 ORDER BY id DESC";

/// The newest-first page of one identity's journal rows below a cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalPage {
    pub rows: Vec<JournalRow>,
    /// More rows are older than the last one.
    pub more: bool,
}

impl AppDb {
    /// Writes one changeset's journal events in one transaction, `INSERT OR
    /// IGNORE`: an event already journaled keeps its row (and its read
    /// state), and a removed wallet's insert is skipped by its trigger.
    /// Returns the events this write added, as `(index in events, row id)`:
    /// only these are news (DP2-05).
    pub fn record_events(
        &self,
        wallet_id: &str,
        events: &[JournalEntry],
        now: u64,
    ) -> Result<Vec<(usize, i64)>> {
        self.record_events_if(wallet_id, events, now, || true)
    }

    /// [`Self::record_events`] if `admit` agrees, asked with the database
    /// held, so no other write of it (a removal, a readmission) lands
    /// between the answer and the rows: `false` writes nothing.
    pub fn record_events_if(
        &self,
        wallet_id: &str,
        events: &[JournalEntry],
        now: u64,
        admit: impl FnOnce() -> bool,
    ) -> Result<Vec<(usize, i64)>> {
        let mut conn = self.conn();
        if !admit() {
            return Ok(Vec::new());
        }
        let tx = conn.transaction()?;
        let mut added = Vec::new();
        {
            let mut insert = tx.prepare_cached(
                "INSERT OR IGNORE INTO dp_events
                     (wallet_id, identity, kind, contact, ref, at, read_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            let mut exists = tx.prepare_cached(
                "SELECT 1 FROM dp_events
                 WHERE wallet_id = ?1 AND identity = ?2 AND contact = ?3 AND kind = ?4",
            )?;
            for (i, e) in events.iter().enumerate() {
                let mut seen = false;
                for kind in e.unless_any {
                    if exists.exists(params![wallet_id, e.identity, e.contact, kind])? {
                        seen = true;
                        break;
                    }
                }
                if seen {
                    continue;
                }
                let inserted = insert.execute(params![
                    wallet_id,
                    e.identity,
                    e.kind,
                    e.contact,
                    e.reference,
                    now as i64,
                    e.read_at.map(|t| t as i64),
                ])?;
                if inserted == 1 {
                    added.push((i, tx.last_insert_rowid()));
                }
            }
        }
        tx.commit()?;
        Ok(added)
    }

    /// The identity's rows with an id below `before` (all with `None`),
    /// newest first, at most `limit`, leaving out rows whose contact is in
    /// `skip_contacts` (ignored senders).
    pub fn journal_page(
        &self,
        wallet_id: &str,
        identity: &str,
        before: Option<i64>,
        limit: usize,
        skip_contacts: &[String],
    ) -> Result<JournalPage> {
        let skip: HashSet<&str> = skip_contacts.iter().map(String::as_str).collect();
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(PAGE_SQL)?;
        let before = before.unwrap_or(i64::MAX);
        let mut rows = stmt.query(params![wallet_id, identity, before])?;
        let (mut out, mut more) = (Vec::new(), false);
        while let Some(r) = rows.next()? {
            let row = JournalRow {
                id: r.get(0)?,
                identity: r.get(1)?,
                kind: r.get(2)?,
                contact: r.get(3)?,
                reference: r.get(4)?,
                at: r.get::<_, i64>(5)? as u64,
                read_at: r.get::<_, Option<i64>>(6)?.map(|t| t as u64),
            };
            if skip.contains(row.contact.as_str()) {
                continue;
            }
            if out.len() == limit {
                more = true;
                break;
            }
            out.push(row);
        }
        Ok(JournalPage { rows: out, more })
    }

    /// Marks the identity's unread rows with id ≤ `up_to` read at `now`;
    /// with `contact`, only that contact's (an ignored sender's). How many
    /// rows changed.
    pub fn mark_events_read(
        &self,
        wallet_id: &str,
        identity: &str,
        up_to: i64,
        contact: Option<&str>,
        now: u64,
    ) -> Result<usize> {
        Ok(self.conn().execute(
            "UPDATE dp_events SET read_at = ?4
             WHERE wallet_id = ?1 AND identity = ?2 AND id <= ?3 AND read_at IS NULL
               AND (?5 IS NULL OR contact = ?5)",
            params![wallet_id, identity, up_to, now as i64, contact],
        )?)
    }

    /// The wallet's unread rows per identity (the bell counts).
    pub fn unread_counts(&self, wallet_id: &str) -> Result<Vec<(String, u32)>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT identity, count(*) FROM dp_events
             WHERE wallet_id = ?1 AND read_at IS NULL GROUP BY identity ORDER BY identity",
        )?;
        let rows = stmt.query_map([wallet_id], |r| {
            let n: i64 = r.get(1)?;
            Ok((r.get(0)?, u32::try_from(n).unwrap_or(u32::MAX)))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Every journal row of a wallet, oldest first.
    pub fn journal(&self, wallet_id: &str) -> Result<Vec<JournalRow>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, identity, kind, contact, ref, at, read_at FROM dp_events
             WHERE wallet_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map([wallet_id], |r| {
            Ok(JournalRow {
                id: r.get(0)?,
                identity: r.get(1)?,
                kind: r.get(2)?,
                contact: r.get(3)?,
                reference: r.get(4)?,
                at: r.get::<_, i64>(5)? as u64,
                read_at: r.get::<_, Option<i64>>(6)?.map(|t| t as u64),
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The `dp_registration` row whose asset lock is `outpoint`, in the
    /// canonical text (lower-case hex txid, `:`, decimal vout).
    pub fn registration_for_lock(&self, wallet_id: &str, outpoint: &str) -> Result<Option<i64>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT id FROM dp_registration
                 WHERE wallet_id = ?1 AND asset_lock_outpoint = ?2",
                params![wallet_id, outpoint],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Each of the wallet's registration drafts with its identity index:
    /// `(id, identity_index)`, by id (E0-04 §2a.5: the draft's own funding
    /// key, kept here so a deleted or rolled-back dispatch journal still
    /// finds its tracked asset-lock row). Drafts without an index yet are
    /// left out: they never funded.
    pub fn registration_identity_indices(&self, wallet_id: &str) -> Result<Vec<(i64, u32)>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, identity_index FROM dp_registration
             WHERE wallet_id = ?1 AND identity_index IS NOT NULL ORDER BY id",
        )?;
        let rows = stmt.query_map(params![wallet_id], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, index) = row?;
            // The CHECK keeps it non-negative; an index past u32 is no
            // DIP-13 index, so no tracked row can carry it.
            if let Ok(index) = u32::try_from(index) {
                out.push((id, index));
            }
        }
        Ok(out)
    }

    /// Starts or updates the watch of one of the identity's contested labels.
    /// `ends_at` 0 is "not known yet": it never replaces a known end.
    pub fn watch_contest(
        &self,
        wallet_id: &str,
        identity: &str,
        label: &str,
        ends_at: u64,
    ) -> Result<()> {
        self.conn().execute(
            "INSERT INTO dp_contest_watch (wallet_id, identity, label, ends_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (wallet_id, identity, label) DO UPDATE SET ends_at =
                 CASE WHEN excluded.ends_at > 0 THEN excluded.ends_at ELSE ends_at END",
            params![wallet_id, identity, label, ends_at as i64],
        )?;
        Ok(())
    }

    /// [`Self::watch_contest`] unless the identity already watches the same
    /// contest under another spelling (`same` true for that row's label,
    /// DPNS's homograph folding being the caller's): that row keeps its
    /// label, takes a known `ends_at`, and with `fresh` (Platform has just
    /// shown the identity contending) loses an `unplaced:` state. One
    /// transaction, so two writers cannot both insert. The label watched.
    pub fn watch_contest_once(
        &self,
        wallet_id: &str,
        identity: &str,
        label: &str,
        ends_at: u64,
        fresh: bool,
        same: impl Fn(&str) -> bool,
    ) -> Result<String> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let existing: Option<String> = {
            let mut stmt = tx.prepare_cached(
                "SELECT label FROM dp_contest_watch WHERE wallet_id = ?1 AND identity = ?2",
            )?;
            let labels = stmt.query_map([wallet_id, identity], |r| r.get::<_, String>(0))?;
            let labels = labels.collect::<rusqlite::Result<Vec<_>>>()?;
            labels.into_iter().find(|l| same(l))
        };
        let watched = existing.unwrap_or_else(|| label.to_string());
        tx.execute(
            "INSERT INTO dp_contest_watch (wallet_id, identity, label, ends_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (wallet_id, identity, label) DO UPDATE SET
                 ends_at = CASE WHEN excluded.ends_at > 0 THEN excluded.ends_at ELSE ends_at END,
                 last_state = CASE WHEN ?5 AND last_state LIKE 'unplaced:%' THEN NULL
                                   ELSE last_state END",
            params![wallet_id, identity, watched, ends_at as i64, fresh],
        )?;
        tx.commit()?;
        Ok(watched)
    }

    /// Every watched contest of the wallet, by identity and label.
    pub fn wallet_contest_watches(&self, wallet_id: &str) -> Result<Vec<ContestWatch>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT identity, label, ends_at, last_state FROM dp_contest_watch
             WHERE wallet_id = ?1 ORDER BY identity, label",
        )?;
        let rows = stmt.query_map([wallet_id], |r| {
            Ok(ContestWatch {
                identity: r.get(0)?,
                label: r.get(1)?,
                ends_at: r.get::<_, i64>(2)? as u64,
                last_state: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Records what the watch last saw of a contest still watched: its end
    /// (0 keeps the one on file) and its state. Whether the row exists.
    pub fn set_contest_watch_state(
        &self,
        wallet_id: &str,
        identity: &str,
        label: &str,
        ends_at: u64,
        last_state: &str,
    ) -> Result<bool> {
        let changed = self.conn().execute(
            "UPDATE dp_contest_watch
             SET ends_at = CASE WHEN ?4 > 0 THEN ?4 ELSE ends_at END, last_state = ?5
             WHERE wallet_id = ?1 AND identity = ?2 AND label = ?3",
            params![wallet_id, identity, label, ends_at as i64, last_state],
        )?;
        Ok(changed == 1)
    }

    /// Stops watching a contest. Whether a row went.
    pub fn end_contest_watch(&self, wallet_id: &str, identity: &str, label: &str) -> Result<bool> {
        let changed = self.conn().execute(
            "DELETE FROM dp_contest_watch WHERE wallet_id = ?1 AND identity = ?2 AND label = ?3",
            params![wallet_id, identity, label],
        )?;
        Ok(changed == 1)
    }

    /// The identity's watched contests: `(label, ends_at)`.
    pub fn contest_watches(&self, wallet_id: &str, identity: &str) -> Result<Vec<(String, u64)>> {
        let conn = self.conn();
        let mut stmt = conn.prepare_cached(
            "SELECT label, ends_at FROM dp_contest_watch
             WHERE wallet_id = ?1 AND identity = ?2 ORDER BY label",
        )?;
        let rows = stmt.query_map([wallet_id, identity], |r| {
            Ok((r.get(0)?, r.get::<_, i64>(1)? as u64))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
