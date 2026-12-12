# WalletConnect v2 (Experimental)

DashPay Desktop's experimental WalletConnect v2 wallet is disabled by default
and available on Dash testnet only (`dashevo:dash-testnet-51`, plus the
read-only Dash Core testnet chain `bip122:00000bafbc94add76cb75e2ec9289483` with
no methods). Enable it per network in Settings, then paste a `wc:` v2 pairing
URI.

WalletConnect is unavailable on Windows. The saved-session store works only
through an open, owner-only directory handle, which the app does not provide
on Windows, so no saved-session file is ever read, written or deleted there.
On Windows the Settings toggle is hidden, `walletconnect_status` still answers
and reports the feature unsupported, no relay client is ever built, and every
other WalletConnect command refuses.

## Configuration

- The relay project ID is read at runtime from `DW_WALLETCONNECT_PROJECT_ID`.
  When that is unset or empty, the wallet uses the ID built in from
  `DW_WALLETCONNECT_DEFAULT_PROJECT_ID`, which release builds take from the
  repository's `DW_WALLETCONNECT_PROJECT_ID` Actions variable. With neither, the
  wallet reports "WalletConnect is not configured" and never opens a relay
  connection.
- While the experimental testnet setting is off, no relay connection opens,
  `walletconnect_status` still answers (reporting the setting off), and every
  other WalletConnect command refuses.
- Mainnet (`dashevo:evo1`, `bip122:00000ffd590b1485b3caadc19b22e637`) is never
  accepted: proposals requiring mainnet are rejected with WalletConnect error
  `5100`.

## Supported Methods

Only two methods are supported on `dashevo:dash-testnet-51`:

- `dashevo_getIdentities`: returns public identity data only
  (`{ "identities": [{ "identityId": "<base58>", "username"?: "<dpns>" }] }`).
  No keys and no signatures.
- `dashevo_appConnect`: takes `{ "uri": "dashpay://connect?..." }` (testnet
  only) and routes the request into DashPay Desktop's existing App Connect
  inbox and `AppConnectSheet` (`dw-vault` `SignerScope::AppConnect` grant
  flow), with its return channel bound to the WalletConnect request instead of
  opening a browser return link.
  - On user approval, `dw-engine` publishes the sealed `loginKeyResponse`
    document to Dash Platform as usual and the wallet returns
    `{ "status": "ok", "identity": "<base58>", "keysAdded": [..] }` as the
    JSON-RPC result.
  - Deny, dismissal, or a prompt that times out unanswered returns JSON-RPC
    error `5000` (`User rejected`).
  - A request that arrives with 30 seconds or less left before its deadline
    is refused before any prompt opens with error `8000` (`Request expired`),
    so the dapp can tell it from a denial.

## Intentionally Unsupported Methods

`dashevo_signStateTransition` and `dashevo_signAndBroadcastStateTransition` from
the original draft spec are intentionally **not** implemented.
`dashevo_appConnect` replaces them so the wallet never signs arbitrary
dapp-supplied state transitions or messages with identity or wallet keys. Any
unsupported method returns WalletConnect error `5101`.

## Persistence & Offline Interop Check

- Active sessions and their symmetric keys are persisted per approving
  wallet, sealed with that wallet's seed through
  `dw_vault::Vault::seal_wallet_data`, at
  `<testnet-data-dir>/walletconnect/state-<wallet id>.sealed`. Removing a
  wallet deletes its file and disconnects its live sessions (the dapp gets
  `wc_sessionDelete` with code `6000`, sent without holding up the removal).
  Pairings and the relay auth key stay in memory.
  No unsealed WalletConnect key material is written to disk.
- If the directory sync after a save fails, the new file is already in place:
  a disconnect still takes effect, and the page reports the save as failed so
  "Save again" can sync it.
- A wallet's file is reported unreadable, with a reset that deletes it,
  only when the file itself is bad: not an owner-only regular file, of an
  invalid size, or one its seed cannot open. Any other read failure is
  retried on the next sync, never offered for reset, and reported as a
  failed save until it is read.
- Locking the vault, closing or switching the network, or turning off the
  experimental setting first stops taking requests and answers every request
  no approval started with `User rejected` (`5000`). While the relay
  connection is open it gets at most 2 seconds to take those denials; then
  the connection closes, and pending proposals and the session keys of every
  session are dropped.
- Some replies outlive that teardown: a denial the relay did not take in
  those 2 seconds, or that found no relay connection, and the reply of a
  request whose App Connect approval already started or whose reply was not
  delivered yet (the latter also outlive closing the approving wallet). Each
  keeps its session's symmetric key in memory, and the wallet opens a relay
  connection of its own (with a fresh relay auth key) to send that one
  reply, after the lock or with the setting off. A send that fails or gets
  no acknowledgement is retried until the reply is delivered or the
  request's deadline passes, at most 900 seconds (the WalletConnect request
  TTL) after the request arrived; a reply the relay refuses with a JSON-RPC
  error is dropped, not retried. At the deadline the request and its key are
  dropped, including one whose approval never produced a reply. A reply
  whose relay stays unreachable until then is never delivered. An approval
  that fails after teardown sends the dapp `User rejected` (`5000`) on that
  path instead of reopening the request.
- To verify wire-level compatibility offline against Reown's pinned JS SDK
  (`@walletconnect/sign-client@2.26.1`, `@walletconnect/utils`,
  `@walletconnect/relay-auth`, `@walletconnect/core`) — both primitive
  cross-checks and a live end-to-end session driving the real `SignClient`
  against `dw_walletconnect::WalletConnectClient` over a local mock relay —
  run:

  ```bash
  cd tools/walletconnect-test-dapp && pnpm run interop
  ```

## Mainnet Blockers

- Implement the Reown Verify API attestation before any mainnet enablement.
  On testnet, proposal verification status is always `Unverified` and the
  proposal sheet states plainly that the app's domain is not verified.
