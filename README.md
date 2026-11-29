# Username funding and CoinJoin

Captured with Playwright Chromium at 1280 × 820 using the fixture backend in light and dark. The wallet named Main and all balances are fixture data.

| Directory | Product revision |
|---|---|
| Before | `ae12d7a093a9004635b92624d54bcc5527bc6573` |
| After | `5bc507438cf3ed8e05926918163558208a074842` |

- `coinjoin-first-start` shows the first Start Mixing press in the funded fixture.
- `funding-testnet` shows ready Shielded funds in the DashPay funding picker. `funding-core-short` shows the same picker when Dash wallet funds are insufficient.
- `join-mainnet` shows Join DashPay on the mainnet fixture. `funding-mainnet` shows the funding picker in the same fixture.
- `mix-first` shows the result of choosing Dash wallet and continuing. `mix-first-refused` shows how the prompt reports a mixing refusal, with the fixture mixer disabled after the prompt opened.
