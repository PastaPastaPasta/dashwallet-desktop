use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::thread;

use reqwest::Url;
use serde_json::json;

use super::*;
use crate::ipc_tests::Demo;

const EMAIL: &str = "buyer@example.com";
/// A regtest address, for the demo session's network.
const REGTEST_ADDR: &str = "yMsgnH1xKGa85n4bq2imrZbG2KgrmGttAV";
const ORDER_ID: &str = "0b8f4a52-1c7e-4e0a-9c6e-3a1d0f5b7e20";
const MERCHANT: &str = "6f1c0a52-3d1b-4c1e-9a77-0c2f4f6d9e11-fixed";
const PAID_TXID: &str = "abababababababababababababababababababababababababababababababab";

struct Seen {
    line: String,
    headers: Vec<String>,
    body: String,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        let prefix = format!("{}:", name.to_ascii_lowercase());
        self.headers
            .iter()
            .find(|h| h.to_ascii_lowercase().starts_with(&prefix))
            .map(|h| h[prefix.len()..].trim())
    }

    fn json(&self) -> serde_json::Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

/// Serves `responses` in order, one connection each, and returns what it saw.
fn mock(responses: Vec<(u16, String)>) -> (Url, thread::JoinHandle<Vec<Seen>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = thread::spawn(move || {
        let mut seen = Vec::new();
        for (status, body) in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut headers = Vec::new();
            let mut length = 0;
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
                if let Some(v) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = v.trim().parse().unwrap();
                }
                headers.push(header.trim_end().to_owned());
            }
            let mut request_body = vec![0; length];
            reader.read_exact(&mut request_body).unwrap();
            let body = if let Some(extra) = body.strip_prefix(ECHO) {
                let asked: serde_json::Value = serde_json::from_slice(&request_body).unwrap();
                let mut fields: serde_json::Value = serde_json::from_str(if extra.is_empty() { "{}" } else { extra }).unwrap();
                fields["refundAddress"] = asked["refundAddress"].clone();
                order_json("unpaid", fields)
            } else {
                body
            };
            seen.push(Seen {
                line: line.trim_end().to_owned(),
                headers,
                body: String::from_utf8(request_body).unwrap(),
            });
            write!(
                stream,
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
        seen
    });
    (url, server)
}

/// A mock answer: the created order, naming the refund address it was asked for.
const ECHO: &str = "ECHO";

fn mock_echo_refund() -> (Url, thread::JoinHandle<Vec<Seen>>) {
    mock(vec![(200, ECHO.into())])
}

fn receive_address(demo: &Demo, wallet: WalletId) -> String {
    let state = demo.state();
    block(async {
        let (session, _) = state.session_and_epoch().await.unwrap();
        session.current_receive_address(wallet).await.unwrap().address
    })
}

fn uri() -> String {
    format!("dash:{REGTEST_ADDR}?amount=0.12345678")
}

fn order_json(status: &str, extra: serde_json::Value) -> String {
    let mut order = json!({
        "id": ORDER_ID,
        "status": status,
        "paymentCryptoAmount": "0.12345678",
        "paymentFiatAmount": "23.75",
        "paymentFiatCurrency": "USD",
        "savings": 500,
        "paymentUrls": { "DASH.DASH": uri() },
        "expiresAt": "2099-01-01T00:00:00Z",
    });
    order.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    order.to_string()
}

fn ok(body: String) -> (u16, String) {
    (200, body)
}

fn block<T>(future: impl std::future::Future<Output = T>) -> T {
    tauri::async_runtime::block_on(future)
}

/// A wallet with CardsRelay on for its network and signed in with a live
/// access token. With `order`, it also holds one unpaid order whose quote
/// is open.
fn wallet(base: Url, order: bool) -> (Demo, WalletId, [u8; 32]) {
    wallet_with(base, order, now())
}

fn wallet_with(base: Url, order: bool, created_at: u64) -> (Demo, WalletId, [u8; 32]) {
    let demo = Demo::new();
    demo.open();
    demo.ok("create_vault", json!({ "passphrase": null }));
    let created = demo.ok("create_wallet", json!({ "wordCount": 12 }));
    let wallet: WalletId = created["walletId"].as_str().unwrap().parse().unwrap();
    let state = demo.state();
    assert!(state.gift_cards.cardsrelay_test.set(CardsRelay::at(base)).is_ok());
    let key = cardsrelay_invoice_key(ORDER_ID);
    block(async {
        let (session, _) = state.session_and_epoch().await.unwrap();
        let mut ui = settings::read(&state.data_root);
        ui.cardsrelay_gift_cards_networks.push(session.network().dir_name());
        settings::write(&state.data_root, &ui).unwrap();
        let context = CardsRelayContext::open_wallet(&state, wallet).await.unwrap();
        let pair = TokenPair {
            access_token: Zeroizing::new("access".into()),
            refresh_token: Zeroizing::new("refresh".into()),
        };
        context.save_tokens(EMAIL, &pair).await.unwrap();
        if order {
            let network = session.network().core_network();
            let stored = StoredOrder {
                view: CardsRelayOrder {
                    id: ORDER_ID.into(),
                    merchant_id: MERCHANT.into(),
                    merchant_name: "Mock Number".into(),
                    cents: 2500,
                    payment_cents: Some(2375),
                    discount_bps: Some(500),
                    status: CardsRelayOrderStatus::Unpaid,
                    reason: None,
                    invoice: Some(GiftInvoice::parse(&uri(), network).unwrap()),
                    txid: None,
                    payment_unknown: false,
                    refund_address: None,
                    created_at,
                    expires_at: created_at + 1800,
                },
                email: EMAIL.into(),
            };
            context.save_order(&stored).await.unwrap();
        }
    });
    if order {
        state.gift_cards.start_quote_for(key, 1740);
    }
    (demo, wallet, key)
}

fn expire_access(demo: &Demo, wallet: WalletId) {
    let state = demo.state();
    block(async {
        let context = CardsRelayContext::open_wallet(&state, wallet).await.unwrap();
        let mut saved = context.signed_in_session().await.unwrap();
        saved.access = None;
        context.write_session(Some(&saved)).await.unwrap();
    });
}

fn stored_refresh(demo: &Demo, wallet: WalletId) -> Option<String> {
    let state = demo.state();
    block(async {
        let context = CardsRelayContext::open_wallet(&state, wallet).await.unwrap();
        context.read_session().await.unwrap().map(|s| s.refresh.to_string())
    })
}

fn record_payment(demo: &Demo, key: [u8; 32]) {
    let (session, _) = block(demo.state().session_and_epoch()).unwrap();
    dw_engine::test_support::bind_invoice_payment(&session, key, PAID_TXID);
}

#[test]
fn a_purchase_names_the_refund_address_and_keeps_the_order() {
    let (base, server) = mock_echo_refund();
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    let receive = receive_address(&demo, wallet);
    let order = block(cardsrelay_purchase(&state, &wallet.to_string(), MERCHANT.into(), "Mock Number".into(), 2500))
        .unwrap();
    assert_eq!(order.id, ORDER_ID);
    assert_eq!(order.payment_cents, Some(2375));
    assert_eq!(order.discount_bps, Some(500));
    assert_eq!(order.refund_address.as_deref(), Some(receive.as_str()));
    assert!(order.expires_at > order.created_at + 1700, "the 30-minute window, less a minute");
    let seen = server.join().unwrap();
    assert_eq!(seen[0].line, "POST /gift-cards HTTP/1.1");
    assert_eq!(seen[0].header("x-client-id"), Some("dcg_desktop"));
    assert_eq!(seen[0].header("authorization"), Some("Bearer access"));
    assert_eq!(seen[0].header("idempotency-key").map(str::len), Some(32));
    let body = seen[0].json();
    assert_eq!(body["merchantId"], MERCHANT);
    assert_eq!(body["fiatAmount"], "25.00");
    assert_eq!(body["fiatCurrency"], "USD");
    assert_eq!(body["cryptoCurrency"], "DASH");
    assert_eq!(body["refundAddress"], receive.as_str());
    let listed = block(cardsrelay_orders(&state, &wallet.to_string())).unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].invoice.is_some(), "the quote is open");
}

#[test]
fn a_purchase_retries_a_lost_answer_with_the_same_key() {
    let (base, server) = mock(vec![
        (503, json!({ "code": "SERVICE_UNAVAILABLE" }).to_string()),
        (409, json!({ "code": "REQUEST_IN_PROGRESS", "retryAfter": 1 }).to_string()),
        (200, ECHO.into()),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    block(cardsrelay_purchase(&state, &wallet.to_string(), MERCHANT.into(), "Mock".into(), 1000)).unwrap();
    let seen = server.join().unwrap();
    let keys: Vec<_> = seen.iter().map(|s| s.header("idempotency-key").unwrap().to_owned()).collect();
    assert_eq!(keys.len(), 3);
    assert!(keys.iter().all(|k| *k == keys[0]), "{keys:?}");
}

#[test]
fn a_purchase_refuses_an_order_that_is_not_what_was_asked() {
    let (base, _server) = mock(vec![
        ok(order_json("unpaid", json!({ "refundAddress": REGTEST_ADDR }))),
        ok(order_json("unpaid", json!({}))),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    for case in ["another refund address", "no refund address"] {
        let err = block(cardsrelay_purchase(&state, &wallet.to_string(), MERCHANT.into(), "Mock".into(), 1000))
            .err()
            .unwrap();
        assert!(err.message.contains("differs"), "{case}: {}", err.message);
    }
    assert!(block(cardsrelay_orders(&state, &wallet.to_string())).unwrap().is_empty());
}

#[test]
fn a_refresh_stores_the_rotated_token_before_using_it() {
    let (base, server) = mock(vec![
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
        ok(order_json("unpaid", json!({}))),
        ok(order_json("unpaid", json!({}))),
    ]);
    let (demo, wallet, _) = wallet(base, true);
    expire_access(&demo, wallet);
    let state = demo.state();
    block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    assert_eq!(stored_refresh(&demo, wallet).as_deref(), Some("refresh-2"));
    block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    let seen = server.join().unwrap();
    assert_eq!(seen[0].line, "POST /refresh-token HTTP/1.1");
    assert_eq!(seen[0].json()["refreshToken"], "refresh");
    assert_eq!(seen[1].header("authorization"), Some("Bearer access-2"));
    assert_eq!(seen[2].header("authorization"), Some("Bearer access-2"), "the new access token is reused");
}

#[test]
fn a_lost_refresh_is_retried_once_with_the_same_token() {
    let (base, server) = mock(vec![
        (503, json!({ "code": "SERVICE_UNAVAILABLE" }).to_string()),
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    expire_access(&demo, wallet);
    let state = demo.state();
    let account = block(cardsrelay_account(&state, &wallet.to_string())).unwrap();
    assert!(matches!(account, CardsRelayAccount::SignedIn { .. }));
    let seen = server.join().unwrap();
    assert_eq!(seen.len(), 2);
    assert!(seen.iter().all(|s| s.json()["refreshToken"] == "refresh"));
}

#[test]
fn an_outage_keeps_the_session_and_a_refusal_ends_it() {
    let (base, server) = mock(vec![
        (503, json!({ "code": "SERVICE_UNAVAILABLE" }).to_string()),
        (503, json!({ "code": "SERVICE_UNAVAILABLE" }).to_string()),
        (401, json!({ "code": "AUTH_INVALID" }).to_string()),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    expire_access(&demo, wallet);
    let state = demo.state();
    let account = block(cardsrelay_account(&state, &wallet.to_string())).unwrap();
    assert!(matches!(account, CardsRelayAccount::CanSignIn { .. }));
    assert_eq!(stored_refresh(&demo, wallet).as_deref(), Some("refresh"));
    let account = block(cardsrelay_account(&state, &wallet.to_string())).unwrap();
    assert!(matches!(account, CardsRelayAccount::SignedOut));
    assert_eq!(stored_refresh(&demo, wallet), None);
    assert_eq!(server.join().unwrap().len(), 3);
}

#[test]
fn a_refused_access_token_is_renewed_once() {
    let (base, server) = mock(vec![
        (401, json!({ "code": "AUTH_INVALID" }).to_string()),
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
        ok(order_json("paid", json!({}))),
    ]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    let details = block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    assert!(matches!(details.order.status, CardsRelayOrderStatus::Paid));
    let seen = server.join().unwrap();
    assert_eq!(seen[2].header("authorization"), Some("Bearer access-2"));
}

#[test]
fn a_prepare_rereads_the_order_and_refuses_unless_it_awaits_that_payment() {
    let other = format!("dash:{REGTEST_ADDR}?amount=0.2");
    let (base, server) = mock(vec![
        ok(order_json("unpaid", json!({}))),
        ok(order_json("paid", json!({}))),
        ok(order_json("unpaid", json!({ "paymentUrls": { "DASH.DASH": other } }))),
    ]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    let prepare = || {
        let draft = block(cardsrelay_draft(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
        block(super::super::check_before_prepare(&state, draft))
    };
    let (address, duffs, _) = prepare().unwrap().expect("a CardsRelay draft is checked");
    assert_eq!((address.as_str(), duffs), (REGTEST_ADDR, 12_345_678));
    let paid = prepare().unwrap_err();
    assert!(paid.message.contains("no longer awaiting"), "{}", paid.message);
    let changed = prepare().unwrap_err();
    assert!(changed.message.contains("invoice changed"), "{}", changed.message);
    assert_eq!(server.join().unwrap().len(), 3);
}

#[test]
fn a_paid_order_stays_until_cardsrelay_owes_nothing() {
    let (base, server) = mock(vec![
        ok(order_json("rejected", json!({ "reason": "QUOTE_EXPIRED" }))),
        ok(order_json("rejected", json!({ "reason": "REFUND_PENDING" }))),
        ok(order_json("fulfilled", json!({ "partialRefund": { "cardsRefunded": 1, "status": "REFUND_PENDING" } }))),
        ok(order_json("paid", json!({}))),
        ok(order_json("rejected", json!({ "reason": "REFUNDED" }))),
    ]);
    let (demo, wallet, key) = wallet(base, true);
    record_payment(&demo, key);
    let state = demo.state();
    let delete = || block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into()));
    for case in ["expired, may be paid late", "refund due", "partial refund due", "card being issued"] {
        let err = delete().unwrap_err();
        assert!(err.message.contains("payment was recorded"), "{case}: {}", err.message);
    }
    delete().unwrap();
    assert!(block(cardsrelay_orders(&state, &wallet.to_string())).unwrap().is_empty());
    assert_eq!(server.join().unwrap().len(), 5);
}

#[test]
fn an_unpaid_order_is_deleted_once_cardsrelay_reads_it_unpaid() {
    let (base, server) = mock(vec![ok(order_json("unpaid", json!({})))]);
    let (demo, unpaid, _) = wallet(base, true);
    block(cardsrelay_delete_order(&demo.state(), &unpaid.to_string(), ORDER_ID.into())).unwrap();
    assert_eq!(server.join().unwrap().len(), 1);
    for live in [
        order_json("paid", json!({})),
        order_json("fulfilled", json!({ "partialRefund": { "cardsRefunded": 1, "status": "REFUND_PENDING" } })),
        order_json("rejected", json!({ "reason": "UNDERPAID" })),
        order_json("rejected", json!({ "reason": "REFUND_PENDING" })),
        order_json("rejected", json!({ "reason": "MANUAL_REVIEW" })),
    ] {
        let (base, server) = mock(vec![ok(live.clone()), ok(live.clone())]);
        let (demo, wallet, _) = wallet(base, true);
        let state = demo.state();
        let delete = || block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into()));
        assert!(delete().unwrap_err().message.contains("updated this order"), "{live}");
        let err = delete().unwrap_err();
        assert!(err.message.contains("received a payment"), "{live}: {}", err.message);
        assert_eq!(server.join().unwrap().len(), 2, "{live}");
    }
}

#[test]
fn an_order_in_a_status_the_wallet_does_not_know_stays() {
    let (base, server) = mock(vec![ok(order_json("on_hold", json!({})))]);
    let (demo, wallet, _) = wallet(base, true);
    let err = block(cardsrelay_delete_order(&demo.state(), &wallet.to_string(), ORDER_ID.into())).unwrap_err();
    assert!(err.message.contains("doesn't know"), "{}", err.message);
    assert_eq!(server.join().unwrap().len(), 1);
}

#[test]
fn an_order_cardsrelay_cannot_read_stays() {
    let (base, server) = mock(vec![(503, "{}".into())]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    assert!(block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into())).is_err());
    assert_eq!(block(cardsrelay_orders(&state, &wallet.to_string())).unwrap().len(), 1);
    server.join().unwrap();
}

#[test]
fn details_show_cards_and_refunds_cleaned() {
    let refund_txid = "3F2A".repeat(16);
    let (base, server) = mock(vec![ok(order_json(
        "fulfilled",
        json!({
            "cards": [
                { "redeemType": "barcode", "number": "TEST-6A3A\u{7}", "pin": "4821",
                  "barcodeValue": "1234567890123456", "barcodeFormat": "CODE128",
                  "barcodeUrl": "https://example.com/sample.png" },
                { "redeemType": "url", "number": "TEST-0C51", "redeemUrl": "https://redeem.example.com/c/1",
                  "redeemUrlChallenge": "9034", "barcodeFormat": "qr" },
                { "redeemType": "number", "number": "x", "barcodeValue": "abc", "barcodeFormat": "aztec",
                  "redeemUrl": "http://insecure.example.com/" },
            ],
            "partialRefund": { "cardsRefunded": 1, "status": "REFUNDED", "txId": refund_txid,
                               "cryptoAmount": "0.1499", "address": REGTEST_ADDR, "sentAt": "2026-12-05T10:00:00Z" },
        }),
    ))]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    let details = block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    assert!(details.finished);
    assert!(!details.invoice_verifiable, "a fulfilled order awaits no payment");
    let [barcode, url, other] = details.cards.as_slice() else { panic!("three cards") };
    let control = card_view(
        &serde_json::from_value(json!({ "barcodeValue": "AB\t1", "barcodeFormat": "code128" })).unwrap(),
    );
    assert_eq!(barcode.number.as_deref(), Some("TEST-6A3A"));
    assert_eq!(barcode.barcode_format.as_deref(), Some("code128"));
    assert_eq!(barcode.barcode_value.as_deref(), Some("1234567890123456"));
    assert_eq!(url.redeem_host.as_deref(), Some("redeem.example.com"));
    assert_eq!(url.redeem_challenge.as_deref(), Some("9034"));
    assert_eq!(url.barcode_format, None, "no value, nothing to draw");
    assert_eq!(other.barcode_format, None, "an unknown format shows as text");
    assert_eq!(control.barcode_value.as_deref(), Some("AB1"));
    assert_eq!(control.barcode_format, None, "a value the wallet cleaned is not drawn");
    assert_eq!(other.redeem_host, None, "only an HTTPS page opens");
    let partial = details.partial_refund.unwrap();
    assert!(partial.sent);
    assert_eq!(partial.cards, Some(1));
    assert_eq!(partial.duffs, Some(14_990_000));
    assert_eq!(partial.txid.as_deref(), Some("3f2a".repeat(16).as_str()));
    server.join().unwrap();
}

#[test]
fn a_late_paid_order_reaches_the_list() {
    let (base, server) = mock(vec![ok(order_json("paid", json!({})))]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    let orders = block(cardsrelay_orders(&state, &wallet.to_string())).unwrap();
    assert!(matches!(orders[0].status, CardsRelayOrderStatus::Paid));
    server.join().unwrap();
}

#[test]
fn only_a_cardsrelay_draft_key_reaches_the_cardsrelay_check() {
    let (base, _server) = mock(Vec::new());
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    let (session, epoch) = block(state.session_and_epoch()).unwrap();
    let untagged = cardsrelay_invoice_key("not-a-cardsrelay-draft");
    let draft = state
        .sends
        .insert_send_draft(epoch, session.new_tx_draft(wallet).unwrap(), Some(untagged))
        .unwrap();
    let err = block(super::super::check_before_prepare(&state, draft)).unwrap_err();
    assert!(!err.message.contains("CardsRelay"), "reached the CardsRelay check: {}", err.message);
    state.gift_cards.mark_cardsrelay_key(untagged, |_| false);
    let err = block(super::super::check_before_prepare(&state, draft)).unwrap_err();
    assert!(err.message.contains("CardsRelay"), "skipped the CardsRelay check: {}", err.message);
}

#[test]
fn cardsrelay_is_off_until_turned_on_for_the_network() {
    let demo = Demo::new();
    demo.open();
    demo.ok("create_vault", json!({ "passphrase": null }));
    let state = demo.state();
    let (session, _) = block(state.session_and_epoch()).unwrap();
    let err = check_cardsrelay_enabled(&state, &session).unwrap_err();
    assert!(err.message.contains("mainnet and testnet only"), "{}", err.message);
    assert_eq!(base_url(&DashNetwork::Testnet), Some(cardsrelay::STAGING));
    assert_eq!(base_url(&DashNetwork::Mainnet), Some(cardsrelay::PRODUCTION));
    assert!(settings::UiSettings::default().cardsrelay_gift_cards_networks == vec!["testnet".to_owned()]);
}

#[test]
fn merchant_amounts_skip_sold_out_values_and_never_overstate_the_saving() {
    let fixed: cardsrelay::MerchantDetails = serde_json::from_value(json!({
        "id": MERCHANT, "enabled": true, "denominationsType": "fixed",
        "denominations": ["10", "25", "50", "100", "5000"],
        "savingsPercentage": 450,
        "savingsByDenomination": { "10": 500, "25": 520, "100": 450, "5000": 100 },
        "stock": { "10": 3, "25": 2, "50": 0, "100": 3, "5000": 3 },
    }))
    .unwrap();
    let m = merchant_of(&fixed, "Mock Number".into());
    assert_eq!(m.values, vec![1000, 2500, 10000]);
    assert_eq!(m.discount_bps, 450);
    assert!(!m.range);
    let range: cardsrelay::MerchantDetails = serde_json::from_value(json!({
        "id": "x-range", "enabled": true, "denominationsType": "range",
        "denominations": ["5", "200"],
        "savingsByRange": [{ "min": "5", "max": "52.5", "bps": 500 }, { "min": "52.5", "max": "200", "bps": -150 }],
    }))
    .unwrap();
    let m = merchant_of(&range, "Mock Url".into());
    assert_eq!((m.min, m.max), (Some(500), Some(20000)));
    assert_eq!(m.discount_bps, -150, "a premium band shows as a premium");
    assert!(m.values.is_empty());
}

#[test]
fn a_refused_token_after_a_refresh_renews_with_the_rotated_token() {
    let (base, server) = mock(vec![
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
        (401, json!({ "code": "AUTH_INVALID" }).to_string()),
        ok(json!({ "accessToken": "access-3", "refreshToken": "refresh-3" }).to_string()),
        ok(order_json("paid", json!({}))),
    ]);
    let (demo, wallet, _) = wallet(base, true);
    expire_access(&demo, wallet);
    let state = demo.state();
    block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    let seen = server.join().unwrap();
    assert_eq!(seen[0].json()["refreshToken"], "refresh");
    assert_eq!(seen[2].json()["refreshToken"], "refresh-2", "the spent token is never presented again");
    assert_eq!(seen[3].header("authorization"), Some("Bearer access-3"));
    assert_eq!(stored_refresh(&demo, wallet).as_deref(), Some("refresh-3"));
}

#[test]
fn an_unreadable_refresh_answer_is_retried_once() {
    let (base, server) = mock(vec![
        ok("not json".into()),
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    expire_access(&demo, wallet);
    let account = block(cardsrelay_account(&demo.state(), &wallet.to_string())).unwrap();
    assert!(matches!(account, CardsRelayAccount::SignedIn { .. }));
    assert_eq!(server.join().unwrap().len(), 2);
}

#[test]
fn an_expired_order_cardsrelay_still_reads_so_a_week_on_can_be_deleted() {
    let (base, server) = mock(vec![ok(order_json("rejected", json!({ "reason": "QUOTE_EXPIRED" })))]);
    let (demo, wallet, key) = wallet_with(base, true, now() - SETTLED_SECS - 60);
    record_payment(&demo, key);
    block(cardsrelay_delete_order(&demo.state(), &wallet.to_string(), ORDER_ID.into())).unwrap();
    assert_eq!(server.join().unwrap().len(), 1);
    for reason in ["REFUND_PENDING", "UNDERPAID", "MANUAL_REVIEW"] {
        let old: OrderResponse = serde_json::from_str(&order_json("rejected", json!({ "reason": reason }))).unwrap();
        assert!(!old.finished(1), "{reason} keeps the order however old");
    }
}

#[test]
fn another_accounts_order_says_whose_it_is() {
    let (base, server) = mock(Vec::new());
    let (demo, wallet, key) = wallet(base, true);
    let state = demo.state();
    block(async {
        let context = CardsRelayContext::open_wallet(&state, wallet).await.unwrap();
        let pair = TokenPair {
            access_token: Zeroizing::new("other".into()),
            refresh_token: Zeroizing::new("other".into()),
        };
        context.save_tokens("other@example.com", &pair).await.unwrap();
    });
    let err = block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).err().unwrap();
    assert!(err.message.contains(EMAIL), "{}", err.message);
    record_payment(&demo, key);
    let err = block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into())).err().unwrap();
    assert!(err.message.contains(EMAIL), "a paid order names its account: {}", err.message);
    assert!(server.join().unwrap().is_empty(), "nothing is asked as the wrong account");
}

#[test]
fn a_range_above_the_card_limit_is_capped_not_dropped() {
    let range: cardsrelay::MerchantDetails = serde_json::from_value(json!({
        "id": "x-range", "enabled": true, "denominationsType": "range",
        "denominations": ["5", "5000"], "savingsByRange": null, "stock": null,
    }))
    .unwrap();
    let m = merchant_of(&range, "Big".into());
    assert_eq!((m.min, m.max), (Some(500), Some(cardsrelay::MAX_CENTS)));
}

#[test]
fn an_overlong_card_value_is_left_out_not_cut() {
    let long = "9".repeat(MAX_TEXT + 1);
    assert_eq!(clean_text(Some(&long)), None);
    assert_eq!(clean_text(Some(" 1234 ")).as_deref(), Some("1234"));
}

#[test]
fn an_unreadable_catalogue_entry_is_skipped() {
    let catalog = json!([
        { "id": "a-fixed", "name": "Good", "enabled": true, "currency": "USD", "savingsPercentage": 70 },
        { "id": 7, "name": "Bad" },
        { "id": "c-fixed", "name": null, "enabled": null, "savingsPercentage": 70 },
        { "id": "d-fixed", "name": "N".repeat(MAX_TEXT + 1), "enabled": true, "currency": "USD" },
    ]);
    let (base, server) = mock(vec![ok(catalog.to_string())]);
    let (demo, _wallet, _) = wallet(base, false);
    let merchants = block(cardsrelay_merchants(&demo.state())).unwrap();
    assert_eq!(merchants.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["a-fixed"]);
    server.join().unwrap();
}

#[test]
fn a_purchase_needs_cardsrelay_to_say_usd() {
    let (base, _server) = mock(vec![(200, format!("{ECHO}{}", json!({ "paymentFiatCurrency": null })))]);
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    let err = block(cardsrelay_purchase(&state, &wallet.to_string(), MERCHANT.into(), "Mock".into(), 1000))
        .err()
        .unwrap();
    assert!(err.message.contains("differs"), "{}", err.message);
}

#[test]
fn a_quote_already_at_its_margin_is_not_payable() {
    let soon = time::OffsetDateTime::now_utc() + time::Duration::seconds(10);
    let at = soon.format(&time::format_description::well_known::Rfc3339).unwrap();
    let (base, _server) = mock(vec![(200, format!("{ECHO}{}", json!({ "expiresAt": at })))]);
    let (demo, wallet, _) = wallet(base, false);
    let state = demo.state();
    let order = block(cardsrelay_purchase(&state, &wallet.to_string(), MERCHANT.into(), "Mock".into(), 1000)).unwrap();
    assert_eq!(order.expires_at, order.created_at, "no time left after the margin");
    let err = block(cardsrelay_draft(&state, &wallet.to_string(), order.id.clone())).err().unwrap();
    assert!(err.message.contains("expired"), "{}", err.message);
}

#[test]
fn a_refresh_answer_with_a_blank_token_is_retried_once() {
    let (base, server) = mock(vec![
        ok(json!({ "accessToken": "", "refreshToken": "refresh-2" }).to_string()),
        ok(json!({ "accessToken": "access-2", "refreshToken": "refresh-2" }).to_string()),
    ]);
    let (demo, wallet, _) = wallet(base, false);
    expire_access(&demo, wallet);
    let account = block(cardsrelay_account(&demo.state(), &wallet.to_string())).unwrap();
    assert!(matches!(account, CardsRelayAccount::SignedIn { .. }));
    assert_eq!(server.join().unwrap().len(), 2);
}

#[test]
fn an_order_cardsrelay_saw_paid_from_elsewhere_stays_until_it_is_finished() {
    let (base, server) = mock(vec![
        ok(order_json("paid", json!({}))),
        ok(order_json("paid", json!({}))),
        ok(order_json("fulfilled", json!({}))),
        ok(order_json("fulfilled", json!({}))),
    ]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    let delete = || block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into()));
    let err = delete().unwrap_err();
    assert!(err.message.contains("received a payment"), "{}", err.message);
    let err = delete().unwrap_err();
    assert!(err.message.contains("updated this order"), "a card not yet seen: {}", err.message);
    delete().unwrap();
    assert_eq!(server.join().unwrap().len(), 4);
}

#[test]
fn a_delete_shows_cardsrelay_s_new_read_first() {
    let (base, server) = mock(vec![ok(order_json("fulfilled", json!({}))), ok(order_json("fulfilled", json!({})))]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    let delete = || block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into()));
    let err = delete().unwrap_err();
    assert!(err.message.contains("updated this order"), "{}", err.message);
    let orders = block(cardsrelay_orders(&state, &wallet.to_string())).unwrap();
    assert!(matches!(orders[0].status, CardsRelayOrderStatus::Fulfilled), "the list shows the card");
    delete().unwrap();
    assert_eq!(server.join().unwrap().len(), 2);
}

#[test]
fn an_expired_order_goes_only_after_a_late_payment_could_arrive() {
    for (reason, age, deletes) in [
        ("QUOTE_EXPIRED", 0, false),
        ("QUOTE_EXPIRED", LATE_PAYMENT_SECS + 60, false),
        ("QUOTE_EXPIRED", QUOTE_SECS + LATE_PAYMENT_SECS + 60, true),
        ("CANCELLED", 0, true),
    ] {
        let live = order_json("rejected", json!({ "reason": reason }));
        let (base, server) = mock(vec![ok(live.clone()), ok(live)]);
        let (demo, wallet, _) = wallet_with(base, true, now() - age);
        let state = demo.state();
        let delete = || block(cardsrelay_delete_order(&state, &wallet.to_string(), ORDER_ID.into()));
        assert!(delete().unwrap_err().message.contains("updated this order"), "{reason}: the new read is shown first");
        match delete() {
            Ok(()) => assert!(deletes, "{reason} at {age}s"),
            Err(err) => {
                assert!(!deletes, "{reason} at {age}s: {}", err.message);
                assert!(err.message.contains("late payment"), "{}", err.message);
            }
        }
        assert_eq!(server.join().unwrap().len(), 2);
    }
}

#[test]
fn a_changed_refund_address_is_not_paid() {
    let network = dashcore::Network::Regtest;
    let invoice = GiftInvoice::parse(&uri(), network).unwrap();
    let read = |refund: Option<&str>| -> OrderResponse {
        serde_json::from_str(&order_json("unpaid", json!({ "refundAddress": refund }))).unwrap()
    };
    assert!(read(Some(REGTEST_ADDR)).verify_quote(&invoice, Some(REGTEST_ADDR), network).is_ok());
    assert!(read(None).verify_quote(&invoice, Some(REGTEST_ADDR), network).is_ok());
    let err = read(Some("yOther")).verify_quote(&invoice, Some(REGTEST_ADDR), network).unwrap_err();
    assert!(err.message.contains("refund address"), "{}", err.message);
}

#[test]
fn an_invoice_cardsrelay_adds_later_is_kept_while_the_quote_is_open() {
    let (base, server) = mock(vec![ok(order_json("unpaid", json!({})))]);
    let (demo, wallet, _) = wallet(base, true);
    let state = demo.state();
    block(async {
        let context = CardsRelayContext::open_wallet(&state, wallet).await.unwrap();
        let mut stored = context.stored_order(ORDER_ID).await.unwrap();
        stored.view.invoice = None;
        context.save_order(&stored).await.unwrap();
    });
    let details = block(cardsrelay_order_details(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    assert!(details.invoice_verifiable);
    assert_eq!(details.order.invoice.as_ref().map(GiftInvoice::duffs), Some(12_345_678));
    block(cardsrelay_draft(&state, &wallet.to_string(), ORDER_ID.into())).unwrap();
    server.join().unwrap();
}
