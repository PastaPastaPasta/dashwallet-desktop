# WalletConnect Test Dapp (Testnet)

Standalone Vite page exercising DashPay Desktop's experimental WalletConnect v2
wallet over `@walletconnect/sign-client`. Kept outside `apps/desktop` and out of
the desktop app bundle.

## Run

```bash
cp .env.example .env
# Fill in VITE_WC_PROJECT_ID
pnpm install
pnpm dev
```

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
