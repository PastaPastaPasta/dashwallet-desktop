# Swap provider comparison

| Capture | Source revision |
| --- | --- |
| Before | `6c046a656850a32539594cfd0e71c2c4ba641784` |
| After | `6485ec31669a5e42fd0f1e499872761b404cd7b3` |

Both revisions ran in Chromium at 1280 × 820 CSS pixels and 2× scale, with the same fixture wallet and synthetic DASH-to-Arbitrum-USDC quote. The Sell quote shows 1 DASH for an estimated 29.93 USDC. The amount edit shows the moment after changing 1 DASH to 2 DASH while a new quote is pending.

- `asset-list` and `buy-asset-list` show the USDC search results with Arbitrum selected.
- `estimate` shows the selected Maya Protocol estimate.
- `amount-edited` shows the quote card immediately after the edit.
- `destination` shows the fixture destination before requesting the live quote.
- `review` shows the Maya Protocol quote to be confirmed.

All 12 after captures were repeated at the new head and matched the published PNGs byte for byte.
