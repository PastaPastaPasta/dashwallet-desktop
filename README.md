# Swap provider comparison

| Capture | Source revision |
| --- | --- |
| Before | `6c046a656850a32539594cfd0e71c2c4ba641784` |
| After | `d2a285fe5fad7dc05305040fc71e80119ed8a9e2` |

Both revisions ran in Chromium at 1280 × 820 CSS pixels and 2× scale, with the same fixture wallet and synthetic DASH-to-Arbitrum-USDC quote. The Sell quote shows 1 DASH for an estimated 29.93 USDC. The amount edit shows the moment after changing 1 DASH to 2 DASH while a new quote is pending.

- `asset-list` and `buy-asset-list` show the USDC search results with Arbitrum selected.
- `estimate` shows the selected Maya Protocol estimate.
- `amount-edited` shows the quote card immediately after the edit.
- `destination` shows the fixture destination before requesting the live quote.
- `review` shows the Maya Protocol quote to be confirmed.
- `interrupted-authorization` uses the standard NEAR fixture quote and shows a fresh Sell Review after the previous authorization was interrupted by locking the wallet. The failure sheet appears on the base and is absent on the branch.

All 12 after captures were repeated at the new head and matched the published PNGs byte for byte.
