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

Verifies Type-0/Type-1 envelopes, `deriveSymKey` → topic, Ed25519 `did:key`
relay JWTs, `wc:` URI parsing, and `irn_publish` tag/TTL constants between
`@walletconnect/sign-client@2.26.1` / `@walletconnect/utils` /
`@walletconnect/relay-auth` and `rust/crates/dw-walletconnect` (no relay or
project ID required):

```bash
pnpm run interop
```
