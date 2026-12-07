//! A connection checkpointing or committing while the checks copy a store
//! with its log: the copy is made again from the set as it now stands, and
//! a log that never settles is a retried I/O error, not a refusal.

use super::review_fixes::hot_wal;
use super::*;
use crate::error::StoreUpgradeError;
use crate::fsx::{AFTER_MAIN_COPY, suffixed};
use crate::precheck::{Precheck, precheck_locked_with, precheck_with};

fn after_main_copy(hook: impl FnMut(&Path) + 'static) {
    AFTER_MAIN_COPY.with(|h| *h.borrow_mut() = Some(Box::new(hook)));
}

fn clear_hook() {
    AFTER_MAIN_COPY.with(|h| *h.borrow_mut() = None);
}

/// What the last connection's close does: checkpoint the log into the
/// file and delete it.
fn checkpoint_on_close(wallet: &Path) {
    let conn = Connection::open(wallet).unwrap();
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    })
    .unwrap();
    drop(conn);
    assert!(!suffixed(wallet, "-wal").exists());
}

fn once(mut f: impl FnMut(&Path) + 'static) -> impl FnMut(&Path) + 'static {
    let mut fired = false;
    move |path| {
        if !std::mem::replace(&mut fired, true) {
            f(path);
        }
    }
}

#[test]
fn the_locked_check_rehearses_a_log_checkpointed_while_it_was_copied() {
    let f = fixture("v0.1.0");
    exec(&f.wallet(), "PRAGMA wal_checkpoint(TRUNCATE)");
    hot_wal(
        &f,
        "INSERT INTO core_transactions (wallet_id, txid, finalized, record_blob) \
         SELECT wallet_id, randomblob(32), 0, x'00' FROM wallets LIMIT 1",
    );
    assert!(matches!(
        precheck_with(&f.net, build()).unwrap(),
        Precheck::NeedsLockedCheck
    ));
    after_main_copy(once(checkpoint_on_close));
    let found = precheck_locked_with(&f.net, build());
    clear_hook();
    let found = found.unwrap();
    assert!(
        matches!(
            &found,
            Precheck::Refuse {
                reason: StoreUpgradeError::UpgradeRehearsalFailed { .. }
            }
        ),
        "the rehearsal ran on the file without the change its log held: {found:?}"
    );
}

#[test]
fn a_live_store_is_read_with_a_log_checkpointed_while_it_was_copied() {
    let f = fixture("v0.1.0");
    hot_wal(
        &f,
        "CREATE TABLE dwsu_hot (a INTEGER); INSERT INTO dwsu_hot VALUES (42)",
    );
    after_main_copy(once(checkpoint_on_close));
    let read = crate::snapshot::inspect_live_store(&f.wallet(), |conn| {
        conn.query_row("SELECT a FROM dwsu_hot", [], |r| r.get::<_, i64>(0))
    });
    clear_hook();
    assert_eq!(read.unwrap(), 42);
}

#[test]
fn a_live_store_is_read_with_a_log_restarted_in_place_while_it_was_copied() {
    let f = fixture("v0.1.0");
    hot_wal(
        &f,
        "CREATE TABLE dwsu_hot (a INTEGER); INSERT INTO dwsu_hot VALUES (42)",
    );
    after_main_copy(once(|wallet| {
        let conn = Connection::open(wallet).unwrap();
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .unwrap();
        conn.execute_batch("PRAGMA wal_autocheckpoint = 0; UPDATE dwsu_hot SET a = 7")
            .unwrap();
        assert!(suffixed(wallet, "-wal").exists());
        std::mem::forget(conn);
    }));
    let read = crate::snapshot::inspect_live_store(&f.wallet(), |conn| {
        conn.query_row("SELECT a FROM dwsu_hot", [], |r| r.get::<_, i64>(0))
    });
    clear_hook();
    assert_eq!(read.unwrap(), 7);
}

#[test]
fn a_log_that_never_settles_is_retried_not_refused() {
    let f = fixture("v0.1.0");
    hot_wal(
        &f,
        "CREATE TABLE dwsu_hot (a INTEGER); INSERT INTO dwsu_hot VALUES (42)",
    );
    let held = fs::read(f.net.join("wallet.sqlite-wal")).unwrap();
    after_main_copy(move |wallet| {
        let wal = suffixed(wallet, "-wal");
        if wal.exists() {
            fs::remove_file(wal).unwrap();
        } else {
            fs::write(wal, &held).unwrap();
        }
    });
    let err = precheck_locked_with(&f.net, build());
    clear_hook();
    let err = err.unwrap_err();
    assert!(
        matches!(
            err,
            StoreUpgradeError::Io {
                unchanged: true,
                ..
            }
        ),
        "{err:?}"
    );
    assert!(!err.is_refusal());
}

#[cfg(unix)]
#[test]
fn a_log_that_cannot_be_read_fails_the_copy() {
    use std::os::unix::fs::PermissionsExt;
    let dir = private_tempdir();
    let from = dir.path().join("wallet.sqlite");
    let to = dir.path().join("copy.sqlite");
    fs::write(&from, b"store").unwrap();
    let wal = suffixed(&from, "-wal");
    fs::write(&wal, b"log").unwrap();
    fs::set_permissions(&wal, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::File::open(&wal).is_ok() {
        eprintln!("skipped: this process can read a mode-000 file");
        return;
    }
    let copied = crate::fsx::copy_with_logs(&from, &to, |a, b| fs::copy(a, b).map(drop));
    fs::set_permissions(&wal, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        copied.unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
}
