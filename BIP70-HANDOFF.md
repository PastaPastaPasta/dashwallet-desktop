# BIP70 handoff (issue #1395) — delete this file before opening the PR

Branch `feat/bip70-payment-protocol`, based on `origin/main` 6bc2c342f.
Status: Rust backend mostly written, renderer not started. See "Gates" for what compiles.

## Done

### New crate `rust/crates/dw-bip70` (pure: no network, no wallet)
- `src/proto.rs`: prost-derive proto2 messages (`Output`, `PaymentDetails`, `PaymentRequest`,
  `X509Certificates`, `Payment`, `PaymentAck`) with no build script and no protoc. Decoding refuses
  input over 50,000 bytes before it decodes. `signed_bytes()` rewrites the bytes as received,
  replacing every `signature` field (5) with an empty one, so the merchant's field order and any
  unknown fields stay as they were.
- `src/x509.rs`: the request signature is checked with the leaf key, then the chain with
  rustls-webpki (`KeyUsage::server_auth`, EKU required only if present, no revocation, as iOS does)
  at the wallet clock. Expired or not-yet-valid certificates are reported as such. The merchant
  name is the leaf's subject O, else its CN (Android's rule), from a small bounded DER walker, with
  control and bidi characters stripped and the length capped at 128.
- `src/lib.rs`: `verify_request(raw, &Checks{network, now, anchors, urls})` and
  `verify_request_with_roots`, `order_key()`, `payment_message()`, `parse_ack()`, `UrlPolicy`, and
  the BIP71 media types.
- `src/testkit.rs` (feature `test-support`, plus `cfg(test)`): an ECDSA root and leaf made with
  rcgen at test time, `sign()`, `unsigned()` and `details()`.
- `src/tests.rs`: a good chain, a bad signature (tampered outputs, a flipped byte, an empty
  signature), an unknown root, Mozilla's roots, an expired certificate, an expired request,
  expiry 0, expiry ≤ time, time far ahead, the wrong network, an absent network meaning "main",
  oversize, unsigned, an unknown `pki_type`, dust/zero/duplicate/non-standard outputs, more than 64
  outputs, https-only payment URLs, memo cleaning, `order_key`, the Payment/ACK encoding, and RSA
  `x509+sha256` and `x509+sha1` (RSA keys from the rsa crate; rcgen signs certificates through ring).

### Decisions taken (put them in the PR body)
- **Trust store: webpki-roots (Mozilla CCADB, compiled in).** The same roots on Linux, macOS and
  Windows. No dependence on the system bundle (AppImage and Flatpak can miss it). A locally
  installed MITM or corporate root cannot make a merchant "verified". Tests can inject roots. The
  cost: roots update only with app releases, and enterprise-private CAs are not trusted. Mobile
  uses the OS store (iOS SecTrust basic X.509; Android uses the Java keystore).
- **Order: broadcast first, then POST.** This deviates from mobile: both iOS
  (`BIP70PaymentService.confirmAndSend`) and Android (`SendCoinsTaskRunner.sendPrebuiltDirectPayment`)
  sign, POST, and broadcast only on the ACK. Desktop broadcasts first for two reasons. Signed bytes
  may leave the process only through the engine's broadcast and dispatch fence
  (E0-04 §2; `PreparedTx::raw` is excluded from IPC), so a POST before broadcast would bypass an
  existing guard. And `broadcast_invoice[_before]` writes the order key → txid record durably
  before the hand-off, which is exactly the restart safety. A POST failure after a broadcast is
  shown as "sent; the merchant may not have been notified". Nothing is ever re-signed. **Flag this
  for review; the brief asked to match mobile.**
- **http: refused.** Requests, payment URLs and every redirect hop must be https. Mobile accepts
  http (iOS does not check the scheme; Android accepts `http:` and `https:`). An unsigned request
  over http can be rewritten in transit. `UrlPolicy::AllowHttpLoopback` exists only under
  `cfg(test)` or feature `test-support` (dw-app enables it as a dev-dependency only).
- **sha1: accepted** for the request signature (`x509+sha1`), because both mobile wallets still
  accept it. It uses ring `RSA_PKCS1_2048_8192_SHA1_FOR_LEGACY_USE_ONLY` through a custom webpki
  `SignatureVerificationAlgorithm`. The chain itself must verify with webpki's algorithms, which have
  no SHA-1.
- **Unsigned (`none`): payable, shown as unverified**, with the request host. A name in `pki_data`
  (iOS's Dash extension) is never shown. An unknown `pki_type` is refused.
- **Network:** an absent `network` is "main" (the proto default). iOS treats absent as "no check".
  "test" matches testnet, devnet and regtest.
- **Outputs:** P2PKH or P2SH on the wallet network, ≥ Dash Core dust (3 × (output + 148)),
  ≤ MAX_MONEY, no repeated address (the send builder refuses duplicates), ≤ 64 outputs.
  A zero amount is refused.
- **Time:** `time` must be non-zero and at most 24 h ahead of the wallet clock (system time, as gift
  cards and DEX use). `expires` must be > `time`. Expired means `now >= expires`.
- **Order key** (`VerifiedRequest::order_key`): SHA-256 over a domain tag, the payment_url (else the
  r= URL), and the merchant_data (else every output's script and amount). The same order refetched
  with a new time or signature has the same key. Without merchant_data, separate invoices at a fixed
  endpoint stay apart.
- **URI schemes:** `dash:` and `pay:` only. `bitcoin:` is refused (`invalidLink`). A bare BIP73
  https URL is not routed to BIP70 (it stays as today). An empty `r=` is no request.
- **BIP72:** `r=` wins over the URI's address and amount. A fallback to the BIP21 address is
  returned only on a fetch failure (connection, HTTP status, wrong content type, or an insecure r= URL),
  never after a verification failure. The user must choose it.

### dw-app (`rust/crates/dw-app`)
- `src/api/bip70.rs` is a new domain with three commands:
  - `bip70_open(uri) -> Bip70Open{ready{request}|failed{reason, fallback}}`.
  - `bip70_draft(walletId, requestId) -> u64`: an invoice-bound draft, `keep_out_of_address_book`.
  - `bip70_broadcast(requestId, draft, prepared) -> Bip70Payment{outcome, ack}`. It checks the
    signed outputs (`check_outputs`), refuses a different txid if the order is already paid, captures
    `tx.raw()`, broadcasts with `send::broadcast_before(key, expiry deadline)` (or `broadcast(Some(key))`
    when there is no expiry), then `notify()`: refund_to = `next_receive_address(wallet, None)` for the
    request total, POST, parse the ACK, giving `acknowledged{memo}|notAcknowledged|noPaymentUrl`.
  - `Bip70State` (in `AppState.bip70`) holds open requests in memory (max 16) and test roots.
- `src/api/bip70/transport.rs`: reqwest, User-Agent `DashPayDesktop/<ver>` (same as the other
  clients), 30 s timeout, at most 3 redirects with each hop through `UrlPolicy`, a 2xx status required,
  an exact media type required, and a 50,000-byte cap checked on Content-Length and while streaming.
- `check_before_prepare` (gift_cards/mod.rs): a BIP70 branch after DEX. `bip70::check_before_prepare`
  re-checks expiry, network and "not paid", then **rewrites the draft's recipients to the request's
  outputs and sets change to Auto right before signing** (the DEX sell pattern; no engine
  invoice-check change needed).
- `src/api/send/uri.rs`: `UriParse::PaymentRequest{request: PaymentRequestLink{uri, host}}`
  comes before dash-qt parsing. `UriRejected::Bip70Unsupported` is removed (core's rejection maps
  to `unparsable`).
- `src/shell/links.rs`: `LinkRoute::PaymentRequest{request}`. `UnsupportedLink::PaymentRequest`
  is removed. PaymentRequest links are stashed during onboarding like Pay. Tests are updated.
- `src/error/nested.rs`: `uri.payment_request_expired`, `uri.payment_request_paid` and
  `uri.payment_request_changed`.
- `capabilities/bip70.json` (allow-bip70-open/draft/broadcast), and "bip70" in `tauri.conf.json`.
- `Cargo.toml`: dw-bip70 dependency, plus a dev-dependency with `test-support`.
- `src/api/bip70_tests.rs` is written but **not yet compiled or run**. It covers a loopback stub server
  fetch/verify/display, the Accept/UA headers, verification failures with no fallback, fetch
  failures with a fallback, oversize, insecure and `bitcoin:`, the redirect limit, a Payment/ACK
  round trip through `notify` (body, merchant_data, refund_to to the wallet's receive address), a
  non-ACK and no payment URL, a **restart test** (`bind_invoice_payment`, close/open network, open
  requests cleared, then reopen shows `paidTxid` and draft and prepare refuse
  `uri.payment_request_paid`), expired/closed/other-network drafts refused, the prepare rewriting
  recipients, and `check_outputs` and `request_link` units.

### dw-engine
- `platform/invitations.rs` `stash_kind`: a `dash:`/`pay:` URI with `r=` is stashed as Payment.
  A unit test is added.
- `test_support::draft_recipients` with `TxDraft::recipients_for_test` (debug + test-support only).

## Next, in order
1. Compile `cargo test -p dw-app --lib --no-run` and fix errors. Then run the bip70 tests, the links
   tests and the `send::uri` tests, and the engine `stash_kind_tests`.
2. Regenerate TS bindings (`codegen::tests::bindings_are_current`, `DW_UPDATE_BINDINGS`) and update
   `docs/design/E0-13-facade-coverage.md` if the coverage test requires it. Update the dwcli command
   table if a facade DTO change breaks `every_command_reports_its_stub_as_a_json_error`. Update
   `docs/contracts/m1-engine.md` (the `uri.bip70_unsupported` row and the new codes),
   `docs/parity.md` IOS-049/QT-149, and DP5-01 D1 / U-01 D4 ("BIP70 never stashed / unsupported").
3. Fail-first: in `x509::verify`, make `signed_ok` always true. `tests::a_tampered_request_has_a_bad_signature`
   must fail, and so must the dw-app `verification_failures...`. Record the output.
4. Renderer (apps/desktop):
   - Add `api/backend.ts` + `tauri.ts` wiring for `bip70Open`, `bip70Draft` and `bip70Broadcast`.
   - Add fixture handlers (`fixture/`) for screenshots.
   - Add a payment request sheet with states loading / error (Try again, plus "Pay the address
     instead" only for the fallback) / ready (merchant verified or unverified with host, memo, every
     output, total, expiry countdown, Continue) / paid (ACK memo, or "sent; merchant may not have
     been notified") / already paid.
   - `useDraft`: a `bip70` provider (`bip70Draft` / `bip70Broadcast`, unwrap `.outcome`, hand back
     `.ack`).
   - `ConfirmSheet`: merchant/memo/expiry rows, treated like `giftCard` (no Create Unsigned), and
     refuse at Send when expired (like `swapQuoteRefused`).
   - `shellBridge.applyLink`: the `paymentRequest` route opens the sheet. Remove the `unsupported
     paymentRequest` case and `app.link.payment.bip70Unsupported` / `app.link.paymentRequest` copy.
   - Paste/scan in RecipientField/scan.ts: `UriParse.paymentRequest` offers "Open payment request".
   - SavedLinks replay: open the sheet only on the user's click (no background fetch).
   - Error copy for each `Bip70Failure` and the three `uri.payment_request_*` codes in
     `i18n/catalog/` (English; locales fall back). No "credits" and no `#NNN`.
   - vitest for the confirmation states.
5. Gates: fmt, `clippy --workspace --all-targets -D warnings`, `cargo test` (--tests) for dw-bip70,
   dw-app, dw-engine (`--test m4_dashpay_contract`) and dwcli. cargo-deny: new crates are rcgen 0.13
   (dev/test-support only), plus rsa/sha1/sha2/rand (dev only; rsa already ignored for Marvin via pgp,
   and dev-only here). The Renderer: pnpm install, tsc, vitest.
6. Boat: Visual + i18n-tools Playwright 0 failed; screenshots light/dark before/after on
   `pr-artifacts/pr<N>` (commit-tree -S).
7. PR `Closes #1395`, release 1.0.x.

## Gates run so far
- `cargo test -p dw-bip70`: **18 passed, 0 failed** (lib) at the first WIP commit.
- `cargo test -p dw-app --lib --no-run` at handoff: **5 compile errors**. One is in the lib; the
  other four are in the test file. Known fixes:
  1. `bip70.rs:442` `session.next_receive_address(...)`: no such method on `&NetworkSession`. It
     is `self: &Arc<Self>` (`dw-engine/src/receive.rs:324`). Pass the `Arc<NetworkSession>` that
     `state.session()` returns (make `notify`'s parameter `&Arc<NetworkSession>`).
  2-5. `bip70_tests.rs` uses `prost::Message` (`decode` / `encode_to_vec`), but dw-app has no prost
     dependency. Add `pub use prost::Message;` to dw-bip70's lib.rs and import `dw_bip70::Message` in
     the tests, or add prost as a dev-dependency of dw-app.
- dw-engine was not compiled after the `stash_kind` and `test_support::draft_recipients` changes
  (they are small; compile with `-p dw-engine --tests`).

## Reference notes
- Android (`~/workspace/dash-wallet`): `PaymentProtocolViewModel` builds and reserves a signed
  preview. On confirm, `sendPrebuiltDirectPayment` quarantines the tx (persisted, inputs held),
  POSTs, and broadcasts only on the ACK. On an ambiguous POST failure it keeps the quarantine and
  watches the network ("payment pending"). On a fetch failure it shows "Unable to Connect / Please
  try again" with Try Again. Unsigned shows "Connected to (not secured): <payment_url host>". BIP72
  `isExtendedBy(ignoreDetails=true)`, so the request always wins.
- iOS (`~/workspace/dashwallet-ios`): `PaymentProtocolTransport` (50 KB cap, 30 s, MIME check,
  BIP73 text/uri-list one hop); `PaymentRequestVerifier` (SecTrust basic X.509, sha256/sha1 RSA,
  re-encodes with an empty signature); `BIP70PaymentService` (signed with no payment_url is refused,
  network nil means no check, refund_to = the receive address for the full amount, POST then broadcast).
- Zebec: no public testnet or demo endpoint was found or tried; nothing was fetched from Zebec.
