//! Offline CLI bridge used by `tools/walletconnect-test-dapp/scripts/interop-check.mjs`
//! to verify cryptographic, JWT, URI, and tag/TTL interoperability with Reown's
//! `@walletconnect/sign-client@2.26.1`, `@walletconnect/utils`, and
//! `@walletconnect/relay-auth`.

use std::io::Read as _;

use dw_walletconnect::crypto::{
    RelayAuthKey, decode_hex_32, decrypt_type0, decrypt_type1, derive_sym_key, encrypt_type0,
    encrypt_type1, topic_from_sym_key, verify_relay_jwt,
};
use dw_walletconnect::protocol::{
    TAG_PAIRING_DELETE, TAG_PAIRING_DELETE_RESP, TAG_PAIRING_PING, TAG_PAIRING_PING_RESP,
    TAG_SESSION_DELETE, TAG_SESSION_DELETE_RESP, TAG_SESSION_PING, TAG_SESSION_PING_RESP,
    TAG_SESSION_PROPOSE, TAG_SESSION_PROPOSE_AUTO_REJECT, TAG_SESSION_PROPOSE_REJECT,
    TAG_SESSION_PROPOSE_RESP, TAG_SESSION_REQUEST, TAG_SESSION_REQUEST_RESP, TAG_SESSION_SETTLE,
    TAG_SESSION_SETTLE_RESP, TTL_PAIRING_DELETE, TTL_PAIRING_PING, TTL_PROPOSE, TTL_REQUEST,
    TTL_SESSION_DELETE, TTL_SESSION_PING, TTL_SETTLE,
};
use dw_walletconnect::uri::PairingUri;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    alice_private_key: String,
    bob_private_key: String,
    bob_public_key: String,
    js_env0: String,
    js_env1: String,
    js_jwt: String,
    js_uri: String,
    aud: String,
    now_secs: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    sym_key: String,
    topic: String,
    decrypted_js_env0: String,
    decrypted_js_env1: String,
    rust_plain0: String,
    rust_env0: String,
    rust_plain1: String,
    rust_env1: String,
    js_jwt_valid: bool,
    rust_jwt: String,
    parsed_uri_topic: String,
    parsed_uri_sym_key: String,
    rust_uri: String,
    rpc_opts: serde_json::Value,
}

fn main() {
    let mut stdin = String::new();
    std::io::stdin().read_to_string(&mut stdin).unwrap();
    let input: Input = serde_json::from_str(&stdin).unwrap();

    let alice_sk = decode_hex_32(&input.alice_private_key).unwrap();
    let bob_sk = decode_hex_32(&input.bob_private_key).unwrap();
    let bob_pk = decode_hex_32(&input.bob_public_key).unwrap();

    let sym_key = derive_sym_key(&alice_sk, &bob_pk).unwrap();
    let topic = topic_from_sym_key(&sym_key);

    let decrypted_js_env0 =
        String::from_utf8(decrypt_type0(&sym_key, &input.js_env0).unwrap()).unwrap();
    let decrypted_js_env1 =
        String::from_utf8(decrypt_type1(&bob_sk, &input.js_env1).unwrap()).unwrap();

    let rust_plain0 = r#"{"id":10,"jsonrpc":"2.0","result":true}"#.to_owned();
    let rust_env0 = encrypt_type0(&sym_key, rust_plain0.as_bytes()).unwrap();

    let rust_plain1 = r#"{"id":11,"jsonrpc":"2.0","result":{"ok":true}}"#.to_owned();
    let rust_env1 = encrypt_type1(&alice_sk, &bob_pk, rust_plain1.as_bytes()).unwrap();

    let js_jwt_valid = verify_relay_jwt(&input.js_jwt, Some(&input.aud), input.now_secs).is_ok();
    let auth_key = RelayAuthKey::generate().unwrap();
    let rust_jwt = auth_key.sign_jwt(&input.aud, input.now_secs).unwrap();

    let parsed_uri = PairingUri::parse(&input.js_uri, input.now_secs).unwrap();
    let rust_uri = parsed_uri.to_uri_string().to_string();

    let rpc_opts = json!({
        "pairingDeleteReq": { "tag": TAG_PAIRING_DELETE, "ttl": TTL_PAIRING_DELETE },
        "pairingDeleteRes": { "tag": TAG_PAIRING_DELETE_RESP, "ttl": TTL_PAIRING_DELETE },
        "pairingPingReq": { "tag": TAG_PAIRING_PING, "ttl": TTL_PAIRING_PING },
        "pairingPingRes": { "tag": TAG_PAIRING_PING_RESP, "ttl": TTL_PAIRING_PING },
        "sessionProposeReq": { "tag": TAG_SESSION_PROPOSE, "ttl": TTL_PROPOSE },
        "sessionProposeRes": { "tag": TAG_SESSION_PROPOSE_RESP, "ttl": TTL_PROPOSE },
        "sessionProposeReject": { "tag": TAG_SESSION_PROPOSE_REJECT, "ttl": TTL_PROPOSE },
        "sessionProposeAutoReject": { "tag": TAG_SESSION_PROPOSE_AUTO_REJECT, "ttl": TTL_PROPOSE },
        "sessionSettleReq": { "tag": TAG_SESSION_SETTLE, "ttl": TTL_SETTLE },
        "sessionSettleRes": { "tag": TAG_SESSION_SETTLE_RESP, "ttl": TTL_SETTLE },
        "sessionRequestReq": { "tag": TAG_SESSION_REQUEST, "ttl": TTL_REQUEST },
        "sessionRequestRes": { "tag": TAG_SESSION_REQUEST_RESP, "ttl": TTL_REQUEST },
        "sessionDeleteReq": { "tag": TAG_SESSION_DELETE, "ttl": TTL_SESSION_DELETE },
        "sessionDeleteRes": { "tag": TAG_SESSION_DELETE_RESP, "ttl": TTL_SESSION_DELETE },
        "sessionPingReq": { "tag": TAG_SESSION_PING, "ttl": TTL_SESSION_PING },
        "sessionPingRes": { "tag": TAG_SESSION_PING_RESP, "ttl": TTL_SESSION_PING },
    });

    let out = Output {
        sym_key: hex::encode(&sym_key[..]),
        topic,
        decrypted_js_env0,
        decrypted_js_env1,
        rust_plain0,
        rust_env0,
        rust_plain1,
        rust_env1,
        js_jwt_valid,
        rust_jwt,
        parsed_uri_topic: parsed_uri.topic,
        parsed_uri_sym_key: hex::encode(&parsed_uri.sym_key[..]),
        rust_uri,
        rpc_opts,
    };
    println!("{}", serde_json::to_string(&out).unwrap());
}
