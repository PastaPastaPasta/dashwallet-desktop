//! The shell on Android and iOS (docs/mobile.md). The same app as on the
//! desktop ([`crate::app_builder`]: commands, engine, renderer) without the
//! desktop's shell: no menus, tray, window geometry, single-instance plugin,
//! updater, or instance-lock dialog. The OS runs one process per app, and
//! the engine still takes the data root's lock.
//!
//! The data root is the app's private data directory (Tauri's
//! `app_data_dir`), created owner-only by [`crate::app_builder`]'s setup.
//!
//! The native side: the official plugins (haptics, barcode scanner, deep
//! links, notifications, opener) and our own `tauri-plugin-dw-device`,
//! behind [`super::device::NativeDevice`] ([`Phone`]).

use std::ffi::OsStr;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use tauri::{AppHandle, Manager, RunEvent, WindowEvent, Wry};
use tauri_plugin_dw_device::DwDeviceExt as _;

use super::device::{
    BarStyle, DeviceCapabilities, DeviceError, DeviceInfo, DeviceOs, DeviceResult, HapticKind,
    NativeDevice, NotificationPermission, ShareContent, ShareOutcome,
};
use super::links::LinkSource;
use super::{Route, ShellCommand};
use crate::launch::LaunchOptions;
use crate::state::AppState;

/// The running app, for [`open_url`], whose callers have no handle.
static APP: OnceLock<AppHandle<Wry>> = OnceLock::new();

/// The mobile entry point (`crate::run`).
pub fn run() {
    let started = Instant::now();
    #[cfg(target_os = "ios")]
    super::ios::forward_stdio();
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
        .plugin(tauri_plugin_haptics::init())
        .plugin(tauri_plugin_barcode_scanner::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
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
        // The forwarding thread may not log it before the process ends.
        #[cfg(target_os = "ios")]
        super::ios::log_now(&format!("dashpay: could not start: {e}"));
        std::process::exit(1);
    });
    crate::startup_phase(started, "built");
    let handle = app.handle().clone();
    let _ = APP.set(handle.clone());
    super::sleep::install(&handle);
    super::protect_secrets(&handle);
    super::files::install(&handle);
    if let Some(shell) = super::shell(&handle) {
        let phone = Phone::new(handle.clone());
        eprintln!("dw-device: {:?}", phone.info());
        shell.set_native(Arc::new(phone));
        super::notices::follow_discreet(&shell);
    }
    links(&handle);
    // What an earlier run handed the share sheet (an export) goes now that
    // no receiving app can still be reading it.
    if let Ok(cache) = handle.path().app_cache_dir() {
        let _ = std::fs::remove_dir_all(cache.join("share"));
    }
    app.run(|handle, event| match event {
        RunEvent::Ready => {
            // Device-protected wallets (docs/design/MOBILE-UNLOCK.md). Only now: the
            // AppState is managed in setup, which runs at Ready, after `build`.
            if let Some(state) = handle.try_state::<AppState>() {
                state
                    .device
                    .install(Arc::new(crate::device_unlock::native::MobileStore(
                        handle.clone(),
                    )));
            }
            #[cfg(target_os = "ios")]
            super::ios::install(handle);
        }
        RunEvent::WindowEvent {
            event: WindowEvent::Suspended,
            ..
        } => suspended(handle),
        RunEvent::WindowEvent {
            event: WindowEvent::Resumed,
            ..
        } => resumed(handle),
        // Android rarely sends it (the OS ends the process): nothing may wait for it.
        RunEvent::Exit => {
            if let Some(state) = handle.try_state::<AppState>()
                && let Err(e) = tauri::async_runtime::block_on(Box::pin(state.shutdown_engine()))
            {
                eprintln!("dashpay: engine shutdown: {e}");
            }
        }
        _ => {}
    });
}

/// Deep links: a link that launched the app, then each one the OS hands
/// the running app, into the same queue as the desktop's
/// ([`super::deliver_links`]). A launcher shortcut (`dashwallet://shortcut/…`)
/// is a command instead ([`shortcut`]).
fn links(app: &AppHandle<Wry>) {
    use tauri_plugin_deep_link::DeepLinkExt as _;
    if let Some(shell) = super::shell(app) {
        let handle = app.clone();
        shell.set_emitter(Box::new(move |event| super::emit(&handle, event)));
    }
    let intake = |app: &AppHandle<Wry>, urls: Vec<tauri::Url>, source: LinkSource| {
        let (shortcuts, links): (Vec<_>, Vec<_>) = urls
            .into_iter()
            .map(String::from)
            .filter(|u| !super::launch_duplicate(&LAUNCH_LINK, u, source))
            // Scan is iOS's own link: Pay ▸ To an address, ready for a QR code.
            .map(|u| match u.trim_end_matches('/') {
                "dashwallet://shortcut/scan" => "dashwallet://scanqr".to_owned(),
                _ => u,
            })
            .partition(|u| shortcut(u).is_some());
        // Kinds and counts only, never a link's text (DP5-01 D14).
        eprintln!(
            "dw-links: {} link(s), {} shortcut(s) from {}",
            links.len(),
            shortcuts.len(),
            source.as_str()
        );
        if let Some(shell) = super::shell(app) {
            for command in shortcuts.iter().filter_map(|u| shortcut(u)) {
                shell.command(command);
            }
        }
        super::deliver_links(app, links, source);
    };
    let handle = app.clone();
    app.deep_link()
        .on_open_url(move |event| intake(&handle, event.urls(), LinkSource::Opened));
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        intake(app, urls, LinkSource::Launch);
    }
}

/// The launch link's first delivery ([`super::launch_duplicate`]).
static LAUNCH_LINK: super::FirstLink = super::FirstLink::new();

/// The launcher shortcuts (Android `res/xml/shortcuts.xml`, iOS
/// `UIApplicationShortcutItems`): Receive, Send and Scan.
fn shortcut(url: &str) -> Option<ShellCommand> {
    let name = url.strip_prefix("dashwallet://shortcut/")?;
    Some(match name.trim_end_matches('/') {
        "receive" => ShellCommand::Navigate {
            route: Route::Receive,
        },
        "send" => ShellCommand::Navigate { route: Route::Pay },
        _ => return None,
    })
}

/// When the app went to the background, by the wall clock: a phone's
/// monotonic clock stops in deep sleep. 0: in the foreground.
static BACKGROUND_SINCE: AtomicU64 = AtomicU64::new(0);

/// Whether the app is in the background now (`shell::notices`).
pub(crate) fn in_background() -> bool {
    BACKGROUND_SINCE.load(Ordering::SeqCst) != 0
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// The app left the screen (Android `onPause`; iOS `willResignActive`,
/// which Control Center or a system alert also send, with no `Resumed`
/// after them). The signing window ends, as on a desktop sleep, and
/// Auto-Lock runs from here: the web view's timers may be paused, so the
/// shell locks the vault itself once the deadline passes while the app is
/// still not active, or at the latest on return.
fn suspended(app: &AppHandle<Wry>) {
    let since = now_ms();
    BACKGROUND_SINCE.store(since, Ordering::SeqCst);
    eprintln!("dw-lifecycle: suspended");
    if let Some(state) = app.try_state::<AppState>()
        && let Some(session) = state.session_now()
    {
        session.vault().end_signing_window();
    }
    let Some(secs) = auto_lock_secs(app) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(secs)).await;
        if BACKGROUND_SINCE.load(Ordering::SeqCst) != since {
            return;
        }
        // Back in front without a `Resumed` (iOS after Control Center): not a background.
        let device = app.clone();
        let active = tauri::async_runtime::spawn_blocking(move || {
            device.dw_device().foreground().unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if active {
            let _ = BACKGROUND_SINCE.compare_exchange(since, 0, Ordering::SeqCst, Ordering::SeqCst);
            return;
        }
        lock(&app, "auto-lock deadline in the background").await;
    });
}

/// Back on screen: an Auto-Lock deadline that passed while the timer could
/// not run (deep sleep) locks now, off the event loop. SPV reconnects its
/// peers by itself.
fn resumed(app: &AppHandle<Wry>) {
    let since = BACKGROUND_SINCE.swap(0, Ordering::SeqCst);
    eprintln!("dw-lifecycle: resumed");
    if since != 0
        && let Some(secs) = auto_lock_secs(app)
        && now_ms().saturating_sub(since) >= secs * 1000
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            lock(&app, "auto-lock deadline passed in the background").await;
        });
    }
}

/// The Auto-Lock the user set (Settings ▸ Security), if any.
fn auto_lock_secs(app: &AppHandle<Wry>) -> Option<u64> {
    let state = app.try_state::<AppState>()?;
    crate::settings::read(&state.data_root)
        .auto_lock_secs
        .map(u64::from)
}

async fn lock(app: &AppHandle<Wry>, why: &str) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Some(session) = state.session_now() else {
        return;
    };
    let status = session.vault().status();
    if !status.encrypted
        || !matches!(
            status.state,
            dw_vault::LockState::Unlocked | dw_vault::LockState::UnlockedMixingOnly
        )
    {
        return;
    }
    match crate::api::vault::auto_lock_now(&state).await {
        Ok(_) => eprintln!("dw-lifecycle: locked ({why})"),
        Err(e) => eprintln!("dw-lifecycle: lock failed ({why}): {:?}", e.code),
    }
}

/// [`super::protect_secrets`] on a phone: Android's `FLAG_SECURE`. iOS
/// gets its cover (app switcher, recordings) but cannot block a
/// screenshot, so it answers "unsupported" for `on`, as Linux does, and the
/// renderer says so.
pub(crate) fn protect<R: tauri::Runtime>(app: &AppHandle<R>, on: bool) -> Result<(), String> {
    app.dw_device().set_secure(on).map_err(|e| e.to_string())?;
    if on && cfg!(target_os = "ios") {
        return Err(
            "unsupported: iOS cannot keep a screenshot out (the app switcher and recordings are covered)"
                .to_owned(),
        );
    }
    Ok(())
}

/// The appearance the user chose (`None`: the system's) for the native
/// window: its background before the page paints, the launch screen, and
/// on iOS the interface style.
pub(crate) fn apply_theme<R: tauri::Runtime>(
    app: &AppHandle<R>,
    theme: Option<crate::dto::ThemeName>,
) {
    use crate::dto::ThemeName;
    let theme = theme.map(|t| match t {
        ThemeName::Light => tauri_plugin_dw_device::Theme::Light,
        ThemeName::Dark => tauri_plugin_dw_device::Theme::Dark,
    });
    let app = app.clone();
    // The call waits for the main thread, which may be the caller.
    std::thread::spawn(move || {
        if let Err(e) = app.dw_device().set_theme(theme) {
            eprintln!("dw-device: theme: {e}");
        }
    });
}

/// The phone's native calls.
struct Phone {
    app: AppHandle<Wry>,
    native: tauri_plugin_dw_device::NativeInfo,
}

impl Phone {
    fn new(app: AppHandle<Wry>) -> Self {
        let native = app.dw_device().info().unwrap_or_else(|e| {
            eprintln!("dw-device: info: {e}");
            Default::default()
        });
        Phone { app, native }
    }
}

fn failed(e: impl std::fmt::Display) -> DeviceError {
    DeviceError::Failed(e.to_string())
}

impl NativeDevice for Phone {
    fn info(&self) -> DeviceInfo {
        DeviceInfo {
            os: DeviceOs::current(),
            mobile: true,
            text_scale: (self.native.text_scale > 0.0
                && (self.native.text_scale - 1.0).abs() > 0.01)
                .then_some(self.native.text_scale),
            capabilities: DeviceCapabilities {
                haptics: self.native.haptics,
                share: true,
                // Off on purpose: the renderer's camera sheet is the default on
                // phones (docs/mobile.md, "Scanning"). The official scanner's
                // full-screen mode has no close control and ignores back, and
                // on Android it waits for Play services' ML Kit module.
                native_scan: false,
                // Android's back; on iOS the edge swipe (shell/ios.rs).
                system_back: true,
                // iOS covers the app switcher and recordings, not screenshots.
                screen_protection: cfg!(target_os = "android"),
                notifications: true,
                maps: true,
                paste_text: cfg!(target_os = "ios").then_some(true),
                ..DeviceCapabilities::default()
            },
        }
    }

    fn haptic(&self, kind: HapticKind) -> DeviceResult<()> {
        use tauri_plugin_haptics::{
            HapticsExt as _, ImpactFeedbackStyle, NotificationFeedbackType,
        };
        if !self.native.haptics {
            return Err(DeviceError::Unsupported);
        }
        let haptics = self.app.haptics();
        match kind {
            HapticKind::Selection => haptics.selection_feedback(),
            HapticKind::Light => haptics.impact_feedback(ImpactFeedbackStyle::Light),
            HapticKind::Success => haptics.notification_feedback(NotificationFeedbackType::Success),
            HapticKind::Warning => haptics.notification_feedback(NotificationFeedbackType::Warning),
            HapticKind::Error => haptics.notification_feedback(NotificationFeedbackType::Error),
        }
        .map_err(failed)
    }

    fn share(&self, content: ShareContent) -> DeviceResult<ShareOutcome> {
        let cache = self.app.path().app_cache_dir().map_err(failed)?;
        let share = tauri_plugin_dw_device::Share {
            title: content.title,
            text: content.text,
            url: content.url,
            file: content
                .file
                .map(|f| {
                    use base64::Engine as _;
                    let data = base64::engine::general_purpose::STANDARD
                        .decode(f.data_base64)
                        .map_err(failed)?;
                    Ok(tauri_plugin_dw_device::ShareFile {
                        name: f.name,
                        mime_type: f.mime_type,
                        data,
                    })
                })
                .transpose()?,
        };
        match self.app.dw_device().share(share, &cache) {
            Ok(true) => Ok(ShareOutcome::Shared),
            Ok(false) => Ok(ShareOutcome::Cancelled),
            Err(e) => Err(failed(e)),
        }
    }

    fn launch_done(&self) {
        #[cfg(target_os = "ios")]
        if let Err(e) = self.app.dw_device().launch_done() {
            eprintln!("dw-device: launch cover: {e}");
        }
    }

    fn set_status_bar(&self, style: BarStyle) -> DeviceResult<()> {
        self.app
            .dw_device()
            .set_status_bar(style == BarStyle::Light)
            .map_err(failed)
    }

    fn open_maps(&self, query: &str) -> DeviceResult<()> {
        use tauri_plugin_opener::OpenerExt as _;
        // Percent-encoded (a `geo:` intent shows `+` literally).
        let q = format!(
            "q={}",
            query
                .bytes()
                .map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b',' => {
                        (b as char).to_string()
                    }
                    _ => format!("%{b:02X}"),
                })
                .collect::<String>()
        );
        // Android: any maps app through a geo: intent; iOS: Apple Maps.
        let url = if cfg!(target_os = "android") {
            format!("geo:0,0?{q}")
        } else {
            format!("https://maps.apple.com/?{q}")
        };
        self.app
            .opener()
            .open_url(url, None::<&str>)
            .map_err(failed)
    }

    fn notifications(&self, ask: bool) -> DeviceResult<NotificationPermission> {
        use tauri::plugin::PermissionState;
        use tauri_plugin_notification::NotificationExt as _;
        let n = self.app.notification();
        let mut state = n.permission_state().map_err(failed)?;
        if ask
            && matches!(
                state,
                PermissionState::Prompt | PermissionState::PromptWithRationale
            )
        {
            state = n.request_permission().map_err(failed)?;
        }
        Ok(match state {
            PermissionState::Granted => NotificationPermission::Granted,
            PermissionState::Denied => NotificationPermission::Denied,
            _ => NotificationPermission::Prompt,
        })
    }

    fn foreground(&self) -> bool {
        // An answer the plugin cannot give counts as not in front.
        self.app.dw_device().foreground().unwrap_or(false)
    }

    fn notify(&self, title: &str, body: &str) -> DeviceResult<()> {
        use tauri_plugin_notification::NotificationExt as _;
        let mut builder = self.app.notification().builder().title(title);
        if !body.is_empty() {
            builder = builder.body(body);
        }
        builder.auto_cancel().show().map_err(failed)
    }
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
