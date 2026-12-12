//! The shipped engine spends from Shielded on mainnet and testnet. Devnet and
//! regtest remain disabled. This is built as the app links it, without the
//! test-only switch override. Shielded to a Platform address runs on both;
//! on mainnet a Shielded-funded registration stays off by its own flag.

use std::sync::Arc;

use dw_engine::platform::{RegistrationFunding, RegistrationRequest};
use dw_engine::{
    DashNetwork, Engine, EngineConfig, EngineEvent, EventSink, ImportOptions, SessionOptions,
};
use dw_vault::{KdfParams, KdfPolicy, MemoryOsStore, VaultConfig};
use zeroize::Zeroizing;

const PHRASE: &[u8] =
    b"abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _event: EngineEvent) {}
}

fn engine(root: &std::path::Path) -> Engine {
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
        Arc::new(NullSink),
    )
    .unwrap()
}

fn opts() -> SessionOptions {
    SessionOptions {
        dapi_addresses: vec!["http://127.0.0.1:1".into()],
        quorum_url: Some("http://127.0.0.1:1".into()),
        spv_peers: vec!["127.0.0.1:1".into()],
        ..Default::default()
    }
}

#[test]
fn shielded_spends_are_on_for_mainnet_and_testnet() {
    for network in [
        DashNetwork::Mainnet,
        DashNetwork::Testnet,
        DashNetwork::Regtest,
        DashNetwork::Devnet {
            name: "shielded-spends-off".into(),
        },
    ] {
        let dir = dw_testutil::private_tempdir();
        let engine = engine(&dir.path().join("data"));
        let session = engine
            .block_on(engine.open_network(network.clone(), opts()))
            .unwrap();
        engine
            .block_on(session.vault_op(|v| v.create(None)))
            .unwrap();
        let wallet = engine
            .block_on(session.import_wallet(
                Zeroizing::new(PHRASE.to_vec()),
                Zeroizing::new(Vec::new()),
                ImportOptions::default(),
            ))
            .unwrap();
        let dp = session.dashpay(wallet);
        let on = matches!(network, DashNetwork::Mainnet | DashNetwork::Testnet);
        let info = engine.block_on(dp.shielded_sync_info()).unwrap();
        assert_eq!(info.spends_available, on, "{network:?}: sync read");
        let status = engine.block_on(dp.shielded_status()).unwrap();
        assert_eq!(status.spends_available, on, "{network:?}: status");
        let req = || RegistrationRequest {
            identity_only: false,
            label: "spendsoff2".into(),
            temporary_label: None,
            funding: RegistrationFunding::Shielded { denomination: 0 },
            initial_profile: None,
        };
        let refuses_registration = |code: &str| {
            let registration = [
                engine.block_on(dp.registration_quote(req())).map(drop),
                engine
                    .block_on(dp.start_registration(req(), "no-grant".into()))
                    .map(drop),
            ];
            for refused in registration {
                assert_eq!(
                    refused.unwrap_err().code(),
                    code,
                    "{network:?}: no Shielded registration"
                );
            }
        };
        if on {
            let address = engine.block_on(dp.shielded_receive_address());
            assert!(address.is_ok(), "{network:?}: receive address");
            // Shielded → Platform has no mainnet flag: the quote reaches the pool, unsynced here.
            let to_platform = engine.block_on(dp.unshield_to_platform_quote(1, None));
            assert_eq!(
                to_platform.unwrap_err().code(),
                "shielded.not_synced",
                "{network:?}: Shielded to Platform reaches the pool"
            );
            if matches!(network, DashNetwork::Mainnet) {
                refuses_registration("platform.feature_off");
            }
            engine.block_on(engine.close_network(network)).unwrap();
            continue;
        }
        let address = engine.block_on(dp.shielded_receive_address());
        assert_eq!(
            address.unwrap_err().code(),
            "platform.unavailable",
            "{network:?}: no receive address"
        );
        let quotes = [
            engine.block_on(dp.shielded_send_quote("tdash1z".into(), 1)),
            engine.block_on(dp.unshield_quote(1, None)),
        ];
        for quote in quotes {
            assert_eq!(
                quote.unwrap_err().code(),
                "platform.unavailable",
                "{network:?}: no quote"
            );
        }
        refuses_registration("platform.unavailable");
        engine.block_on(engine.close_network(network)).unwrap();
    }
}
