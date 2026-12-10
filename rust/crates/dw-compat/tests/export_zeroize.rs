#![cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
//! Verifies that Dash Core export builders in `dw-compat` leave no secret
//! material in freed Rust heap allocations (`#2039`).
//!
//! `dw_testutil::heap_probe` scans every Rust heap buffer freed while a test
//! body runs, before it goes back to the system allocator.

use std::sync::Mutex;

use dw_compat::descriptor::{ImportRequest, PkhDescriptor, import_descriptors_json};
use dw_compat::dump::{self, DumpFile, DumpHeader, HdAccount, KeyEntry, KeyRole};
use dw_compat::walletdat::{ExportAddress, write_descriptor_wallet};
use dw_testutil::heap_probe::{self, InspectingAlloc};
use dw_uri::{Network, keyio};
use key_wallet::bip32::ExtendedPrivKey;
use zeroize::Zeroizing;

#[global_allocator]
static ALLOC: InspectingAlloc = InspectingAlloc;

static TEST_LOCK: Mutex<()> = Mutex::new(());

/// Caller must hold `TEST_LOCK` for the entire test so sibling tests cannot
/// free unrelated buffers while the watch is on.
fn assert_no_heap_leaks_locked(needles: &[(&str, &[u8])], f: impl FnOnce()) {
    let leaked = heap_probe::watch(needles, f);
    assert!(
        leaked.is_empty(),
        "freed heap allocations still contained unzeroed secret material: {leaked:?}"
    );
}

/// The symbols Core's descriptor checksum expands `desc` into, as the
/// little-endian `u64`s a `Vec<u64>` of them would hold, from symbol `from` on.
/// They encode the input, so a freed list of them is a copy of the key.
fn checksum_symbols(desc: &str, from: usize, count: usize) -> Vec<u8> {
    const INPUT_CHARSET: &str = "0123456789()[],'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#\"\\ ";
    let mut symbols = Vec::new();
    let mut groups = Vec::new();
    for c in desc.chars() {
        let v = INPUT_CHARSET.find(c).unwrap() as u64;
        symbols.push(v & 31);
        groups.push(v >> 5);
        if groups.len() == 3 {
            symbols.push(groups[0] * 9 + groups[1] * 3 + groups[2]);
            groups.clear();
        }
    }
    symbols[from..from + count]
        .iter()
        .flat_map(|s| s.to_le_bytes())
        .collect()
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

    let symbols = checksum_symbols(&format!("pkh({}/44h/1h/0h/0/*)", xprv.as_str()), 8, 32);

    assert_no_heap_leaks_locked(
        &[
            ("xprv", xprv.as_bytes()),
            ("xprv_checksum_symbols", &symbols),
        ],
        || {
            let json: Zeroizing<String> = import_descriptors_json(&requests);
            assert!(json.contains(xprv.as_str()));
            drop(json);
        },
    );
}

#[test]
fn import_descriptors_json_with_escaped_path_leaves_no_unzeroed_secrets_on_heap() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let seed = [0x34u8; 64];
    let master = ExtendedPrivKey::new_master(dashcore::Network::Testnet, &seed).unwrap();
    let xprv = Zeroizing::new(master.to_string());
    let requests = [ImportRequest {
        descriptor: PkhDescriptor {
            key: xprv.clone(),
            path: "\x01".repeat(400),
        },
        timestamp: None,
        active: true,
        internal: false,
        range_end: 999,
        next_index: 0,
    }];

    assert_no_heap_leaks_locked(&[("xprv", xprv.as_bytes())], || {
        let json: Zeroizing<String> = import_descriptors_json(&requests);
        assert!(json.contains(xprv.as_str()));
        assert!(json.contains("\\u0001"));
        drop(json);
    });
}
