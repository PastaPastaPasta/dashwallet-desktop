# UI proof for the text-action button change

Fixture wallet only. Before is `9db24bc772a49b7df2422bb9291dd4ed2d312e05`. After is `002e35afa3cd978e95aa1222b11cf8646850ebc4`.

| State | What it shows |
| --- | --- |
| `lock` | Lock screen. Forgot passphrase and Quick Receive. |
| `status` and `status-bar` | Home while unlocked for mixing only. Unlock fully is in the status bar. |
| `destructive` | Settings, Security, Wipe wallet. Red text, unchanged on purpose. |
| `dex-sell-review` and `dex-actions` | Swap sell review. Back and Asset & amount. |

The destination on the sell review is the standard example address used by the fixture.
