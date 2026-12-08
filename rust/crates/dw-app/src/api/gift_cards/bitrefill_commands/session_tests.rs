use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::thread;

use dw_engine::DashNetwork;
use reqwest::Url;
use serde_json::{Value, json};

use super::*;
use crate::api::gift_cards::ctx::{Ctx, TokenPair};
use crate::api::gift_cards::ctx_commands::{CtxContext, check_ctx_enabled, ctx_merchants};
use crate::api::gift_cards::piggy::Piggy;
use crate::api::gift_cards::store::{Account, Change};
use crate::api::gift_cards::{GiftSignup, check_active};
use crate::api::network::SessionSettings;
use crate::error::{EngineCode, ErrorCode};
use crate::ipc_tests::Demo;

const ACCOUNT_COMMANDS: [&str; 3] = [
    "gift_card_account",
    "ctx_gift_card_account",
    "bitrefill_gift_card_account",
];

fn launch(root: &Path) -> Demo {
    let demo = Demo::launched_with_kdf(
        |launch, _| {
            launch.data_dir = Some(root.join("data"));
            launch.network = DashNetwork::Mainnet;
            launch.network_given = false;
            launch.sync = Some(false);
        },
        dw_vault::KdfParams::FLOOR,
    );
    let state = demo.state();
    *state.test_endpoints.lock().unwrap() = Some(SessionSettings {
        dapi_addresses: vec!["https://127.0.0.1:1".into()],
        quorum_url: Some("https://127.0.0.1:1".into()),
        spv_peers: vec!["127.0.0.1:1".into()],
        no_platform: true,
        ..Default::default()
    });
    let mut prefs = settings::read(&state.data_root);
    prefs.gift_cards_networks = vec!["mainnet".into()];
    prefs.ctx_gift_cards_networks = vec!["mainnet".into()];
    prefs.bitrefill_gift_cards_networks = vec!["mainnet".into()];
    settings::write(&state.data_root, &prefs).unwrap();
    demo.ok("open_network", json!({}));
    demo
}

fn create_wallet(demo: &Demo) -> String {
    demo.ok("create_wallet", json!({ "wordCount": 12 }))["walletId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn connect(demo: &Demo, base: &Url) {
    let state = demo.state();
    assert!(state.gift_cards.piggy.set(Piggy::at(base.clone())).is_ok());
    assert!(state.gift_cards.ctx_test.set(Ctx::at(base.clone())).is_ok());
    assert!(
        state
            .gift_cards
            .bitrefill_test
            .set(Bitrefill::at(base.clone()))
            .is_ok()
    );
}

fn accept(listener: &std::net::TcpListener) -> std::net::TcpStream {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                return stream;
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    && std::time::Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => panic!("fixture request did not arrive: {e}"),
        }
    }
}

fn read_request(stream: &mut std::net::TcpStream) -> (String, String) {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut request = String::new();
    reader.read_line(&mut request).unwrap();
    let mut length = 0;
    for line in reader.by_ref().lines() {
        let line = line.unwrap();
        if line.is_empty() {
            break;
        }
        if let Some((header, value)) = line.split_once(':')
            && header.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    (request, String::from_utf8(body).unwrap())
}

fn reply(stream: &mut std::net::TcpStream, payload: Value) {
    let payload = payload.to_string();
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    )
    .unwrap();
}

fn responses(
    emails: &'static [&'static str],
) -> (Url, std::net::TcpListener, thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    listener.set_nonblocking(true).unwrap();
    let token_listener = listener.try_clone().unwrap();
    let server = thread::spawn(move || {
        for email in emails {
            let local = email.split_once('@').unwrap().0;
            let mut piggy = accept(&token_listener);
            let (request, body) = read_request(&mut piggy);
            assert!(request.starts_with("POST /login "));
            assert_eq!(
                serde_json::from_str::<Value>(&body).unwrap()["userId"],
                *email
            );
            reply(
                &mut piggy,
                json!({ "access_token": format!("piggy-{local}"), "expires_in": 3600 }),
            );

            let mut bitrefill = accept(&token_listener);
            let (request, body) = read_request(&mut bitrefill);
            assert!(request.starts_with("POST /oauth/mcp/token "));
            assert!(body.contains(&format!("refresh_token=bitrefill-{local}")));
            reply(
                &mut bitrefill,
                json!({
                    "access_token": format!("bitrefill-{local}"),
                    "refresh_token": format!("rotated-{local}"),
                    "expires_in": 3600,
                }),
            );
        }
    });
    (base, listener, server)
}

fn sign_in(demo: &Demo, wallet: &str, email: &str) {
    let state = demo.state();
    tauri::async_runtime::block_on(async {
        let session = state.session().await.unwrap();
        let id = parse_wallet_id(wallet).unwrap();
        let store = WalletStore::new(Arc::clone(&session), id);
        let account = Account {
            signup: GiftSignup {
                first_name: "Fixture".into(),
                last_name: "Buyer".into(),
                email: email.into(),
                state: "CA".into(),
            },
            user_id: email.into(),
            password: Some(Zeroizing::new("piggy-password".into())),
        };
        store
            .write(&[
                Change::Account(&account),
                Change::Active(Some(account.key())),
            ])
            .await
            .unwrap();
        let ctx = CtxContext::open(&state, wallet).await.unwrap();
        let pair = TokenPair {
            access_token: Zeroizing::new("ctx-access".into()),
            refresh_token: Zeroizing::new("ctx-refresh".into()),
        };
        ctx.save_tokens(email, &pair).await.unwrap();
        let bitrefill = BitrefillContext::open(&state, wallet).await.unwrap();
        bitrefill
            .write_auth(&StoredAuth {
                client_id: Some(format!("fixture-{wallet}")),
                refresh_token: Some(Zeroizing::new(format!(
                    "bitrefill-{}",
                    email.split_once('@').unwrap().0
                ))),
                guest_email: Some(email.into()),
                ..Default::default()
            })
            .await
            .unwrap();
    });
    demo.ok(
        "gift_card_sign_in",
        json!({ "walletId": wallet, "account": null }),
    );
    demo.ok("bitrefill_gift_card_resume", json!({ "walletId": wallet }));
}

fn account(demo: &Demo, wallet: &str, command: &str) -> Value {
    demo.ok(command, json!({ "walletId": wallet }))
}

fn assert_signed_in(demo: &Demo, wallet: &str, email: &str) {
    let outcomes = ACCOUNT_COMMANDS.map(|command| account(demo, wallet, command));
    assert_eq!(
        outcomes.each_ref().map(|result| &result["kind"]),
        ["signedIn"; 3],
        "{outcomes:?}"
    );
    for (account, field) in outcomes.iter().zip(["email", "email", "guestEmail"]) {
        assert_eq!(account[field], email);
    }
}

fn assert_same_network_checks_pass(state: &AppState) {
    tauri::async_runtime::block_on(async {
        let session = state.session().await.unwrap();
        let other_reader = state.session_slot().await;
        assert!(Arc::ptr_eq(other_reader.as_ref().unwrap(), &session));
        let errors = [check_ctx_enabled, check_bitrefill_enabled, check_active]
            .into_iter()
            .filter_map(|check| check(state, &session).err().map(|error| error.message))
            .collect::<Vec<_>>();
        assert!(
            errors.is_empty(),
            "same-network provider checks failed: {errors:?}"
        );
    });
}

#[test]
fn account_panels_are_reachable_while_the_same_network_session_is_held() {
    let root = dw_testutil::private_tempdir();
    let demo = launch(root.path());
    demo.ok("create_vault", json!({ "passphrase": null }));
    let wallet = create_wallet(&demo);
    assert_same_network_checks_pass(&demo.state());
    for (command, kind) in ACCOUNT_COMMANDS
        .into_iter()
        .zip(["signedOut", "signedOut", "guest"])
    {
        assert_eq!(account(&demo, &wallet, command)["kind"], kind);
    }
}

#[test]
fn provider_sessions_survive_a_cold_restart_without_a_wallet_switch() {
    const ROOT: &str = "DWD_GIFT_CARD_RESTART_FIXTURE";
    const EMAIL: &str = "restart@example.invalid";
    const PASSPHRASE: &str = "fixture-wallet-restart-passphrase";
    if let Some(root) = std::env::var_os(ROOT) {
        let demo = launch(Path::new(&root));
        demo.ok("create_vault", json!({ "passphrase": PASSPHRASE }));
        let wallet = create_wallet(&demo);
        let (base, listener, server) = responses(&[EMAIL]);
        drop(listener);
        connect(&demo, &base);
        sign_in(&demo, &wallet, EMAIL);
        server.join().unwrap();
        assert_signed_in(&demo, &wallet, EMAIL);
        tauri::async_runtime::block_on(demo.state().shutdown_engine()).unwrap();
        return;
    }

    let root = dw_testutil::private_tempdir();
    let test = concat!(
        module_path!(),
        "::provider_sessions_survive_a_cold_restart_without_a_wallet_switch"
    );
    let (_, test) = test.split_once("::").unwrap();
    let first = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test])
        .env(ROOT, root.path())
        .output()
        .unwrap();
    assert!(
        first.status.success(),
        "first process failed: {}",
        String::from_utf8_lossy(&first.stdout)
    );
    assert!(String::from_utf8_lossy(&first.stdout).contains("1 passed"));

    let demo = launch(root.path());
    demo.ok("unlock", json!({ "passphrase": PASSPHRASE }));
    connect(&demo, &Url::parse("http://127.0.0.1:1/").unwrap());
    let wallets = demo.ok("list_wallets", json!({}));
    let wallet = wallets[0]["walletId"].as_str().unwrap();
    assert_signed_in(&demo, wallet, EMAIL);
}

#[test]
fn signing_in_to_a_second_wallet_preserves_the_first_wallets_accounts() {
    let root = dw_testutil::private_tempdir();
    let demo = launch(root.path());
    demo.ok("create_vault", json!({ "passphrase": null }));
    let a = create_wallet(&demo);
    let b = create_wallet(&demo);
    let (base, listener, server) =
        responses(&["wallet-a@example.invalid", "wallet-b@example.invalid"]);
    connect(&demo, &base);
    sign_in(&demo, &a, "wallet-a@example.invalid");
    assert_signed_in(&demo, &a, "wallet-a@example.invalid");
    for (command, kind) in ACCOUNT_COMMANDS
        .into_iter()
        .zip(["signedOut", "signedOut", "guest"])
    {
        assert_eq!(account(&demo, &b, command)["kind"], kind);
    }
    sign_in(&demo, &b, "wallet-b@example.invalid");
    assert_signed_in(&demo, &b, "wallet-b@example.invalid");
    server.join().unwrap();
    assert_signed_in(&demo, &a, "wallet-a@example.invalid");

    let (requested, request_seen) = tokio::sync::oneshot::channel();
    let (resume, respond) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let mut stream = accept(&listener);
        let (request, _) = read_request(&mut stream);
        assert!(request.starts_with("GET /merchants?country=US"));
        requested.send(()).unwrap();
        respond.recv_timeout(Duration::from_secs(5)).unwrap();
        reply(
            &mut stream,
            json!({
                "result": [{
                    "id": "fixture-amazon",
                    "name": "Amazon",
                    "currency": "USD",
                    "enabled": true,
                    "denominationType": "min-max",
                    "denominations": ["5.00", "2000.00"],
                }],
            }),
        );
    });
    let state = demo.state();
    let merchants = tauri::async_runtime::block_on(async {
        tokio::select! {
            result = ctx_merchants(&state) => result,
            () = async {
                request_seen.await.unwrap();
                let _reader = state.session_slot().await;
                resume.send(()).unwrap();
                std::future::pending().await
            } => unreachable!("the other reader holds the slot until the catalog returns"),
        }
    });
    server.join().unwrap();
    assert_eq!(merchants.unwrap()[0].name, "Amazon");
}

#[test]
fn switching_networks_clears_sessions_when_returning_to_mainnet() {
    const CHANGED: &str = "The wallet network changed.";
    let root = dw_testutil::private_tempdir();
    let demo = launch(root.path());
    demo.ok("create_vault", json!({ "passphrase": null }));
    let wallet = create_wallet(&demo);
    let unloaded = create_wallet(&demo);
    let (base, listener, server) =
        responses(&["mainnet@example.invalid", "offline-wallet@example.invalid"]);
    drop(listener);
    connect(&demo, &base);
    sign_in(&demo, &wallet, "mainnet@example.invalid");
    sign_in(&demo, &unloaded, "offline-wallet@example.invalid");
    server.join().unwrap();
    demo.ok(
        "set_load_on_startup",
        json!({ "walletId": unloaded, "loadOnStartup": false }),
    );
    demo.ok("unload_wallet", json!({ "walletId": unloaded }));

    let state = demo.state();
    let old = tauri::async_runtime::block_on(state.session()).unwrap();
    demo.ok("switch_network", json!({ "network": "testnet" }));
    for check in [check_active, check_ctx_enabled, check_bitrefill_enabled] {
        let error = check(&state, &old).unwrap_err();
        assert!(
            error.message == CHANGED || error.code == ErrorCode::Engine(EngineCode::NetworkNotOpen),
            "{error}"
        );
    }
    demo.ok("switch_network", json!({ "network": "mainnet" }));
    assert_ne!(check_active(&state, &old).unwrap_err().message, CHANGED);
    demo.ok("load_wallet", json!({ "walletId": unloaded }));
    for wallet in [wallet, unloaded] {
        let piggy = account(&demo, &wallet, "gift_card_account");
        assert_eq!(piggy["kind"], "canSignIn");
        assert_eq!(piggy["autoResume"], false);
        assert_eq!(
            account(&demo, &wallet, "ctx_gift_card_account")["kind"],
            "signedOut"
        );
        assert_eq!(
            account(&demo, &wallet, "bitrefill_gift_card_account")["kind"],
            "guest"
        );
    }
}

#[test]
fn copied_provider_sessions_are_discarded_without_exposing_the_other_wallet() {
    let root = dw_testutil::private_tempdir();
    let demo = launch(root.path());
    demo.ok("create_vault", json!({ "passphrase": null }));
    let a = create_wallet(&demo);
    let b = create_wallet(&demo);
    let (base, listener, server) = responses(&["sealed@example.invalid"]);
    drop(listener);
    connect(&demo, &base);
    sign_in(&demo, &a, "sealed@example.invalid");
    server.join().unwrap();

    let state = demo.state();
    tauri::async_runtime::block_on(async {
        let session = state.session().await.unwrap();
        let a = parse_wallet_id(&a).unwrap();
        let b = parse_wallet_id(&b).unwrap();
        let rows = session.gift_card_rows(a).await.unwrap();
        let auth: Vec<_> = rows
            .into_iter()
            .filter(|(key, _)| key.starts_with("giftcards.session."))
            .map(|(key, value)| {
                assert!(!value.contains("sealed@example.invalid"));
                assert!(!value.contains("piggy-sealed"));
                assert!(!value.contains("bitrefill-sealed"));
                assert!(!value.contains("ctx-access"));
                (b, key, Some(value))
            })
            .collect();
        assert_eq!(auth.len(), 3);
        session.write_gift_card_rows(auth).await.unwrap();
    });
    for (command, kind) in ACCOUNT_COMMANDS
        .into_iter()
        .zip(["signedOut", "signedOut", "guest"])
    {
        assert_eq!(account(&demo, &b, command)["kind"], kind);
    }
    assert_signed_in(&demo, &a, "sealed@example.invalid");

    tauri::async_runtime::block_on(async {
        let session = state.session().await.unwrap();
        let rows = session
            .gift_card_rows(parse_wallet_id(&b).unwrap())
            .await
            .unwrap();
        assert!(
            !rows
                .iter()
                .any(|(key, _)| key.starts_with("giftcards.session."))
        );
    });
}

#[test]
fn piggycards_renews_a_rejected_access_token_for_the_same_wallet() {
    let root = dw_testutil::private_tempdir();
    let demo = launch(root.path());
    demo.ok("create_vault", json!({ "passphrase": null }));
    let wallet = create_wallet(&demo);
    let email = "renewal@example.invalid";
    let (base, listener, sign_in_server) = responses(&["renewal@example.invalid"]);
    connect(&demo, &base);
    sign_in(&demo, &wallet, email);
    sign_in_server.join().unwrap();

    let server = thread::spawn(move || {
        let mut stale = accept(&listener);
        let (request, _) = read_request(&mut stale);
        assert!(request.starts_with("GET /brands/US "));
        write!(
            stale,
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut login = accept(&listener);
        let (request, body) = read_request(&mut login);
        assert!(request.starts_with("POST /login "));
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["userId"],
            email
        );
        reply(
            &mut login,
            json!({ "access_token": "renewed-fixture", "expires_in": 3600 }),
        );
        let mut fresh = accept(&listener);
        let (request, _) = read_request(&mut fresh);
        assert!(request.starts_with("GET /brands/US "));
        reply(
            &mut fresh,
            json!([{ "id": "fixture", "name": "Fixture Market" }]),
        );
    });

    assert_eq!(
        demo.ok("gift_card_brands", json!({ "walletId": wallet }))[0]["name"],
        "Fixture Market"
    );
    server.join().unwrap();
    assert_signed_in(&demo, &wallet, email);
}
