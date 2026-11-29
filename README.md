# Empty wallet Home Playwright fixtures

Captured at 1280 × 1080 in Chromium using the pinned Playwright 1.64.0 image, en-US, testnet fixtures, and both themes.

| Directory | Product revision |
|---|---|
| `before/` | `ae12d7a093a9004635b92624d54bcc5527bc6573` |
| `after/` | `7d98671d531f7ef406152da55ed1add1df60312a` |

- **Empty wallet** uses the original `empty` scenario before and the corrected `empty-activity` scenario after. The first contains sample Shielded and Platform deposits. The second has zero balances and no history, so Home offers Receive Dash.
- **Savings** shows the selected Savings wallet in `two-wallets`. Its optional balances and history are empty after the fixture fix.
- **Main** shows the same switcher scenario before switching, with its funded Core history.
- **Still syncing** shows `empty-syncing` at 65 percent. Home shows that history is still syncing. The corrected fixture has zero balances across all three pools.
