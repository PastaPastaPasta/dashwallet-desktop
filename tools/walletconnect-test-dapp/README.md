# WalletConnect Test Dapp (Testnet)

Standalone Vite page exercising DashPay Desktop's experimental WalletConnect v2
wallet over `@walletconnect/sign-client`. Kept outside `apps/desktop` and out of
the desktop app bundle.

## Run

The wallet enforces strict `https` multi-label DNS origins for WalletConnect
peers (and requires any App Connect `cb` callback host to match the peer host).
The dev server therefore serves over HTTPS on `wc-test.localhost:5173` using a
self-signed certificate generated on demand in `.cert/` (gitignored, never
committed).

1. In your Reown Cloud dapp project (https://cloud.reown.com), add the exact
   allowed origin:
   - `https://wc-test.localhost:5173`
2. Configure `.env` and start the dev server:

```bash
cp .env.example .env
# Fill in VITE_WC_PROJECT_ID, and for dashevo_appConnect also
# VITE_APP_CONNECT_APP_ID and VITE_APP_CONNECT_GROUP_ID
pnpm install
pnpm dev
```

3. Open `https://wc-test.localhost:5173` in your browser and accept the local
   self-signed certificate warning. (RFC 6761 resolves `*.localhost` to
   loopback automatically on macOS and modern Linux; if your OS does not, add
   `127.0.0.1 wc-test.localhost` to `/etc/hosts`.)

Both the WalletConnect session `metadata.url` and the `dashevo_appConnect`
callback (`cb`) are derived from `window.location.origin` by default so they
always match. When hosting the built dapp on a real HTTPS domain, set
`VITE_WC_DAPP_URL` (for example `https://wc-test.example.org`) in `.env` to
override the origin.

`dashevo_appConnect` needs a testnet App Connect contract and group that share an
owner (`VITE_APP_CONNECT_APP_ID`, `VITE_APP_CONNECT_GROUP_ID`). Every request
generates a fresh secp256k1 key pair in the browser and keeps the secret key in
memory only; the repository's fixture keys are used only by the offline interop
check below.

## Offline Reown SDK ↔ Rust Interop Check

Verifies both primitives (Type-0/Type-1 envelopes, `deriveSymKey` → topic,
Ed25519 `did:key` relay JWTs, `wc:` URI parsing, and `irn_publish` tag/TTL
constants) and a live end-to-end session driving the real
`@walletconnect/sign-client@2.26.1` against `dw_walletconnect::WalletConnectClient`
over a local in-process mock relay (`pair`, `settle`, `dashevo_getIdentities`,
`dashevo_appConnect`, `disconnect`) with no network or project ID required:

```bash
pnpm run interop
```
