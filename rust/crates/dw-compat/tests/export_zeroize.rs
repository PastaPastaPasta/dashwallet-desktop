//! Verifies that Dash Core export builders in `dw-compat` leave no secret
//! material in freed Rust heap allocations (`#2039`).
//!
//! A custom `#[global_allocator]` scans each Rust heap buffer right before
//! `System.dealloc` (and any old buffer replaced by `realloc`) while a watch
//! guard is active. Scanning happens before the buffer is handed back to the
//! OS allocator, so it inspects live memory owned by the allocator.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::UnsafeCell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use dw_compat::descriptor::{ImportRequest, PkhDescriptor, import_descriptors_json};
use dw_compat::dump::{self, DumpFile, DumpHeader, HdAccount, KeyEntry, KeyRole};
use dw_compat::walletdat::{ExportAddress, write_descriptor_wallet};
use dw_uri::{Network, keyio};
use key_wallet::bip32::ExtendedPrivKey;
use zeroize::Zeroizing;

const MAX_NEEDLES: usize = 8;
const MAX_NEEDLE_LEN: usize = 256;

struct NeedleSlot {
    len: usize,
    bytes: [u8; MAX_NEEDLE_LEN],
}

impl NeedleSlot {
    const EMPTY: Self = Self {
        len: 0,
        bytes: [0u8; MAX_NEEDLE_LEN],
    };
}

struct NeedleTable(UnsafeCell<[NeedleSlot; MAX_NEEDLES]>);
// SAFETY: `NEEDLES` is only written while `WATCHING == false` and `SCANNERS == 0`
// (serialized by `TEST_LOCK`), and only read while `WATCHING == true`.
unsafe impl Sync for NeedleTable {}

static TEST_LOCK: Mutex<()> = Mutex::new(());
static WATCHING: AtomicBool = AtomicBool::new(false);
static SCANNERS: AtomicUsize = AtomicUsize::new(0);
static NEEDLE_COUNT: AtomicUsize = AtomicUsize::new(0);
static NEEDLES: NeedleTable = NeedleTable(UnsafeCell::new([NeedleSlot::EMPTY; MAX_NEEDLES]));
static LEAKS: [AtomicUsize; MAX_NEEDLES] = [const { AtomicUsize::new(0) }; MAX_NEEDLES];

struct InspectingAlloc;

impl InspectingAlloc {
    fn scan(slice: &[u8]) {
        if !WATCHING.load(Ordering::Acquire) {
            return;
        }
        SCANNERS.fetch_add(1, Ordering::AcqRel);
        if WATCHING.load(Ordering::Acquire) {
            let count = NEEDLE_COUNT.load(Ordering::Relaxed);
            // SAFETY: `WATCHING` was true after incrementing `SCANNERS`, so no
            // writer can modify `NEEDLES` until `SCANNERS` returns to 0.
            let table = unsafe { &*NEEDLES.0.get() };
            for (i, slot) in table.iter().take(count).enumerate() {
                let needle = &slot.bytes[..slot.len];
                if !needle.is_empty()
                    && slice.len() >= needle.len()
                    && slice.windows(needle.len()).any(|w| w == needle)
                {
                    LEAKS[i].fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        SCANNERS.fetch_sub(1, Ordering::Release);
    }
}

unsafe impl GlobalAlloc for InspectingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if layout.size() > 0 && WATCHING.load(Ordering::Acquire) {
            let slice = unsafe { std::slice::from_raw_parts(ptr, layout.size()) };
            Self::scan(slice);
        }
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if !WATCHING.load(Ordering::Acquire) {
            return unsafe { System.realloc(ptr, layout, new_size) };
        }
        let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
            return std::ptr::null_mut();
        };
        let new_ptr = unsafe { System.alloc(new_layout) };
        if !new_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
                self.dealloc(ptr, layout);
            }
        }
        new_ptr
    }
}

#[global_allocator]
static ALLOC: InspectingAlloc = InspectingAlloc;

/// Caller must hold `TEST_LOCK` for the entire test so sibling tests cannot
/// drop unrelated buffers while `WATCHING` is enabled.
fn assert_no_heap_leaks_locked(needles: &[(&str, &[u8])], f: impl FnOnce()) {
    assert!(needles.len() <= MAX_NEEDLES);
    // Ensure no scanner is still reading from an earlier run.
    WATCHING.store(false, Ordering::Release);
    while SCANNERS.load(Ordering::Acquire) != 0 {
        std::hint::spin_loop();
    }
    // SAFETY: `WATCHING == false` and `SCANNERS == 0` under `TEST_LOCK`.
    let table = unsafe { &mut *NEEDLES.0.get() };
    for (i, (_, bytes)) in needles.iter().enumerate() {
        assert!(bytes.len() <= MAX_NEEDLE_LEN);
        table[i].len = bytes.len();
        table[i].bytes[..bytes.len()].copy_from_slice(bytes);
        LEAKS[i].store(0, Ordering::Relaxed);
    }
    NEEDLE_COUNT.store(needles.len(), Ordering::Relaxed);
    WATCHING.store(true, Ordering::Release);

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));

    WATCHING.store(false, Ordering::Release);
    while SCANNERS.load(Ordering::Acquire) != 0 {
        std::hint::spin_loop();
    }
    if let Err(payload) = result {
        std::panic::resume_unwind(payload);
    }
    let leaked: Vec<_> = needles
        .iter()
        .enumerate()
        .filter_map(|(i, (label, _))| {
            let n = LEAKS[i].load(Ordering::Relaxed);
            (n > 0).then_some((*label, n))
        })
        .collect();
    assert!(
        leaked.is_empty(),
        "freed heap allocations still contained unzeroed secret material: {leaked:?}"
    );
}

#[test]
fn walletdat_export_leaves_no_unzeroed_secrets_on_heap() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let seed = [0x5au8; 64];
    let master = ExtendedPrivKey::new_master(dashcore::Network::Testnet, &seed).unwrap();
    let master_secret = master.private_key.to_bytes();
    let mnemonic =
        b"letter advice cage absurd amount doctor acoustic avoid letter advice cage above";
    let passphrase = b"export-zeroize-unique-passphrase-2039";
    let addresses = vec![ExportAddress {
        address: "yXfake".into(),
        chain: 0,
        index: 3,
        used: true,
    }];
    let labels = vec![("yXfake".into(), "label".into(), "receive".into())];

    assert_no_heap_leaks_locked(
        &[
            ("master_private_key", &master_secret[..]),
            ("mnemonic", mnemonic),
            ("mnemonic_passphrase", passphrase),
        ],
        || {
            let (bytes, count) = write_descriptor_wallet(
                &master,
                mnemonic,
                passphrase,
                dashcore::Network::Testnet,
                &addresses,
                &labels,
            )
            .unwrap();
            assert_eq!(count, 1);
            assert!(bytes.len() >= 4096);
            drop(bytes);
        },
    );
}

#[test]
fn dump_write_leaves_no_unzeroed_secrets_on_heap() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let seed = [0x42u8; 64];
    let mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    let passphrase = "dump-zeroize-unique-passphrase-2039";
    let hd = dump::hd_section_from_seed(
        mnemonic,
        passphrase,
        &seed,
        vec![HdAccount::Counters {
            external: 1,
            internal: 0,
        }],
        Network::Testnet,
    )
    .unwrap();
    let mut keys = Vec::new();
    for i in 1u8..=40 {
        let secret = keyio::Secret {
            key: Zeroizing::new([i; 32]),
            compressed: true,
        };
        keys.push(KeyEntry {
            wif: keyio::encode_secret(&secret, Network::Testnet),
            time: "1970-01-01T00:00:01Z".into(),
            role: KeyRole::Reserve,
            address: format!("yAddr{i:02}"),
            hdkeypath: Some(format!("m/44'/1'/0'/0/{i}")),
        });
    }
    let first_wif = keys[0].wif.clone();
    let xprv = hd.xprv.clone();
    let seed_hex = hd.hd_seed_hex.clone();
    let file = DumpFile {
        header: DumpHeader {
            created_by: "test".into(),
            created_on: "2026-01-01T00:00:00Z".into(),
            best_block_height: 0,
            best_block_hash: "unknown".into(),
            best_block_time: "unknown".into(),
        },
        hd: Some(hd),
        keys,
        scripts: Vec::new(),
    };

    assert_no_heap_leaks_locked(
        &[
            ("mnemonic", mnemonic.as_bytes()),
            ("passphrase", passphrase.as_bytes()),
            ("xprv", xprv.as_bytes()),
            ("seed_hex", seed_hex.as_bytes()),
            ("first_wif", first_wif.as_bytes()),
        ],
        || {
            let text: Zeroizing<String> = dump::write(&file, Network::Testnet);
            assert!(text.contains(first_wif.as_str()));
            drop(text);
        },
    );
}

#[test]
fn import_descriptors_json_leaves_no_unzeroed_secrets_on_heap() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let seed = [0x33u8; 64];
    let master = ExtendedPrivKey::new_master(dashcore::Network::Testnet, &seed).unwrap();
    let xprv = Zeroizing::new(master.to_string());
    let requests = [
        ImportRequest {
            descriptor: PkhDescriptor {
                key: xprv.clone(),
                path: "44h/1h/0h/0".into(),
            },
            timestamp: Some(0),
            active: true,
            internal: false,
            range_end: 999,
            next_index: 0,
        },
        ImportRequest {
            descriptor: PkhDescriptor {
                key: xprv.clone(),
                path: "44h/1h/0h/1".into(),
            },
            timestamp: Some(0),
            active: true,
            internal: true,
            range_end: 999,
            next_index: 0,
        },
        ImportRequest {
            descriptor: PkhDescriptor {
                key: xprv.clone(),
                path: "9h/1h/4h/0h/0".into(),
            },
            timestamp: Some(0),
            active: false,
            internal: false,
            range_end: 999,
            next_index: 0,
        },
    ];

    assert_no_heap_leaks_locked(&[("xprv", xprv.as_bytes())], || {
        let json: Zeroizing<String> = import_descriptors_json(&requests);
        assert!(json.contains(xprv.as_str()));
        drop(json);
    });
}
