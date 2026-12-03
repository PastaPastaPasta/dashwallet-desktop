//! A WebKitGTK web process that dies leaves the window with its native menu
//! bar and nothing under it: neither WebKitGTK nor wry starts another one
//! (#1638). On Linux the main web view's `web-process-terminated` signal
//! reloads the page, turning GPU compositing off when the renderer never
//! drew or died again within [`REPEAT`]. Such a death with compositing
//! already off ends the launch with a dialog instead of a blank window.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static DREW: AtomicBool = AtomicBool::new(false);
static LAST_DEATH: Mutex<Option<Instant>> = Mutex::new(None);

/// A death this soon after the previous one counts as one that never drew.
const REPEAT: Duration = Duration::from_secs(60);

/// The renderer drew its first frame since the page last (re)loaded
/// (`startup_mark("shell")`).
pub fn renderer_drew() {
    DREW.store(true, Ordering::SeqCst);
}

/// A page load started: the renderer has not drawn it yet.
pub fn page_load_started() {
    DREW.store(false, Ordering::SeqCst);
}

/// Whether the previous death was within [`REPEAT`]; records this one.
fn died_recently() -> bool {
    let mut last = LAST_DEATH.lock().unwrap_or_else(|e| e.into_inner());
    let recent = last.is_some_and(|t| t.elapsed() < REPEAT);
    *last = Some(Instant::now());
    recent
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Recovery {
    Reload,
    ReloadWithoutGpu,
    GiveUp,
}

/// What a web process death calls for. One that drew, and not just after
/// another death, may have hit a passing fault and reloads as it was; any
/// other is retried without GPU compositing, unless it was already off.
pub(crate) fn recovery(
    drew_since_load: bool,
    died_recently: bool,
    gpu_compositing: bool,
) -> Recovery {
    if drew_since_load && !died_recently {
        Recovery::Reload
    } else if gpu_compositing {
        Recovery::ReloadWithoutGpu
    } else {
        Recovery::GiveUp
    }
}

#[cfg(target_os = "linux")]
const GIVE_UP: crate::instance::RefusalDialog = crate::instance::RefusalDialog {
    title: "DashPay Desktop can't show its window",
    body: "The part of DashPay Desktop that draws its window stopped before it could show \
           anything. This computer's graphics driver may not support it.\n\n\
           Nothing in your wallet was lost. Start DashPay Desktop from a terminal to see \
           the driver's error.",
    button: "Quit",
};

/// Watches the main web view's web process. Run-only: the mock runtime has
/// no WebKit.
#[cfg(target_os = "linux")]
pub fn install<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use tauri::Manager;
    use webkit2gtk::{
        HardwareAccelerationPolicy, SettingsExt, WebProcessTerminationReason, WebViewExt,
    };

    let app = window.app_handle().clone();
    let installed = window.with_webview(move |webview| {
        webview
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                if reason == WebProcessTerminationReason::TerminatedByApi {
                    return;
                }
                let settings = WebViewExt::settings(view);
                let gpu = settings.as_ref().is_some_and(|s| {
                    s.hardware_acceleration_policy() != HardwareAccelerationPolicy::Never
                });
                let drew = DREW.swap(false, Ordering::SeqCst);
                match recovery(drew, died_recently(), gpu) {
                    Recovery::Reload => {
                        eprintln!("dw-app: web view stopped ({reason:?}); reloading");
                    }
                    Recovery::ReloadWithoutGpu => {
                        eprintln!(
                            "dw-app: web view stopped ({reason:?}) before drawing or again; \
                             reloading without GPU compositing"
                        );
                        if let Some(settings) = &settings {
                            settings.set_hardware_acceleration_policy(
                                HardwareAccelerationPolicy::Never,
                            );
                        }
                    }
                    Recovery::GiveUp => {
                        eprintln!(
                            "dw-app: web view stopped ({reason:?}) before drawing or again, without GPU compositing; quitting"
                        );
                        super::native::show_refusal(GIVE_UP);
                        app.exit(1);
                        return;
                    }
                }
                // Before the first commit the history is empty and reload() loads nothing.
                match view.uri().filter(|uri| !uri.is_empty()) {
                    Some(uri) => view.load_uri(&uri),
                    None => view.reload(),
                }
            });
    });
    if let Err(e) = installed {
        eprintln!("dw-app: web view watch: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_web_view_that_drew_reloads_as_it_was() {
        assert_eq!(recovery(true, false, true), Recovery::Reload);
        assert_eq!(recovery(true, false, false), Recovery::Reload);
    }

    #[test]
    fn one_that_never_drew_drops_gpu_compositing_then_gives_up() {
        assert_eq!(recovery(false, false, true), Recovery::ReloadWithoutGpu);
        assert_eq!(recovery(false, false, false), Recovery::GiveUp);
    }

    #[test]
    fn a_repeated_death_after_drawing_escalates_too() {
        assert_eq!(recovery(true, true, true), Recovery::ReloadWithoutGpu);
        assert_eq!(recovery(true, true, false), Recovery::GiveUp);
    }
}
