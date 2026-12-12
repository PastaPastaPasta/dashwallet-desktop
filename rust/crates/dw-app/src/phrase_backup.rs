//! Whether each wallet's recovery phrase was backed up: shown to the user and checked
//! (docs/design/MOBILE-UNLOCK.md, "Backed up"). The fact is kept next to the network's vault, in
//! `phrase-backup.json`, by wallet id. A phone PIN's last attempt destroys nothing while a wallet
//! with secrets is not backed up ([`cap`]).
//!
//! The fact is set only where the phrase was shown and checked:
//!
//! - a reveal ([`for_reveal`], with the reveal's grant) or a phrase this process generated
//!   ([`note_generated`], [`for_generated`]) hands out a check: a ticket and four word positions
//!   chosen here. [`confirm`] takes the words at those positions and compares them, in constant
//!   time, with keyed hashes kept in memory; a ticket is used once, right or wrong.
//! - [`imported`] records a new wallet: verified when its phrase was a generated one that passed
//!   its check, pending when it was generated and not checked ("Later"), verified when the phrase
//!   was not generated here (a restore: the user typed it).
//!
//! A wallet with no fact counts as not backed up. Wallets made before this file get theirs once,
//! from the renderer's earlier "Later" list ([`migrate`]); from then on a wallet with no fact (a
//! failed record, a wallet from a backup file) reads as pending ([`Facts::of`]).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use ts_rs::TS;
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::pin_unlock::Cap;

pub const FILE: &str = "phrase-backup.json";
const VERSION: u8 = 1;
/// Words asked by a check.
const ASKED: usize = 4;
const TICKET_LIFE: Duration = Duration::from_secs(2 * 60 * 60);
/// Generated phrases known by fingerprint for this process's life, the latest this many: a phrase
/// imported long after it was generated is still "Later", never mistaken for a typed restore.
const GENERATED_KEPT: usize = 32;

/// A wallet's recovery phrase, as far as backing it up goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PhraseBackup {
    /// Shown and checked, or restored from the phrase.
    Verified,
    /// Made with "Later": never shown.
    Pending,
}

/// One wallet's fact, for `phraseBackups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PhraseBackupEntry {
    pub wallet_id: String,
    pub state: PhraseBackup,
}

/// A check to ask: the words at `positions` (0-based, ascending), answered with `ticket`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PhraseCheck {
    pub ticket: String,
    pub positions: Vec<u32>,
}

impl std::fmt::Debug for PhraseCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PhraseCheck(<redacted>)")
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    version: u8,
    wallets: BTreeMap<String, PhraseBackup>,
    /// The renderer's earlier list was taken ([`migrate`]).
    #[serde(default)]
    migrated: bool,
}

/// The facts of a network's wallets.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Facts {
    pub wallets: BTreeMap<String, PhraseBackup>,
    pub migrated: bool,
}

impl Facts {
    /// `wallet`'s fact in force: its record; with none, pending once the earlier list was taken,
    /// unknown before (the renderer then runs [`migrate`]).
    pub fn of(&self, wallet: &str) -> Option<PhraseBackup> {
        self.wallets
            .get(wallet)
            .copied()
            .or(self.migrated.then_some(PhraseBackup::Pending))
    }
}

/// One writer at a time for the file.
static WRITES: Mutex<()> = Mutex::new(());

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The facts of `dir`'s wallets; no file is no facts, not migrated.
pub fn read(dir: &Path) -> Result<Facts, String> {
    match std::fs::read(path(dir)) {
        Ok(bytes) => {
            let stored: Stored =
                serde_json::from_slice(&bytes).map_err(|e| format!("{FILE}: {e}"))?;
            if stored.version != VERSION {
                return Err(format!("{FILE}: version {}", stored.version));
            }
            Ok(Facts {
                wallets: stored.wallets,
                migrated: stored.migrated,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Facts::default()),
        Err(e) => Err(format!("{FILE}: {e}")),
    }
}

fn update(dir: &Path, change: impl FnOnce(&mut Facts)) -> Result<Facts, String> {
    let _one = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let mut facts = read(dir)?;
    change(&mut facts);
    let bytes = serde_json::to_vec_pretty(&Stored {
        version: VERSION,
        wallets: facts.wallets.clone(),
        migrated: facts.migrated,
    })
    .map_err(|e| format!("{FILE}: {e}"))?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    write_private(&tmp, &bytes).map_err(|e| format!("{FILE}: {e}"))?;
    std::fs::rename(&tmp, path(dir)).map_err(|e| format!("{FILE}: {e}"))?;
    Ok(facts)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Records `state` for `wallet`.
pub fn record(dir: &Path, wallet: &str, state: PhraseBackup) -> Result<(), String> {
    update(dir, |f| {
        f.wallets.insert(wallet.to_owned(), state);
    })
    .map(drop)
}

/// The renderer's earlier "Later" list, taken once for the wallets made before this file: each of
/// `wallets` with no fact is pending when `later` names it, verified otherwise. Once taken, never
/// again: a wallet made since has its own fact or reads as pending.
pub fn migrate(dir: &Path, wallets: &[String], later: &[String]) -> Result<Facts, String> {
    update(dir, |f| {
        if f.migrated {
            return;
        }
        for w in wallets {
            let state = if later.contains(w) {
                PhraseBackup::Pending
            } else {
                PhraseBackup::Verified
            };
            f.wallets.entry(w.clone()).or_insert(state);
        }
        f.migrated = true;
    })
}

/// No earlier list will be taken for `dir` (its vault is new): see [`migrate`].
pub fn mark_migrated(dir: &Path) -> Result<(), String> {
    update(dir, |f| f.migrated = true).map(drop)
}

/// Drops `wallet`'s fact (the wallet was removed).
pub fn forget(dir: &Path, wallet: &str) -> Result<(), String> {
    update(dir, |f| {
        f.wallets.remove(wallet);
    })
    .map(drop)
}

/// What the PIN's last attempt may do for a vault holding these wallets' secrets: destroy only
/// when there is at least one and every one is verified. A file that can't be read destroys
/// nothing.
pub fn cap(facts: &Result<Facts, String>, wallets_with_secrets: &[String]) -> Cap {
    match facts {
        Ok(facts)
            if !wallets_with_secrets.is_empty()
                && wallets_with_secrets
                    .iter()
                    .all(|w| facts.of(w) == Some(PhraseBackup::Verified)) =>
        {
            Cap::Destroys
        }
        _ => Cap::Waits,
    }
}

// ------------------------------------------------------------------ checks

type Mac256 = Hmac<Sha256>;

enum Origin {
    Wallet { dir: PathBuf, wallet: String },
    Generated { fingerprint: [u8; 32] },
}

struct Ticket {
    id: String,
    key: Zeroizing<[u8; 32]>,
    origin: Origin,
    words: Vec<[u8; 32]>,
    expires: Instant,
}

struct Generated {
    fingerprint: [u8; 32],
    passed: bool,
}

static TICKETS: Mutex<Vec<Ticket>> = Mutex::new(Vec::new());
static GENERATED: Mutex<Vec<Generated>> = Mutex::new(Vec::new());

fn random<const N: usize>() -> Result<[u8; N], AppError> {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out)
        .map_err(|e| AppError::invalid_argument(format!("no randomness: {e}")))?;
    Ok(out)
}

fn keyed(key: &[u8], text: &[u8]) -> [u8; 32] {
    let mut mac = <Mac256 as Mac>::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(text);
    mac.finalize().into_bytes().into()
}

/// The words of a phrase as the engine reads it: lower case, one space apart.
fn words(phrase: &str) -> Vec<Zeroizing<String>> {
    phrase
        .split_whitespace()
        .map(|w| Zeroizing::new(w.to_lowercase()))
        .collect()
}

/// A phrase's fingerprint under this process's own key: generated phrases are known by it,
/// never kept.
fn fingerprint(phrase: &str) -> [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    let key = KEY.get_or_init(|| random().unwrap_or([0x5a; 32]));
    let joined = Zeroizing::new(
        words(phrase)
            .iter()
            .map(|w| w.as_str())
            .collect::<Vec<_>>()
            .join(" "),
    );
    keyed(key, joined.as_bytes())
}

/// `ASKED` distinct positions of `len`, ascending.
fn positions(len: usize) -> Result<Vec<usize>, AppError> {
    let mut all: Vec<usize> = (0..len).collect();
    for i in (1..all.len()).rev() {
        let r = u32::from_le_bytes(random()?) as usize % (i + 1);
        all.swap(i, r);
    }
    let mut picked: Vec<usize> = all.into_iter().take(ASKED.min(len)).collect();
    picked.sort_unstable();
    Ok(picked)
}

fn issue(phrase: &str, origin: Origin) -> Result<PhraseCheck, AppError> {
    let all = words(phrase);
    if all.is_empty() {
        return Err(AppError::invalid_argument("no phrase to check"));
    }
    let picked = positions(all.len())?;
    let key = Zeroizing::new(random::<32>()?);
    let id = hex::encode(random::<16>()?);
    let words = picked
        .iter()
        .map(|&i| keyed(key.as_ref(), all[i].as_bytes()))
        .collect();
    let mut tickets = TICKETS.lock().unwrap_or_else(|p| p.into_inner());
    let now = Instant::now();
    tickets.retain(|t| t.expires > now);
    tickets.push(Ticket {
        id: id.clone(),
        key,
        origin,
        words,
        expires: now + TICKET_LIFE,
    });
    Ok(PhraseCheck {
        ticket: id,
        positions: picked.into_iter().map(|i| i as u32).collect(),
    })
}

/// A check for `wallet`'s phrase, just revealed under its grant.
pub fn for_reveal(dir: &Path, wallet: &str, phrase: &str) -> Result<PhraseCheck, AppError> {
    issue(
        phrase,
        Origin::Wallet {
            dir: dir.to_owned(),
            wallet: wallet.to_owned(),
        },
    )
}

/// Remembers a phrase `generateMnemonic` handed out, by its fingerprint only.
pub fn note_generated(phrase: &str) {
    let mut generated = GENERATED.lock().unwrap_or_else(|p| p.into_inner());
    if generated.len() >= GENERATED_KEPT {
        generated.remove(0);
    }
    generated.push(Generated {
        fingerprint: fingerprint(phrase),
        passed: false,
    });
}

/// A check for a phrase this process generated; any other phrase is refused.
pub fn for_generated(phrase: &str) -> Result<PhraseCheck, AppError> {
    let print = fingerprint(phrase);
    let known = {
        let generated = GENERATED.lock().unwrap_or_else(|p| p.into_inner());
        generated.iter().any(|g| g.fingerprint == print)
    };
    if !known {
        return Err(AppError::invalid_argument(
            "not a phrase this app generated",
        ));
    }
    issue(phrase, Origin::Generated { fingerprint: print })
}

/// The words at the check's positions, in order. Used once, right or wrong: a wrong answer
/// needs a new check. A right one records the wallet as verified, or marks the generated phrase
/// as checked for [`imported`].
pub fn confirm(ticket: &str, answers: &[String]) -> Result<(), AppError> {
    let found = {
        let mut tickets = TICKETS.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        tickets.retain(|t| t.expires > now);
        let at = tickets
            .iter()
            .position(|t| t.id.as_bytes().ct_eq(ticket.as_bytes()).into());
        at.map(|i| tickets.swap_remove(i))
    };
    let Some(found) = found else {
        return Err(AppError::invalid_argument("no such phrase check"));
    };
    let right = answers.len() == found.words.len()
        && answers
            .iter()
            .zip(&found.words)
            .fold(subtle::Choice::from(1u8), |all, (answer, expected)| {
                let answer = Zeroizing::new(answer.trim().to_lowercase());
                all & keyed(found.key.as_ref(), answer.as_bytes()).ct_eq(expected)
            })
            .into();
    if !right {
        return Err(AppError::invalid_argument(
            "the words do not match the phrase",
        ));
    }
    match found.origin {
        Origin::Wallet { dir, wallet } => record(&dir, &wallet, PhraseBackup::Verified)
            .map_err(|e| AppError::invalid_argument(format!("the backup was not recorded: {e}"))),
        Origin::Generated { fingerprint } => {
            let mut generated = GENERATED.lock().unwrap_or_else(|p| p.into_inner());
            for g in generated
                .iter_mut()
                .filter(|g| g.fingerprint == fingerprint)
            {
                g.passed = true;
            }
            Ok(())
        }
    }
}

/// A wallet just added from `phrase`: its fact.
pub fn imported(dir: &Path, wallet: &str, phrase: &str) -> Result<PhraseBackup, String> {
    let print = fingerprint(phrase);
    let generated = {
        let mut generated = GENERATED.lock().unwrap_or_else(|p| p.into_inner());
        let at = generated.iter().position(|g| g.fingerprint == print);
        at.map(|i| generated.swap_remove(i))
    };
    let state = match generated {
        Some(g) if g.passed => PhraseBackup::Verified,
        Some(_) => PhraseBackup::Pending,
        None => PhraseBackup::Verified,
    };
    record(dir, wallet, state)?;
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHRASE: &str =
        "abandon ability able about above absent absorb abstract absurd abuse access accident";

    fn words_at(phrase: &str, positions: &[u32]) -> Vec<String> {
        let all: Vec<&str> = phrase.split(' ').collect();
        positions
            .iter()
            .map(|&i| all[i as usize].to_owned())
            .collect()
    }

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn a_reveal_check_records_the_wallet_only_with_the_right_words_and_only_once() {
        let d = dir();
        let check = for_reveal(d.path(), "w1", PHRASE).unwrap();
        assert_eq!(check.positions.len(), ASKED);
        assert!(check.positions.windows(2).all(|p| p[0] < p[1]));
        let mut wrong = words_at(PHRASE, &check.positions);
        wrong[0] = "zoo".into();
        assert!(confirm(&check.ticket, &wrong).is_err());
        // Used up by the wrong answer.
        assert!(confirm(&check.ticket, &words_at(PHRASE, &check.positions)).is_err());
        assert!(read(d.path()).unwrap().wallets.is_empty());
        let check = for_reveal(d.path(), "w1", PHRASE).unwrap();
        confirm(&check.ticket, &words_at(PHRASE, &check.positions)).unwrap();
        assert_eq!(
            read(d.path()).unwrap().wallets.get("w1"),
            Some(&PhraseBackup::Verified)
        );
    }

    #[test]
    fn a_generated_phrase_is_verified_when_checked_pending_when_not_and_a_typed_one_is_a_restore() {
        let d = dir();
        let checked = "zone zoo wrap year youth zero";
        note_generated(checked);
        let check = for_generated(checked).unwrap();
        confirm(&check.ticket, &words_at(checked, &check.positions)).unwrap();
        assert_eq!(
            imported(d.path(), "made", checked).unwrap(),
            PhraseBackup::Verified
        );

        let later = "word world worry worth wrap wreck";
        note_generated(later);
        assert_eq!(
            imported(d.path(), "later", later).unwrap(),
            PhraseBackup::Pending
        );

        assert_eq!(
            imported(d.path(), "restored", "typed by the user with no generate").unwrap(),
            PhraseBackup::Verified
        );
        // A phrase never generated here gets no check.
        assert!(for_generated("typed by the user with no generate").is_err());
    }

    #[test]
    fn the_cap_destroys_only_when_every_wallet_is_verified() {
        let d = dir();
        record(d.path(), "a", PhraseBackup::Verified).unwrap();
        record(d.path(), "b", PhraseBackup::Pending).unwrap();
        let facts = read(d.path());
        assert_eq!(cap(&facts, &["a".into()]), Cap::Destroys);
        assert_eq!(cap(&facts, &["a".into(), "b".into()]), Cap::Waits);
        assert_eq!(cap(&facts, &["a".into(), "unknown".into()]), Cap::Waits);
        assert_eq!(cap(&facts, &[]), Cap::Waits);
        assert_eq!(cap(&Err("unreadable".into()), &["a".into()]), Cap::Waits);
    }

    #[test]
    fn the_earlier_list_is_taken_once_and_later_wallets_read_as_pending() {
        let d = dir();
        record(d.path(), "a", PhraseBackup::Pending).unwrap();
        assert_eq!(read(d.path()).unwrap().of("new"), None);
        let wallets = ["a".to_owned(), "b".to_owned(), "c".to_owned()];
        let facts = migrate(d.path(), &wallets, &["c".to_owned()]).unwrap();
        // A fact already there stays; the list says "Later" for c; b was backed up.
        assert_eq!(facts.of("a"), Some(PhraseBackup::Pending));
        assert_eq!(facts.of("b"), Some(PhraseBackup::Verified));
        assert_eq!(facts.of("c"), Some(PhraseBackup::Pending));
        // Never again: a wallet made since, with no fact of its own, is pending, not adopted.
        let again = migrate(d.path(), &["d".to_owned()], &[]).unwrap();
        assert_eq!(again.wallets.get("d"), None);
        assert_eq!(again.of("d"), Some(PhraseBackup::Pending));
        assert_eq!(cap(&Ok(again.clone()), &["b".into()]), Cap::Destroys);
        assert_eq!(cap(&Ok(again), &["b".into(), "d".into()]), Cap::Waits);
        forget(d.path(), "a").unwrap();
        assert_eq!(read(d.path()).unwrap().wallets.get("a"), None);
        assert!(read(d.path()).unwrap().migrated);
    }
}
