#![cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
//! End-to-end verification that `NetworkSession::export_for_core` leaves no
//! unzeroed secret material in freed Rust heap allocations for any export
//! format (`DumpWallet`, `ImportDescriptorsJson`, `WalletDat`) (`#2039`).

use std::path::Path;
use std::str::FromStr;
use std::sync::{Arc, Mutex};

use dw_engine::{
    AddressChain, AddressFilter, CoreExportFormat, DashNetwork, Engine, EngineConfig, EngineEvent,
    EventSink, ImportOptions, NetworkSession, SessionOptions, WalletId,
};
use dw_testutil::heap_probe::{self, InspectingAlloc};
use dw_uri::{Network, keyio};
use dw_vault::{Credential, GrantPurpose, KdfParams, KdfPolicy, MemoryOsStore, VaultConfig};
use key_wallet::bip32::{DerivationPath, ExtendedPrivKey};
use zeroize::Zeroizing;

#[global_allocator]
static ALLOC: InspectingAlloc = InspectingAlloc;

static TEST_LOCK: Mutex<()> = Mutex::new(());

/// Caller must hold `TEST_LOCK` for the entire test so sibling tests cannot
/// free buffers holding overlapping patterns while the watch is on.
fn assert_no_heap_leaks_locked(needles: &[(&str, &[u8])], f: impl FnOnce()) {
    let leaked = heap_probe::watch(needles, f);
    assert!(
        leaked.is_empty(),
        "freed heap allocations during export_for_core still contained unzeroed secret material: {leaked:?}"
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

struct Quiet;
impl EventSink for Quiet {
    fn emit(&self, _event: EngineEvent) {}
}

struct ExportFixture {
    dir: tempfile::TempDir,
    engine: Engine,
    session: Arc<NetworkSession>,
    wallet_id: WalletId,
    mnemonic: &'static str,
    passphrase: &'static str,
    master_secret: Zeroizing<[u8; 32]>,
    xprv: Zeroizing<String>,
    first_wif: Zeroizing<String>,
}

impl ExportFixture {
    fn new(mnemonic: &'static str, passphrase: &'static str) -> Self {
        let dir = dw_testutil::private_tempdir();
        let engine = open_engine(&dir.path().join("data"));
        let session = open_session(&engine);

        let wallet_id = engine
            .block_on(session.import_wallet(
                Zeroizing::new(mnemonic.as_bytes().to_vec()),
                Zeroizing::new(passphrase.as_bytes().to_vec()),
                ImportOptions {
                    core_compat: true,
                    ..Default::default()
                },
            ))
            .unwrap();

        let secret =
            dw_vault::mnemonic::derive_secret(mnemonic.as_bytes(), passphrase.as_bytes(), true)
                .unwrap();
        let master =
            ExtendedPrivKey::new_master(dashcore::Network::Regtest, &secret.seed[..]).unwrap();
        let master_secret = master.private_key.to_bytes();
        let xprv = Zeroizing::new(master.to_string());
        let addrs = engine
            .block_on(session.addresses(
                wallet_id,
                AddressFilter {
                    chain: Some(AddressChain::Receiving),
                    used: None,
                },
            ))
            .unwrap();
        let first_addr = addrs.iter().min_by_key(|a| a.index).unwrap();
        let child = master
            .derive_priv(&DerivationPath::from_str(&first_addr.derivation_path).unwrap())
            .unwrap();
        let first_wif = keyio::encode_secret(
            &keyio::Secret {
                key: child.private_key.to_bytes(),
                compressed: true,
            },
            Network::Regtest,
        );
        Self {
            dir,
            engine,
            session,
            wallet_id,
            mnemonic,
            passphrase,
            master_secret,
            xprv,
            first_wif,
        }
    }

    fn reveal_grant(&self) -> String {
        let id = self.wallet_id;
        self.engine
            .block_on(self.session.vault_op(move |v| {
                v.authorize(GrantPurpose::RevealSecret, Some(&id.0), Credential::None)
            }))
            .unwrap()
            .id
    }
}

fn open_engine(root: &Path) -> Engine {
    Engine::new(
        EngineConfig {
            data_root: root.to_path_buf(),
            worker_threads: Some(2),
            vault: VaultConfig {
                kdf: KdfPolicy::Fixed(KdfParams::TEST),
                os_store: Arc::new(MemoryOsStore::new()),
                ..VaultConfig::default()
            },
        },
        Arc::new(Quiet),
    )
    .unwrap()
}

fn open_session(engine: &Engine) -> Arc<NetworkSession> {
    let s = engine
        .block_on(engine.open_network(
            DashNetwork::Regtest,
            SessionOptions {
                dapi_addresses: vec!["http://127.0.0.1:1".into()],
                quorum_url: Some("http://127.0.0.1:1".into()),
                spv_peers: vec!["127.0.0.1:1".into()],
                ..Default::default()
            },
        ))
        .unwrap();
    engine.block_on(s.vault_op(|v| v.create(None))).unwrap();
    s
}

#[test]
fn export_for_core_dumpwallet_zeroizes_heap_buffers() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let fx = ExportFixture::new(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "core-export-dump-passphrase-2039",
    );
    let dest = fx.dir.path().join("export-dump.txt");
    let grant = fx.reveal_grant();
    assert_no_heap_leaks_locked(
        &[
            ("mnemonic", fx.mnemonic.as_bytes()),
            ("passphrase", fx.passphrase.as_bytes()),
            ("xprv", fx.xprv.as_bytes()),
            ("first_wif", fx.first_wif.as_bytes()),
        ],
        || {
            fx.engine
                .block_on(fx.session.export_for_core(
                    fx.wallet_id,
                    CoreExportFormat::DumpWallet,
                    dest.clone(),
                    grant,
                ))
                .unwrap();
        },
    );
    let written = Zeroizing::new(std::fs::read_to_string(&dest).unwrap());
    assert!(written.contains(fx.first_wif.as_str()));
    assert!(written.contains(fx.xprv.as_str()));
}

#[test]
fn export_for_core_descriptors_zeroizes_heap_buffers() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let fx = ExportFixture::new(
        "legal winner thank year wave sausage worth useful legal winner thank yellow",
        "core-export-descriptors-passphrase-2039",
    );
    let dest = fx.dir.path().join("export-descriptors.json");
    let grant = fx.reveal_grant();
    let symbols = checksum_symbols(&format!("pkh({}/44h/1h/0h/0/*)", fx.xprv.as_str()), 8, 32);
    assert_no_heap_leaks_locked(
        &[
            ("xprv", fx.xprv.as_bytes()),
            ("xprv_checksum_symbols", &symbols),
        ],
        || {
            fx.engine
                .block_on(fx.session.export_for_core(
                    fx.wallet_id,
                    CoreExportFormat::ImportDescriptorsJson,
                    dest.clone(),
                    grant,
                ))
                .unwrap();
        },
    );
    let written = Zeroizing::new(std::fs::read_to_string(&dest).unwrap());
    assert!(written.contains(fx.xprv.as_str()));
}

#[test]
fn export_for_core_walletdat_zeroizes_heap_buffers() {
    let _serial = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let fx = ExportFixture::new(
        "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
        "core-export-walletdat-passphrase-2039",
    );
    let dest = fx.dir.path().join("export-wallet.dat");
    let grant = fx.reveal_grant();
    assert_no_heap_leaks_locked(
        &[
            ("master_private_key", &fx.master_secret[..]),
            ("mnemonic", fx.mnemonic.as_bytes()),
            ("passphrase", fx.passphrase.as_bytes()),
        ],
        || {
            fx.engine
                .block_on(fx.session.export_for_core(
                    fx.wallet_id,
                    CoreExportFormat::WalletDat,
                    dest.clone(),
                    grant,
                ))
                .unwrap();
        },
    );
    let written = Zeroizing::new(std::fs::read(&dest).unwrap());
    assert!(
        written
            .windows(fx.master_secret.len())
            .any(|w| w == &fx.master_secret[..]),
        "exported wallet.dat should contain the plaintext master key"
    );
}
