# iOS build notes

Feasibility notes for building the DashPay wallet for iOS from this repository's
one app crate (`rust/crates/dw-app`), renderer (`apps/desktop`) and engine
(`dw-engine`). Measured 2026-12-11 on an Apple-silicon Mac (16 cores, 64 GB),
`CARGO_BUILD_JOBS=8`, `CARGO_INCREMENTAL=0`, base `feat/mobile-apps` at
`6767b0045`.

Result: the engine and every non-Tauri crate `dw-app` depends on compile for
`aarch64-apple-ios-sim` and `aarch64-apple-ios` with no source changes. The one
fix is the deployment floor in `rust/.cargo/config.toml`. `dw-engine` is untouched.

## Prerequisites

| Tool | Version used | Install |
|---|---|---|
| Rust | 1.98.1 (pinned by `rust/rust-toolchain.toml`) | `rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios --toolchain 1.98.1` |
| Xcode | 27.0 (27A266a), iOS SDK 27.0 | App Store; `xcode-select -p` must print `/Applications/Xcode.app/Contents/Developer` |
| xcodegen | 2.47.0 | `brew install xcodegen` |
| CocoaPods | 1.17.0 | `brew install cocoapods` |
| libimobiledevice | 1.4.0 | `brew install libimobiledevice` (`tauri ios init` checks for `idevicesyslog`) |
| Tauri CLI | 2.13.0 | `pnpm install` in `apps/desktop` (devDependency) |
| cmake | 4.4.3 | already present; no crate in the graph needed it for iOS |

`x86_64-apple-ios` is only for Intel-Mac simulators; it is optional on Apple silicon.

Nothing needs sudo. Nothing opens a window: `tauri ios init` generates the Xcode
project with xcodegen and starts no Xcode.

## Environment

- **Use the rustup toolchain.** If Homebrew's `rust` is installed, its `cargo`
  and `rustc` can come before `~/.cargo/bin` in `PATH`. They ignore
  `rust-toolchain.toml` and have no iOS standard library, so the build fails at
  once with `can't find crate for core … aarch64-apple-ios-sim target may not
  be installed`. Put `~/.cargo/bin` first in `PATH`.
- **`IPHONEOS_DEPLOYMENT_TARGET=15.0`** is now set in `rust/.cargo/config.toml`
  (`force = false`, so the value Xcode exports during `tauri ios build` wins).
  It matches the `deploymentTarget` of the project `tauri ios init` generates.
- `LANG=en_US.UTF-8` keeps CocoaPods from warning.

## Commands and timings

From `rust/` (so `.cargo/config.toml` applies):

| Command | Result | Wall time |
|---|---|---|
| `cargo build -p dw-engine --target aarch64-apple-ios-sim` | OK | 261 s cold (dev profile; deps at opt-level 2) |
| `cargo check -p dw-engine --target aarch64-apple-ios` | OK | 98 s |
| `cargo build --target aarch64-apple-ios-sim -p <crate>` for each of dw-vault, dw-coinjoin, dw-walletconnect, dw-bip70, dw-psbt, dw-message, dw-uri, dw-units, dw-console, dw-update-manifest, dw-fs, dw-desktop | all OK | dw-vault 140 s; the rest 0–16 s each after the engine |
| `cargo check --target aarch64-apple-ios -p …` (the same 12) | all OK | 89 s |
| `cargo check -p dw-app --target aarch64-apple-ios-sim` | fails as expected (see below) | 80 s |

Rust builds for these targets are only proved by linking a binary. A probe
binary outside the repo depends on `dw-engine` and `dw-vault` by path, builds an
`Engine` and opens a testnet session. It was linked from `rust/` with
`cargo build --manifest-path <probe>/Cargo.toml`:

| Target | Profile | Wall time | Mach-O | Stripped (`strip -x`) | gzip -9 |
|---|---|---|---|---|---|
| `aarch64-apple-ios` | release (thin LTO, cgu 4) | 249–323 s | 70.3 MB, minos 15.0 | 54.6 MB | 21.4 MB |
| `aarch64-apple-ios-sim` | dev | 184 s | 263 MB, minos 15.0 | 227 MB | 47 MB |

These figures are a floor for the engine's share of the app: `dw-app`'s
commands reach more of it. The `dist` profile (fat LTO, cgu 1, strip) should
come in smaller. One target directory with these builds took 17 GB.

## Blockers and fixes

1. **Homebrew `cargo` shadows rustup**: an environment problem, fixed by
   `PATH` (see above). There is no repository change.
2. **Link failure without a deployment target.**
   `Undefined symbols: ___chkstk_darwin` (from `blst`), with
   `ld: warning: object file … was built for newer 'iOS' version (27.0) than
   being linked (10.0)` for ring, secp256k1-sys and blst. The cc crate built C
   for the SDK's version while rustc linked for its iOS 10 default.
   Fix: `IPHONEOS_DEPLOYMENT_TARGET = { value = "15.0", force = false }` in
   `rust/.cargo/config.toml`. After the fix there are no warnings and both
   targets link. Changing the value rebuilds the whole graph, because rustc
   tracks the variable.
3. **The renderer toolchain on this Mac.** Homebrew's `node` 26.9.0 is
   linked against `libllhttp.9.4.dylib`, and Homebrew has since moved `llhttp`
   to 9.5.0, so `node` aborts at load. This is local to this machine, and
   `brew reinstall node` fixes it. The workaround used here was
   `DYLD_LIBRARY_PATH=/opt/homebrew/Cellar/llhttp/9.4.4/lib` for `pnpm` and
   `node scripts/tauri.mjs`. Matters for iOS because the generated Xcode
   build phase calls node by absolute path (next item).

No crate in the graph needed a C-toolchain variable (`CC_*`, `AR_*`), cmake,
or a change to rusqlite (its bundled SQLite builds), rustls/ring, BLS (blst)
or orchard/halo2.

### Lines touched in `dw-engine`

None.

## `tauri ios init`

`node scripts/tauri.mjs ios init --ci --skip-targets-install` (from
`apps/desktop`, 18 s) writes `rust/crates/dw-app/gen/apple`. That directory is
git-ignored (`dw-app/.gitignore: /gen/`). It ran on the unrestructured crate.
What to know:

- The project is named `dw-app`, the floor is iOS 15.0, and arm64 is the
  only architecture. The Rust side is linked as `Externals/<arch>/<config>/libapp.a`.
  `dw-app` needs `crate-type = ["staticlib", "cdylib", "rlib"]` and the
  `mobile_entry_point` (lane L1) before `tauri ios build` can produce `libapp.a`.
- The "Build Rust Code" phase runs
  `/opt/homebrew/Cellar/node/<version>/bin/node …/tauri.js ios xcode-script`.
  It pins the Cellar path of the node that ran `init`. Re-run `init` after a
  node upgrade, or edit `project.yml` to call `node` from `PATH`.
- The Xcode phase runs the CLI from `gen/apple`, without the wrapper's
  `TAURI_APP_PATH`/`TAURI_FRONTEND_PATH`. It finds `dw-app/tauri.conf.json` by
  walking up. `tauri ios build` builds the frontend before it calls Xcode.
  Building from Xcode alone needs `apps/desktop/dist` to exist already.
- There is no signing identity on this Mac. Simulator builds need none. A
  device build needs `bundle > iOS > developmentTeam` or
  `APPLE_DEVELOPMENT_TEAM`.
- `identifier` is `org.dash.wallet.desktop`. An iOS build wants its own bundle
  id in `tauri.ios.conf.json`.

## Where `dw-app` stops on iOS

This is the first error pass of `cargo check -p dw-app --target
aarch64-apple-ios-sim`. Every dependency of `dw-app` compiled, including
tauri/wry for iOS, `tauri-plugin-dialog` and `tauri-plugin-updater`. Only
`dw-app`'s own code fails.

1. `rfd` build script panics: `You need to enable exactly one backend feature:
   gtk3, gtk4 or xdg-portal for aarch64-ios`. Its table is
   `cfg(not(target_os = "linux"))`; it should be `cfg(any(target_os = "macos", windows))`.
2. With that table narrowed, and `tauri-plugin-single-instance` narrowed to
   `cfg(any(target_os = "linux", windows))` (the plugin is an empty crate on
   iOS), the crate stops at 9 name-resolution errors:
   - `src/shell/menu.rs:18`: `tauri::menu` (desktop-only)
   - `src/lib.rs:459`: `shell::tray` (already `#[cfg(desktop)]` in `shell/mod.rs`; the caller is not)
   - `src/shell/native.rs:8, 431`: `tauri_plugin_window_state::{StateFlags, Builder}` (empty on mobile)
   - `src/shell/native.rs:51, 285`: `tauri_plugin_single_instance`
   - `src/shell/native.rs:321–325`: `rfd::MessageDialog` (instance-lock refusal)

   Type-checking errors may follow once these are gated. This is lane L1's
   restructure. The two Cargo.toml edits were tried locally to get this list,
   then reverted; they are not committed.

## Desktop-only seams and the iOS approach

"Official" means a `tauri-apps/plugins-workspace` plugin with an iOS
implementation. "Swift plugin" means a small in-tree Tauri mobile plugin
(`tauri::plugin::mobile`, Swift package under `gen/apple` or a plugin crate's
`ios/`).

| Seam | Where | iOS approach |
|---|---|---|
| Native menus | `shell/menu.rs`, `.menu()`/`.on_menu_event()` in `run` | `cfg(desktop)`. The renderer's own navigation covers it. |
| Tray | `shell/tray.rs`, `shell/quit.rs` | `cfg(desktop)` (module is gated; gate the call in `run`). |
| Window state | `shell/native.rs::window_state` | `cfg(desktop)`; there is one full-screen window on iOS. |
| Single instance, instance-lock refusal dialog | `shell/native.rs`, `instance.rs`, `rfd` | `cfg(desktop)` for the plugin and `rfd`. iOS runs one process per app, but keep the data-root lock: an app extension could share the container later. The refusal path becomes a log line. |
| Updater | `updates.rs`, `tauri-plugin-updater` | `cfg(desktop)`. Updates come from the App Store or TestFlight; hide the update UI. |
| Autostart | `dw-desktop/autostart.rs` | None on iOS. Already `Unsupported` outside Linux/Windows; hide the setting. |
| URI scheme registration | `dw-desktop/uri_schemes.rs` | Declared statically: `CFBundleURLTypes` for `dash`, `pay`, `dashwallet`, `dashpay`, plus Associated Domains for universal links. |
| Deep-link intake | `RunEvent::Opened` in `run` (`cfg(target_os = "macos")`) | Tauri also emits `Opened` on iOS: widen the gate to `any(macos, ios)`. Or use the official `deep-link` plugin, which handles launch-time links and universal links. |
| File open/save | `shell/files.rs` via `tauri-plugin-dialog` | Official `dialog` (has iOS: document picker, `saveFileDialog`, message dialogs). It returns `FilePath::Url` (security-scoped), not a path, so `files.rs` must read and write through the URL or a copy. A share sheet suits exports (CSV, backup) better: a small Swift plugin over `UIActivityViewController`. |
| Open a URL or folder | `open::that_detached` in `api/{app,connect,history,backup}.rs` | URLs: official `opener` (or `open` 5, which uses `UIApplication`). "Show folder" has no meaning on iOS: hide it, or share the file instead. |
| Screen-region QR capture | `dw-desktop/screen.rs` (`Unsupported` off Linux/Windows) | Not applicable. Use the camera (below) or pick a photo (`PHPickerViewController`); `dw_desktop::qr` decodes the image as it does now. |
| Camera QR scan | `shell/camera.rs` (`getUserMedia` in the web view) | Official `barcode-scanner` (native AVFoundation, better than WKWebView `getUserMedia`). If the web view is kept: `NSCameraUsageDescription`, and grant the WKWebView media-capture permission. |
| Notifications | `dw-desktop/notify.rs` (`Unsupported` on macOS/iOS) | Official `notification` (UNUserNotificationCenter: local notifications and the tap action). Push notifications need a server and are out of scope for 1.0. |
| Screen-capture exclusion (recovery phrase) | `dw-desktop/capture.rs` | iOS cannot block screenshots. A Swift plugin can use the secure-text-field layer trick and `UIScreen.capturedDidChangeNotification` to blank recordings, and show a privacy cover on `sceneWillResignActive` (app switcher snapshot). |
| OS secret store (unencrypted vault's data key) | `dw-vault/os_store.rs` → `platform-wallet-storage` `secrets/keyring.rs` | **Upstream gap.** `platform-wallet-storage` has keyring arms only for linux/freebsd/macos/windows, so on iOS `KeyringOsStore` fails closed (`vault.os_store_unavailable`) and a vault without a passphrase cannot be created. Fix it upstream: add a `cfg(target_os = "ios")` arm with `apple-native-keyring-store = { version = "=1.0.0", features = ["protected"] }` (the data-protection keychain; the crate requires `protected` on iOS). No Tauri plugin is needed. |
| Biometrics / quick unlock | `api/vault.rs::enroll_quick_unlock` (gated to macOS; no host stores the key yet) | Official `biometric` plugin for the prompt, but it does not store secrets. To keep the 32-byte wrap key, use the `protected` store's `RequireUserPresence` policy (`SecAccessControl` user presence) through the same keyring path, or a Swift plugin with `LAContext` and a `.biometryCurrentSet` keychain item. Widen the gate to `any(macos, ios)`; add `NSFaceIDUsageDescription`. |
| Sleep / signing-window end | `shell/sleep.rs` (1 s backstop) | The backstop works. Add Tauri's `WindowEvent::Suspended`/`Resumed` (mobile only; iOS fires it from `applicationWillResignActive`) to lock or end the window as the app goes to the background. |
| Clipboard | renderer `navigator.clipboard` | WKWebView supports it after a user gesture. If the renderer reads the clipboard, use the official `clipboard-manager`. |
| Data root | `instance::app_data_root(…, dirs::data_dir, …)` | Works: `dirs` 7 maps iOS to `~/Library/Application Support` in the sandbox. Set `NSURLIsExcludedFromBackupKey` on the vault directory, or decide on purpose that it goes to iCloud backup. iOS keeps keychain items across reinstalls and apps do not; plan restore around that. |
| Linux/Windows-only shell | `appimage.rs`, `webview_health.rs`, `portal.rs`, GTK/zbus/webkit2gtk | Already `cfg(target_os = "linux")`/`windows`; nothing to do. |

## Next steps for the iOS shell lane

1. Start from lane L1's `dw-app` restructure (`mobile_entry_point`, crate types,
   `cfg(desktop)` shell). The `dw-app` error list above is its checklist on iOS.
2. Add `tauri.ios.conf.json` (bundle id, `developmentTeam`) and the Info.plist
   keys: `CFBundleURLTypes`, `NSCameraUsageDescription`,
   `NSFaceIDUsageDescription`.
3. `pnpm tauri ios build --target aarch64-sim --debug`, then run it in a
   simulator offscreen (no Simulator.app window on a shared Mac).
4. Upstream: the iOS keychain arm in `platform-wallet-storage`.
