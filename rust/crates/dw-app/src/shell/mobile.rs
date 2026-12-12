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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use tauri::{AppHandle, Manager, RunEvent, WindowEvent, Wry};
use tauri_plugin_dw_device::DwDeviceExt as _;

use super::away;
use super::device::{
    BarStyle, DeviceCapabilities, DeviceError, DeviceInfo, DeviceOs, DeviceResult, GeoPoint,
    HapticKind, Located, NativeDevice, NotificationPermission, PasteHint, PasteMode, PastePlace,
    ShareContent, ShareOutcome,
};
use super::links::LinkSource;
use super::{Route, ShellCommand};
use crate::launch::LaunchOptions;
use crate::pin_unlock::SystemBootClock;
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
    notification_taps(&handle);
    presence(&handle);
    // What an earlier run handed the share sheet (an export) goes now that
    // no receiving app can still be reading it.
    forget_shared(&handle);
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

/// The launcher shortcuts, set at runtime in the renderer's words
/// (`set_texts`, the plugin's `setShortcuts`): Receive, Send and Scan.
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

/// When the user left, on the boot clock and the wall clock
/// ([`super::away`]), with the leave's number; `None`: in front.
static LEFT: Mutex<Option<(u64, away::Left)>> = Mutex::new(None);
/// Numbers each leave, so a timer from an earlier one does nothing.
static LEAVES: AtomicU64 = AtomicU64::new(0);

/// Whether the app is in the background now (`shell::notices`).
pub(crate) fn in_background() -> bool {
    left_now().is_some()
}

fn left_now() -> Option<(u64, away::Left)> {
    *LEFT.lock().unwrap_or_else(|p| p.into_inner())
}

/// The leave numbered `leave`, while it is still the current one.
fn left_of(leave: u64) -> Option<away::Left> {
    left_now().and_then(|(n, left)| (n == leave).then_some(left))
}

fn wall_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Both clocks now; a boot clock that can't be read is `None`, which locks.
fn clocks() -> away::Now {
    let boot_ms = match SystemBootClock.read() {
        Ok(at) => Some(at.since_boot_ms),
        Err(e) => {
            eprintln!("dw-lifecycle: the boot clock is not readable: {e}");
            None
        }
    };
    away::Now {
        boot_ms,
        wall_ms: wall_ms(),
    }
}

/// The app left the screen (Android `onPause`; iOS `willResignActive`,
/// which Control Center or a system alert also send, with no `Resumed`
/// after them). The signing window ends, as on a desktop sleep, and
/// Auto-Lock runs from here: the web view's timers may be paused, so the
/// shell locks the vault itself once the deadline passes while the app is
/// still not active, or at the latest on return.
fn suspended(app: &AppHandle<Wry>) {
    FRONT_GENERATION.fetch_add(1, Ordering::SeqCst);
    eprintln!("dw-lifecycle: suspended");
    if let Some(state) = app.try_state::<AppState>()
        && let Some(session) = state.session_now()
    {
        session.vault().end_signing_window();
    }
    // iOS sends `Suspended` for a Face ID prompt or a system alert as well:
    // there the plugin's presence events tell leaving apart ([`presence`]).
    if !PRESENCE_EVENTS.load(Ordering::SeqCst) {
        went_away(app);
    }
}

/// The user left the app: Auto-Lock's clock starts. The clock changes where
/// the lifecycle event arrives (the main thread), so the events' order holds;
/// the rest runs off that thread.
fn went_away(app: &AppHandle<Wry>) {
    let now = clocks();
    let leave = LEAVES.fetch_add(1, Ordering::SeqCst) + 1;
    *LEFT.lock().unwrap_or_else(|p| p.into_inner()) = Some((
        leave,
        away::Left {
            boot_ms: now.boot_ms,
            wall_ms: now.wall_ms,
        },
    ));
    COVERED_SINCE.store(0, Ordering::SeqCst);
    send_presence(app, super::Presence::Away, None);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(secs) = auto_lock_secs(&app) else {
            return;
        };
        // The timer may not run in deep sleep, or at all once iOS suspends
        // the app: `came_back` decides then. When it runs, it decides on the
        // same clocks, never on its own sleep.
        let mut wait = secs;
        loop {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            let Some(left) = left_of(leave) else {
                return;
            };
            // Android: in front again without a `Resumed` is a window over
            // the app (a system dialog): a cover, with its allowance, not a
            // way past the lock. iOS sends `away` only from the background.
            let covered = cfg!(not(target_os = "ios")) && {
                let device = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    device.dw_device().foreground().unwrap_or(false)
                })
                .await
                .unwrap_or(false)
            };
            let now = clocks();
            if away::locks(&left, &now, Some(secs), covered) {
                lock(&app, "auto-lock deadline while away").await;
                return;
            }
            let limit = if covered {
                secs.max(away::COVERED_LIMIT_SECS)
            } else {
                secs
            };
            let gone = away::away_ms(&left, &now).unwrap_or(0) / 1000;
            wait = limit.saturating_sub(gone).max(1);
        }
    });
}

/// The plugin's presence events drive Auto-Lock (iOS, once their listener
/// is in place); otherwise `Suspended` and `Resumed` do.
static PRESENCE_EVENTS: AtomicBool = AtomicBool::new(false);

/// When a system surface began to cover the app (iOS `covered`), as a
/// number for this cover; 0: not covered. A system surface over the app is
/// not leaving it, up to [`away::COVERED_LIMIT_SECS`] (or the Auto-Lock
/// setting, if longer): Control Center or Notification Center held open, or
/// a call screen, still lock in the end, also with "Immediately". The app's
/// own biometric prompts give up after 120 s.
static COVERED_SINCE: AtomicU64 = AtomicU64::new(0);

/// A system surface covers the app (iOS): not time away, up to
/// [`away::COVERED_LIMIT_SECS`]. The timer runs (the app is not suspended
/// under a cover) and only ever locks.
fn covered(app: &AppHandle<Wry>) {
    let since = LEAVES.fetch_add(1, Ordering::SeqCst) + 1;
    COVERED_SINCE.store(since, Ordering::SeqCst);
    send_presence(app, super::Presence::Covered, None);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(secs) = auto_lock_secs(&app) else {
            return;
        };
        tokio::time::sleep(Duration::from_secs(secs.max(away::COVERED_LIMIT_SECS))).await;
        if COVERED_SINCE.load(Ordering::SeqCst) == since && !in_background() {
            lock(&app, "covered past its limit").await;
        }
    });
}

/// Back on screen: an Auto-Lock deadline that passed while the timer could
/// not run (deep sleep) locks now, off the event loop. SPV reconnects its
/// peers by itself.
fn resumed(app: &AppHandle<Wry>) {
    eprintln!("dw-lifecycle: resumed");
    FRONT_GENERATION.fetch_add(1, Ordering::SeqCst);
    // Back from the share sheet or the app a file was shared to: it has had
    // the file.
    forget_shared_if_staying(app);
    if !PRESENCE_EVENTS.load(Ordering::SeqCst) {
        came_back(app);
    }
}

/// The user is back in front: a deadline that passed while away (the
/// timer could not run in deep sleep) locks first, then the renderer hears
/// it, with how long the user was away.
fn came_back(app: &AppHandle<Wry>) {
    let left = LEFT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
        .map(|(_, left)| left);
    COVERED_SINCE.store(0, Ordering::SeqCst);
    let away = left.map(|left| (left, clocks()));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some((left, now)) = &away
            && away::locks(left, now, auto_lock_secs(&app), false)
        {
            lock(&app, "auto-lock deadline passed while away").await;
        }
        let away_ms = away.map(|(left, now)| away::away_ms(&left, &now).unwrap_or(0));
        send_presence(&app, super::Presence::Front, away_ms);
    });
}

fn send_presence(app: &AppHandle<Wry>, state: super::Presence, away_ms: Option<u64>) {
    eprintln!(
        "dw-lifecycle: presence {state:?}{}",
        away_ms
            .map(|ms| format!(" after {ms} ms"))
            .unwrap_or_default()
    );
    if let Some(shell) = super::shell(app) {
        shell.send(super::ShellEvent::Presence { state, away_ms });
    }
}

/// iOS: the plugin's presence events (`Presence.swift`) drive Auto-Lock's
/// clock: only time in the background counts, never a Face ID prompt, a
/// permission alert or Control Center over the app. The system Paste
/// button's text goes to the renderer the same way. Both arrive on the main
/// thread, in order: the clocks change there, and anything that waits runs off
/// it.
fn presence(app: &AppHandle<Wry>) {
    let handle = app.clone();
    let heard = app.dw_device().on_presence(move |state| {
        use tauri_plugin_dw_device::Presence as Native;
        if cfg!(not(target_os = "ios")) {
            return;
        }
        match state {
            Native::Away => went_away(&handle),
            Native::Front => came_back(&handle),
            Native::Covered => covered(&handle),
        }
    });
    match heard {
        // Without them Auto-Lock keeps to `Suspended`/`Resumed`.
        Ok(()) => PRESENCE_EVENTS.store(cfg!(target_os = "ios"), Ordering::SeqCst),
        Err(e) => eprintln!("dw-lifecycle: presence not followed: {e}"),
    }
    let handle = app.clone();
    let heard = app.dw_device().on_pasted(move |text| {
        if let Some(shell) = super::shell(&handle) {
            shell.send(super::ShellEvent::Pasted { text });
        }
    });
    if let Err(e) = heard {
        eprintln!("dw-device: paste button not followed: {e}");
    }
}

/// A file handed to the share sheet waits for the receiving app
/// ([`shared_pending`]).
static SHARED_PENDING: AtomicBool = AtomicBool::new(false);
static SHARED_GENERATION: AtomicU64 = AtomicU64::new(0);
const SHARED_BACKSTOP: Duration = Duration::from_secs(600);

/// The app's cache directory, looked up once at start: the lookup is a
/// plugin call to the platform's main thread, where the lifecycle events and
/// notification taps arrive, so it would wait forever there.
static CACHE_DIR: OnceLock<Option<std::path::PathBuf>> = OnceLock::new();

fn cache_dir<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    CACHE_DIR
        .get_or_init(|| app.path().app_cache_dir().ok())
        .clone()
}

/// Arms the clean-up of a file about to go to the share sheet: the next
/// return to this app deletes it (the receiving app has had it then), and so
/// does [`SHARED_BACKSTOP`] if the app does not come back (Android may freeze
/// a process in the background; the timer then runs on return).
fn shared_pending<R: tauri::Runtime>(app: &AppHandle<R>) {
    SHARED_PENDING.store(true, Ordering::SeqCst);
    let generation = SHARED_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHARED_BACKSTOP).await;
        if SHARED_GENERATION.load(Ordering::SeqCst) == generation
            && SHARED_PENDING.swap(false, Ordering::SeqCst)
        {
            forget_shared(&app);
        }
    });
}

/// Counts `Resumed` and `Suspended`: unchanged over [`SHARED_STAY`], the app
/// stayed in front.
static FRONT_GENERATION: AtomicU64 = AtomicU64::new(0);
/// Android resumes this app for a moment as the chooser closes, before the
/// app the file went to comes up: only a return that lasts this long is one.
const SHARED_STAY: Duration = Duration::from_secs(2);

/// Deletes a shared file once this app has stayed in front for
/// [`SHARED_STAY`].
fn forget_shared_if_staying<R: tauri::Runtime>(app: &AppHandle<R>) {
    let front = FRONT_GENERATION.load(Ordering::SeqCst);
    let shared = SHARED_GENERATION.load(Ordering::SeqCst);
    forget_shared_after_stay(app, front, shared);
}

/// As [`forget_shared_if_staying`] from `front` and `shared`, read before
/// anything that waits: a later `Suspended` or another share keeps the file.
fn forget_shared_after_stay<R: tauri::Runtime>(app: &AppHandle<R>, front: u64, shared: u64) {
    if !SHARED_PENDING.load(Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHARED_STAY).await;
        if FRONT_GENERATION.load(Ordering::SeqCst) == front
            && SHARED_GENERATION.load(Ordering::SeqCst) == shared
            && SHARED_PENDING.swap(false, Ordering::SeqCst)
        {
            forget_shared(&app);
        }
    });
}

/// Deletes the share sheet's copies (`cache/share/`, the plugin's only
/// served directory): an export may hold private keys or the history.
fn forget_shared<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(cache) = cache_dir(app) {
        let dir = cache.join("share");
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => eprintln!("dw-device: shared files removed"),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => eprintln!("dw-device: shared files not removed: {e}"),
        }
    }
}

/// A tap on one of the app's notifications opens what it is about, through
/// the renderer once it listens. A tap reports only the notification's id,
/// which [`remember_target`] keyed, through `DevicePlugin`: the notification
/// plugin's event carries no notification on Android, and on iOS the plugin
/// would crash on one an earlier process posted, so `DevicePlugin` takes the
/// taps there before it (`launch_notifications` sets that up).
fn notification_taps(app: &AppHandle<Wry>) {
    // Taps arrive on the platform's main thread: the work moves off it.
    let handle = app.clone();
    let registered = app.dw_device().on_notification_tap(move |id| {
        let handle = handle.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(target) = take_target(&handle, id) {
                open_tapped(&handle, target);
            }
        });
    });
    if let Err(e) = registered {
        eprintln!("dw-notices: taps by id not followed: {e}");
    }
    // A tap that started the app came before the listeners above.
    for id in app.dw_device().launch_notifications().unwrap_or_default() {
        if let Some(target) = take_target(app, id) {
            open_tapped(app, target);
        }
    }
}

fn open_tapped(app: &AppHandle<Wry>, target: super::OpenTarget) {
    eprintln!(
        "dw-notices: tapped ({})",
        match &target {
            super::OpenTarget::Transaction { .. } => "transaction",
            super::OpenTarget::Contact { .. } => "contact",
        }
    );
    if let Some(shell) = super::shell(app) {
        shell.send(super::ShellEvent::Open { target });
    }
}

/// Where the latest notifications lead, by id, in the app's cache: an
/// Android tap reports only the id, also after the process was killed.
const TARGETS_FILE: &str = "notice-targets.json";
const TARGETS_KEPT: usize = 32;
static TARGETS: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn targets_file(app: &AppHandle<Wry>) -> Option<std::path::PathBuf> {
    cache_dir(app).map(|dir| dir.join(TARGETS_FILE))
}

fn read_targets(file: &std::path::Path) -> Vec<(i32, super::OpenTarget)> {
    std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_targets(file: &std::path::Path, targets: &[(i32, super::OpenTarget)]) {
    let written = serde_json::to_vec(targets)
        .map_err(io::Error::other)
        .and_then(|bytes| {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(file, bytes)
        });
    if let Err(e) = written {
        eprintln!("dw-notices: tap targets not saved: {e}");
    }
}

/// Keys `id`'s tap to `target`, or to nothing (an id the last process used
/// may still be in the file).
fn remember_target(app: &AppHandle<Wry>, id: i32, target: Option<&super::OpenTarget>) {
    let Some(file) = targets_file(app) else {
        return;
    };
    let _held = TARGETS.lock().unwrap_or_else(|e| e.into_inner());
    let mut targets = read_targets(&file);
    targets.retain(|(kept, _)| *kept != id);
    targets.extend(target.map(|t| (id, t.clone())));
    let excess = targets.len().saturating_sub(TARGETS_KEPT);
    targets.drain(..excess);
    write_targets(&file, &targets);
}

fn take_target(app: &AppHandle<Wry>, id: i32) -> Option<super::OpenTarget> {
    let file = targets_file(app)?;
    let _held = TARGETS.lock().unwrap_or_else(|e| e.into_inner());
    let mut targets = read_targets(&file);
    let at = targets.iter().position(|(kept, _)| *kept == id)?;
    let (_, target) = targets.remove(at);
    write_targets(&file, &targets);
    Some(target)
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
                // iOS only until the Kotlin side has the same methods.
                paste_button: cfg!(target_os = "ios").then_some(true),
                app_settings: cfg!(target_os = "ios").then_some(true),
                screen_bright: cfg!(target_os = "ios").then_some(true),
                locate: cfg!(target_os = "ios").then_some(true),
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
        let cache = cache_dir(&self.app).ok_or_else(|| failed("no cache directory"))?;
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
        let file = share.file.is_some();
        if file {
            shared_pending(&self.app);
        }
        // Android reports the outcome as this app resumes, which may be only
        // for a moment before the app the file went to comes up; and a
        // "cancelled" may be a choice it heard of too late. Either way the
        // file goes once the app stays in front (or at `Resumed`).
        let outcome = self.app.dw_device().share(share, &cache);
        if file {
            let front = FRONT_GENERATION.load(Ordering::SeqCst);
            let shared = SHARED_GENERATION.load(Ordering::SeqCst);
            if self.app.dw_device().foreground().unwrap_or(false) {
                forget_shared_after_stay(&self.app, front, shared);
            }
        }
        match outcome {
            Ok(true) => Ok(ShareOutcome::Shared),
            Ok(false) => Ok(ShareOutcome::Cancelled),
            Err(e) => Err(failed(e)),
        }
    }

    fn paste_text(&self) -> DeviceResult<Option<String>> {
        self.app.dw_device().paste_text().map_err(failed)
    }

    fn paste_hint(&self) -> DeviceResult<PasteHint> {
        let has_text = self.app.dw_device().paste_has_text().map_err(failed)?;
        Ok(PasteHint { has_text })
    }

    fn paste_button(&self, place: Option<PastePlace>) -> DeviceResult<bool> {
        let place = place.map(|p| tauri_plugin_dw_device::PasteButton {
            x: p.x,
            y: p.y,
            width: p.width,
            height: p.height,
            background: p.background,
            foreground: p.foreground,
            mode: p.mode.map(|m| match m {
                PasteMode::Label => "label",
                PasteMode::Icon => "icon",
                PasteMode::IconAndLabel => "iconAndLabel",
            }),
        });
        self.app
            .dw_device()
            .paste_button(place.as_ref())
            .map_err(failed)
    }

    fn open_app_settings(&self) -> DeviceResult<()> {
        match self.app.dw_device().open_app_settings() {
            Ok(true) => Ok(()),
            Ok(false) => Err(failed("the settings did not open")),
            Err(e) => Err(failed(e)),
        }
    }

    fn set_screen_bright(&self, on: bool) -> DeviceResult<()> {
        self.app.dw_device().set_screen_bright(on).map_err(failed)
    }

    fn locate(&self) -> DeviceResult<Located> {
        use tauri_plugin_dw_device::Located as Native;
        Ok(match self.app.dw_device().locate().map_err(failed)? {
            Native::Found { lat, lon } => Located::Found {
                at: GeoPoint { lat, lon },
            },
            Native::Denied => Located::Denied,
            Native::Unavailable => Located::Unavailable,
        })
    }

    fn open_in_app(&self, url: &str) -> DeviceResult<()> {
        self.app.dw_device().open_in_app(url).map_err(failed)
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

    fn notify(
        &self,
        title: &str,
        body: &str,
        target: Option<&super::OpenTarget>,
    ) -> DeviceResult<()> {
        use tauri_plugin_notification::NotificationExt as _;
        // Seeded from the clock, so a new process does not reuse the ids of
        // the notifications the last one left (their tap targets are kept).
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let seed = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(1, |d| d.as_secs());
        let _ = NEXT_ID.compare_exchange(0, seed, Ordering::Relaxed, Ordering::Relaxed);
        let id = (NEXT_ID.fetch_add(1, Ordering::Relaxed) % i32::MAX as u64) as i32;
        let mut builder = self.app.notification().builder().id(id).title(title);
        if !body.is_empty() {
            builder = builder.body(body);
        }
        remember_target(&self.app, id, target);
        builder.auto_cancel().show().map_err(failed)
    }

    fn set_texts(&self, texts: super::notices::ShellTexts) -> DeviceResult<()> {
        use tauri_plugin_dw_device::LauncherShortcut;
        let shortcut = |id: &str, title: &str| LauncherShortcut {
            id: id.to_owned(),
            title: title.to_owned(),
            url: format!("dashwallet://shortcut/{id}"),
        };
        let shortcuts = vec![
            shortcut("receive", &texts.shortcut_receive),
            shortcut("send", &texts.shortcut_send),
            shortcut("scan", &texts.shortcut_scan),
        ];
        super::notices::set_texts(texts);
        self.app
            .dw_device()
            .set_shortcuts(&shortcuts)
            .map_err(failed)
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
