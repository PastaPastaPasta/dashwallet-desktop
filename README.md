# UI Evidence for PR #2075

- **Before (exact PR base):** `6c046a656850a32539594cfd0e71c2c4ba641784`
- **After (PR head):** `597eaf789b77858288f51af8f3d52553f02d2092`
- **Capture environment:** Chromium in `mcr.microsoft.com/playwright:v1.65.2-noble`, `1280x820`, `deviceScaleFactor: 1`, `en-US`, fixture backend only (no real keys, seeds, or funds).
- **Synthetic disclosure:** `dex-asset-icon-lookalike-{light,dark}.png` injects one deterministic fixture asset (`UſDC`, `U+017F`, `0x000000···f1c9`) into `dex_assets` identically on both base and head without modifying product source files; all other captures use built-in fixture scenarios verbatim.
