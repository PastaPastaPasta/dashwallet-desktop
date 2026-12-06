//! Issue 1963: two payments from Shielded read the same after a restart.
//! The first launch, in its own process, records a payment to the wallet's
//! own shielded address with a memo and one to an outside Dash address, as
//! the library records them, reads its history and quits. The relaunch
//! reopens the same stores: the library's rows are gone (it keeps them in
//! memory), and its scan found both payments in one batch, which it reads
//! as one undated spend of nothing.

use platform_wallet::wallet::shielded::ShieldedNote;

use super::*;
use crate::platform::shielded::{ShieldedActivity, ShieldedDirection as Shown};

/// Where the first launch keeps its data root.
const CHILD_ROOT: &str = "DW_1963_ROOT";

const SHIELDED: u64 = 29_835_860_000;
const SELF_PAID: u64 = 5_000_000_000;
const SELF_FEE: u64 = 114_140_000;
const OUT_PAID: u64 = 5_000_000_000;
const OUT_FEE: u64 = 226_480_000;
const CHANGE: u64 = SHIELDED - SELF_PAID - SELF_FEE;

fn nf(n: u8) -> [u8; 32] {
    [n + 100; 32]
}

fn note(n: u8, value: u64, spent: bool) -> ShieldedNote {
    ShieldedNote {
        position: u64::from(n),
        cmx: [n; 32],
        nullifier: nf(n),
        block_height: 9,
        is_spent: spent,
        value,
        note_data: vec![0; 115],
    }
}

/// The shield's note, the note paid to self, its change (spent by the
/// outside payment) and that payment's change, as a scan finds them.
fn save_notes(engine: &Engine, session: &Arc<NetworkSession>, wallet: WalletId) {
    let (s, m) = (Arc::clone(session), session.manager().unwrap());
    engine.block_on(async move {
        let coordinator = pool::coordinator(&s, &m, None).await.unwrap();
        let mut store = coordinator.store().write().await;
        for n in [
            note(1, SHIELDED, true),
            note(2, SELF_PAID, false),
            note(3, CHANGE, true),
            note(4, CHANGE - OUT_PAID - OUT_FEE, false),
        ] {
            store.save_note(subwallet(wallet), &n).unwrap();
        }
    });
}

fn save_rows(
    engine: &Engine,
    session: &Arc<NetworkSession>,
    wallet: WalletId,
    rows: Vec<ShieldedActivityEntry>,
) {
    let (s, m) = (Arc::clone(session), session.manager().unwrap());
    engine.block_on(async move {
        let coordinator = pool::coordinator(&s, &m, None).await.unwrap();
        let mut store = coordinator.store().write().await;
        for row in rows {
            store.save_activity(subwallet(wallet), &row).unwrap();
        }
    });
}

/// The two payments as the library records them once they went through.
fn recorded(own: [u8; 43]) -> Vec<ShieldedActivityEntry> {
    let mut memo = b"rent".to_vec();
    memo.resize(36, 0);
    let mut script = vec![0x76, 0xa9, 0x14];
    script.extend([9; 20]);
    script.extend([0x88, 0xac]);
    vec![
        ShieldedActivityEntry {
            id: [0xa1; 32],
            kind: ShieldedActivityKind::Sent,
            direction: ShieldedDirection::Out,
            amount: SELF_PAID,
            fee: Some(SELF_FEE),
            counterparty: Some(own.to_vec()),
            memo: Some(memo),
            block_height: None,
            status: ShieldedActivityStatus::Confirmed,
            created_at_ms: 1_796_400_000_000,
            min_note_position: None,
            note_cmxs: vec![[2; 32], [3; 32]],
            spent_nullifiers: vec![nf(1)],
        },
        ShieldedActivityEntry {
            id: [0xa2; 32],
            kind: ShieldedActivityKind::Withdrawal,
            direction: ShieldedDirection::Out,
            amount: OUT_PAID,
            fee: Some(OUT_FEE),
            counterparty: Some(script),
            memo: None,
            block_height: None,
            status: ShieldedActivityStatus::Confirmed,
            created_at_ms: 1_796_400_060_000,
            min_note_position: None,
            note_cmxs: vec![[4; 32]],
            spent_nullifiers: vec![nf(3)],
        },
    ]
}

/// The scan's row of the batch that found both payments: the first one's
/// change counted as change though the second one spent it, so what left
/// the pool saturates to nothing.
fn scanned_merge() -> ShieldedActivityEntry {
    ShieldedActivityEntry {
        id: [0xb0; 32],
        kind: ShieldedActivityKind::ShieldedSpend,
        direction: ShieldedDirection::Out,
        amount: 0,
        fee: None,
        counterparty: None,
        memo: None,
        block_height: None,
        status: ShieldedActivityStatus::Confirmed,
        created_at_ms: 0,
        min_note_position: Some(2),
        note_cmxs: vec![[2; 32], [3; 32], [4; 32]],
        spent_nullifiers: vec![nf(1)],
    }
}

fn own_address(engine: &Engine, session: &Arc<NetworkSession>, wallet: WalletId) -> [u8; 43] {
    engine
        .block_on(on_pool(session, wallet, |_, lib| async move {
            Ok(pool::ShieldedLib::address(&lib).await.unwrap())
        }))
        .unwrap()
}

fn history(
    engine: &Engine,
    session: &Arc<NetworkSession>,
    wallet: WalletId,
) -> Vec<ShieldedActivity> {
    engine
        .block_on(session.dashpay(wallet).shielded_history(0, 10))
        .unwrap()
}

/// The first launch: the payments go through, Activity reads them, and
/// the app quits. Writes what Activity read to `before.json`.
#[test]
#[ignore = "the first launch of the shielded history restart test"]
fn first_launch_with_two_shielded_payments_child() {
    let Some(root) = std::env::var_os(CHILD_ROOT) else {
        return;
    };
    let root = Path::new(&root);
    let engine = engine_at(root);
    let (session, wallet) = first_launch(&engine);
    save_notes(&engine, &session, wallet);
    let own = own_address(&engine, &session, wallet);
    save_rows(&engine, &session, wallet, recorded(own));
    let before = history(&engine, &session, wallet);
    std::fs::write(
        root.join("before.json"),
        serde_json::to_vec(&before).unwrap(),
    )
    .unwrap();
    std::fs::write(root.join("wallet"), wallet.to_string()).unwrap();
    engine.block_on(engine.shutdown()).unwrap();
    std::process::exit(0);
}

/// The scan's rows of batches that each found one payment: they hash the
/// same notes as the recorded rows, so they have their ids.
fn scanned_alone() -> Vec<ShieldedActivityEntry> {
    let alone =
        |id: [u8; 32], cmxs: Vec<[u8; 32]>, spent: [u8; 32], amount: u64| ShieldedActivityEntry {
            id,
            amount,
            note_cmxs: cmxs,
            spent_nullifiers: vec![spent],
            ..scanned_merge()
        };
    vec![
        alone([0xa1; 32], vec![[2; 32], [3; 32]], nf(1), SELF_FEE),
        alone([0xa2; 32], vec![[4; 32]], nf(3), OUT_PAID + OUT_FEE),
    ]
}

/// After a restart both payments read exactly as before it, whether one
/// scan batch found both or each its own: date, amount, fee, memo and
/// recipient. The payment to the wallet's own address is a self-transfer
/// (only its fee left), and the outside one a payment out.
#[test]
fn shielded_payments_read_the_same_after_a_restart() {
    reads_the_same_after_a_restart(vec![scanned_merge()]);
    reads_the_same_after_a_restart(scanned_alone());
}

fn reads_the_same_after_a_restart(scan: Vec<ShieldedActivityEntry>) {
    let dir = dw_testutil::private_tempdir();
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "platform::shielded_close_tests::history_restart_tests::first_launch_with_two_shielded_payments_child",
            "--exact",
            "--ignored",
            "--test-threads=1",
        ])
        .env(CHILD_ROOT, dir.path())
        .output()
        .unwrap();
    assert!(
        out.status.success() && dir.path().join("wallet").exists(),
        "the first launch failed: {}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let before: Vec<ShieldedActivity> =
        serde_json::from_slice(&std::fs::read(dir.path().join("before.json")).unwrap()).unwrap();

    let engine = engine_at(dir.path());
    let session = open(&engine);
    let wallet: WalletId = (std::fs::read_to_string(dir.path().join("wallet")).unwrap())
        .parse()
        .unwrap();
    engine
        .block_on(session.vault_op(|v| v.unlock(PASS, dw_vault::UnlockScope::Full)))
        .unwrap();
    assert!(bind(&engine, &session, wallet));
    save_notes(&engine, &session, wallet);
    save_rows(&engine, &session, wallet, scan);
    let after = history(&engine, &session, wallet);

    assert_eq!(after, before);
    let shown: Vec<_> = (after.iter())
        .map(|a| (a.id.as_str(), a.direction, a.credits, a.fee_credits))
        .collect();
    let (to_self, out) = (hex::encode([0xa1; 32]), hex::encode([0xa2; 32]));
    assert_eq!(
        shown,
        [
            (out.as_str(), Shown::Out, OUT_PAID, Some(OUT_FEE)),
            (
                to_self.as_str(),
                Shown::SelfTransfer,
                SELF_PAID,
                Some(SELF_FEE)
            ),
        ]
    );
    assert_eq!(after[1].memo.as_deref(), Some("rent"));
    assert!(after.iter().all(|a| a.created_at.is_some()));
}
