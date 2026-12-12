//! Issue 1963: the rows this device recorded read the same after a restart.
//! The amounts are the testnet report's: 0.3 shielded, 0.05 paid to the
//! wallet's own shielded address with a memo (fee 0.0011414), then 0.05
//! paid to an outside Dash address (fee 0.0022648).

use std::collections::HashSet;

use platform_wallet::wallet::shielded::{
    ScanDeriveInput, ShieldedActivityEntry, ShieldedActivityKind as Kind,
    ShieldedActivityStatus as Status, ShieldedDirection as Direction, ShieldedNote,
    ShieldedOutgoingNote, compute_activity_id, derive_activity_from_scan_data,
};

use super::shielded_kept::{kept_withdrawal_rows, merge, read, sort_kept, to_keep, write};
use super::shielded_pool::mark_sends_to_self;
use crate::WalletId;

const SHIELDED: u64 = 29_835_860_000;
const SELF_PAID: u64 = 5_000_000_000;
const SELF_FEE: u64 = 114_140_000;
const OUT_PAID: u64 = 5_000_000_000;
const OUT_FEE: u64 = 226_480_000;
const SELF_AT: u64 = 1_796_400_000_000;
const OUT_AT: u64 = 1_796_400_060_000;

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

/// A (the shield), B (paid to self), C (its change, spent by the outside
/// payment) and D (that payment's change).
fn notes() -> Vec<ShieldedNote> {
    let change = SHIELDED - SELF_PAID - SELF_FEE;
    vec![
        note(1, SHIELDED, true),
        note(2, SELF_PAID, false),
        note(3, change, true),
        note(4, change - OUT_PAID - OUT_FEE, false),
    ]
}

fn memo() -> Vec<u8> {
    let mut memo = b"rent".to_vec();
    memo.resize(36, 0);
    memo
}

/// The rows the library recorded as the payments went through.
fn recorded() -> Vec<ShieldedActivityEntry> {
    vec![
        ShieldedActivityEntry {
            id: [0xa1; 32],
            kind: Kind::Sent,
            direction: Direction::Out,
            amount: SELF_PAID,
            fee: Some(SELF_FEE),
            counterparty: Some(vec![7; 43]),
            memo: Some(memo()),
            block_height: None,
            status: Status::Confirmed,
            created_at_ms: SELF_AT,
            min_note_position: None,
            note_cmxs: vec![[2; 32], [3; 32]],
            spent_nullifiers: vec![nf(1)],
        },
        ShieldedActivityEntry {
            id: [0xa2; 32],
            kind: Kind::Withdrawal,
            direction: Direction::Out,
            amount: OUT_PAID,
            fee: Some(OUT_FEE),
            counterparty: Some(vec![0x76, 0xa9, 0x14, 9, 9, 9]),
            memo: None,
            block_height: None,
            status: Status::Confirmed,
            created_at_ms: OUT_AT,
            min_note_position: None,
            note_cmxs: vec![[4; 32]],
            spent_nullifiers: vec![nf(3)],
        },
    ]
}

/// What the scan derives after a restart when one batch found both
/// payments: one undated spend whose change outweighs what it spent.
fn scanned_merge() -> ShieldedActivityEntry {
    ShieldedActivityEntry {
        id: [0xb0; 32],
        kind: Kind::ShieldedSpend,
        direction: Direction::Out,
        amount: 0,
        fee: None,
        counterparty: None,
        memo: None,
        block_height: None,
        status: Status::Confirmed,
        created_at_ms: 0,
        min_note_position: Some(2),
        note_cmxs: vec![[2; 32], [3; 32], [4; 32]],
        spent_nullifiers: vec![nf(1)],
    }
}

/// A received row the scan found in another batch: no recorded row holds
/// its note.
fn scanned_receipt() -> ShieldedActivityEntry {
    ShieldedActivityEntry {
        id: [0xb1; 32],
        kind: Kind::Received,
        direction: Direction::In,
        amount: 7,
        note_cmxs: vec![[9; 32]],
        spent_nullifiers: Vec::new(),
        min_note_position: Some(9),
        ..scanned_merge()
    }
}

fn ids(rows: &[ShieldedActivityEntry]) -> Vec<[u8; 32]> {
    rows.iter().map(|r| r.id).collect()
}

#[test]
fn a_receipt_survives_a_restart_beside_a_kept_payment_in_the_same_scan() {
    let incoming = note(9, 7_000, false);
    let change = note(4, 3_000, false);
    let own = vec![7; 43];
    let input = ScanDeriveInput {
        outgoing: vec![ShieldedOutgoingNote {
            cmx: change.cmx,
            recipient: own.clone(),
            value: change.value,
            memo: Vec::new(),
            block_height: change.block_height,
        }],
        own_addresses: vec![own],
        notes: vec![change, incoming.clone()],
    };
    let scan = derive_activity_from_scan_data(&input, &Default::default());
    let rows = merge(scan.new_entries, recorded(), &HashSet::new());
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0], recorded()[1]);
    assert_eq!(rows[1], recorded()[0]);
    assert_eq!(rows[2].kind, Kind::Received);
    assert_eq!(rows[2].id, compute_activity_id(&[incoming.cmx]));
    assert_eq!(rows[2].amount, incoming.value);
    assert_eq!(rows[2].created_at_ms, 0);
}

#[test]
fn both_payments_read_as_recorded_after_a_restart() {
    let after = merge(
        vec![scanned_merge(), scanned_receipt()],
        recorded(),
        &HashSet::new(),
    );
    assert_eq!(ids(&after), [[0xa2; 32], [0xa1; 32], [0xb1; 32]]);
    assert_eq!(after[0], recorded()[1]);
    assert_eq!(after[1], recorded()[0]);
}

#[test]
fn the_librarys_rows_win_over_kept_ones() {
    let mut live = recorded();
    live[0].block_height = Some(77);
    let rows = merge(live.clone(), recorded(), &HashSet::new());
    assert_eq!(rows, [live[1].clone(), live[0].clone()]);
}

/// A payment the scan found on its own: the scan's row has the recorded
/// row's id (both hash the same output notes), and is the recorded one's.
#[test]
fn a_payment_the_scan_found_on_its_own_reads_as_recorded() {
    let scanned_alone = |r: &ShieldedActivityEntry| ShieldedActivityEntry {
        id: r.id,
        note_cmxs: r.note_cmxs.clone(),
        spent_nullifiers: r.spent_nullifiers.clone(),
        ..scanned_merge()
    };
    let rows = merge(
        recorded().iter().map(scanned_alone).collect(),
        recorded(),
        &HashSet::new(),
    );
    assert_eq!(rows, [recorded()[1].clone(), recorded()[0].clone()]);
}

/// After a restart the engine rebuilds an open spend's row with no kind,
/// recipient or memo of its own: it reads as kept, in the library's status,
/// and settles kept as confirmed once the library confirms it.
#[test]
fn a_rebuilt_row_keeps_what_was_kept_of_it() {
    let mut kept = recorded()[0].clone();
    kept.status = Status::Pending;
    let rebuilt = ShieldedActivityEntry {
        kind: Kind::ShieldedSpend,
        counterparty: None,
        memo: None,
        fee: None,
        created_at_ms: SELF_AT + 99_000,
        note_cmxs: Vec::new(),
        status: Status::Pending,
        ..kept.clone()
    };
    let rows = merge(vec![rebuilt.clone()], vec![kept.clone()], &HashSet::new());
    assert_eq!(rows, [kept.clone()]);
    assert!(to_keep(std::slice::from_ref(&rebuilt), std::slice::from_ref(&kept)).is_empty());
    let confirmed = ShieldedActivityEntry {
        status: Status::Confirmed,
        ..rebuilt
    };
    assert_eq!(to_keep(&[confirmed], &[kept]), [recorded()[0].clone()]);
}

/// A pending row put back confirmed is kept confirmed, so the journal is
/// not read for it again.
#[test]
fn a_row_put_back_confirmed_is_kept_confirmed() {
    let mut kept = recorded();
    kept[0].status = Status::Pending;
    let rows = merge(Vec::new(), kept.clone(), &HashSet::from([[0xa1; 32]]));
    assert_eq!(to_keep(&rows, &kept), [recorded()[0].clone()]);
}

/// A kept pending row comes back only once its spend executed, confirmed;
/// one the journal has not settled is the open spend's (the engine rebuilds
/// that row itself), and a failed or unknown one never comes back.
#[test]
fn a_kept_pending_row_comes_back_only_once_its_spend_executed() {
    let mut pending = recorded();
    pending[0].status = Status::Pending;
    pending[1].status = Status::Pending;
    let executed = HashSet::from([[0xa1; 32]]);
    let rows = merge(vec![scanned_receipt()], pending, &executed);
    assert_eq!(ids(&rows), [[0xa1; 32], [0xb1; 32]]);
    assert_eq!(rows[0].status, Status::Confirmed);

    let mut failed = recorded();
    failed[0].status = Status::Failed;
    failed[1].status = Status::Unknown;
    assert!(merge(Vec::new(), failed, &executed).is_empty());
}

#[test]
fn only_recorded_rows_are_kept_and_a_confirmed_one_stays_confirmed() {
    let kept = recorded();
    assert!(to_keep(&[scanned_merge(), scanned_receipt()], &[]).is_empty());
    assert_eq!(to_keep(&kept, &[]), kept);
    assert!(to_keep(&kept, &kept).is_empty());

    let mut pending = kept.clone();
    pending[0].status = Status::Pending;
    assert!(to_keep(&pending, &kept).is_empty(), "confirmed stays");
    assert_eq!(to_keep(&kept, &pending), [kept[0].clone()]);
    let mut failed = pending.clone();
    failed[0].status = Status::Failed;
    assert_eq!(to_keep(&failed, &pending), [failed[0].clone()]);
}

#[test]
fn kept_rows_survive_the_database() {
    let db = dw_appdb::AppDb::open_in_memory().unwrap();
    let wallet = WalletId([5; 32]);
    let mut rows = recorded();
    rows.push(ShieldedActivityEntry {
        id: [0xa3; 32],
        kind: Kind::IdentityCreate {
            identity_id: [6; 32],
        },
        status: Status::Pending,
        ..recorded()[1].clone()
    });
    rows.push(ShieldedActivityEntry {
        id: [0xa4; 32],
        kind: Kind::TokenUnshield { identity_id: None },
        ..recorded()[1].clone()
    });
    write(&db, wallet, &rows).unwrap();
    let mut back = read(&db, wallet).unwrap();
    back.sort_by_key(|r| r.id);
    assert_eq!(back, rows);
    assert!(read(&db, WalletId([6; 32])).unwrap().is_empty());
}

/// Issues 2090 and 2098: an unlock another wallet of the install withdrew
/// from Shielded is that wallet's payment, matched by its script, its exact
/// amount (what was withdrawn, or that less Core's 190-duff unlock fee) and
/// that fee in its payload, never before the withdrawal was recorded, and
/// once. One the wallet withdrew itself, one a failed spend named, one of
/// another amount or fee, and a pending one whose spend was never let go
/// are not; the wallet's own pending one settled unexecuted pays nothing.
#[test]
fn kept_withdrawals_name_another_wallets_unlock_once() {
    use std::collections::HashMap;

    use dashcore::{OutPoint, PubkeyHash, ScriptBuf, Txid};

    use super::shielded_kept::{Outcomes, Unlock};
    const DUFFS: u64 = 200_000_000;
    const FEE: u64 = 190;
    const AT: u64 = OUT_AT / 1_000;
    let db = dw_appdb::AppDb::open_in_memory().unwrap();
    let (a, b, c) = (WalletId([5; 32]), WalletId([6; 32]), WalletId([7; 32]));
    let to = |n: u8| ScriptBuf::new_p2pkh(&PubkeyHash::from_byte_array([n; 20]));
    let withdrawal = |id: u8, n: u8, status: Status| ShieldedActivityEntry {
        id: [id; 32],
        amount: DUFFS * 1_000,
        status,
        counterparty: Some(to(n).to_bytes()),
        ..recorded()[1].clone()
    };
    write(
        &db,
        a,
        &[
            withdrawal(1, 1, Status::Confirmed),
            withdrawal(2, 2, Status::Confirmed),
            withdrawal(4, 4, Status::Failed),
            withdrawal(5, 5, Status::Pending),
            withdrawal(6, 6, Status::Pending),
            withdrawal(9, 9, Status::Confirmed),
            recorded()[0].clone(),
        ],
    )
    .unwrap();
    write(
        &db,
        b,
        &[
            withdrawal(3, 2, Status::Confirmed),
            withdrawal(8, 9, Status::Pending),
        ],
    )
    .unwrap();
    let outcomes = |unexecuted: &[u8]| {
        HashMap::from([
            (
                a.to_string(),
                Outcomes {
                    let_go: HashSet::from([[6; 32]]),
                    ..Outcomes::default()
                },
            ),
            (
                b.to_string(),
                Outcomes {
                    not_executed: unexecuted.iter().map(|&id| [id; 32]).collect(),
                    ..Outcomes::default()
                },
            ),
        ])
    };
    let unlock = |tx: u8, n: u8, value: u64, fee: u64, time: u64| Unlock {
        outpoint: OutPoint::new(Txid::from_byte_array([tx; 32]), 0),
        index: u64::from(tx),
        script: to(n),
        value,
        fee,
        time: Some(time),
    };
    let later = AT + 600;
    let paid = |w: WalletId, unexecuted: &[u8], unlocks: Vec<Unlock>| {
        let kept = sort_kept(kept_withdrawal_rows(&db).unwrap(), w, &outcomes(unexecuted));
        let mut paid: Vec<u8> = (kept.received(unlocks).into_iter())
            .map(|o| o.txid.to_byte_array()[0])
            .collect();
        paid.sort();
        paid
    };
    let one = |w: WalletId, u: Unlock| !paid(w, &[], vec![u]).is_empty();

    assert!(one(b, unlock(1, 1, DUFFS, FEE, later)));
    assert!(one(b, unlock(1, 1, DUFFS - FEE, FEE, later)));
    for off_by in [
        DUFFS + 1,
        DUFFS - 1,
        DUFFS - FEE + 1,
        DUFFS - FEE - 1,
        DUFFS - 2 * FEE,
    ] {
        assert!(!one(b, unlock(1, 1, off_by, FEE, later)), "{off_by}");
    }
    for fee in [0, FEE - 1, FEE + 1, 1_000] {
        assert!(!one(b, unlock(1, 1, DUFFS - FEE, fee, later)), "fee {fee}");
    }
    assert!(!one(b, unlock(1, 1, DUFFS, FEE, AT - 7_201)), "before it");
    assert!(
        one(b, unlock(1, 1, DUFFS, FEE, AT - 7_200)),
        "a block's time"
    );
    assert_eq!(
        paid(
            b,
            &[],
            vec![
                unlock(1, 1, DUFFS, FEE, AT - 86_400),
                unlock(2, 1, DUFFS, FEE, later + 1),
                unlock(3, 1, DUFFS - FEE, FEE, later),
            ]
        ),
        [3],
        "one unlock, the oldest it may pay"
    );
    let signed_again = Unlock {
        index: 1,
        ..unlock(2, 1, DUFFS, FEE, later + 900)
    };
    assert_eq!(
        paid(b, &[], vec![signed_again, unlock(1, 1, DUFFS, FEE, later)]),
        [1, 2],
        "one withdrawal signed again"
    );
    assert!(!one(b, unlock(1, 2, DUFFS, FEE, later)), "its own as well");
    assert!(!one(b, unlock(1, 4, DUFFS, FEE, later)), "a failed spend");
    assert!(!one(b, unlock(1, 5, DUFFS, FEE, later)), "never let go");
    assert!(one(b, unlock(1, 6, DUFFS, FEE, later)), "let go");
    assert!(!one(b, unlock(1, 7, DUFFS, FEE, later)), "no row");
    assert!(!one(a, unlock(1, 1, DUFFS, FEE, later)), "its own");
    assert_eq!(
        paid(
            c,
            &[],
            vec![
                unlock(1, 2, DUFFS, FEE, later),
                unlock(2, 2, DUFFS, FEE, later),
                unlock(3, 2, DUFFS, FEE, later),
            ]
        ),
        [1, 2],
        "two withdrawals, two unlocks"
    );
    assert!(
        !one(b, unlock(1, 9, DUFFS, FEE, later)),
        "its own may pay it"
    );
    assert_eq!(
        paid(b, &[8], vec![unlock(1, 9, DUFFS, FEE, later)]),
        [1],
        "its own settled unexecuted"
    );
}

/// What the journal says of a wallet's spends: one whose start mark stands
/// was not let go, whatever its artifact; one settled unexecuted never was.
#[test]
fn outcomes_let_go_only_a_spend_with_no_start_mark() {
    use dw_appdb::dispatch::{ArtifactOrigin, ArtifactStatus, ShieldedArtifact};

    use super::shielded_kept::Outcomes;
    let artifact = |id: u8, status: ArtifactStatus| ShieldedArtifact {
        activity: [id; 32],
        origin: ArtifactOrigin::Dispatched,
        st_hash: Some([id + 50; 32]),
        kind: None,
        anchor: None,
        identity_id: None,
        status,
        disposition: None,
        acked: false,
        at: 0,
        selected: Vec::new(),
        published: Vec::new(),
    };
    let outcomes = Outcomes::of(
        &[
            artifact(1, ArtifactStatus::Registered),
            artifact(2, ArtifactStatus::Registered),
            artifact(3, ArtifactStatus::NotExecuted),
            artifact(4, ArtifactStatus::Executed),
        ],
        &HashSet::from([[52; 32]]),
    );
    assert_eq!(outcomes.let_go, HashSet::from([[1; 32], [4; 32]]));
    assert_eq!(outcomes.not_executed, HashSet::from([[3; 32]]));
}

/// A send to the wallet's own address (its default one, or any whose
/// outputs are all the wallet's notes) is a self-transfer: only its fee
/// left the balance. A send with an output the wallet does not hold is a
/// payment out.
#[test]
fn a_send_to_the_wallets_own_address_is_a_self_transfer() {
    let notes = notes();
    let own = [7; 43];
    let sent = |to: u8, cmxs: Vec<[u8; 32]>| ShieldedActivityEntry {
        counterparty: Some(vec![to; 43]),
        note_cmxs: cmxs,
        ..recorded()[0].clone()
    };
    let mut rows = vec![
        sent(7, vec![[2; 32], [0x55; 32]]),
        sent(8, vec![[2; 32], [3; 32]]),
        sent(8, vec![[3; 32], [0x55; 32]]),
        sent(8, Vec::new()),
        recorded()[1].clone(),
    ];
    mark_sends_to_self(&mut rows, Some(own), Some(&notes));
    let directions: Vec<_> = rows.iter().map(|r| r.direction).collect();
    assert_eq!(
        directions,
        [
            Direction::SelfTransfer,
            Direction::SelfTransfer,
            Direction::Out,
            Direction::Out,
            Direction::Out,
        ]
    );
    let mut unread = vec![sent(8, vec![[2; 32], [3; 32]])];
    mark_sends_to_self(&mut unread, None, None);
    assert_eq!(unread[0].direction, Direction::Out);
}
