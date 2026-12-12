//! The app PIN (docs/design/MOBILE-UNLOCK.md, "App PIN"): the seal and the
//! attempt gate on their own, then the commands against a real engine and
//! vault with the phone's secure store and boot clock replaced by fakes.

use std::cell::RefCell;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tauri::Manager;
use zeroize::Zeroizing;

use crate::device_unlock::fake::{FakeStore, Outcome};
use crate::device_unlock::{
    DeviceKeyState, DeviceSecret, DeviceStoreError, DeviceUnavailableReason,
};
use crate::ipc_tests::Demo;
use crate::pin_unlock::{
    self, AttemptRecord, BootClock, BootInstant, Cap, MARK_LEN, OpenError, PIN_MAX_ATTEMPTS,
    PinItems, PinRefusal, RECORD_LEN, SEALED_LEN,
};
use crate::state::AppState;

const PIN: &str = "482916";
const OTHER: &str = "000000";
const LABEL: &str = "dw-pin-00112233445566778899aabbccddeeff";

/// A boot clock the test moves.
pub(crate) struct FakeClock(Mutex<BootInstant>);

impl FakeClock {
    pub fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(BootInstant::boot(1_000_000))))
    }

    pub fn advance_secs(&self, secs: u64) {
        self.0.lock().unwrap().since_boot_ms += secs * 1000;
    }

    /// A reboot `after_secs` ago: the boot clock restarts from zero.
    pub fn reboot(&self, after_secs: u64) {
        *self.0.lock().unwrap() = BootInstant::boot(after_secs * 1000);
    }

    /// Readings from now on are `at`'s clock (a process's stand-in, or the boot clock again).
    pub fn switch(&self, at: BootInstant) {
        *self.0.lock().unwrap() = at;
    }
}

impl BootClock for FakeClock {
    fn now(&self) -> Result<BootInstant, DeviceStoreError> {
        Ok(*self.0.lock().unwrap())
    }
}

fn secret() -> DeviceSecret {
    DeviceSecret::from_key(Zeroizing::new(vec![7u8; 32])).unwrap()
}

/// One slot's items in memory; `crash_on_seal` stands for the process
/// ending after the record was written and before the PIN was tried.
#[derive(Default)]
struct MemItems {
    record: RefCell<Option<Vec<u8>>>,
    seal: RefCell<Option<Vec<u8>>>,
    crash_on_seal: RefCell<bool>,
    destroyed: RefCell<bool>,
    /// The store answers `KeyLost` for the seal while it holds it (a store
    /// failure mapped as a lost key).
    seal_reads_lost: RefCell<bool>,
    /// What the store says of the seal's key, when it says other than
    /// present/missing by the entry.
    seal_key: RefCell<Option<DeviceKeyState>>,
}

impl MemItems {
    fn sealed(pin: &str) -> Self {
        let items = Self::default();
        *items.seal.borrow_mut() = Some(pin_unlock::seal(pin, &secret(), LABEL).unwrap().to_vec());
        *items.record.borrow_mut() = Some(AttemptRecord::default().encode().to_vec());
        items
    }

    fn record(&self) -> AttemptRecord {
        AttemptRecord::decode(self.record.borrow().as_ref().unwrap()).unwrap()
    }
}

impl PinItems for MemItems {
    fn read_record(&self) -> Result<Option<Zeroizing<Vec<u8>>>, DeviceStoreError> {
        Ok(self.record.borrow().clone().map(Zeroizing::new))
    }
    fn write_record(&self, record: &[u8]) -> Result<(), DeviceStoreError> {
        *self.record.borrow_mut() = Some(record.to_vec());
        Ok(())
    }
    fn read_seal(&self) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
        if self.crash_on_seal.replace(false) {
            return Err(DeviceStoreError::Failed("the process ended".into()));
        }
        if *self.seal_reads_lost.borrow() || self.seal_key.borrow().is_some() {
            return Err(DeviceStoreError::KeyLost("the store said so".into()));
        }
        self.seal
            .borrow()
            .clone()
            .map(Zeroizing::new)
            .ok_or_else(|| DeviceStoreError::KeyLost("no entry".into()))
    }
    fn seal_state(&self) -> Result<DeviceKeyState, DeviceStoreError> {
        Ok(self
            .seal_key
            .borrow()
            .unwrap_or(if self.seal.borrow().is_some() {
                DeviceKeyState::Present
            } else {
                DeviceKeyState::Missing
            }))
    }
    fn record_state(&self) -> Result<DeviceKeyState, DeviceStoreError> {
        Ok(if self.record.borrow().is_some() {
            DeviceKeyState::Present
        } else {
            DeviceKeyState::Missing
        })
    }
    fn destroy(&self) -> Result<(), DeviceStoreError> {
        *self.seal.borrow_mut() = None;
        *self.record.borrow_mut() = None;
        *self.destroyed.borrow_mut() = true;
        Ok(())
    }
}

fn attempt(items: &MemItems, clock: &FakeClock, pin: &str) -> Result<DeviceSecret, PinRefusal> {
    pin_unlock::attempt(items, clock, pin, LABEL, Cap::Destroys)
}

fn attempt_waiting(
    items: &MemItems,
    clock: &FakeClock,
    pin: &str,
) -> Result<DeviceSecret, PinRefusal> {
    pin_unlock::attempt(items, clock, pin, LABEL, Cap::Waits)
}

// ---------------------------------------------------------------- the seal

#[test]
fn the_seal_opens_only_with_its_pin_and_label() {
    let sealed = pin_unlock::seal(PIN, &secret(), LABEL).unwrap();
    assert_eq!(sealed.len(), SEALED_LEN);
    assert_eq!(
        pin_unlock::open(PIN, &sealed, LABEL).unwrap().bytes(),
        secret().bytes()
    );
    assert_eq!(
        pin_unlock::open(OTHER, &sealed, LABEL).err(),
        Some(OpenError::Wrong)
    );
    // Another slot's label (a blob moved between slots) is a wrong PIN, not a key.
    let other_label = "dw-pin-ffeeddccbbaa99887766554433221100";
    assert_eq!(
        pin_unlock::open(PIN, &sealed, other_label).err(),
        Some(OpenError::Wrong)
    );
}

#[test]
fn a_truncated_or_altered_seal_opens_nothing() {
    let sealed = pin_unlock::seal(PIN, &secret(), LABEL).unwrap();
    assert_eq!(
        pin_unlock::open(PIN, &sealed[..SEALED_LEN - 1], LABEL).err(),
        Some(OpenError::Malformed)
    );
    let mut version = sealed.to_vec();
    version[0] = 9;
    assert_eq!(
        pin_unlock::open(PIN, &version, LABEL).err(),
        Some(OpenError::Malformed)
    );
    let mut flipped = sealed.to_vec();
    flipped[SEALED_LEN - 1] ^= 1;
    assert_eq!(
        pin_unlock::open(PIN, &flipped, LABEL).err(),
        Some(OpenError::Wrong)
    );
}

#[test]
fn the_seal_holds_neither_the_pin_nor_the_secret_in_the_clear() {
    let sealed = pin_unlock::seal(PIN, &secret(), LABEL).unwrap();
    assert!(!sealed.windows(PIN.len()).any(|w| w == PIN.as_bytes()));
    assert!(!sealed.windows(8).any(|w| w == [7u8; 8]));
    // Two seals of the same secret and PIN share no salt or nonce.
    let again = pin_unlock::seal(PIN, &secret(), LABEL).unwrap();
    assert_ne!(sealed[1..29], again[1..29]);
}

#[test]
fn only_six_digits_are_a_pin() {
    assert!(pin_unlock::well_formed("012345"));
    for bad in ["12345", "1234567", "12345a", "١٢٣٤٥٦", ""] {
        assert!(!pin_unlock::well_formed(bad), "{bad}");
    }
}

// ---------------------------------------------------------------- the attempt record

#[test]
fn the_record_round_trips_and_refuses_what_it_did_not_write() {
    let record = AttemptRecord {
        failures: 4,
        last: Some(BootInstant {
            clock: [0x83; 16],
            since_boot_ms: 123_456,
        }),
    };
    assert_eq!(AttemptRecord::decode(&record.encode()), Some(record));
    let on_boot = AttemptRecord {
        failures: 4,
        last: Some(BootInstant::boot(123_456)),
    };
    assert_eq!(AttemptRecord::decode(&on_boot.encode()), Some(on_boot));
    assert_eq!(
        AttemptRecord::decode(&AttemptRecord::default().encode()),
        Some(AttemptRecord::default())
    );
    assert_eq!(AttemptRecord::decode(&record.encode()[..20]), None);
    let mut version = record.encode().to_vec();
    version[0] = 3;
    assert_eq!(AttemptRecord::decode(&version), None);
}

#[test]
fn a_record_written_with_a_boot_id_reads_as_a_boot_clock_reading() {
    // Version 1: version ‖ failures ‖ has-last ‖ boot id ‖ ms since boot.
    let mut v1 = vec![1u8];
    v1.extend_from_slice(&5u32.to_be_bytes());
    v1.push(1);
    v1.extend_from_slice(&[0x3c; 16]);
    v1.extend_from_slice(&7_000_000u64.to_be_bytes());
    assert_eq!(v1.len(), RECORD_LEN);
    let record = AttemptRecord::decode(&v1).unwrap();
    assert_eq!(
        record,
        AttemptRecord {
            failures: 5,
            last: Some(BootInstant::boot(7_000_000)),
        }
    );
    let wait = dw_vault::throttle_wait_secs(5);
    // The same boot, 100 s on; and a reboot since: from boot, never less.
    assert_eq!(record.wait_secs(BootInstant::boot(7_100_000)), wait - 100);
    assert_eq!(record.wait_secs(BootInstant::boot(40_000)), wait - 40);
    assert_eq!(record.anchored(BootInstant::boot(40_000)), None);
}

#[test]
fn the_record_is_bound_to_the_install_mark() {
    let record = AttemptRecord {
        failures: 2,
        last: None,
    }
    .encode();
    let (mark, other) = ([5u8; MARK_LEN], [6u8; MARK_LEN]);
    let stored = pin_unlock::bind_record(&record, &mark);
    assert_eq!(stored.len(), RECORD_LEN + MARK_LEN);
    assert_eq!(pin_unlock::unbind_record(&stored, &mark), Some(&record[..]));
    assert_eq!(pin_unlock::unbind_record(&stored, &other), None);
    // Written before the mark existed: taken as it is.
    assert_eq!(pin_unlock::unbind_record(&record, &mark), Some(&record[..]));
    for len in [0, RECORD_LEN - 1, RECORD_LEN + 1, RECORD_LEN + MARK_LEN + 1] {
        assert_eq!(
            pin_unlock::unbind_record(&vec![1u8; len], &mark),
            None,
            "{len}"
        );
    }
}

#[test]
fn a_wait_runs_on_the_boot_clock_and_a_reboot_restarts_it() {
    let at = BootInstant::boot(1_000_000);
    let record = AttemptRecord {
        failures: 3,
        last: Some(at),
    };
    assert_eq!(record.wait_secs(at), 60);
    let later = |ms: u64| BootInstant {
        since_boot_ms: 1_000_000 + ms,
        ..at
    };
    assert_eq!(record.wait_secs(later(30_000)), 30);
    assert_eq!(record.wait_secs(later(60_000)), 0);
    // A boot clock read before the failure (it never runs back) waits the whole time.
    assert_eq!(
        record.wait_secs(BootInstant {
            since_boot_ms: 1,
            ..at
        }),
        60
    );
    // A reboot with a short uptime (the clock behind the failure): the wait counts from boot,
    // 10 s up, 50 s to go, never less.
    assert_eq!(record.wait_secs(BootInstant::boot(10_000)), 50);
    // A reboot with a long uptime (the clock past the failure again): only the time past the
    // failure's reading counts, less than has passed since it.
    assert_eq!(record.wait_secs(BootInstant::boot(1_000_000 + 20_000)), 40);
    // The vault throttle's schedule: free until the third failure.
    assert_eq!(
        AttemptRecord {
            failures: 2,
            last: Some(at)
        }
        .wait_secs(at),
        0
    );
    assert_eq!(
        AttemptRecord {
            failures: 4,
            last: Some(at)
        }
        .wait_secs(at),
        360
    );
}

// ---------------------------------------------------------------- the attempt gate

#[test]
fn an_attempt_is_counted_before_the_pin_is_tried() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    *items.crash_on_seal.borrow_mut() = true;
    assert!(matches!(
        attempt(&items, &clock, PIN),
        Err(PinRefusal::Store(_))
    ));
    // The process ended between the write and the try: the attempt stays counted.
    assert_eq!(items.record().failures, 1);
}

#[test]
fn a_right_pin_releases_the_secret_and_resets_the_count() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    assert_eq!(
        attempt(&items, &clock, OTHER).err(),
        Some(PinRefusal::Wrong { attempts_left: 9 })
    );
    assert_eq!(
        attempt(&items, &clock, OTHER).err(),
        Some(PinRefusal::Wrong { attempts_left: 8 })
    );
    assert_eq!(
        attempt(&items, &clock, PIN).unwrap().bytes(),
        secret().bytes()
    );
    assert_eq!(items.record(), AttemptRecord::default());
}

#[test]
fn a_wait_counts_nothing_and_no_restart_or_clock_skips_it() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    for _ in 0..3 {
        assert!(matches!(
            attempt(&items, &clock, OTHER),
            Err(PinRefusal::Wrong { .. })
        ));
    }
    let before = items.record();
    // Even the right PIN is not tried during the wait, and nothing is counted.
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: 60 })
    );
    assert_eq!(items.record(), before);
    // A restart reads the same record: the same wait.
    let restarted = MemItems::default();
    *restarted.seal.borrow_mut() = items.seal.borrow().clone();
    *restarted.record.borrow_mut() = items.record.borrow().clone();
    assert_eq!(
        attempt(&restarted, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: 60 })
    );
    // A reboot 20 s in restarts the wait from boot.
    clock.reboot(20);
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: 40 })
    );
    clock.advance_secs(40);
    assert!(attempt(&items, &clock, PIN).is_ok());
}

#[test]
fn the_last_attempt_destroys_both_items() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    for n in 1..PIN_MAX_ATTEMPTS {
        clock.advance_secs(10 * 86_400 * 40);
        match attempt(&items, &clock, OTHER) {
            Err(PinRefusal::Wrong { attempts_left }) => {
                assert_eq!(attempts_left, PIN_MAX_ATTEMPTS - n)
            }
            other => panic!("attempt {n}: {other:?}"),
        }
    }
    clock.advance_secs(10 * 86_400 * 40);
    assert_eq!(
        attempt(&items, &clock, OTHER).err(),
        Some(PinRefusal::Destroyed)
    );
    assert!(*items.destroyed.borrow());
    assert!(items.seal.borrow().is_none() && items.record.borrow().is_none());
    // The right PIN opens nothing any more.
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Destroyed)
    );
}

#[test]
fn a_removed_record_leaves_three_attempts() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    *items.record.borrow_mut() = None;
    // Read as seven failures just now: the wait for the eighth runs first.
    assert!(matches!(
        attempt(&items, &clock, OTHER),
        Err(PinRefusal::Wait { .. })
    ));
    // Written back: the wait runs from the first read, not from every one.
    assert_eq!(items.record().failures, PIN_MAX_ATTEMPTS - 3);
    clock.advance_secs(dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 3));
    assert_eq!(
        attempt(&items, &clock, OTHER).err(),
        Some(PinRefusal::Wrong { attempts_left: 2 })
    );
    *items.record.borrow_mut() = Some(vec![0xff; 3]);
    assert!(matches!(
        attempt(&items, &clock, OTHER),
        Err(PinRefusal::Wait { .. })
    ));
    clock.advance_secs(dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 3));
    assert_eq!(
        attempt(&items, &clock, PIN)
            .map(|s| s.bytes().to_vec())
            .ok(),
        Some(secret().bytes().to_vec())
    );
}

#[test]
fn a_damaged_seal_is_destroyed_not_only_reported() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    items
        .seal
        .borrow_mut()
        .as_mut()
        .unwrap()
        .truncate(SEALED_LEN - 1);
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Destroyed)
    );
    assert!(*items.destroyed.borrow());
}

#[test]
fn a_missing_seal_is_counted_and_reads_as_destroyed() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    *items.seal.borrow_mut() = None;
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Destroyed)
    );
    assert_eq!(items.record().failures, 1);
}

#[test]
fn a_store_that_says_lost_while_it_holds_the_seal_is_a_store_failure_not_a_destroyed_pin() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    *items.seal_reads_lost.borrow_mut() = true;
    assert!(matches!(
        attempt(&items, &clock, PIN),
        Err(PinRefusal::Store(DeviceStoreError::Failed(_)))
    ));
    assert!(!*items.destroyed.borrow());
    assert!(items.seal.borrow().is_some());
    *items.seal_reads_lost.borrow_mut() = false;
    assert_eq!(
        attempt(&items, &clock, PIN)
            .map(|s| s.bytes().to_vec())
            .ok(),
        Some(secret().bytes().to_vec())
    );
}

#[test]
fn an_invalidated_seal_key_says_so_and_deletes_nothing() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    *items.seal_key.borrow_mut() = Some(DeviceKeyState::Invalidated);
    for _ in 0..PIN_MAX_ATTEMPTS + 2 {
        assert_eq!(
            attempt(&items, &clock, OTHER).err(),
            Some(PinRefusal::Invalidated)
        );
    }
    // No attempt counted: the cap never comes.
    let failures = items
        .record
        .borrow()
        .as_ref()
        .map_or(0, |b| AttemptRecord::decode(b).unwrap().failures);
    assert_eq!(failures, 0);
    assert!(!*items.destroyed.borrow());
    assert!(items.seal.borrow().is_some());
}

#[test]
fn a_wallet_not_backed_up_never_loses_its_pin_and_waits_the_longest_wait_past_the_cap() {
    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    let longest = dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 1);
    for n in 1..=PIN_MAX_ATTEMPTS + 5 {
        clock.advance_secs(longest);
        match attempt_waiting(&items, &clock, OTHER) {
            Err(PinRefusal::Wrong { attempts_left }) => {
                assert_eq!(attempts_left, u32::MAX, "attempt {n}")
            }
            other => panic!("attempt {n}: {other:?}"),
        }
        assert!(!*items.destroyed.borrow());
        assert!(items.record().failures < PIN_MAX_ATTEMPTS);
    }
    // Past the cap every attempt waits the longest wait, no longer.
    assert_eq!(items.record().wait_secs(clock.now().unwrap()), longest);
    assert!(matches!(
        attempt_waiting(&items, &clock, PIN),
        Err(PinRefusal::Wait { .. })
    ));
    clock.advance_secs(longest);
    assert_eq!(
        attempt_waiting(&items, &clock, PIN)
            .map(|s| s.bytes().to_vec())
            .ok(),
        Some(secret().bytes().to_vec())
    );
    // A record left at the cap by a backed-up time reads as the longest wait, never destroyed.
    let items = MemItems::sealed(PIN);
    items
        .write_record(
            &AttemptRecord {
                failures: PIN_MAX_ATTEMPTS,
                last: Some(clock.now().unwrap()),
            }
            .encode(),
        )
        .unwrap();
    assert!(
        matches!(attempt_waiting(&items, &clock, PIN), Err(PinRefusal::Wait { secs }) if secs == longest)
    );
    assert!(!*items.destroyed.borrow());
}

#[test]
fn an_unreadable_boot_clock_waits_on_the_process_clock_and_never_skips_or_freezes_a_wait() {
    let lost = || DeviceStoreError::Failed("clock_gettime".into());
    let process = BootInstant {
        clock: [0x91; 16],
        since_boot_ms: 9,
    };
    assert_eq!(
        pin_unlock::reading(Ok(5_000), || process),
        BootInstant::boot(5_000)
    );
    assert_eq!(pin_unlock::reading(Err(lost()), || process), process);
    // Readings on two clocks count no time toward each other.
    assert_eq!(pin_unlock::elapsed_ms(BootInstant::boot(1_000), process), 0);
    assert_eq!(
        pin_unlock::elapsed_ms(process, BootInstant::boot(10_000_000_000)),
        0
    );

    let items = MemItems::sealed(PIN);
    let clock = FakeClock::new();
    for _ in 0..4 {
        clock.advance_secs(86_400);
        assert!(matches!(
            attempt(&items, &clock, OTHER),
            Err(PinRefusal::Wrong { .. })
        ));
    }
    let wait = dw_vault::throttle_wait_secs(4);
    // The boot clock stops answering mid-wait: the wait restarts once, in full, on the process
    // clock, and the record is anchored there, so it counts down and ends.
    clock.advance_secs(wait / 2);
    clock.switch(process);
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: wait })
    );
    assert_eq!(items.record().last, Some(process));
    assert_eq!(items.record().failures, 4);
    clock.switch(BootInstant {
        since_boot_ms: process.since_boot_ms + wait * 1000 / 2,
        ..process
    });
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: wait / 2 })
    );
    // The boot clock answers again: once more in full, then it ends on the boot clock.
    clock.switch(BootInstant::boot(50_000_000));
    assert_eq!(
        attempt(&items, &clock, PIN).err(),
        Some(PinRefusal::Wait { secs: wait })
    );
    clock.advance_secs(wait);
    assert_eq!(
        attempt(&items, &clock, PIN).unwrap().bytes(),
        secret().bytes()
    );
}

/// A boot clock that moves on by a millisecond at every read.
struct TickingClock(Mutex<u64>);

impl BootClock for TickingClock {
    fn now(&self) -> Result<BootInstant, DeviceStoreError> {
        let mut ms = self.0.lock().unwrap();
        *ms += 1;
        Ok(BootInstant::boot(*ms))
    }
}

#[test]
fn a_restarted_wait_is_reckoned_at_the_reading_it_was_anchored_to() {
    let clock = TickingClock(Mutex::new(50_000_000));
    // A record on another clock: anchored and restarted, never skipped by a later reading.
    let items = MemItems::sealed(PIN);
    items
        .write_record(
            &AttemptRecord {
                failures: 4,
                last: Some(BootInstant {
                    clock: [0x91; 16],
                    since_boot_ms: 5,
                }),
            }
            .encode(),
        )
        .unwrap();
    let wait = dw_vault::throttle_wait_secs(4);
    assert_eq!(
        pin_unlock::attempt(&items, &clock, PIN, LABEL, Cap::Destroys).err(),
        Some(PinRefusal::Wait { secs: wait })
    );
    // A record gone while the seal exists (a restored backup): its tampered wait, in full.
    let items = MemItems::sealed(PIN);
    *items.record.borrow_mut() = None;
    let tampered = dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 3);
    assert_eq!(
        pin_unlock::attempt(&items, &clock, PIN, LABEL, Cap::Destroys).err(),
        Some(PinRefusal::Wait { secs: tampered })
    );
}

#[test]
fn the_system_boot_clock_always_answers_for_pin_waits() {
    use pin_unlock::SystemBootClock;
    assert!(BootClock::now(&SystemBootClock).is_ok());
}

// ---------------------------------------------------------------- the commands

fn prompt() -> Value {
    json!({ "title": "Unlock wallet", "subtitle": null, "cancel": "Cancel" })
}

fn phone(store: &Arc<FakeStore>, clock: &Arc<FakeClock>) -> Demo {
    let demo = Demo::new();
    demo.open();
    let state = demo.handle().state::<AppState>();
    state.device.install(Arc::clone(store) as _);
    state.device.install_clock(Arc::clone(clock) as _);
    demo
}

/// A phone with a PIN wallet holding one wallet, left locked.
/// A PIN wallet whose recovery phrase counts as backed up: its tenth wrong PIN destroys.
fn pin_wallet(store: &Arc<FakeStore>, clock: &Arc<FakeClock>) -> (Demo, String, String) {
    pin_wallet_backed_up(store, clock, true)
}

fn pin_wallet_backed_up(
    store: &Arc<FakeStore>,
    clock: &Arc<FakeClock>,
    backed_up: bool,
) -> (Demo, String, String) {
    let demo = phone(store, clock);
    let status = demo.ok("create_vault_with_pin", json!({ "pin": PIN }));
    assert_eq!(status["state"], "unlocked", "{status}");
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    let wallet = created["walletId"].as_str().unwrap();
    let mnemonic = created["mnemonic"].as_str().unwrap();
    // A vault made here takes no earlier list: its new wallet waits for its check.
    let facts = demo.ok("adopt_phrase_backups", json!({ "later": [] }));
    assert_eq!(facts, json!([{ "walletId": wallet, "state": "pending" }]));
    if backed_up {
        back_up(&demo, wallet, mnemonic);
    }
    let state = if backed_up { "verified" } else { "pending" };
    let facts = demo.ok("phrase_backups", json!({}));
    assert_eq!(facts, json!([{ "walletId": wallet, "state": state }]));
    demo.ok("lock", json!({}));
    (
        demo,
        created["walletId"].as_str().unwrap().to_owned(),
        created["mnemonic"].as_str().unwrap().to_owned(),
    )
}

/// Shows `wallet`'s phrase with the PIN and answers its check: the only way, with a restore, that
/// a phrase counts as backed up.
fn back_up(demo: &Demo, wallet: &str, mnemonic: &str) {
    let grant = demo.ok(
        "authorize",
        json!({ "purpose": { "kind": "revealSecret" }, "walletId": wallet, "credential": { "kind": "pin", "pin": PIN } }),
    );
    let revealed = demo.ok(
        "reveal_mnemonic",
        json!({ "walletId": wallet, "grantId": grant["id"] }),
    );
    let words: Vec<&str> = mnemonic.split(' ').collect();
    let answers: Vec<&str> = revealed["check"]["positions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| words[p.as_u64().unwrap() as usize])
        .collect();
    demo.ok(
        "confirm_phrase_backup",
        json!({ "ticket": revealed["check"]["ticket"], "words": answers }),
    );
}

fn unlock_pin(demo: &Demo, pin: &str) -> Result<Value, Value> {
    demo.call(
        "unlock_with_pin",
        json!({ "pin": pin, "mixingOnly": false }),
    )
}

fn code(e: &Value) -> &str {
    e["code"].as_str().unwrap_or_default()
}

#[test]
fn a_pin_wallet_unlocks_with_its_pin_and_takes_no_typed_passphrase() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(
        (status["pin"].clone(), status["protected"].clone()),
        (json!(true), json!(true)),
        "{status}"
    );
    assert_eq!(status["keyLost"], false);
    // Neither a typed passphrase nor the device lock is tried, and neither counts.
    demo.err("unlock", json!({ "passphrase": PIN }), "app.pin_required");
    demo.err(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.pin_required",
    );
    assert_eq!(store.prompt_count(), 0, "no prompt for a PIN wallet");
    let e = unlock_pin(&demo, OTHER).unwrap_err();
    assert_eq!(code(&e), "app.pin_wrong");
    assert_eq!(e["data"]["attemptsLeft"], Value::Null, "{e}");
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

#[test]
fn a_new_pin_is_six_digits() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let demo = phone(&store, &clock);
    demo.err(
        "create_vault_with_pin",
        json!({ "pin": "12345" }),
        "app.pin_rejected",
    );
    assert_eq!(demo.ok("lock_status", json!({}))["state"], "noVault");
}

#[test]
fn wrong_pins_wait_then_destroy_and_the_phrase_restores() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, mnemonic) = pin_wallet(&store, &clock);
    for _ in 0..3 {
        assert_eq!(
            code(&unlock_pin(&demo, OTHER).unwrap_err()),
            "app.pin_wrong"
        );
    }
    let e = unlock_pin(&demo, PIN).unwrap_err();
    assert_eq!(code(&e), "app.pin_wait");
    assert_eq!(e["data"], json!({ "kind": "retryAfter", "secs": 60 }));
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["pinWaitSecs"],
        60
    );
    // A boot clock that moved back (a reboot 5 s ago) does not shorten it.
    clock.reboot(5);
    assert_eq!(unlock_pin(&demo, PIN).unwrap_err()["data"]["secs"], 55);
    for n in 4..PIN_MAX_ATTEMPTS {
        clock.advance_secs(10 * 86_400 * 40);
        let e = unlock_pin(&demo, OTHER).unwrap_err();
        assert_eq!(code(&e), "app.pin_wrong", "attempt {n}: {e}");
        let left = PIN_MAX_ATTEMPTS - n;
        let expected = if left <= 3 { json!(left) } else { Value::Null };
        assert_eq!(e["data"]["attemptsLeft"], expected, "attempt {n}");
    }
    clock.advance_secs(10 * 86_400 * 40);
    assert_eq!(
        code(&unlock_pin(&demo, OTHER).unwrap_err()),
        "app.pin_destroyed"
    );
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(
        (status["pin"].clone(), status["keyLost"].clone()),
        (json!(true), json!(true)),
        "{status}"
    );
    assert_eq!(
        code(&unlock_pin(&demo, PIN).unwrap_err()),
        "app.pin_destroyed"
    );
    // Restore with the recovery phrase onto a new PIN.
    let recovered = demo.ok(
        "recover_with_pin",
        json!({ "walletId": wallet, "mnemonic": mnemonic, "bip39Passphrase": "", "pin": OTHER }),
    );
    assert_eq!(recovered["status"]["state"], "unlocked", "{recovered}");
    demo.ok("lock", json!({}));
    assert_eq!(unlock_pin(&demo, OTHER).unwrap()["state"], "unlocked");
}

#[test]
fn an_attempt_cut_short_after_its_count_stays_counted() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    store.bound_failures.lock().unwrap().push_back((
        "dw-pin-".into(),
        DeviceStoreError::Failed("the process ended".into()),
    ));
    assert_eq!(
        code(&unlock_pin(&demo, PIN).unwrap_err()),
        "app.device_unlock_failed"
    );
    for _ in 0..2 {
        assert_eq!(
            code(&unlock_pin(&demo, OTHER).unwrap_err()),
            "app.pin_wrong"
        );
    }
    // Three counted (one cut short, two wrong): the wait runs.
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");
}

#[test]
fn change_pin_needs_the_current_pin() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    demo.err(
        "change_pin",
        json!({ "oldPin": OTHER, "newPin": "111111" }),
        "app.pin_wrong",
    );
    demo.err(
        "change_pin",
        json!({ "oldPin": PIN, "newPin": "11111" }),
        "app.pin_rejected",
    );
    demo.ok("change_pin", json!({ "oldPin": PIN, "newPin": "111111" }));
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wrong");
    assert_eq!(unlock_pin(&demo, "111111").unwrap()["state"], "unlocked");
}

#[test]
fn pin_to_passphrase_and_back() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    demo.err(
        "pin_to_passphrase",
        json!({ "pin": OTHER, "newPassphrase": "correct horse battery" }),
        "app.pin_wrong",
    );
    demo.ok(
        "pin_to_passphrase",
        json!({ "pin": PIN, "newPassphrase": "correct horse battery" }),
    );
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(
        (status["pin"].clone(), status["protected"].clone()),
        (json!(false), json!(false)),
        "{status}"
    );
    demo.ok("lock", json!({}));
    demo.err(
        "unlock_with_pin",
        json!({ "pin": PIN, "mixingOnly": false }),
        "app.pin_not_protected",
    );
    demo.ok("unlock", json!({ "passphrase": "correct horse battery" }));
    demo.err(
        "passphrase_to_pin",
        json!({ "passphrase": "wrong", "newPin": "222222" }),
        "vault.wrong_passphrase",
    );
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["pin"],
        false,
        "a refused change leaves no PIN"
    );
    demo.ok(
        "passphrase_to_pin",
        json!({ "passphrase": "correct horse battery", "newPin": "222222" }),
    );
    demo.ok("lock", json!({}));
    demo.err(
        "unlock",
        json!({ "passphrase": "correct horse battery" }),
        "app.pin_required",
    );
    assert_eq!(unlock_pin(&demo, "222222").unwrap()["state"], "unlocked");
}

#[test]
fn a_device_protected_wallet_takes_a_pin_without_a_new_vault() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let demo = phone(&store, &clock);
    demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    demo.ok("create_wallet", json!({ "wordCount": 12 }));
    let vault_before = demo.ok("lock_status", json!({}));
    let status = demo.ok(
        "device_to_pin",
        json!({ "newPin": PIN, "prompt": prompt() }),
    );
    assert_eq!(status["pin"], true, "{status}");
    demo.ok("lock", json!({}));
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
    demo.ok("lock", json!({}));
    demo.err(
        "unlock_with_device",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.pin_required",
    );
    assert_eq!(
        demo.ok("lock_status", json!({}))["walletsWithSecrets"],
        vault_before["walletsWithSecrets"]
    );
}

#[test]
fn the_biometric_item_unlocks_until_a_new_enrollment_and_never_for_the_phrase() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, _) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.err(
        "set_pin_biometric",
        json!({ "pin": OTHER, "on": true, "prompt": prompt() }),
        "app.pin_wrong",
    );
    let status = demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    assert_eq!(status["biometricUnlock"], true, "{status}");
    demo.ok("lock", json!({}));
    let bio = json!({ "mixingOnly": false, "prompt": prompt() });
    // A cancelled prompt counts no PIN attempt.
    store.then(Outcome::Cancel);
    demo.err(
        "unlock_with_biometrics",
        bio.clone(),
        "app.device_unlock_cancelled",
    );
    assert_eq!(
        demo.ok("unlock_with_biometrics", bio.clone())["state"],
        "unlocked"
    );
    // A spend grant takes the biometric item; the recovery phrase does not.
    let biometric = json!({ "kind": "biometric", "prompt": prompt() });
    demo.err(
        "authorize",
        json!({ "purpose": { "kind": "revealSecret" }, "walletId": wallet, "credential": biometric }),
        "app.pin_required",
    );
    demo.ok(
        "authorize",
        json!({ "purpose": { "kind": "revealSecret" }, "walletId": wallet, "credential": { "kind": "pin", "pin": PIN } }),
    );
    demo.err(
        "destroy_vault",
        json!({ "credential": biometric }),
        "app.pin_required",
    );
    // A new fingerprint invalidates it: it goes, and the PIN still opens the wallet.
    demo.ok("lock", json!({}));
    store.enroll_new_biometric();
    demo.err("unlock_with_biometrics", bio, "app.pin_biometric_changed");
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["biometricUnlock"],
        false
    );
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

#[test]
fn a_wallet_never_backed_up_keeps_its_pin_past_the_tenth_wrong_one() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet_backed_up(&store, &clock, false);
    for n in 1..=PIN_MAX_ATTEMPTS + 3 {
        clock.advance_secs(10 * 86_400 * 40);
        let e = unlock_pin(&demo, OTHER).unwrap_err();
        assert_eq!(code(&e), "app.pin_wrong", "attempt {n}: {e}");
        // No count of attempts left: none of them destroys.
        assert_eq!(e["data"]["attemptsLeft"], Value::Null, "attempt {n}");
    }
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(status["keyLost"], false, "{status}");
    assert_eq!(status["pinAttemptsLeft"], Value::Null, "{status}");
    assert!(pin_entries(&store).iter().any(|l| l.starts_with("dw-pin-")));
    // The longest wait, then the right PIN opens it.
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");
    clock.advance_secs(dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 1));
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

#[test]
fn a_wallet_made_after_the_earlier_list_was_taken_is_never_adopted_as_backed_up() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, _) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    let new = created["walletId"].as_str().unwrap();
    let pending = json!({ "walletId": new, "state": "pending" });
    let verified = json!({ "walletId": wallet, "state": "verified" });
    let facts = demo.ok("phrase_backups", json!({}));
    assert!(facts.as_array().unwrap().contains(&pending), "{facts}");
    // The earlier list is taken once: a second call adopts nothing.
    let facts = demo.ok("adopt_phrase_backups", json!({ "later": [] }));
    assert!(facts.as_array().unwrap().contains(&pending), "{facts}");
    assert!(facts.as_array().unwrap().contains(&verified), "{facts}");
    demo.ok("lock", json!({}));
    // So the PIN's last attempt destroys nothing and no count is said.
    for n in 1..PIN_MAX_ATTEMPTS + 2 {
        clock.advance_secs(10 * 86_400 * 40);
        let e = unlock_pin(&demo, OTHER).unwrap_err();
        assert_eq!(code(&e), "app.pin_wrong", "attempt {n}: {e}");
        assert_eq!(e["data"]["attemptsLeft"], Value::Null, "attempt {n}");
    }
}

#[test]
fn a_backed_up_wallet_reports_its_last_attempts_before_any_is_made() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet_backed_up(&store, &clock, true);
    let left = |demo: &Demo| demo.ok("device_unlock_status", json!({}))["pinAttemptsLeft"].clone();
    assert_eq!(left(&demo), Value::Null);
    for n in 1..PIN_MAX_ATTEMPTS {
        clock.advance_secs(10 * 86_400 * 40);
        unlock_pin(&demo, OTHER).unwrap_err();
        let expected = PIN_MAX_ATTEMPTS - n;
        let want = if expected <= 3 {
            json!(expected)
        } else {
            Value::Null
        };
        assert_eq!(left(&demo), want, "after {n} wrong");
    }
    clock.advance_secs(10 * 86_400 * 40);
    assert_eq!(
        code(&unlock_pin(&demo, OTHER).unwrap_err()),
        "app.pin_destroyed"
    );
    assert_eq!(left(&demo), Value::Null);
}

#[test]
fn a_revealed_phrase_counts_as_backed_up_only_once_its_check_is_answered() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, mnemonic) = pin_wallet_backed_up(&store, &clock, false);
    unlock_pin(&demo, PIN).unwrap();
    let words: Vec<&str> = mnemonic.split(' ').collect();
    let reveal = |demo: &Demo| {
        let grant = demo.ok(
            "authorize",
            json!({ "purpose": { "kind": "revealSecret" }, "walletId": wallet, "credential": { "kind": "pin", "pin": PIN } }),
        );
        demo.ok(
            "reveal_mnemonic",
            json!({ "walletId": wallet, "grantId": grant["id"] }),
        )
    };
    let at = |revealed: &Value| -> (String, Vec<String>) {
        let positions = revealed["check"]["positions"].as_array().unwrap();
        assert_eq!(positions.len(), 4);
        (
            revealed["check"]["ticket"].as_str().unwrap().to_owned(),
            positions
                .iter()
                .map(|p| words[p.as_u64().unwrap() as usize].to_owned())
                .collect(),
        )
    };
    let (ticket, mut answers) = at(&reveal(&demo));
    answers.reverse();
    if answers.windows(2).all(|w| w[0] == w[1]) {
        answers[0] = "zoo".into();
    }
    demo.err(
        "confirm_phrase_backup",
        json!({ "ticket": ticket, "words": answers }),
        "invalid_argument",
    );
    assert_eq!(demo.ok("phrase_backups", json!({}))[0]["state"], "pending");
    let (ticket, answers) = at(&reveal(&demo));
    demo.ok(
        "confirm_phrase_backup",
        json!({ "ticket": ticket, "words": answers }),
    );
    let backups = demo.ok("phrase_backups", json!({}));
    assert_eq!(
        backups,
        json!([{ "walletId": wallet, "state": "verified" }])
    );
    // Used once.
    demo.err(
        "confirm_phrase_backup",
        json!({ "ticket": ticket, "words": answers }),
        "invalid_argument",
    );
}

#[test]
fn connecting_an_app_and_masternode_operations_take_the_pin_never_the_biometric() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, _) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    let biometric = json!({ "kind": "biometric", "prompt": prompt() });
    for purpose in [
        json!({ "kind": "masternodeOp", "maxDuffs": 1000 }),
        json!({ "kind": "appConnect", "maxCredits": "1000", "request": "00".repeat(20), "plan": "00".repeat(32) }),
    ] {
        demo.err(
            "authorize",
            json!({ "purpose": purpose, "walletId": wallet, "credential": biometric }),
            "app.pin_required",
        );
    }
}

#[test]
fn a_store_failure_is_never_a_destroyed_pin_and_an_invalidated_key_says_so() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    demo.ok("lock", json!({}));
    // The store answers "key lost" for the seal while it holds it: a store failure.
    store
        .bound_failures
        .lock()
        .unwrap()
        .push_back(("dw-pin-".into(), DeviceStoreError::KeyLost("busy".into())));
    let e = unlock_pin(&demo, PIN).unwrap_err();
    assert_ne!(code(&e), "app.pin_destroyed", "{e}");
    assert!(
        pin_entries(&store)
            .iter()
            .any(|l| l.starts_with("dw-biounlock-pin-"))
    );
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
    demo.ok("lock", json!({}));
    // The store invalidated the seal's key (the screen lock was removed): said as such,
    // nothing deleted, and the biometric item still opens the wallet.
    let seal = pin_entries(&store)
        .into_iter()
        .find(|l| l.starts_with("dw-pin-"))
        .unwrap();
    store.invalidated.lock().unwrap().push(seal);
    assert_eq!(
        code(&unlock_pin(&demo, PIN).unwrap_err()),
        "app.pin_invalidated"
    );
    assert!(
        pin_entries(&store)
            .iter()
            .any(|l| l.starts_with("dw-biounlock-pin-"))
    );
    let status = demo.ok("device_unlock_status", json!({}));
    assert_eq!(
        (status["keyLost"].clone(), status["biometricUnlock"].clone()),
        (json!(false), json!(true)),
        "{status}"
    );
    assert_eq!(
        demo.ok(
            "unlock_with_biometrics",
            json!({ "mixingOnly": false, "prompt": prompt() })
        )["state"],
        "unlocked"
    );
}

#[test]
fn wipe_takes_the_pin_and_forgets_every_item() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, _) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    demo.err(
        "authorize",
        json!({ "purpose": { "kind": "wipe" }, "walletId": wallet, "credential": { "kind": "biometric", "prompt": prompt() } }),
        "app.pin_required",
    );
    let wipe = demo.ok(
        "authorize",
        json!({ "purpose": { "kind": "wipe" }, "walletId": wallet, "credential": { "kind": "pin", "pin": PIN } }),
    );
    demo.ok(
        "remove_wallet",
        json!({ "walletId": wallet, "grantId": wipe["id"] }),
    );
    demo.err(
        "destroy_vault",
        json!({ "credential": { "kind": "pin", "pin": OTHER } }),
        "app.pin_wrong",
    );
    demo.ok(
        "destroy_vault",
        json!({ "credential": { "kind": "pin", "pin": PIN } }),
    );
    assert!(
        store
            .entries
            .lock()
            .unwrap()
            .keys()
            .all(|l| !l.starts_with("dw-pin") && !l.starts_with("dw-biounlock-pin-")),
        "{:?}",
        store.entries.lock().unwrap().keys().collect::<Vec<_>>()
    );
}

#[test]
fn the_pin_commands_are_granted_and_redact_the_pin() {
    let caps = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/capabilities/vault.json"
    ))
    .unwrap();
    for cmd in [
        "create-vault-with-pin",
        "unlock-with-pin",
        "change-pin",
        "pin-to-passphrase",
        "passphrase-to-pin",
        "device-to-pin",
        "recover-with-pin",
        "set-pin-biometric",
    ] {
        assert!(caps.contains(&format!("\"allow-{cmd}\"")), "{cmd}");
    }
    let e = crate::device_unlock::pin_error(PinRefusal::Wrong { attempts_left: 2 });
    assert!(!format!("{e:?}").contains(PIN));
}

fn record_entry(store: &FakeStore) -> (String, Vec<u8>) {
    let entries = store.entries.lock().unwrap();
    let (label, bytes) = entries
        .iter()
        .find(|(l, _)| l.starts_with("dw-pinstate-"))
        .expect("an attempt record");
    (label.clone(), bytes.to_vec())
}

fn install_mark(demo: &Demo) -> Vec<u8> {
    std::fs::read(session_dir(demo).join("pin-install-mark")).expect("an install mark")
}

/// A same-device restore of a backup (docs/design/MOBILE-UNLOCK.md, "App PIN
/// items (iOS)" 7a): the record comes back as it was, the mark file does not.
#[test]
fn a_record_restored_without_its_install_mark_reads_as_tampering() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, _, _) = pin_wallet(&store, &clock);
    let mark = install_mark(&demo);
    assert_eq!(mark.len(), MARK_LEN);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(session_dir(&demo).join("pin-install-mark"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "{mode:o}");
    }
    let (label, backed_up) = record_entry(&store);
    assert_eq!(backed_up.len(), RECORD_LEN + MARK_LEN);
    assert_eq!(backed_up[RECORD_LEN..], mark[..]);
    for _ in 0..3 {
        assert_eq!(
            code(&unlock_pin(&demo, OTHER).unwrap_err()),
            "app.pin_wrong"
        );
    }
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");

    // With the mark kept, the old record would hand back three free tries.
    let restore = || {
        store
            .entries
            .lock()
            .unwrap()
            .insert(label.clone(), Zeroizing::new(backed_up.clone()));
        std::fs::remove_file(session_dir(&demo).join("pin-install-mark")).unwrap();
    };
    restore();
    let tampered = dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 3);
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["pinWaitSecs"],
        tampered
    );
    let e = unlock_pin(&demo, PIN).unwrap_err();
    assert_eq!(code(&e), "app.pin_wait");
    // Bound to the new mark: the wait runs from the first read.
    let (_, now) = record_entry(&store);
    assert_eq!(now[RECORD_LEN..], install_mark(&demo)[..]);
    assert_ne!(install_mark(&demo), mark);
    clock.advance_secs(tampered);
    assert_eq!(
        unlock_pin(&demo, OTHER).unwrap_err()["data"]["attemptsLeft"],
        2
    );
    // Each restore again lands on the tampered record, never on a free try.
    restore();
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");
    clock.advance_secs(tampered);
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

/// A record written before the install mark keeps its count; the next
/// attempt writes it bound. A read alone writes nothing, so a status read
/// never races an attempt.
#[test]
fn a_record_from_before_the_install_mark_is_kept_and_bound() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, _, _) = pin_wallet(&store, &clock);
    assert_eq!(
        code(&unlock_pin(&demo, OTHER).unwrap_err()),
        "app.pin_wrong"
    );
    let (label, stored) = record_entry(&store);
    store
        .entries
        .lock()
        .unwrap()
        .insert(label, Zeroizing::new(stored[..RECORD_LEN].to_vec()));
    std::fs::remove_file(session_dir(&demo).join("pin-install-mark")).unwrap();
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["pinWaitSecs"],
        Value::Null
    );
    assert_eq!(record_entry(&store).1.len(), RECORD_LEN);
    assert_eq!(
        code(&unlock_pin(&demo, OTHER).unwrap_err()),
        "app.pin_wrong"
    );
    let (_, bound) = record_entry(&store);
    assert_eq!(bound[RECORD_LEN..], install_mark(&demo)[..]);
    assert_eq!(
        AttemptRecord::decode(&bound[..RECORD_LEN])
            .unwrap()
            .failures,
        2
    );
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

/// A damaged mark file is replaced, so the record reads as tampering.
#[test]
fn a_damaged_install_mark_reads_as_tampering() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, _, _) = pin_wallet(&store, &clock);
    let path = session_dir(&demo).join("pin-install-mark");
    std::fs::write(&path, [9u8; MARK_LEN - 1]).unwrap();
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["pinWaitSecs"],
        dw_vault::throttle_wait_secs(PIN_MAX_ATTEMPTS - 3)
    );
    assert_eq!(std::fs::read(&path).unwrap().len(), MARK_LEN);
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");
}

/// A mark that can't be read refuses the attempt, counts nothing and
/// replaces nothing.
#[test]
fn an_unreadable_install_mark_counts_nothing() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, _, _) = pin_wallet(&store, &clock);
    let path = session_dir(&demo).join("pin-install-mark");
    let mark = std::fs::read(&path).unwrap();
    let (_, before) = record_entry(&store);
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    let e = unlock_pin(&demo, PIN).unwrap_err();
    assert!(
        !["app.pin_wrong", "app.pin_wait", "app.pin_destroyed"].contains(&code(&e)),
        "{e}"
    );
    assert_eq!(record_entry(&store).1, before);
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, &mark).unwrap();
    assert_eq!(unlock_pin(&demo, PIN).unwrap()["state"], "unlocked");
}

fn session_dir(demo: &Demo) -> std::path::PathBuf {
    let state = demo.handle().state::<AppState>();
    tauri::async_runtime::block_on(state.session())
        .expect("session")
        .data_dir()
        .to_owned()
}

fn pin_entries(store: &FakeStore) -> Vec<String> {
    store
        .entries
        .lock()
        .unwrap()
        .keys()
        .filter(|l| l.starts_with("dw-pin") || l.starts_with("dw-biounlock-pin-"))
        .cloned()
        .collect()
}

#[test]
fn a_pin_that_is_not_six_digits_is_refused_uncounted() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    for bad in ["", "12345", "1234567", "12345a"] {
        assert_eq!(
            code(&unlock_pin(&demo, bad).unwrap_err()),
            "app.pin_rejected"
        );
    }
    for n in 1..=3u32 {
        let e = unlock_pin(&demo, OTHER).unwrap_err();
        assert_eq!(code(&e), "app.pin_wrong", "attempt {n}: {e}");
    }
    // Three counted, none for the malformed ones: the fourth waits.
    assert_eq!(code(&unlock_pin(&demo, PIN).unwrap_err()), "app.pin_wait");
}

/// "Set a PIN" on a passphrase wallet, stopped by a crash: before its seal
/// was written, and after it but before the vault's passphrase changed.
#[test]
fn set_a_pin_cut_short_leaves_a_passphrase_wallet() {
    for seal_written in [false, true] {
        let (store, clock) = (FakeStore::new(), FakeClock::new());
        let demo = phone(&store, &clock);
        demo.ok("create_vault", json!({ "passphrase": "typed words" }));
        let state = demo.handle().state::<AppState>();
        let secret = DeviceSecret::generate().unwrap();
        let label = tauri::async_runtime::block_on(state.device.create_pin(
            &session_dir(&demo),
            None,
            None,
            &secret,
            PIN,
            true,
        ))
        .unwrap();
        if !seal_written {
            store.entries.lock().unwrap().remove(&label);
        }
        demo.ok("lock", json!({}));
        let status = demo.ok("device_unlock_status", json!({}));
        if seal_written {
            // Still read as a PIN wallet until a PIN shows the vault refuses
            // its secret: then the marked slot goes.
            assert_eq!(status["pin"], true, "{status}");
            demo.err(
                "unlock",
                json!({ "passphrase": "typed words" }),
                "app.pin_required",
            );
            assert_eq!(
                code(&unlock_pin(&demo, PIN).unwrap_err()),
                "app.device_unlock_not_protected"
            );
        } else {
            assert_eq!(
                (status["pin"].clone(), status["protected"].clone()),
                (json!(false), json!(false)),
                "{status}"
            );
        }
        assert_eq!(
            demo.ok("unlock", json!({ "passphrase": "typed words" }))["state"],
            "unlocked",
            "seal written: {seal_written}"
        );
        assert_eq!(demo.ok("device_unlock_status", json!({}))["pin"], false);
    }
}

#[test]
fn set_a_pin_with_a_wrong_passphrase_writes_nothing() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let demo = phone(&store, &clock);
    demo.ok("create_vault", json!({ "passphrase": "typed words" }));
    demo.err(
        "passphrase_to_pin",
        json!({ "passphrase": "other words", "newPin": PIN }),
        "vault.wrong_passphrase",
    );
    assert!(pin_entries(&store).is_empty(), "{:?}", pin_entries(&store));
    assert!(!session_dir(&demo).join("pin-unlock.json").exists());
}

/// The passphrase is checked before the PIN slot is written: a store that
/// would refuse the write is never asked, so a crash after a wrong
/// passphrase cannot leave a PIN slot behind.
#[test]
fn set_a_pin_checks_the_passphrase_before_writing() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let demo = phone(&store, &clock);
    demo.ok("create_vault", json!({ "passphrase": "typed words" }));
    store.set_unavailable(Some(DeviceUnavailableReason::NoHardware));
    demo.err(
        "passphrase_to_pin",
        json!({ "passphrase": "other words", "newPin": PIN }),
        "vault.wrong_passphrase",
    );
    demo.err(
        "passphrase_to_pin",
        json!({ "passphrase": "typed words", "newPin": PIN }),
        "app.pin_unavailable",
    );
}

#[test]
fn the_biometric_item_opens_nothing_once_the_pin_is_gone() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    demo.ok("lock", json!({}));
    // The seal alone goes (a destroy whose biometric removal failed).
    store
        .entries
        .lock()
        .unwrap()
        .retain(|l, _| !l.starts_with("dw-pin-"));
    demo.err(
        "unlock_with_biometrics",
        json!({ "mixingOnly": false, "prompt": prompt() }),
        "app.pin_destroyed",
    );
    assert!(
        !pin_entries(&store)
            .iter()
            .any(|l| l.starts_with("dw-biounlock-pin-")),
        "{:?}",
        pin_entries(&store)
    );
}

#[test]
fn turning_biometric_unlock_off_removes_the_pin_wallets_item() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, ..) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    demo.ok(
        "set_pin_biometric",
        json!({ "pin": PIN, "on": true, "prompt": prompt() }),
    );
    assert_eq!(
        demo.ok("device_unlock_status", json!({}))["biometricUnlock"],
        true
    );
    let status = demo.ok("remove_biometric_unlock", json!({}));
    assert_eq!(status["biometricUnlock"], false, "{status}");
    assert!(
        !pin_entries(&store)
            .iter()
            .any(|l| l.starts_with("dw-biounlock-pin-"))
    );
}

#[test]
fn a_device_secret_the_vault_refuses_is_not_sealed_under_a_pin() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let demo = phone(&store, &clock);
    demo.ok("create_vault_with_device", json!({ "prompt": prompt() }));
    // The vault's passphrase changed behind the device slot's back.
    let state = demo.handle().state::<AppState>();
    let session = tauri::async_runtime::block_on(state.session()).unwrap();
    let secret = store
        .entries
        .lock()
        .unwrap()
        .values()
        .next()
        .cloned()
        .unwrap();
    let old = Zeroizing::new(hex::encode(&*secret).into_bytes());
    tauri::async_runtime::block_on(
        session.change_passphrase(old, Zeroizing::new(b"elsewhere".to_vec())),
    )
    .unwrap();
    demo.err(
        "device_to_pin",
        json!({ "newPin": PIN, "prompt": prompt() }),
        "app.device_unlock_key_lost",
    );
    assert!(pin_entries(&store).is_empty(), "{:?}", pin_entries(&store));
}

/// A quiet grant (no credential) is the vault's policy alone: with "every
/// payment asks" on, a PIN wallet just unlocked by its PIN still refuses
/// one, so nothing of the PIN is kept between calls; only the PIN itself
/// (or the biometric item) grants the payment.
#[test]
fn a_quiet_grant_follows_the_vault_policy_and_no_pin_is_kept() {
    let (store, clock) = (FakeStore::new(), FakeClock::new());
    let (demo, wallet, _) = pin_wallet(&store, &clock);
    unlock_pin(&demo, PIN).unwrap();
    let spend = json!({ "kind": "spend", "maxDuffs": 1000 });
    let pin = json!({ "kind": "pin", "pin": PIN });
    let change = demo.ok(
        "authorize",
        json!({ "purpose": { "kind": "changeCredential" }, "walletId": null, "credential": pin }),
    );
    demo.ok(
        "set_payment_authentication",
        json!({ "on": true, "grantId": change["id"] }),
    );
    demo.err(
        "authorize",
        json!({ "purpose": spend, "walletId": wallet, "credential": { "kind": "unencrypted" } }),
        "vault.credential_required",
    );
    unlock_pin(&demo, PIN).unwrap();
    demo.err(
        "authorize",
        json!({ "purpose": spend, "walletId": wallet, "credential": { "kind": "unencrypted" } }),
        "vault.credential_required",
    );
    demo.ok(
        "authorize",
        json!({ "purpose": spend, "walletId": wallet, "credential": pin }),
    );
}
