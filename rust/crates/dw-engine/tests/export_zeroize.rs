//! End-to-end verification that `NetworkSession::export_for_core` leaves no
//! unzeroed secret material in freed Rust heap allocations for any export
//! format (`DumpWallet`, `ImportDescriptorsJson`, `WalletDat`) (`#2039`).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::UnsafeCell;
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use dw_engine::{
    AddressChain, AddressFilter, CoreExportFormat, DashNetwork, Engine, EngineConfig, EngineEvent,
    EventSink, ImportOptions, NetworkSession, SessionOptions, WalletId,
};
use dw_uri::{Network, keyio};
use dw_vault::{Credential, GrantPurpose, KdfParams, KdfPolicy, MemoryOsStore, VaultConfig};
use key_wallet::bip32::{DerivationPath, ExtendedPrivKey};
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
// SAFETY: `NEEDLES` is only mutated while `WATCHING == false` and `SCANNERS == 0`
// under `TEST_LOCK`, and only read while `WATCHING == true`.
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
            // SAFETY: `WATCHING` stayed true after incrementing `SCANNERS`, so
            // no writer can mutate `NEEDLES` until `SCANNERS` reaches 0.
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
/// drop unrelated buffers containing overlapping needles while `WATCHING` is on.
fn assert_no_heap_leaks_locked(needles: &[(&str, &[u8])], f: impl FnOnce()) {
    assert!(needles.len() <= MAX_NEEDLES);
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
        "freed heap allocations during export_for_core still contained unzeroed secret material: {leaked:?}"
    );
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
    assert_no_heap_leaks_locked(&[("xprv", fx.xprv.as_bytes())], || {
        fx.engine
            .block_on(fx.session.export_for_core(
                fx.wallet_id,
                CoreExportFormat::ImportDescriptorsJson,
                dest.clone(),
                grant,
            ))
            .unwrap();
    });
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
