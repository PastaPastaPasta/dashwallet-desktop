//! Issue 283: a Core -> Shielded -> Core round trip reads the same after a
//! restore or a restart as on the device that made it. The amounts are the
//! testnet round trip's: 0.2 locked, 0.1983586 added, all of it moved back
//! for 0.1960938 (0.1960919 on Core).

use dashcore::Txid;
use platform_wallet::wallet::shielded::{
    ShieldedActivityEntry, ShieldedActivityKind as Kind, ShieldedActivityStatus as Status,
    ShieldedDirection as Direction, ShieldedNote, compute_activity_id,
};

use super::shielded_restored::{CoreLeg, CoreLegs, Fees, Restored, restore};

const LOCK: u64 = 20_000_000_000;
const POOL_FEE: u64 = 164_140_000;
const ADDED: u64 = LOCK - POOL_FEE;
const WITHDRAW_FEE: u64 = 226_480_000;
const CARVE: u64 = 190_000;
const WITHDRAWN: u64 = ADDED - WITHDRAW_FEE;
const UNLOCKED: u64 = WITHDRAWN - CARVE;
const LOCKED_AT: u64 = 1_796_361_900;
const UNLOCKED_AT: u64 = 1_796_362_020;

/// The testnet round trip's fees, a withdrawal's the same for any number
/// of spends.
struct Testnet;

impl Fees for Testnet {
    fn shield(&self) -> u64 {
        POOL_FEE
    }

    fn withdrawal(&self, out: u64, _spends: usize) -> Option<(u64, u64)> {
        Some((WITHDRAW_FEE, out.checked_sub(WITHDRAW_FEE + CARVE)?))
    }
}

fn txid(n: u8) -> Txid {
    Txid::from_byte_array([n; 32])
}

fn nullifier(n: u8) -> [u8; 32] {
    [n + 100; 32]
}

/// Note `n` of `value`, its `rho` the nullifier of the note it is change of.
fn note(n: u8, value: u64, spent: bool, change_of: Option<u8>) -> ShieldedNote {
    let mut note_data = vec![0; 115];
    note_data[51..83].copy_from_slice(&change_of.map_or([n + 200; 32], nullifier));
    ShieldedNote {
        position: u64::from(n),
        cmx: [n; 32],
        nullifier: nullifier(n),
        block_height: 9,
        is_spent: spent,
        value,
        note_data,
    }
}

/// A row the scan derived over `notes`, spending `spent`.
fn scanned(
    kind: Kind,
    direction: Direction,
    amount: u64,
    notes: &[u8],
    spent: &[u8],
) -> ShieldedActivityEntry {
    let note_cmxs: Vec<[u8; 32]> = notes.iter().map(|n| [*n; 32]).collect();
    ShieldedActivityEntry {
        id: compute_activity_id(&note_cmxs),
        kind,
        direction,
        amount,
        fee: None,
        counterparty: None,
        memo: None,
        block_height: None,
        status: Status::Confirmed,
        created_at_ms: 0,
        min_note_position: notes.iter().map(|n| u64::from(*n)).min(),
        note_cmxs,
        spent_nullifiers: spent.iter().map(|n| nullifier(*n)).collect(),
    }
}

fn shield_leg(n: u8, credits: u64, at: u64) -> CoreLeg {
    CoreLeg {
        txid: txid(n),
        credits,
        at,
        script: Vec::new(),
    }
}

fn unlock_leg(n: u8, credits: u64, at: u64) -> CoreLeg {
    CoreLeg {
        txid: txid(n),
        credits,
        at,
        script: vec![0x76, 0xa9, n],
    }
}

fn round_trip_legs() -> CoreLegs {
    CoreLegs {
        shields: vec![shield_leg(1, LOCK, LOCKED_AT)],
        unlocks: vec![unlock_leg(2, UNLOCKED, UNLOCKED_AT)],
    }
}

type Shown = (Kind, Direction, u64, u64, Option<Txid>);

/// Each row as (kind, direction, amount, created at, Core txid).
fn shown(r: &Restored) -> Vec<Shown> {
    (r.rows.iter())
        .map(|e| {
            let txid = r.legs.get(&e.id).copied();
            (e.kind.clone(), e.direction, e.amount, e.created_at_ms, txid)
        })
        .collect()
}

fn the_original() -> Vec<Shown> {
    vec![
        (
            Kind::Withdrawal,
            Direction::Out,
            WITHDRAWN,
            UNLOCKED_AT * 1000,
            Some(txid(2)),
        ),
        (
            Kind::ShieldFromAssetLock,
            Direction::In,
            ADDED,
            LOCKED_AT * 1000,
            Some(txid(1)),
        ),
    ]
}

#[test]
fn a_rescanned_round_trip_reads_as_its_shield_and_its_withdrawal() {
    // The restart on testnet: one batch found the shield's note and the
    // withdrawal's zero-value change, so the scan made one undated spend of
    // nothing ("Paid from Shielded 0.00").
    let notes = [note(10, ADDED, true, None), note(11, 0, false, Some(10))];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        0,
        &[10, 11],
        &[10],
    )];
    let r = restore(rows, &notes, &round_trip_legs(), &Testnet);
    assert_eq!(shown(&r), the_original());
    let (withdrawal, shield) = (&r.rows[0], &r.rows[1]);
    assert_eq!(withdrawal.counterparty, Some(vec![0x76, 0xa9, 2]));
    assert_eq!(withdrawal.fee, Some(WITHDRAW_FEE));
    assert_eq!(withdrawal.status, Status::Confirmed);
    // The ids the device that made them records: the change, the note.
    assert_eq!(withdrawal.id, compute_activity_id(&[[11; 32]]));
    assert_eq!(shield.id, compute_activity_id(&[[10; 32]]));
}

#[test]
fn a_restored_round_trip_has_no_undated_spend_left() {
    // The issue's restore: the shield's note alone, as an undated
    // self-transfer ("Paid from Shielded 0.1983586"), and a withdrawal
    // whose change the scan did not link.
    let notes = [note(10, ADDED, true, None), note(11, 0, false, None)];
    let rows = vec![
        scanned(
            Kind::ShieldedSpend,
            Direction::SelfTransfer,
            ADDED,
            &[10],
            &[],
        ),
        scanned(Kind::Received, Direction::In, 0, &[11], &[]),
    ];
    let r = restore(rows, &notes, &round_trip_legs(), &Testnet);
    assert_eq!(shown(&r), the_original());
    assert!(r.rows.iter().all(|e| e.created_at_ms != 0));
}

#[test]
fn the_scans_rows_stay_as_they_are_when_no_leg_matches() {
    let notes = [note(10, ADDED, true, None), note(11, 0, false, Some(10))];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        0,
        &[10, 11],
        &[10],
    )];
    for legs in [
        CoreLegs::default(),
        // A credit off either way is another transaction.
        CoreLegs {
            shields: vec![shield_leg(1, LOCK + 1, LOCKED_AT)],
            unlocks: vec![unlock_leg(2, UNLOCKED - 1, UNLOCKED_AT)],
        },
    ] {
        let r = restore(rows.clone(), &notes, &legs, &Testnet);
        assert_eq!(r.rows, rows);
        assert!(r.legs.is_empty());
    }
}

#[test]
fn an_unlock_from_platform_is_not_taken_for_a_shielded_spend() {
    // Moved 0.1 to the wallet's Platform address, then to Core: the
    // unlock is a few thousandths below the spend, but not by the
    // withdrawal's fees.
    let out = 10_000_000_000 + 200_000_000;
    let notes = [
        note(10, ADDED, true, None),
        note(11, ADDED - out, false, Some(10)),
    ];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        out,
        &[10, 11],
        &[10],
    )];
    let legs = CoreLegs {
        shields: Vec::new(),
        unlocks: vec![unlock_leg(2, 10_000_000_000 - 2_000_000, UNLOCKED_AT)],
    };
    let r = restore(rows.clone(), &notes, &legs, &Testnet);
    assert_eq!(r.rows, rows);
}

#[test]
fn rows_the_device_recorded_keep_their_notes_and_legs() {
    let recorded =
        |kind, direction, amount, notes: &[u8], spent: &[u8], at| ShieldedActivityEntry {
            created_at_ms: at,
            ..scanned(kind, direction, amount, notes, spent)
        };
    let mut withdrawal = recorded(Kind::Withdrawal, Direction::Out, WITHDRAWN, &[11], &[10], 3);
    withdrawal.counterparty = Some(vec![0x76, 0xa9, 2]);
    let rows = vec![
        withdrawal,
        recorded(
            Kind::ShieldFromAssetLock,
            Direction::In,
            ADDED,
            &[10],
            &[],
            2,
        ),
        // Another wallet's payment of the same value, found after the
        // first scan.
        scanned(Kind::Received, Direction::In, ADDED, &[12], &[]),
    ];
    let notes = [
        note(10, ADDED, true, None),
        note(11, 0, false, Some(10)),
        note(12, ADDED, false, None),
    ];
    let r = restore(rows.clone(), &notes, &round_trip_legs(), &Testnet);
    assert_eq!(r.rows, rows);
    assert!(r.legs.is_empty());
}

#[test]
fn a_payment_from_someone_else_is_not_taken_for_the_shield() {
    // Another wallet paid in 0.1999 beside the shield's 0.1983586: nearer
    // the lock, but only the pool fee says which note the lock paid in.
    let other = LOCK - 10_000_000;
    let notes = [note(10, ADDED, false, None), note(12, other, false, None)];
    let rows = vec![scanned(
        Kind::Received,
        Direction::In,
        ADDED + other,
        &[10, 12],
        &[],
    )];
    let legs = CoreLegs {
        shields: vec![shield_leg(1, LOCK, LOCKED_AT)],
        unlocks: Vec::new(),
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert_eq!(
        shown(&r),
        [
            (
                Kind::ShieldFromAssetLock,
                Direction::In,
                ADDED,
                LOCKED_AT * 1000,
                Some(txid(1))
            ),
            (Kind::Received, Direction::In, other, 0, None),
        ]
    );
    assert_eq!(r.rows[1].note_cmxs, [[12; 32]]);
}

#[test]
fn a_note_found_with_a_withdrawals_change_reads_as_the_library_reads_it() {
    // One batch found a withdrawal's change and a note no spend links:
    // another wallet's payment or another spend's change, the library
    // cannot tell, so it is a self-transfer, never money arriving.
    let paid = 3_000_000_000;
    let notes = [
        note(10, ADDED, true, None),
        note(11, 0, false, Some(10)),
        note(12, paid, false, None),
    ];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        ADDED - paid,
        &[10, 11, 12],
        &[10],
    )];
    let r = restore(rows, &notes, &round_trip_legs(), &Testnet);
    let mut want = the_original();
    want.push((Kind::ShieldedSpend, Direction::SelfTransfer, paid, 0, None));
    assert_eq!(shown(&r), want);
    assert!(r.rows[2].spent_nullifiers.is_empty());
}

#[test]
fn moving_two_shields_back_at_once_is_one_withdrawal() {
    let half = ADDED / 2;
    let notes = [
        note(10, ADDED, true, None),
        note(20, half, true, None),
        note(21, 0, false, Some(20)),
    ];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        ADDED,
        &[10, 20, 21],
        &[20],
    )];
    let legs = CoreLegs {
        shields: vec![
            shield_leg(1, LOCK, LOCKED_AT),
            shield_leg(3, half + POOL_FEE, LOCKED_AT + 60),
        ],
        unlocks: vec![unlock_leg(2, UNLOCKED + half, UNLOCKED_AT)],
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert_eq!(
        shown(&r),
        [
            (
                Kind::Withdrawal,
                Direction::Out,
                WITHDRAWN + half,
                UNLOCKED_AT * 1000,
                Some(txid(2))
            ),
            (
                Kind::ShieldFromAssetLock,
                Direction::In,
                half,
                (LOCKED_AT + 60) * 1000,
                Some(txid(3))
            ),
            (
                Kind::ShieldFromAssetLock,
                Direction::In,
                ADDED,
                LOCKED_AT * 1000,
                Some(txid(1))
            ),
        ]
    );
    assert_eq!(r.rows[0].spent_nullifiers, [nullifier(10), nullifier(20)]);
}

#[test]
fn a_spend_no_unlock_paid_keeps_its_row() {
    // Moved part of the shield to someone's shielded address: the shield
    // is dated by its lock; the spend's own row stays, less the shield.
    let change = 5_000_000_000;
    let notes = [
        note(10, ADDED, true, None),
        note(11, change, false, Some(10)),
    ];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        0,
        &[10, 11],
        &[10],
    )];
    let legs = CoreLegs {
        shields: vec![shield_leg(1, LOCK, LOCKED_AT)],
        unlocks: Vec::new(),
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert_eq!(
        shown(&r),
        [
            (
                Kind::ShieldFromAssetLock,
                Direction::In,
                ADDED,
                LOCKED_AT * 1000,
                Some(txid(1))
            ),
            (Kind::ShieldedSpend, Direction::Out, ADDED - change, 0, None),
        ]
    );
    assert_eq!(r.legs.len(), 1);
}

#[test]
fn rows_no_leg_explains_stay_as_they_are_beside_a_match() {
    // A self-transfer the scan found with a zero-value note, beside the
    // round trip.
    let notes = [
        note(10, ADDED, true, None),
        note(11, 0, false, Some(10)),
        note(30, 7_000, false, None),
        note(31, 0, false, None),
    ];
    let other = scanned(
        Kind::ShieldedSpend,
        Direction::SelfTransfer,
        7_000,
        &[30, 31],
        &[],
    );
    let rows = vec![
        scanned(Kind::ShieldedSpend, Direction::Out, 0, &[10, 11], &[10]),
        other.clone(),
    ];
    let r = restore(rows, &notes, &round_trip_legs(), &Testnet);
    assert_eq!(r.rows.len(), 3);
    assert!(r.rows.contains(&other));
    assert!(!r.legs.contains_key(&other.id));
}

/// The issue's restore of the shield alone: its note as an undated
/// self-transfer.
fn a_restored_shield(n: u8) -> ShieldedActivityEntry {
    scanned(
        Kind::ShieldedSpend,
        Direction::SelfTransfer,
        ADDED,
        &[n],
        &[],
    )
}

#[test]
fn a_top_up_of_the_shields_amount_leaves_the_shield_as_it_was() {
    // An identity top-up locked 0.2 an hour before the shield's 0.2: either
    // lock could have paid the note in, so neither reads as the shield.
    let notes = [note(10, ADDED, false, None)];
    let rows = vec![a_restored_shield(10)];
    let legs = CoreLegs {
        shields: vec![
            shield_leg(1, LOCK, LOCKED_AT - 3600),
            shield_leg(5, LOCK, LOCKED_AT),
        ],
        unlocks: Vec::new(),
    };
    let r = restore(rows.clone(), &notes, &legs, &Testnet);
    assert_eq!(r.rows, rows);
    assert!(r.legs.is_empty());
}

#[test]
fn two_shields_of_one_amount_take_their_locks_in_order() {
    let notes = [note(10, ADDED, false, None), note(12, ADDED, false, None)];
    let rows = vec![a_restored_shield(10), a_restored_shield(12)];
    let legs = CoreLegs {
        shields: vec![
            shield_leg(1, LOCK, LOCKED_AT + 60),
            shield_leg(5, LOCK, LOCKED_AT),
        ],
        unlocks: Vec::new(),
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    let shield = |at: u64, n: u8| {
        (
            Kind::ShieldFromAssetLock,
            Direction::In,
            ADDED,
            at * 1000,
            Some(txid(n)),
        )
    };
    assert_eq!(shown(&r), [shield(LOCKED_AT + 60, 1), shield(LOCKED_AT, 5)]);
    assert_eq!(r.rows[0].note_cmxs, [[12; 32]]);
    assert_eq!(r.rows[1].note_cmxs, [[10; 32]]);
}

#[test]
fn a_shield_the_device_recorded_keeps_the_earlier_lock_of_its_amount() {
    let mut recorded = a_restored_shield(10);
    recorded.kind = Kind::ShieldFromAssetLock;
    recorded.direction = Direction::In;
    recorded.created_at_ms = LOCKED_AT * 1000;
    // The library records no position; its note has one.
    recorded.min_note_position = None;
    let notes = [note(10, ADDED, false, None), note(12, ADDED, false, None)];
    let rows = vec![recorded.clone(), a_restored_shield(12)];
    let legs = CoreLegs {
        shields: vec![
            shield_leg(1, LOCK, LOCKED_AT + 60),
            shield_leg(5, LOCK, LOCKED_AT),
        ],
        unlocks: Vec::new(),
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert_eq!(r.rows.len(), 2);
    assert!(r.rows.contains(&recorded));
    assert_eq!(r.legs.len(), 1);
    let made = r.rows.iter().find(|e| e.id != recorded.id).unwrap();
    assert_eq!(made.created_at_ms, (LOCKED_AT + 60) * 1000);
    assert_eq!(r.legs[&made.id], txid(1));
}

#[test]
fn two_unlocks_of_the_withdrawals_amount_leave_its_spend_as_it_was() {
    // A Platform withdrawal paid the same credits to the wallet: either
    // unlock could be the round trip's, so neither reads as its withdrawal.
    let notes = [note(10, ADDED, true, None), note(11, 0, false, Some(10))];
    let rows = vec![scanned(
        Kind::ShieldedSpend,
        Direction::Out,
        0,
        &[10, 11],
        &[10],
    )];
    let legs = CoreLegs {
        unlocks: vec![
            unlock_leg(2, UNLOCKED, UNLOCKED_AT),
            unlock_leg(4, UNLOCKED, UNLOCKED_AT - 600),
        ],
        ..round_trip_legs()
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert!(r.rows.iter().all(|e| e.kind != Kind::Withdrawal));
    assert_eq!(r.legs.values().collect::<Vec<_>>(), [&txid(1)]);
}

#[test]
fn two_spends_either_of_which_paid_the_unlock_leave_both_as_they_were() {
    let notes = [note(10, ADDED, true, None), note(12, ADDED, true, None)];
    let rows = vec![a_restored_shield(10), a_restored_shield(12)];
    let legs = CoreLegs {
        shields: vec![
            shield_leg(1, LOCK, LOCKED_AT),
            shield_leg(3, LOCK, LOCKED_AT + 60),
        ],
        unlocks: vec![unlock_leg(2, UNLOCKED, UNLOCKED_AT)],
    };
    let r = restore(rows, &notes, &legs, &Testnet);
    assert!(r.rows.iter().all(|e| e.kind == Kind::ShieldFromAssetLock));
    let mut matched: Vec<Txid> = r.legs.values().copied().collect();
    matched.sort();
    assert_eq!(matched, [txid(1), txid(3)]);
}

/// A withdrawal of note 30's `value` the device recorded, to the round
/// trip's address.
fn a_recorded_withdrawal(value: u64) -> ShieldedActivityEntry {
    ShieldedActivityEntry {
        fee: Some(WITHDRAW_FEE),
        counterparty: Some(vec![0x76, 0xa9, 2]),
        created_at_ms: (UNLOCKED_AT + 600) * 1000,
        ..scanned(
            Kind::Withdrawal,
            Direction::Out,
            value - WITHDRAW_FEE,
            &[],
            &[30],
        )
    }
}

/// The round trip's legs, and a second unlock to its address of `credits`.
fn legs_beside_an_unlock_of(credits: u64) -> CoreLegs {
    let mut legs = round_trip_legs();
    legs.unlocks.push(CoreLeg {
        txid: txid(6),
        ..unlock_leg(2, credits, UNLOCKED_AT + 600)
    });
    legs
}

fn round_trip_beside(
    recorded: &ShieldedActivityEntry,
    value: u64,
) -> (Vec<ShieldedActivityEntry>, [ShieldedNote; 3]) {
    let notes = [
        note(10, ADDED, true, None),
        note(11, 0, false, Some(10)),
        note(30, value, true, None),
    ];
    let rows = vec![
        recorded.clone(),
        scanned(Kind::ShieldedSpend, Direction::Out, 0, &[10, 11], &[10]),
    ];
    (rows, notes)
}

#[test]
fn a_withdrawal_the_device_recorded_keeps_its_own_unlock() {
    // Moved 0.1 back this session to the round trip's address: its unlock
    // sorts after the round trip's, which stays the round trip's.
    let value = 10_000_000_000;
    let recorded = a_recorded_withdrawal(value);
    let (rows, notes) = round_trip_beside(&recorded, value);
    let legs = legs_beside_an_unlock_of(value - WITHDRAW_FEE - CARVE);
    let r = restore(rows, &notes, &legs, &Testnet);
    assert!(r.rows.contains(&recorded));
    let [first, round_trip @ ..] = &shown(&r)[..] else {
        panic!("no rows");
    };
    assert_eq!(
        first,
        &(
            Kind::Withdrawal,
            Direction::Out,
            value - WITHDRAW_FEE,
            (UNLOCKED_AT + 600) * 1000,
            None
        )
    );
    assert_eq!(round_trip, the_original());
}

#[test]
fn a_withdrawal_the_device_recorded_of_the_same_amount_keeps_both_unlocks() {
    // The same 0.1983586 moved back this session to the same address:
    // either unlock could be the round trip's, so neither is.
    let recorded = a_recorded_withdrawal(ADDED);
    let (rows, notes) = round_trip_beside(&recorded, ADDED);
    let mut legs = legs_beside_an_unlock_of(UNLOCKED);
    legs.shields.push(shield_leg(3, LOCK, LOCKED_AT + 300));
    let r = restore(rows, &notes, &legs, &Testnet);
    assert!(r.rows.contains(&recorded));
    assert_eq!(
        (r.rows.iter())
            .filter(|e| e.kind == Kind::Withdrawal)
            .count(),
        1
    );
    let mut matched: Vec<Txid> = r.legs.values().copied().collect();
    matched.sort();
    assert_eq!(matched, [txid(1), txid(3)]);
}

#[test]
fn a_withdrawal_the_device_recorded_with_no_fee_keeps_every_unlock_to_its_address() {
    let value = 10_000_000_000;
    let mut recorded = a_recorded_withdrawal(value);
    recorded.fee = None;
    let (rows, notes) = round_trip_beside(&recorded, value);
    let legs = legs_beside_an_unlock_of(value - WITHDRAW_FEE - CARVE);
    let r = restore(rows, &notes, &legs, &Testnet);
    assert!(r.rows.contains(&recorded));
    assert_eq!(r.legs.values().collect::<Vec<_>>(), [&txid(1)]);
}

#[test]
fn a_spend_two_unlocks_could_have_taken_leaves_both_as_they_were() {
    // Note 10 alone would pay one unlock, notes 10 and 20 the other: which
    // withdrawal spent note 10 is a guess.
    let more = 3_000_000_000;
    let notes = [note(10, ADDED, true, None), note(20, more, true, None)];
    let rows = vec![
        scanned(Kind::ShieldedSpend, Direction::Out, ADDED, &[], &[10]),
        scanned(Kind::ShieldedSpend, Direction::Out, more, &[], &[20]),
    ];
    let legs = CoreLegs {
        shields: Vec::new(),
        unlocks: vec![
            unlock_leg(2, UNLOCKED, UNLOCKED_AT),
            unlock_leg(4, UNLOCKED + more, UNLOCKED_AT + 600),
        ],
    };
    let r = restore(rows.clone(), &notes, &legs, &Testnet);
    assert_eq!(r.rows, rows);
    assert!(r.legs.is_empty());
}
