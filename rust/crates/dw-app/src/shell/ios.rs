//! What the iOS shell adds (docs/mobile.md, iOS).
//!
//! [`forward_stdio`]: the app's stdout and stderr (`DW_LOG`, startup lines)
//! go to the unified log, as tao sends them to logcat on Android. iOS
//! otherwise drops them unless a debugger is attached.
//!
//! [`install`], the main web view's settings that Tauri's config lacks:
//! - A swipe in from the left edge runs `history.back()`, which the
//!   renderer's one guard entry turns into its own back (`installSystemBack`
//!   in `app/navigation.ts`). WebKit's own back swipe stays off: it skips
//!   entries a script pushed outside a tap, which the guard entry often is.
//!   The swipe is a plain pan on the web view's parent that watches without
//!   taking touches from the page; a UIScreenEdgePanGestureRecognizer there
//!   never started.
//! - The web view ends at the keyboard's top edge, as on Android
//!   (`interactive-widget=resizes-content` in index.html). Left under the
//!   keyboard, WebKit scrolls the whole document to show the field: the top
//!   bar leaves the screen and a pinned action goes under the keyboard.
//! - Behind the page is the launch screen's colour (`LaunchBackground` in
//!   `gen/apple/Assets.xcassets`, the renderer's canvas in light and dark),
//!   not the white or black wry picks, so nothing flashes before it paints.

use std::ffi::{CString, c_void};
use std::io::{BufRead as _, BufReader};
use std::os::fd::AsRawFd as _;
use std::ptr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicPtr, Ordering};

use objc2::encode::{Encode, Encoding};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol};
use objc2::{AnyThread as _, class, define_class, msg_send, sel};
use tauri::{AppHandle, Manager, WebviewWindow, Wry};

/// Sends every line written to stdout or stderr to the unified log
/// (`syslog`, which, unlike `NSLog`, never writes back to stderr), from a
/// thread that reads them through a pipe. Call first, before anything prints.
/// Under a debugger (stderr is a terminal) the output stays where it is.
/// A line printed just before the process ends may not reach the log: see
/// [`log_now`].
pub fn forward_stdio() {
    // SAFETY: isatty only inspects the descriptor.
    if unsafe { libc::isatty(libc::STDERR_FILENO) } == 1 {
        return;
    }
    let Ok((reader, writer)) = std::io::pipe() else {
        return;
    };
    // The reader first: with fd 1 and 2 on a pipe nobody reads, a print
    // would block, or end the app with SIGPIPE.
    let spawned = std::thread::Builder::new()
        .name("stdio-to-log".into())
        .spawn(move || {
            for line in BufReader::new(reader).split(b'\n').map_while(Result::ok) {
                log_bytes(line);
            }
        });
    if spawned.is_err() {
        return;
    }
    for fd in [libc::STDOUT_FILENO, libc::STDERR_FILENO] {
        // SAFETY: `writer` is an open descriptor; dup2 replaces fd 1 or 2 with a copy of it.
        unsafe { libc::dup2(writer.as_raw_fd(), fd) };
    }
}

/// Logs `line` at once, for a message printed just before the process ends.
pub fn log_now(line: &str) {
    log_bytes(line.as_bytes().to_vec());
}

fn log_bytes(line: Vec<u8>) {
    let Ok(line) = CString::new(line) else {
        return;
    };
    // SAFETY: a "%s" format with one NUL-terminated string argument.
    unsafe { libc::syslog(libc::LOG_NOTICE, c"%s".as_ptr(), line.as_ptr()) };
}

/// The window the back swipe goes back in.
static MAIN: OnceLock<WebviewWindow<Wry>> = OnceLock::new();
/// The main WKWebView, for the keyboard observer; used on the main thread only.
static WEB_VIEW: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());

pub fn install(app: &AppHandle<Wry>) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("dashpay: web view settings: no main window");
        return;
    };
    let _ = MAIN.set(window.clone());
    if let Err(e) = window.with_webview(|webview| unsafe { configure(webview.inner()) }) {
        eprintln!("dashpay: web view settings: {e}");
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}

// SAFETY: the layouts of CoreGraphics' structs on 64-bit targets.
unsafe impl Encode for CGPoint {
    const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl Encode for CGSize {
    const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl Encode for CGRect {
    const ENCODING: Encoding = Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
}

/// A back swipe starts this close to the left edge (points), then goes this
/// far right or this fast (points a second), mostly sideways.
const BACK_EDGE: f64 = 24.0;
const BACK_DISTANCE: f64 = 60.0;
const BACK_VELOCITY: f64 = 400.0;
/// How far above the bottom edge (points) a keyboard may end and still be
/// docked.
const DOCKED_GAP: f64 = 60.0;
/// `UIGestureRecognizerStateEnded`.
const ENDED: isize = 3;

/// An NSString, autoreleased.
unsafe fn ns_string(s: &std::ffi::CStr) -> *mut AnyObject {
    unsafe { msg_send![class!(NSString), stringWithUTF8String: s.as_ptr()] }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and Shell has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "DWShell"]
    struct Shell;

    impl Shell {
        /// The back swipe's delegate: it runs beside the page's own pans and scrolls.
        #[unsafe(method(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:))]
        fn simultaneous(&self, _ours: &AnyObject, _other: &AnyObject) -> bool {
            true
        }

        #[unsafe(method(swiped:))]
        fn swiped(&self, recognizer: &AnyObject) {
            // SAFETY: a UIPanGestureRecognizer, on the main thread.
            let (state, at, moved, speed) = unsafe {
                let state: isize = msg_send![recognizer, state];
                let view: *mut AnyObject = msg_send![recognizer, view];
                let at: CGPoint = msg_send![recognizer, locationInView: view];
                let moved: CGPoint = msg_send![recognizer, translationInView: view];
                let speed: CGPoint = msg_send![recognizer, velocityInView: view];
                (state, at, moved, speed)
            };
            if state == ENDED
                && at.x - moved.x <= BACK_EDGE
                && moved.x > 2.0 * moved.y.abs()
                && (moved.x >= BACK_DISTANCE || speed.x >= BACK_VELOCITY)
                && let Some(window) = MAIN.get()
                && let Err(e) = window.eval("history.back()")
            {
                eprintln!("dashpay: back swipe: {e}");
            }
        }

        /// UIKeyboardWillChangeFrameNotification: the web view's bottom edge
        /// follows a docked keyboard's top edge (the parent's bottom when it
        /// hides, floats or is split on an iPad).
        #[unsafe(method(keyboardWillChangeFrame:))]
        fn keyboard_will_change_frame(&self, note: &AnyObject) {
            // SAFETY: the notification's userInfo holds an NSValue of a CGRect in
            // screen coordinates; everything runs on the main thread.
            unsafe {
                let Some(webview) = WEB_VIEW.load(Ordering::Relaxed).as_ref() else {
                    return;
                };
                let host: *mut AnyObject = msg_send![webview, superview];
                let Some(host) = host.as_ref() else { return };
                let info: *mut AnyObject = msg_send![note, userInfo];
                let value: *mut AnyObject =
                    msg_send![info, objectForKey: ns_string(c"UIKeyboardFrameEndUserInfoKey")];
                let Some(value) = value.as_ref() else { return };
                let end: CGRect = msg_send![value, CGRectValue];
                // The frame is in screen coordinates; a window in Split View or Stage
                // Manager does not start at the screen's origin.
                let window: *mut AnyObject = msg_send![host, window];
                let Some(window) = window.as_ref() else { return };
                let screen: *mut AnyObject = msg_send![window, screen];
                let Some(screen) = screen.as_ref() else { return };
                let space: *mut AnyObject = msg_send![screen, coordinateSpace];
                let end: CGRect = msg_send![host, convertRect: end, fromCoordinateSpace: space];
                let bounds: CGRect = msg_send![host, bounds];
                let bottom = bounds.origin.y + bounds.size.height;
                // Only a keyboard at the bottom edge covers the page. iOS floats the
                // accessory bar of a hardware keyboard a little above it; an iPad's
                // floating keyboard sits far higher.
                let docked = end.origin.y + end.size.height >= bottom - DOCKED_GAP;
                let covered = if docked {
                    (bottom - end.origin.y).clamp(0.0, bounds.size.height)
                } else {
                    0.0
                };
                let frame = CGRect {
                    origin: bounds.origin,
                    size: CGSize { width: bounds.size.width, height: bounds.size.height - covered },
                };
                let () = msg_send![webview, setFrame: frame];
            }
        }
    }

    unsafe impl NSObjectProtocol for Shell {}
);

/// `webview` is the WKWebView, on the main thread.
unsafe fn configure(webview: *mut c_void) {
    let webview = webview.cast::<AnyObject>();
    let Some(view) = (unsafe { webview.as_ref() }) else {
        return;
    };
    unsafe {
        let parent: *mut AnyObject = msg_send![view, superview];
        let host = parent.as_ref().unwrap_or(view);
        let shell: Retained<Shell> = msg_send![Shell::alloc(), init];

        let recognizer: Allocated<AnyObject> = msg_send![class!(UIPanGestureRecognizer), alloc];
        let recognizer: Retained<AnyObject> =
            msg_send![recognizer, initWithTarget: &*shell, action: sel!(swiped:)];
        // It only watches: the page gets every touch, as it would without it.
        let () = msg_send![&*recognizer, setCancelsTouchesInView: false];
        let () = msg_send![&*recognizer, setDelaysTouchesEnded: false];
        let () = msg_send![&*recognizer, setDelegate: &*shell];
        let () = msg_send![host, addGestureRecognizer: &*recognizer];

        // Kept for as long as the app runs, like the observer that reads it.
        let _: *mut AnyObject = msg_send![view, retain];
        WEB_VIEW.store(webview, Ordering::Relaxed);
        let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
        let () = msg_send![
            center,
            addObserver: &*shell,
            selector: sel!(keyboardWillChangeFrame:),
            name: ns_string(c"UIKeyboardWillChangeFrameNotification"),
            object: ptr::null_mut::<AnyObject>()
        ];
        // Neither a recognizer nor the notification center keeps its target:
        // this one lives as long as the app.
        std::mem::forget(shell);

        let color: *mut AnyObject =
            msg_send![class!(UIColor), colorNamed: ns_string(c"LaunchBackground")];
        if !color.is_null() {
            let () = msg_send![view, setBackgroundColor: color];
            let () = msg_send![host, setBackgroundColor: color];
        }
    }
}
