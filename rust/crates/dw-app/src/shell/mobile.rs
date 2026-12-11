//! The shell on Android and iOS (docs/mobile.md). The same app as on the
//! desktop ([`crate::app_builder`]: commands, engine, renderer) without the
//! desktop's shell: no menus, tray, window geometry, single-instance plugin,
//! updater, or instance-lock dialog. The OS runs one process per app, and
//! the engine still takes the data root's lock.
//!
//! The data root is the app's private data directory (Tauri's
//! `app_data_dir`), created owner-only by [`crate::app_builder`]'s setup.

use std::ffi::OsStr;
use std::io;
use std::sync::OnceLock;
use std::time::Instant;

use tauri::{AppHandle, Manager, RunEvent, Wry};

use crate::launch::LaunchOptions;
use crate::state::AppState;

/// The running app, for [`open_url`], whose callers have no handle.
static APP: OnceLock<AppHandle<Wry>> = OnceLock::new();

/// The mobile entry point (`crate::run`).
pub fn run() {
    let started = Instant::now();
    // A panic message may quote a link: printed redacted (DP5-01 D14).
    dw_uri::redact::redact_panics();
    // No environment to set on a phone: debug builds log at info.
    let filter = std::env::var("DW_LOG")
        .ok()
        .or_else(|| cfg!(debug_assertions).then(|| "info".to_owned()));
    if let Some(filter) = filter
        && let Err(e) = crate::install_logging(&filter)
    {
        eprintln!("DW_LOG ignored: {e}");
    }
    let base = tauri::Builder::<Wry>::new()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dw_device::init())
        .plugin(tauri_plugin_dw_device::secure_store::init());
    let app = crate::app_builder(
        base,
        LaunchOptions::default(),
        started,
        dw_vault::VaultConfig::default(),
    )
    .build(crate::app_context())
    .unwrap_or_else(|e| {
        eprintln!("dashpay: could not start: {e}");
        std::process::exit(1);
    });
    crate::startup_phase(started, "built");
    let _ = APP.set(app.handle().clone());
    {
        use tauri_plugin_dw_device::DwDeviceExt as _;
        match app.dw_device().ping("ready") {
            Ok(v) => eprintln!("dw-device: native shims up ({v})"),
            Err(e) => eprintln!("dw-device: native shims unavailable: {e}"),
        }
    }
    // Device-protected wallets (docs/design/MOBILE-UNLOCK.md).
    if let Some(state) = app.try_state::<AppState>() {
        state
            .device
            .install(std::sync::Arc::new(crate::device_unlock::native::MobileStore(
                app.handle().clone(),
            )));
    }
    super::sleep::install(app.handle());
    super::protect_secrets(app.handle());
    super::files::install(app.handle());
    app.run(|handle, event| {
        if let RunEvent::Exit = event
            && let Some(state) = handle.try_state::<AppState>()
            && let Err(e) = tauri::async_runtime::block_on(Box::pin(state.shutdown_engine()))
        {
            eprintln!("dashpay: engine shutdown: {e}");
        }
    });
}

/// [`super::open_detached`] on a phone: a link (`https:`, `mailto:`, …)
/// goes to the OS, which picks the app; a file or folder path has no
/// viewer here.
pub(crate) fn open_url(target: &OsStr) -> io::Result<()> {
    let unsupported = || io::Error::new(io::ErrorKind::Unsupported, "not on this device");
    let url = target
        .to_str()
        .and_then(|t| tauri::Url::parse(t).ok())
        .filter(|u| u.scheme() != "file")
        .ok_or_else(unsupported)?;
    let app = APP
        .get()
        .ok_or_else(|| io::Error::other("the app is not running"))?;
    use tauri_plugin_opener::OpenerExt as _;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(io::Error::other)
}
