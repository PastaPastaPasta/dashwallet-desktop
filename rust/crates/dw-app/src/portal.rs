//! GTK's application startup builds a D-Bus proxy for
//! `org.freedesktop.portal.Desktop` (`Inhibit`) with auto-start, and Tao's
//! window creation reads `org.freedesktop.portal.Settings` with auto-start.
//! When nothing owns that name, the bus tries to activate
//! `xdg-desktop-portal` and those calls sit until activation or client
//! timeouts fail (~25 s in GTK + 5 s in Tao), before the window can paint.
//!
//! This does not claim any bus name. Before the window, a probe asks the bus
//! whether the portal is owned and, if not, asks it to start the portal, for
//! at most [`PROBE_CAP`]. A portal that is up by then is used as usual, so
//! its colour scheme reaches the window. Otherwise, for the rest of the
//! process, its calls to `Inhibit` and `Settings` set no-auto-start and fail
//! at once instead of waiting on an activation. Other interfaces (such as
//! `FileChooser`) and other processes are untouched.

use std::ffi::{CStr, c_char, c_int, c_void};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const STARTUP_INTERFACES: &[&str] = &[
    "org.freedesktop.portal.Inhibit",
    "org.freedesktop.portal.Settings",
];
/// How long startup waits for the portal to be owned or activated.
const PROBE_CAP: Duration = Duration::from_millis(500);
/// `G_DBUS_PROXY_FLAGS_DO_NOT_AUTO_START`.
const DO_NOT_AUTO_START: u32 = 1 << 2;

static SKIP_AUTOSTART: AtomicBool = AtomicBool::new(false);

pub(crate) fn should_skip_autostart(
    destination: Option<&str>,
    interface: Option<&str>,
    skip_autostart: bool,
) -> bool {
    skip_autostart
        && destination == Some(PORTAL)
        && interface.is_some_and(|iface| STARTUP_INTERFACES.contains(&iface))
}

pub(crate) fn proxy_flags(
    name: Option<&str>,
    interface: Option<&str>,
    flags: u32,
    skip_autostart: bool,
) -> u32 {
    if should_skip_autostart(name, interface, skip_autostart) {
        flags | DO_NOT_AUTO_START
    } else {
        flags
    }
}

pub(crate) fn skip_portal_autostart_if_unavailable() {
    skip_portal_autostart_unless_up_within(PROBE_CAP);
}

/// An activation still running at `cap` carries on inside the bus; this
/// process stops waiting for it.
fn skip_portal_autostart_unless_up_within(cap: Duration) {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new()
        .name("dw-portal-check".into())
        .spawn(move || {
            let _ = tx.send(portal_is_up());
        });
    let up = spawned.is_ok() && rx.recv_timeout(cap).unwrap_or(false);
    SKIP_AUTOSTART.store(!up, Ordering::SeqCst);
    if !up {
        eprintln!("dw-app: desktop portal did not come up; not asking the bus to start it again");
    }
}

fn portal_is_up() -> bool {
    let Ok(conn) = zbus::blocking::Connection::session() else {
        return false;
    };
    portal_is_owned_on(&conn) || portal_starts_on(&conn)
}

fn portal_starts_on(conn: &zbus::blocking::Connection) -> bool {
    conn.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus"),
        "StartServiceByName",
        &(PORTAL, 0u32),
    )
    .is_ok()
}

fn portal_is_owned_on(conn: &zbus::blocking::Connection) -> bool {
    let Ok(reply) = conn.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus"),
        "NameHasOwner",
        &(PORTAL,),
    ) else {
        return false;
    };
    reply.body().deserialize().unwrap_or(false)
}

type NewSync = unsafe extern "C" fn(
    *mut c_void,
    u32,
    *mut c_void,
    *const c_char,
    *const c_char,
    *const c_char,
    *mut c_void,
    *mut *mut c_void,
) -> *mut c_void;

type NewForBusSync = unsafe extern "C" fn(
    c_int,
    u32,
    *mut c_void,
    *const c_char,
    *const c_char,
    *const c_char,
    *mut c_void,
    *mut *mut c_void,
) -> *mut c_void;

#[link(name = "dl")]
unsafe extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

unsafe extern "C" {
    fn __real_dbus_connection_send_with_reply_and_block(
        connection: *mut c_void,
        message: *mut c_void,
        timeout_milliseconds: c_int,
        error: *mut c_void,
    ) -> *mut c_void;
    fn dbus_message_get_destination(message: *mut c_void) -> *const c_char;
    fn dbus_message_get_interface(message: *mut c_void) -> *const c_char;
    fn dbus_message_set_auto_start(message: *mut c_void, auto_start: u32);
}

/// The next definition of `symbol` after this executable's. Aborts with a
/// message if there is none: GTK links libgio, so that cannot happen.
fn next<T>(symbol: &CStr) -> T {
    let ptr = unsafe { dlsym(-1isize as *mut c_void, symbol.as_ptr()) };
    if ptr.is_null() {
        eprintln!(
            "dw-app: {} not found after the executable; aborting",
            symbol.to_string_lossy()
        );
        std::process::abort();
    }
    unsafe { std::mem::transmute_copy(&ptr) }
}

unsafe fn str_of<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        None
    } else {
        unsafe { CStr::from_ptr(ptr) }.to_str().ok()
    }
}

unsafe fn flags_for(name: *const c_char, interface: *const c_char, flags: u32) -> u32 {
    let skip = SKIP_AUTOSTART.load(Ordering::SeqCst);
    if !skip {
        return flags;
    }
    proxy_flags(
        unsafe { str_of(name) },
        unsafe { str_of(interface) },
        flags,
        true,
    )
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn g_dbus_proxy_new_sync(
    connection: *mut c_void,
    flags: u32,
    info: *mut c_void,
    name: *const c_char,
    object_path: *const c_char,
    interface: *const c_char,
    cancellable: *mut c_void,
    error: *mut *mut c_void,
) -> *mut c_void {
    static REAL: OnceLock<NewSync> = OnceLock::new();
    let real = *REAL.get_or_init(|| next(c"g_dbus_proxy_new_sync"));
    unsafe {
        real(
            connection,
            flags_for(name, interface, flags),
            info,
            name,
            object_path,
            interface,
            cancellable,
            error,
        )
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn g_dbus_proxy_new_for_bus_sync(
    bus_type: c_int,
    flags: u32,
    info: *mut c_void,
    name: *const c_char,
    object_path: *const c_char,
    interface: *const c_char,
    cancellable: *mut c_void,
    error: *mut *mut c_void,
) -> *mut c_void {
    static REAL: OnceLock<NewForBusSync> = OnceLock::new();
    let real = *REAL.get_or_init(|| next(c"g_dbus_proxy_new_for_bus_sync"));
    unsafe {
        real(
            bus_type,
            flags_for(name, interface, flags),
            info,
            name,
            object_path,
            interface,
            cancellable,
            error,
        )
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn __wrap_dbus_connection_send_with_reply_and_block(
    connection: *mut c_void,
    message: *mut c_void,
    timeout_milliseconds: c_int,
    error: *mut c_void,
) -> *mut c_void {
    if !message.is_null() && SKIP_AUTOSTART.load(Ordering::SeqCst) {
        let dest = unsafe { str_of(dbus_message_get_destination(message)) };
        let iface = unsafe { str_of(dbus_message_get_interface(message)) };
        if should_skip_autostart(dest, iface, true) {
            unsafe { dbus_message_set_auto_start(message, 0) };
        }
    }
    unsafe {
        __real_dbus_connection_send_with_reply_and_block(
            connection,
            message,
            timeout_milliseconds,
            error,
        )
    }
}
