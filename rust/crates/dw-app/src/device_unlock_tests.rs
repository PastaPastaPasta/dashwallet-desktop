//! Device-protected wallets over IPC (docs/design/MOBILE-UNLOCK.md): the
//! commands against a real engine and vault, with the phone's secure store
//! replaced by a scripted fake. Every refusal leaves the vault locked, counts
//! no failed attempt and falls back to nothing weaker.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use tauri::Manager;

use crate::device_unlock::fake::{FakeStore, Outcome};
use crate::device_unlock::{DeviceStoreError, DeviceUnavailableReason};
use crate::ipc_tests::Demo;
use crate::state::AppState;

fn prompt() -> Value {
    json!({ "title": "Unlock wallet", "subtitle": null, "cancel": "Cancel" })
}

fn device_credential() -> Value {
    json!({ "kind": "device", "prompt": prompt() })
}

/// An opened demo network whose secure store is `store`.
fn phone(store: &Arc<FakeStore>) -> Demo {
    let demo = Demo::new();
    demo.open();
    demo.handle()
        .state::<AppState>()
        .device
        .install(Arc::clone(store) as _);
    demo
}

/// A phone with a device-protected vault holding one wallet, left locked.
fn protected(store: &Arc<FakeStore>) -> (Demo, String, String) {
    let demo = phone(store);
    let status = demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    assert_eq!(status["state"], "unlocked", "{status}");
    assert_eq!(status["encrypted"], true, "{status}");
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    demo.ok("lock", json!({}));
    (
        demo,
        created["walletId"].as_str().unwrap().to_owned(),
        created["mnemonic"].as_str().unwrap().to_owned(),
    )
}

fn data_dir(demo: &Demo) -> PathBuf {
    let state = demo.handle().state::<AppState>();
    tauri::async_runtime::block_on(state.session())
        .expect("session")
        .data_dir()
        .to_owned()
}

fn index(demo: &Demo) -> Option<Value> {
    let text = std::fs::read(data_dir(demo).join("device-unlock.json")).ok()?;
    Some(serde_json::from_slice(&text).expect("index JSON"))
}

fn lock_state(demo: &Demo) -> Value {
    demo.ok("lock_status", json!({}))
}

fn unlock_device(demo: &Demo) -> Result<Value, Value> {
    demo.call(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
    )
}

#[test]
fn the_desktop_has_no_device_unlock() {
    let demo = Demo::new();
    demo.open();
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["available"], false, "{status}");
    assert_eq!(status["reason"], "notSupported", "{status}");
    assert_eq!(status["protected"], false, "{status}");
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "app.device_unlock_unsupported",
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
}

#[test]
fn a_store_without_secure_hardware_is_unsupported_not_unset() {
    let store = FakeStore::new();
    let demo = phone(&store);
    store.then(Outcome::Refuse(DeviceUnavailableReason::NoHardware));
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "app.device_unlock_unsupported",
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    demo.ok("create_vault", json!({ "passphrase": "typed" }));
}

#[test]
fn create_then_every_use_prompts_again() {
    let store = FakeStore::new();
    let (demo, wallet, phrase) = protected(&store);
    assert_eq!(store.prompt_count(), 1);
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["available"], true, "{status}");
    assert_eq!(status["protected"], true, "{status}");
    assert_eq!(status["keyLost"], false, "{status}");
    let recorded = index(&demo).expect("index");
    assert!(recorded["vaultId"].is_string(), "{recorded}");
    assert_eq!(store.entries.lock().unwrap().len(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(data_dir(&demo).join("device-unlock.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "{mode:o}");
    }

    // Locked: the lock screen's prompt unlocks.
    assert_eq!(lock_state(&demo)["state"], "locked");
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
    assert_eq!(store.prompt_count(), 2);

    // Revealing the recovery phrase prompts again, while unlocked.
    let grant = demo.ok(
        "authorize",
        json!({
            "purpose": { "kind": "revealSecret" },
            "walletId": wallet,
            "credential": device_credential(),
        }),
    );
    assert_eq!(store.prompt_count(), 3);
    let shown = demo.ok(
        "reveal_mnemonic",
        json!({ "walletId": wallet, "grantId": grant["id"] }),
    );
    assert_eq!(shown["phrase"], phrase.as_str());

    // A cancelled prompt grants nothing.
    store.then(Outcome::Cancel);
    demo.err(
        "authorize",
        json!({
            "purpose": { "kind": "revealSecret" },
            "walletId": wallet,
            "credential": device_credential(),
        }),
        "app.device_unlock_cancelled",
    );
    assert_eq!(store.prompt_count(), 4);

    // Mixing-only unlock works the same way.
    demo.ok("lock", json!({}));
    let status = demo.ok(
        "unlock_with_device",
        json!({ "mixingOnly": true, "prompt": prompt() }),
    );
    assert_eq!(status["state"], "unlockedMixingOnly", "{status}");
}

#[test]
fn a_refused_prompt_keeps_the_vault_locked_and_counts_no_attempt() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    for (outcome, code) in [
        (Outcome::Cancel, "app.device_unlock_cancelled"),
        (Outcome::LockOut, "app.device_unlock_locked_out"),
        (Outcome::Timeout, "app.device_unlock_timeout"),
    ] {
        store.then(outcome);
        let e = unlock_device(&demo).expect_err(code);
        crate::ipc_tests::assert_app_error(&e);
        assert_eq!(e["code"], code, "{e}");
        let status = lock_state(&demo);
        assert_eq!(status["state"], "locked", "{status}");
        assert_eq!(status["failedAttempts"], 0, "{status}");
    }
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_lost_or_damaged_key_is_reported_and_unlocks_nothing() {
    for damage in ["corrupt", "missing", "invalidated", "wrong"] {
        let store = FakeStore::new();
        let (demo, _, _) = protected(&store);
        match damage {
            "corrupt" => store.then(Outcome::Corrupt),
            "missing" => store.entries.lock().unwrap().clear(),
            "invalidated" => store.remove_screen_lock(),
            _ => store.then(Outcome::Return(vec![7; 32])),
        }
        let e = unlock_device(&demo).expect_err(damage);
        assert_eq!(e["code"], "app.device_unlock_key_lost", "{damage}: {e}");
        assert_eq!(lock_state(&demo)["state"], "locked", "{damage}");
        if damage == "wrong" {
            assert!(index(&demo).is_some(), "{damage}");
            assert!(!store.entries.lock().unwrap().is_empty(), "{damage}");
        }
        if damage != "corrupt" && damage != "wrong" {
            let status = demo.ok("device_unlock_status", json!({}));
            assert_eq!(status["protected"], true, "{damage}: {status}");
            assert_eq!(status["keyLost"], true, "{damage}: {status}");
        }
    }
}

#[test]
fn a_damaged_index_is_a_lost_key_not_a_passphrase_wallet() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    std::fs::write(data_dir(&demo).join("device-unlock.json"), b"{not json").unwrap();
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["protected"], true, "{status}");
    assert_eq!(status["keyLost"], true, "{status}");
    demo.err(
        "backup_wallet",
        json!({ "walletId": "00".repeat(32), "fileName": "x.dwbackup" }),
        "app.device_protected_backup",
    );
    let e = unlock_device(&demo).expect_err("damaged index");
    assert_eq!(e["code"], "app.device_unlock_key_lost", "{e}");
    assert_eq!(store.prompt_count(), 1, "no prompt for an unreadable index");
}

#[test]
fn without_a_secure_lock_screen_nothing_is_created() {
    let store = FakeStore::new();
    store.set_unavailable(Some(DeviceUnavailableReason::NoSecureLockScreen));
    let demo = phone(&store);
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["available"], false, "{status}");
    assert_eq!(status["reason"], "noSecureLockScreen", "{status}");
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "app.device_unlock_unavailable",
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());

    // A passphrase vault is still offered and works.
    demo.ok("create_vault", json!({ "passphrase": "strong" }));
    demo.ok("lock", json!({}));
    demo.err(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.device_unlock_not_protected",
    );
    demo.ok("unlock", json!({ "passphrase": "strong" }));
}

#[test]
fn a_cancelled_create_leaves_no_vault_and_no_secret() {
    let store = FakeStore::new();
    let demo = phone(&store);
    store.then(Outcome::Cancel);
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "app.device_unlock_cancelled",
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    let status = demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    assert_eq!(status["state"], "unlocked", "{status}");
}

#[test]
fn an_overlong_prompt_is_refused_before_any_prompt() {
    let store = FakeStore::new();
    let demo = phone(&store);
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": { "title": "x".repeat(121), "subtitle": null, "cancel": "Cancel" } }),
        "invalid_argument",
    );
    assert_eq!(store.prompt_count(), 0);
}

#[test]
fn adding_a_passphrase_retires_the_device_secret() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    unlock_device(&demo).unwrap();
    let status = demo.ok(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
    );
    assert_eq!(status["encrypted"], true, "{status}");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["protected"],
        false
    );
    demo.ok("lock", json!({}));
    demo.err(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.device_unlock_not_protected",
    );
    demo.ok("unlock", json!({ "passphrase": "stronger" }));
}

#[test]
fn a_cancelled_add_passphrase_changes_nothing() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    unlock_device(&demo).unwrap();
    store.then(Outcome::Cancel);
    demo.err(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
        "app.device_unlock_cancelled",
    );
    assert!(index(&demo).is_some());
    demo.ok("lock", json!({}));
    demo.err(
        "unlock",
        json!({ "passphrase": "stronger" }),
        "app.device_unlock_required",
    );
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_typed_passphrase_is_refused_without_counting_an_attempt() {
    let store = FakeStore::new();
    let (demo, wallet, _) = protected(&store);
    for (cmd, args) in [
        ("unlock", json!({ "passphrase": "guess" })),
        ("unlock_mixing_only", json!({ "passphrase": "guess" })),
        (
            "unlock_for",
            json!({ "passphrase": "guess", "timeoutSecs": 60, "mixingOnly": false }),
        ),
        (
            "change_passphrase",
            json!({ "oldPassphrase": "guess", "newPassphrase": "new" }),
        ),
        (
            "authorize",
            json!({
                "purpose": { "kind": "revealSecret" },
                "walletId": wallet,
                "credential": { "kind": "passphrase", "passphrase": "guess" },
            }),
        ),
    ] {
        for _ in 0..4 {
            demo.err(cmd, args.clone(), "app.device_unlock_required");
        }
        let status = lock_state(&demo);
        assert_eq!(status["failedAttempts"], 0, "{cmd}: {status}");
        assert_eq!(status["retryAfterSecs"], Value::Null, "{cmd}: {status}");
    }
    assert_eq!(store.prompt_count(), 1);
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_device_slot_left_behind_by_add_passphrase_gives_way_to_the_passphrase() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let path = data_dir(&demo).join("device-unlock.json");
    let kept_index = std::fs::read(&path).unwrap();
    let kept_entries = store.entries.lock().unwrap().clone();
    unlock_device(&demo).unwrap();
    demo.ok(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
    );
    demo.ok("lock", json!({}));
    // The process stopped before the device secret went: the index still names it, marked.
    let mut marked: Value = serde_json::from_slice(&kept_index).unwrap();
    marked["superseding"] = json!(true);
    std::fs::write(&path, serde_json::to_vec(&marked).unwrap()).unwrap();
    *store.entries.lock().unwrap() = kept_entries;
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["protected"],
        true
    );

    let e = unlock_device(&demo).expect_err("stale slot");
    assert_eq!(e["code"], "app.device_unlock_not_protected", "{e}");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["protected"],
        false
    );
    assert_eq!(
        demo.ok("unlock", json!({ "passphrase": "stronger" }))["state"],
        "unlocked"
    );
}

#[test]
fn a_device_secret_the_vault_refuses_unmarked_is_kept() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let path = data_dir(&demo).join("device-unlock.json");
    let kept_index = std::fs::read(&path).unwrap();
    let kept_entries = store.entries.lock().unwrap().clone();
    unlock_device(&demo).unwrap();
    demo.ok(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
    );
    demo.ok("lock", json!({}));
    // As a damaged vault file: the secret no longer opens it, and nothing said it would stop.
    std::fs::write(&path, &kept_index).unwrap();
    *store.entries.lock().unwrap() = kept_entries.clone();

    let e = unlock_device(&demo).expect_err("refused");
    assert_eq!(e["code"], "app.device_unlock_key_lost", "{e}");
    let e = demo
        .call(
            "add_passphrase",
            json!({ "newPassphrase": "other", "prompt": prompt() }),
        )
        .expect_err("refused");
    assert_eq!(e["code"], "app.device_unlock_key_lost", "{e}");
    assert_eq!(std::fs::read(&path).unwrap(), kept_index);
    assert_eq!(*store.entries.lock().unwrap(), kept_entries);
}

#[test]
fn add_passphrase_marks_its_slot_before_the_vault_changes() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    unlock_device(&demo).unwrap();
    dw_vault::fault::arm(
        &data_dir(&demo).join(dw_vault::VAULT_DIR),
        dw_vault::fault::Fault::DirSync,
    );
    demo.err(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
        "storage",
    );
    assert_eq!(index(&demo).unwrap()["superseding"], true);
    // This session still holds the old passphrase: its unlock proves nothing about the file.
    demo.ok("lock", json!({}));
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
    assert_eq!(index(&demo).unwrap()["superseding"], true);
    demo.err(
        "add_passphrase",
        json!({ "newPassphrase": "other", "prompt": prompt() }),
        "app.device_unlock_restart",
    );

    demo.ok("close_network", json!({}));
    demo.open();
    let e = unlock_device(&demo).expect_err("the passphrase changed");
    assert_eq!(e["code"], "app.device_unlock_not_protected", "{e}");
    assert!(index(&demo).is_none());
    assert_eq!(
        demo.ok("unlock", json!({ "passphrase": "stronger" }))["state"],
        "unlocked"
    );
}

#[test]
fn a_device_unlock_clears_a_mark_the_vault_disproves() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let path = data_dir(&demo).join("device-unlock.json");
    let mut marked = index(&demo).unwrap();
    marked["superseding"] = json!(true);
    std::fs::write(&path, serde_json::to_vec(&marked).unwrap()).unwrap();
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
    assert!(index(&demo).unwrap().get("superseding").is_none());
}

#[test]
fn a_recovery_over_an_unreadable_index_that_fails_puts_it_back() {
    let store = FakeStore::new();
    let (demo, wallet, _) = protected(&store);
    let path = data_dir(&demo).join("device-unlock.json");
    std::fs::write(&path, b"{ not json").unwrap();
    let e = demo
        .call(
            "recover_with_device",
            json!({
                "walletId": wallet,
                "mnemonic": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
                "bip39Passphrase": "",
                "prompt": prompt(),
            }),
        )
        .expect_err("another wallet's phrase");
    assert_eq!(e["code"], "vault.recovery_mismatch", "{e}");
    assert_eq!(std::fs::read(&path).unwrap(), b"{ not json");
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["protected"], true, "{status}");
    assert_eq!(status["keyLost"], true, "{status}");
    demo.err(
        "unlock",
        json!({ "passphrase": "guess" }),
        "app.device_unlock_key_lost",
    );
}

#[test]
fn a_recovery_write_that_may_have_landed_holds_the_next_one() {
    let store = FakeStore::new();
    let (demo, wallet, phrase) = protected(&store);
    let args = json!({
        "walletId": wallet,
        "mnemonic": phrase,
        "bip39Passphrase": "",
        "prompt": prompt(),
    });
    dw_vault::fault::arm(
        &data_dir(&demo).join(dw_vault::VAULT_DIR),
        dw_vault::fault::Fault::DirSync,
    );
    demo.err("recover_with_device", args.clone(), "storage");
    let kept = index(&demo);
    let entries = store.entries.lock().unwrap().len();
    demo.err(
        "recover_with_device",
        args.clone(),
        "app.device_unlock_restart",
    );
    assert_eq!(index(&demo), kept);
    // "Add a passphrase" would abandon the pending slot the vault on disk may now use.
    demo.err(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
        "app.device_unlock_restart",
    );
    assert_eq!(index(&demo), kept);
    assert_eq!(store.entries.lock().unwrap().len(), entries);

    demo.ok("close_network", json!({}));
    demo.open();
    demo.ok("recover_with_device", args);
}

#[test]
fn add_passphrase_after_a_recovery_that_wrote_no_vault() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let committed = index(&demo).expect("index");
    let slot = committed["slot"].as_str().expect("slot").to_owned();
    let id = committed["vaultId"].as_str().expect("vault id").to_owned();
    // What a recovery that failed before its vault was written leaves after a restart.
    let pending = format!("dw-unlock-{}", "ab".repeat(16));
    std::fs::write(
        data_dir(&demo).join("device-unlock.json"),
        json!({
            "version": 1,
            "slot": pending,
            "vaultId": null,
            "previous": { "slot": slot, "vaultId": id },
            "replaces": id,
        })
        .to_string(),
    )
    .expect("write index");
    store
        .entries
        .lock()
        .unwrap()
        .insert(pending.clone(), vec![7u8; 32].into());
    demo.ok("close_network", json!({}));
    demo.open();

    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
    demo.ok(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
    );
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    demo.ok("lock", json!({}));
    demo.ok("unlock", json!({ "passphrase": "stronger" }));
}

#[test]
fn a_marked_slot_whose_key_is_gone_takes_the_typed_passphrase() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let committed = index(&demo).expect("index");
    unlock_device(&demo).unwrap();
    demo.ok(
        "add_passphrase",
        json!({ "newPassphrase": "stronger", "prompt": prompt() }),
    );
    assert!(store.entries.lock().unwrap().is_empty());
    let put_back = |superseding: bool| {
        let mut back = committed.clone();
        back["superseding"] = json!(superseding);
        std::fs::write(data_dir(&demo).join("device-unlock.json"), back.to_string())
            .expect("write index");
        demo.ok("close_network", json!({}));
        demo.open();
    };

    // Unmarked, the index is a device-protected vault whose key is lost.
    put_back(false);
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["protected"], true, "{status}");
    assert_eq!(status["keyLost"], true, "{status}");
    demo.err(
        "unlock",
        json!({ "passphrase": "stronger" }),
        "app.device_unlock_required",
    );

    // Marked and naming a `previous` slot (a recovery whose index was never committed, then "Add a
    // passphrase"): a typed unlock removes the index but leaves the slot it names in the store.
    let other = format!("dw-unlock-{}", "b".repeat(32));
    store
        .entries
        .lock()
        .unwrap()
        .insert(other.clone(), zeroize::Zeroizing::new(vec![7; 32]));
    // The shape that flow leaves: the recovery's pending index, marked by "Add a passphrase".
    let mut pending = committed.clone();
    pending["vaultId"] = json!(null);
    pending["replaces"] = json!("0b");
    pending["superseding"] = json!(true);
    pending["previous"] = json!({ "slot": other, "vaultId": "0b" });
    std::fs::write(
        data_dir(&demo).join("device-unlock.json"),
        pending.to_string(),
    )
    .expect("write index");
    demo.ok("close_network", json!({}));
    demo.open();
    demo.ok("unlock", json!({ "passphrase": "stronger" }));
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().contains_key(&other));
    store.entries.lock().unwrap().remove(&other);

    // Marked, it is the index removal of an "Add a passphrase" that a crash undid.
    put_back(true);
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["protected"], false, "{status}");
    assert_eq!(status["keyLost"], false, "{status}");
    demo.ok("unlock", json!({ "passphrase": "stronger" }));
    // The passphrase opened it: the stale index goes, so no later key-state error revives it.
    assert!(index(&demo).is_none());
    *store.state_error.lock().unwrap() = Some(DeviceStoreError::Failed("busy".into()));
    demo.ok("lock", json!({}));
    demo.ok("unlock", json!({ "passphrase": "stronger" }));
}

#[test]
fn a_store_that_loses_its_hardware_keeps_the_wallet_protected() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    let kept = index(&demo);
    store.then(Outcome::Refuse(DeviceUnavailableReason::NoHardware));
    let e = unlock_device(&demo).expect_err("refused");
    assert_eq!(e["code"], "app.device_unlock_unsupported", "{e}");
    assert_eq!(index(&demo), kept);
    assert_eq!(store.entries.lock().unwrap().len(), 1);
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_key_state_that_cannot_be_read_still_offers_the_prompt() {
    let store = FakeStore::new();
    let (demo, _, _) = protected(&store);
    *store.state_error.lock().unwrap() = Some(DeviceStoreError::Failed("busy".into()));
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["protected"], true, "{status}");
    assert_eq!(status["keyLost"], false, "{status}");
    *store.state_error.lock().unwrap() = Some(DeviceStoreError::KeyLost("gone".into()));
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["keyLost"], true, "{status}");
    *store.state_error.lock().unwrap() = None;
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn the_console_takes_no_typed_passphrase_for_a_device_protected_wallet() {
    let store = FakeStore::new();
    let (demo, wallet, _) = protected(&store);
    for line in [
        r#"walletpassphrase guess 60"#,
        r#"walletpassphrase("guess", 60)"#,
        r#"wallet\passphrase guess 60"#,
        r#"wallet"pass"phrase guess 60"#,
        r#"wallet''passphrase guess 60"#,
    ] {
        for _ in 0..4 {
            let e = demo.err(
                "console_execute",
                json!({ "walletId": wallet, "line": line, "grantId": null }),
                "console.rpc_error",
            );
            assert_eq!(e["data"]["rpcCode"], -15, "{line}: {e}");
        }
    }
    let status = lock_state(&demo);
    assert_eq!(status["failedAttempts"], 0, "{status}");
    demo.ok(
        "console_execute",
        json!({ "walletId": wallet, "line": "help walletpassphrase", "grantId": null }),
    );
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_vault_write_that_failed_after_its_rename_keeps_its_device_secret() {
    let store = FakeStore::new();
    let demo = phone(&store);
    dw_vault::fault::arm(
        &data_dir(&demo).join(dw_vault::VAULT_DIR),
        dw_vault::fault::Fault::DirSync,
    );
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "storage",
    );
    assert!(index(&demo).is_some());
    assert_eq!(store.entries.lock().unwrap().len(), 1);
    let kept = index(&demo);
    // A second try would replace the slot the vault on disk may use.
    demo.err(
        "create_vault_with_device",
        json!({ "prompt": prompt() }),
        "app.device_unlock_restart",
    );
    assert_eq!(index(&demo), kept);
    assert_eq!(store.entries.lock().unwrap().len(), 1);

    demo.ok("close_network", json!({}));
    demo.open();
    let status = lock_state(&demo);
    assert_eq!(status["encrypted"], true, "{status}");
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["protected"],
        true
    );
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_lost_key_restores_from_the_recovery_phrase_onto_a_new_device_secret() {
    let store = FakeStore::new();
    let (demo, wallet, phrase) = protected(&store);
    let old = index(&demo).unwrap()["slot"].clone();
    store.remove_screen_lock();
    store.set_unavailable(None);
    let recovered = demo.ok(
        "recover_with_device",
        json!({
            "walletId": wallet,
            "mnemonic": phrase,
            "bip39Passphrase": "",
            "prompt": prompt(),
        }),
    );
    assert_eq!(recovered["status"]["encrypted"], true, "{recovered}");
    let now = index(&demo).unwrap();
    assert_ne!(now["slot"], old, "{now}");
    assert!(now.get("previous").is_none_or(Value::is_null), "{now}");
    assert!(
        !store
            .entries
            .lock()
            .unwrap()
            .contains_key(old.as_str().unwrap())
    );
    demo.ok("lock", json!({}));
    assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
}

#[test]
fn a_passphrase_recovery_or_wipe_forgets_the_device_secret() {
    let store = FakeStore::new();
    let (demo, wallet, phrase) = protected(&store);
    demo.ok(
        "recover_with_mnemonic",
        json!({
            "walletId": wallet,
            "mnemonic": phrase,
            "bip39Passphrase": "",
            "newPassphrase": "typed",
        }),
    );
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());

    let store = FakeStore::new();
    let demo = phone(&store);
    demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    store.then(Outcome::Cancel);
    demo.err(
        "destroy_vault",
        json!({ "credential": device_credential() }),
        "app.device_unlock_cancelled",
    );
    assert!(index(&demo).is_some());
    demo.ok(
        "destroy_vault",
        json!({ "credential": device_credential() }),
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
}

#[test]
fn a_device_protected_wallet_writes_no_backup_file() {
    let store = FakeStore::new();
    let (demo, wallet, _) = protected(&store);
    unlock_device(&demo).unwrap();
    demo.err(
        "backup_wallet",
        json!({ "walletId": wallet, "fileName": "w.dwbackup" }),
        "app.device_protected_backup",
    );
}

#[test]
fn a_passphrase_wallet_ignores_the_device_credential() {
    let store = FakeStore::new();
    let demo = phone(&store);
    demo.ok("create_vault", json!({ "passphrase": "typed" }));
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    demo.err(
        "authorize",
        json!({
            "purpose": { "kind": "revealSecret" },
            "walletId": created["walletId"],
            "credential": device_credential(),
        }),
        "app.device_unlock_not_protected",
    );
    assert_eq!(store.prompt_count(), 0);
    demo.ok("lock", json!({}));
    demo.ok("unlock", json!({ "passphrase": "typed" }));
}

/// A passphrase phone wallet whose biometric unlock is on, left locked.
fn biometric(store: &Arc<FakeStore>) -> (Demo, String, String) {
    let demo = phone(store);
    demo.ok("create_vault", json!({ "passphrase": "typed" }));
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    let status = enroll(&demo).expect("enrolled");
    assert_eq!(status["biometricUnlock"], true, "{status}");
    assert_eq!(status["protected"], false, "{status}");
    demo.ok("lock", json!({}));
    (
        demo,
        created["walletId"].as_str().unwrap().to_owned(),
        created["mnemonic"].as_str().unwrap().to_owned(),
    )
}

fn enroll(demo: &Demo) -> Result<Value, Value> {
    let grant = demo.ok(
        "authorize",
        json!({
            "purpose": { "kind": "changeCredential" },
            "walletId": null,
            "credential": { "kind": "passphrase", "passphrase": "typed" },
        }),
    );
    demo.call(
        "enroll_biometric_unlock",
        json!({ "grantId": grant["id"], "prompt": prompt() }),
    )
}

fn unlock_biometric(demo: &Demo) -> Result<Value, Value> {
    demo.call(
        "unlock_with_biometrics",
        json!({ "mixingOnly": false, "prompt": prompt() }),
    )
}

fn biometric_index(demo: &Demo) -> Option<Value> {
    let text = std::fs::read(data_dir(demo).join("biometric-unlock.json")).ok()?;
    Some(serde_json::from_slice(&text).expect("index JSON"))
}

fn assert_biometric_off(demo: &Demo, store: &FakeStore) {
    assert!(biometric_index(demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
    assert_eq!(lock_state(demo)["quickUnlockEnrolled"], false);
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["biometricUnlock"],
        false
    );
}

#[test]
fn a_passphrase_wallet_unlocks_with_its_biometric_key() {
    let store = FakeStore::new();
    let (demo, _, _) = biometric(&store);
    assert_eq!(store.prompt_count(), 1);
    let recorded = biometric_index(&demo).expect("biometric index");
    let label = recorded["slot"].as_str().unwrap().to_owned();
    assert!(label.starts_with("dw-biounlock-"), "{label}");
    assert!(index(&demo).is_none(), "no device-lock index");
    assert_eq!(lock_state(&demo)["quickUnlockEnrolled"], true);

    assert_eq!(unlock_biometric(&demo).unwrap()["state"], "unlocked");
    assert_eq!(store.prompt_count(), 2);
    demo.ok("lock", json!({}));
    let status = demo.ok(
        "unlock_with_biometrics",
        json!({ "mixingOnly": true, "prompt": prompt() }),
    );
    assert_eq!(status["state"], "unlockedMixingOnly", "{status}");
    demo.ok("lock", json!({}));

    for (outcome, code) in [
        (Outcome::Cancel, "app.device_unlock_cancelled"),
        (Outcome::LockOut, "app.device_unlock_locked_out"),
        (Outcome::Timeout, "app.device_unlock_timeout"),
    ] {
        store.then(outcome);
        let e = unlock_biometric(&demo).expect_err(code);
        assert_eq!(e["code"], code, "{e}");
        let status = lock_state(&demo);
        assert_eq!(status["state"], "locked", "{status}");
        assert_eq!(status["failedAttempts"], 0, "{status}");
        assert_eq!(status["quickUnlockEnrolled"], true, "{status}");
    }
    // The passphrase works as always, and a device credential is not one.
    demo.err(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.device_unlock_not_protected",
    );
    demo.ok("unlock", json!({ "passphrase": "typed" }));
}

#[test]
fn a_new_fingerprint_turns_biometric_unlock_off() {
    let store = FakeStore::new();
    let (demo, _, _) = biometric(&store);
    store.enroll_new_biometric();
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["biometricUnlock"],
        false
    );
    demo.err(
        "unlock_with_biometrics",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "vault.quick_unlock_unavailable",
    );
    assert_eq!(lock_state(&demo)["state"], "locked");
    assert_biometric_off(&demo, &store);
    demo.ok("unlock", json!({ "passphrase": "typed" }));
    let status = enroll(&demo).unwrap();
    assert_eq!(status["biometricUnlock"], true, "{status}");
}

#[test]
fn a_key_that_opens_no_slot_b_turns_biometric_unlock_off() {
    let store = FakeStore::new();
    let (demo, _, _) = biometric(&store);
    store.then(Outcome::Return(vec![9; 32]));
    demo.err(
        "unlock_with_biometrics",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "vault.quick_unlock_unavailable",
    );
    assert_eq!(lock_state(&demo)["failedAttempts"], 0);
    assert_biometric_off(&demo, &store);
}

#[test]
fn turning_biometric_unlock_off_removes_slot_b_and_its_key() {
    let store = FakeStore::new();
    let (demo, _, _) = biometric(&store);
    let status = demo.ok("remove_biometric_unlock", json!({}));
    assert_eq!(status["biometricUnlock"], false, "{status}");
    assert_biometric_off(&demo, &store);
    demo.err(
        "unlock_with_biometrics",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.device_unlock_not_protected",
    );
    assert_eq!(store.prompt_count(), 1);
}

#[test]
fn a_refused_enrollment_leaves_biometric_unlock_off() {
    let store = FakeStore::new();
    let demo = phone(&store);
    demo.ok("create_vault", json!({ "passphrase": "typed" }));
    store.then(Outcome::Cancel);
    let e = enroll(&demo).expect_err("cancelled");
    assert_eq!(e["code"], "app.device_unlock_cancelled", "{e}");
    assert_biometric_off(&demo, &store);

    *store.no_biometrics.lock().unwrap() = true;
    let e = enroll(&demo).expect_err("no biometrics");
    assert_eq!(e["code"], "app.device_unlock_unavailable", "{e}");
    assert_biometric_off(&demo, &store);
}

#[test]
fn a_re_enrollment_without_a_biometric_keeps_the_one_there() {
    let store = FakeStore::new();
    let (demo, _, _) = biometric(&store);
    demo.ok("unlock", json!({ "passphrase": "typed" }));
    *store.no_biometrics.lock().unwrap() = true;
    let e = enroll(&demo).expect_err("no biometrics");
    assert_eq!(e["code"], "app.device_unlock_unavailable", "{e}");
    assert_eq!(lock_state(&demo)["quickUnlockEnrolled"], true);
    assert!(biometric_index(&demo).is_some());
}

#[test]
fn a_device_protected_wallet_takes_no_biometric_slot() {
    let store = FakeStore::new();
    let demo = phone(&store);
    demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    let grant = demo.ok(
        "authorize",
        json!({
            "purpose": { "kind": "changeCredential" },
            "walletId": null,
            "credential": device_credential(),
        }),
    );
    demo.err(
        "enroll_biometric_unlock",
        json!({ "grantId": grant["id"], "prompt": prompt() }),
        "invalid_argument",
    );
    assert_eq!(lock_state(&demo)["quickUnlockEnrolled"], false);
    assert!(biometric_index(&demo).is_none());
}

#[test]
fn a_recovery_forgets_the_biometric_key() {
    let store = FakeStore::new();
    let (demo, wallet, phrase) = biometric(&store);
    demo.ok(
        "recover_with_mnemonic",
        json!({
            "walletId": wallet,
            "mnemonic": phrase,
            "bip39Passphrase": "",
            "newPassphrase": "next",
        }),
    );
    assert!(biometric_index(&demo).is_none());
    assert!(store.entries.lock().unwrap().is_empty());
}

/// The renderer's credential markers are public text: no command seals a
/// vault under one, so a routing slip in the renderer can't make one a
/// passphrase.
#[test]
fn a_credential_marker_is_never_a_new_passphrase() {
    const MARKERS: [&str; 3] = [
        "\u{0}dw:device-lock",
        "\u{0}dw:biometric",
        "\u{0}dw:pin:123456",
    ];
    {
        let demo = phone(&FakeStore::new());
        for marker in MARKERS {
            demo.err(
                "create_vault",
                json!({ "passphrase": marker }),
                "invalid_argument",
            );
            demo.err(
                "encrypt_vault",
                json!({ "newPassphrase": marker, "grantId": "00" }),
                "invalid_argument",
            );
        }
        assert_eq!(lock_state(&demo)["state"], "noVault");
    }
    {
        let store = FakeStore::new();
        let (demo, wallet, phrase) = protected(&store);
        let prompts = store.prompt_count();
        for marker in MARKERS {
            demo.err(
                "add_passphrase",
                json!({ "newPassphrase": marker, "prompt": prompt() }),
                "invalid_argument",
            );
            demo.err(
                "recover_with_mnemonic",
                json!({
                    "walletId": wallet,
                    "mnemonic": phrase,
                    "bip39Passphrase": "",
                    "newPassphrase": marker,
                }),
                "invalid_argument",
            );
        }
        assert_eq!(store.prompt_count(), prompts);
        assert!(index(&demo).is_some());
        assert_eq!(unlock_device(&demo).unwrap()["state"], "unlocked");
    }
    let demo = phone(&FakeStore::new());
    demo.ok("create_vault", json!({ "passphrase": "typed" }));
    for marker in MARKERS {
        demo.err(
            "change_passphrase",
            json!({ "oldPassphrase": "typed", "newPassphrase": marker }),
            "invalid_argument",
        );
    }
    for _ in 0..4 {
        demo.err(
            "change_passphrase",
            json!({ "oldPassphrase": "guess", "newPassphrase": MARKERS[0] }),
            "invalid_argument",
        );
    }
    let status = lock_state(&demo);
    assert_eq!(status["failedAttempts"], 0, "{status}");
    assert_eq!(status["retryAfterSecs"], Value::Null, "{status}");
    demo.ok("lock", json!({}));
    demo.ok("unlock", json!({ "passphrase": "typed" }));
}
