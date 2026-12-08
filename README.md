# UI Evidence for PR #2075

- **Before (exact PR base):** `6c046a656850a32539594cfd0e71c2c4ba641784`
- **After (PR head):** `597eaf789b77858288f51af8f3d52553f02d2092`
- **Capture environment:** Chromium in `mcr.microsoft.com/playwright:v1.65.2-noble`, `1280x820`, `deviceScaleFactor: 1`, `en-US`, fixture backend only (no real keys, seeds, or funds).
- **Synthetic disclosure:** `dex-asset-icon-lookalike-{light,dark}.png` injects one deterministic fixture asset (`UſDC`, `U+017F`, `0x000000···f1c9`) into `dex_assets` identically on both base and head without modifying product source files; all other captures use built-in fixture scenarios verbatim.
- **Supplemental captures (round 2):**
  - `home-advisory-dismiss-focus-{light,dark}.png`: built-in `protocol-upgraded` fixture, `home-scroll` scrolled to `scrollTop = 181` (hero balance off-screen above viewport), protocol advisory dismissed via keyboard (`Tab` -> `Enter`), showing focus landing off-screen on `hero-amount` before (`6c046a656`) vs visibly on `shortcut-receive` after (`597eaf789`).
  - `dex-asset-icon-lookalike-chain-{light,dark}.png`: injects two deterministic synthetic lookalike-chain entries (`USDC` on `ſOL` chain and `ſOL` on `ſOL` chain, `U+017F`) alongside built-in canonical `SOL` identically on both base (`6c046a656`) and head (`597eaf789`), filtered by `Solana`.
