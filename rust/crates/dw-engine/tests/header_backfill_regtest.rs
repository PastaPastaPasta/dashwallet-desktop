//! A wallet born below the first block header dash-spv stores gets its
//! payments there without "Reset chain data and resync": dash-spv fills in
//! the headers and filter headers below its anchor (`HeadersBackfillNeeded`)
//! and its filters then scan the wallet from its birth. The wallet is added
//! while SPV runs, or while it is stopped and then started on a reopened
//! network. It is reported as a history gap until the backfilled headers
//! are stored, it never reads as scanned past the old anchor without its
//! payment below it, and that payment ends up a coin.
//!
//! dash-spv has no regtest checkpoints, so the anchor is made the way a
//! checkpoint makes one: dashd's own headers ending at `ANCHOR` are stored
//! under the network's `spv` directory before SPV first starts.
//!
//! Runs only with `DASHD_PATH` set to a dashd binary with `dash-cli` next
//! to it (e.g. `~/.rust-dashcore-test/dashcore-23.1.0/bin/dashd`); skipped
//! otherwise.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dash_spv::chain::checkpoints::CHECKPOINT_HEADERS;
use dash_spv::test_utils::{BlockHeaderStorage, PersistentBlockHeaderStorage, PersistentStorage};
use dash_spv::types::HashedBlockHeader;
use dashcore::Network;
use dw_engine::{
    CoinFilter, DashNetwork, Engine, EngineConfig, EngineEvent, EventSink, HistoryGap,
    ImportOptions, NetworkSession, SessionOptions, SpvState, WalletId,
};
use dw_vault::{KdfParams, KdfPolicy, MemoryOsStore, VaultConfig};
use key_wallet::Wallet;
use key_wallet::account::{AccountType, StandardAccountType};
use key_wallet::managed_account::managed_account_trait::ManagedAccountTrait;
use key_wallet::mnemonic::Mnemonic;
use key_wallet::wallet::ManagedWalletInfo;
use key_wallet::wallet::initialization::WalletAccountCreationOptions;
use zeroize::Zeroizing;

/// The wallet with history below the anchor.
const HISTORY_PHRASE: &str =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
/// The wallet open when dash-spv first syncs, born near the tip.
const TIP_PHRASE: &str =
    "legal winner thank year wave sausage worth useful legal winner thank yellow";
const COIN: u64 = 100_000_000;

/// The last of the headers stored before SPV first starts.
const ANCHOR: u32 = 200;
/// The first stored header: dash-spv's header start before the backfill.
const HEADER_START: u32 = ANCHOR + 1 - CHECKPOINT_HEADERS as u32;
/// The chain's height once the tip wallet is synced.
const TIP: u32 = 260;

/// How long an eventual wait (SPV, a scan, the backfill) may take on a
/// loaded host.
const LOAD_WAIT: Duration = Duration::from_secs(600);

/// A regtest dashd with its RPC through `dash-cli`; stopped on drop.
struct Dashd {
    child: Child,
    cli: PathBuf,
    datadir: PathBuf,
    rpc_port: u16,
    p2p_port: u16,
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

impl Dashd {
    fn start(dashd: &Path, datadir: &Path) -> Self {
        let (p2p_port, rpc_port) = (free_port(), free_port());
        let log = std::fs::File::create(datadir.join("dashd.stdout")).unwrap();
        let child = Command::new(dashd)
            .args([
                "-regtest".to_owned(),
                format!("-datadir={}", datadir.display()),
                "-server".into(),
                "-printtoconsole".into(),
                "-txindex=1".into(),
                "-blockfilterindex=1".into(),
                "-peerblockfilters=1".into(),
                "-peerbloomfilters=1".into(),
                "-listen=1".into(),
                "-listenonion=0".into(),
                format!("-port={p2p_port}"),
                format!("-bind=127.0.0.1:{p2p_port}"),
                format!("-rpcport={rpc_port}"),
                format!("-rpcbind=127.0.0.1:{rpc_port}"),
                "-rpcallowip=127.0.0.1".into(),
                "-rpcuser=dw".into(),
                "-rpcpassword=dw".into(),
                "-fallbackfee=0.00001".into(),
            ])
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .expect("dashd starts");
        let node = Self {
            child,
            cli: dashd.with_file_name("dash-cli"),
            datadir: datadir.to_owned(),
            rpc_port,
            p2p_port,
        };
        let deadline = Instant::now() + Duration::from_secs(300);
        while node.try_cli(&["getblockchaininfo"]).is_err() {
            assert!(Instant::now() < deadline, "dashd RPC never answered");
            std::thread::sleep(Duration::from_millis(250));
        }
        node
    }

    fn try_cli(&self, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.cli)
            .arg("-regtest")
            .arg(format!("-datadir={}", self.datadir.display()))
            .arg(format!("-rpcport={}", self.rpc_port))
            .args(["-rpcuser=dw", "-rpcpassword=dw"])
            .args(args)
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_owned())
        }
    }

    fn cli(&self, args: &[&str]) -> String {
        self.try_cli(args)
            .unwrap_or_else(|e| panic!("dash-cli {args:?}: {e}"))
    }

    fn height(&self) -> u32 {
        self.cli(&["getblockcount"]).parse().unwrap()
    }

    fn mine(&self, n: u32) {
        let to = self.cli(&["-rpcwallet=miner", "getnewaddress"]);
        self.cli(&["generatetoaddress", &n.to_string(), &to]);
    }

    /// Pays one DASH to `to` in a block of its own; returns the txid.
    fn pay(&self, to: &str) -> String {
        let txid = self.cli(&["-rpcwallet=miner", "sendtoaddress", to, "1.0"]);
        self.mine(1);
        txid
    }

    fn header(&self, height: u32) -> HashedBlockHeader {
        let hash = self.cli(&["getblockhash", &height.to_string()]);
        let raw = hex::decode(self.cli(&["getblockheader", &hash, "false"])).unwrap();
        let header: dashcore::block::Header = dashcore::consensus::deserialize(&raw).unwrap();
        header.into()
    }
}

impl Drop for Dashd {
    fn drop(&mut self) {
        let _ = self.try_cli(&["stop"]);
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Silent;

impl EventSink for Silent {
    fn emit(&self, _: EngineEvent) {}
}

fn session_options(node: &Dashd) -> SessionOptions {
    SessionOptions {
        dapi_addresses: vec!["http://127.0.0.1:1".into()],
        quorum_url: Some("http://127.0.0.1:1".into()),
        spv_peers: vec![format!("127.0.0.1:{}", node.p2p_port)],
        no_platform: true,
        ..Default::default()
    }
}

/// `phrase`'s first BIP44 receive address, derived here, not read from the
/// engine.
fn first_receive_address(phrase: &str) -> String {
    let wallet = Wallet::from_mnemonic(
        Mnemonic::from_phrase(phrase).unwrap(),
        Network::Regtest,
        WalletAccountCreationOptions::Default,
    )
    .unwrap();
    let info = ManagedWalletInfo::from_wallet(&wallet, 0);
    let account = AccountType::Standard {
        index: 0,
        standard_account_type: StandardAccountType::BIP44Account,
    };
    let pool = (info.accounts.funds_account(&account).unwrap())
        .managed_account_type()
        .address_pools()[0]
        .clone();
    pool.address_at_index(0).unwrap().to_string()
}

/// A regtest chain of [`TIP`] blocks whose block 102 pays one DASH to
/// [`HISTORY_PHRASE`]; `None` when `DASHD_PATH` is not set. Returns the
/// node and the payment's txid.
fn chain_with_history(dir: &Path) -> Option<(Dashd, String)> {
    let dashd = PathBuf::from(std::env::var_os("DASHD_PATH")?);
    let node_dir = dir.join("dashd");
    std::fs::create_dir(&node_dir).unwrap();
    let node = Dashd::start(&dashd, &node_dir);
    node.cli(&["createwallet", "miner"]);
    node.mine(101);
    let txid = node.pay(&first_receive_address(HISTORY_PHRASE));
    node.mine(TIP - node.height());
    assert_eq!(node.height(), TIP);
    Some((node, txid))
}

struct Fixture {
    engine: Engine,
    session: Arc<NetworkSession>,
}

impl Fixture {
    /// An engine on `root` whose `spv` directory holds dashd's headers
    /// [`HEADER_START`]..=[`ANCHOR`], with a vault and SPV stopped.
    fn anchored(root: &Path, node: &Dashd) -> Self {
        let engine = Engine::new(
            EngineConfig {
                data_root: root.join("data"),
                worker_threads: Some(4),
                vault: VaultConfig {
                    kdf: KdfPolicy::Fixed(KdfParams::TEST),
                    os_store: Arc::new(MemoryOsStore::new()),
                    ..VaultConfig::default()
                },
            },
            Arc::new(Silent),
        )
        .unwrap();
        let session = engine
            .block_on(engine.open_network(DashNetwork::Regtest, session_options(node)))
            .unwrap();
        engine
            .block_on(session.vault_op(|v| v.create(None)))
            .unwrap();
        let spv = session.data_dir().join("spv");
        let headers: Vec<_> = (HEADER_START..=ANCHOR).map(|h| node.header(h)).collect();
        engine.block_on(async {
            let mut storage = PersistentBlockHeaderStorage::open(&spv).await.unwrap();
            storage
                .store_headers_at_height(&headers, HEADER_START)
                .await
                .unwrap();
            storage.persist(&spv).await.unwrap();
        });
        Self { engine, session }
    }

    fn import(&self, phrase: &str, birth: u32) -> WalletId {
        self.engine
            .block_on(self.session.import_wallet(
                Zeroizing::new(phrase.as_bytes().to_vec()),
                Zeroizing::new(Vec::new()),
                ImportOptions {
                    birth_height: Some(birth),
                    core_compat: false,
                    ..Default::default()
                },
            ))
            .unwrap()
    }

    fn start_spv(&self) {
        self.engine.block_on(self.session.start_spv()).unwrap();
        let deadline = Instant::now() + LOAD_WAIT;
        while self.session.spv_state().unwrap() != SpvState::Running {
            assert!(Instant::now() < deadline, "SPV did not start");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Stops SPV, closes the network and opens it again: the wallets reload
    /// from their store and the headers stay as stored.
    fn reopen(&mut self, node: &Dashd) {
        self.engine.block_on(self.session.stop_spv()).unwrap();
        assert!(
            self.engine
                .block_on(self.engine.close_network(DashNetwork::Regtest))
                .unwrap()
        );
        self.session = self
            .engine
            .block_on(
                self.engine
                    .open_network(DashNetwork::Regtest, session_options(node)),
            )
            .unwrap();
    }

    fn gap(&self) -> Option<HistoryGap> {
        self.engine.block_on(self.session.history_gap()).unwrap()
    }

    fn wait_scanned(&self, id: WalletId, height: u32) {
        let deadline = Instant::now() + LOAD_WAIT;
        while self
            .session
            .wallet_scan_height(&id)
            .is_none_or(|h| h < height)
        {
            assert!(
                Instant::now() < deadline,
                "wallet {id} never scanned to {height} ({:?})",
                self.session.wallet_scan_height(&id)
            );
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    /// Waits until wallet `id` holds `paid`, scans to `tip` and its history
    /// gap clears (the gap reads the stored header files, which dash-spv
    /// writes after it backfilled them). Meanwhile `id` never reads as
    /// scanned to [`HEADER_START`] or above without `paid`, whose block is
    /// below it: its replay is not taken as done before the backfill
    /// reached its birth. Returns the samples taken.
    fn wait_backfilled(&self, id: WalletId, paid: &str, tip: u32) -> usize {
        let deadline = Instant::now() + LOAD_WAIT;
        let mut samples = 0;
        loop {
            samples += 1;
            // Scan height first: a coin read after it was there before it.
            let scanned = self.session.wallet_scan_height(&id);
            let held = self.holdings(id).0.iter().any(|t| t == paid);
            assert!(
                held || scanned.is_none_or(|h| h < HEADER_START),
                "wallet {id} reads scanned to {scanned:?} without its payment below {HEADER_START}"
            );
            let gap = self.gap();
            if held && scanned.is_some_and(|h| h >= tip) && gap.is_none() {
                return samples;
            }
            assert!(
                Instant::now() < deadline,
                "wallet {id} never caught up: scanned {scanned:?}, held {held}, gap {gap:?}"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// The txids and total of wallet `id`'s coins.
    fn holdings(&self, id: WalletId) -> (Vec<String>, u64) {
        let coins = self
            .engine
            .block_on(self.session.utxos(
                id,
                CoinFilter {
                    include_locked: true,
                    fully_mixed_only: false,
                    min_confirmations: None,
                },
            ))
            .unwrap();
        let total = coins.iter().map(|c| c.amount).sum();
        let txids = coins.iter().map(|c| c.outpoint.txid.to_string()).collect();
        (txids, total)
    }
}

/// The tip wallet syncs first with the headers anchored above the history
/// wallet's payment; the history wallet is then added with its birth at
/// genesis, while SPV runs or across a reopen, and gets its payment with no
/// reset. A block mined once the backfill is done is scanned too; one mined
/// while it runs can be dropped by dash-spv on a single peer
/// (dashpay/rust-dashcore#1551).
fn a_wallet_born_below_the_header_anchor_gets_its_payment(restart: bool) {
    let dir = dw_testutil::private_tempdir();
    let Some((node, paid)) = chain_with_history(dir.path()) else {
        eprintln!("skipped: DASHD_PATH is not set");
        return;
    };
    let mut f = Fixture::anchored(dir.path(), &node);
    let tip_wallet = f.import(TIP_PHRASE, TIP - 10);
    f.start_spv();
    f.wait_scanned(tip_wallet, TIP);
    assert_eq!(f.gap(), None);

    if restart {
        f.engine.block_on(f.session.stop_spv()).unwrap();
    }
    let history = f.import(HISTORY_PHRASE, 0);
    let expected = HistoryGap {
        start_height: HEADER_START,
        wallets: vec![history],
    };
    // A running SPV may have backfilled already.
    let gap = f.gap();
    if restart {
        assert_eq!(gap, Some(expected));
    } else {
        assert!(gap.as_ref().is_none_or(|g| *g == expected), "{gap:?}");
    }
    if restart {
        f.reopen(&node);
        f.start_spv();
    }
    let samples = f.wait_backfilled(history, &paid, TIP);
    eprintln!("caught up after {samples} samples");

    node.mine(1);
    let tip = TIP + 1;
    f.wait_scanned(history, tip);

    assert_eq!(f.gap(), None);
    assert_eq!(f.holdings(history), (vec![paid], COIN));
    assert_eq!(f.holdings(tip_wallet), (Vec::new(), 0));
    f.wait_scanned(tip_wallet, tip);
    f.engine.block_on(f.session.stop_spv()).unwrap();
}

#[test]
fn a_wallet_added_at_runtime_below_the_header_anchor_gets_its_payment_without_a_reset() {
    a_wallet_born_below_the_header_anchor_gets_its_payment(false);
}

#[test]
fn a_wallet_added_before_a_restart_below_the_header_anchor_gets_its_payment_without_a_reset() {
    a_wallet_born_below_the_header_anchor_gets_its_payment(true);
}
