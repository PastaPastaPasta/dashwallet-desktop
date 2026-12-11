//! Device-protected wallets over IPC (docs/design/MOBILE-UNLOCK.md): the
//! commands against a real engine and vault, with the phone's secure store
//! replaced by a scripted fake. Every refusal leaves the vault locked, counts
//! no failed attempt and falls back to nothing weaker.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use tauri::Manager;

use crate::device_unlock::DeviceUnavailableReason;
use crate::device_unlock::fake::{FakeStore, Outcome};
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
        "app.device_unlock_unavailable",
    );
    assert_eq!(lock_state(&demo)["state"], "noVault");
    assert!(index(&demo).is_none());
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
        "engine.invalid_argument",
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
    assert_eq!(demo.ok("device_unlock_status", json!({}))["protected"], false);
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
        "vault.wrong_passphrase",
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
    assert!(!store.entries.lock().unwrap().contains_key(old.as_str().unwrap()));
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
    let (demo, _, _) = protected(&store);
    unlock_device(&demo).unwrap();
    store.then(Outcome::Cancel);
    demo.err(
        "destroy_vault",
        json!({ "credential": device_credential() }),
        "app.device_unlock_cancelled",
    );
    assert!(index(&demo).is_some());
    demo.ok("destroy_vault", json!({ "credential": device_credential() }));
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
