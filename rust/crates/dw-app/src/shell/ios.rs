//! The main web view's iOS settings that Tauri's config does not reach
//! (docs/mobile.md, iOS).
//!
//! - The edge swipe goes back. It walks WebKit's history, where the renderer
//!   keeps one entry while a page can go back (`installSystemBack` in
//!   `app/navigation.ts`), so the swipe runs the renderer's own back.
//! - Behind the page is the launch screen's colour (`LaunchBackground` in
//!   `gen/apple/Assets.xcassets`, the renderer's canvas in light and dark),
//!   not the white or black wry picks, so nothing flashes before it paints.

use std::ffi::c_void;

use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use tauri::{AppHandle, Manager, Wry};

pub fn install(app: &AppHandle<Wry>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Err(e) = window.with_webview(|webview| unsafe { configure(webview.inner()) }) {
        eprintln!("dashpay: web view settings: {e}");
    }
}

/// `webview` is the WKWebView, on the main thread.
unsafe fn configure(webview: *mut c_void) {
    let Some(webview) = (unsafe { webview.cast::<AnyObject>().as_ref() }) else {
        return;
    };
    unsafe {
        let () = msg_send![webview, setAllowsBackForwardNavigationGestures: true];
        let name: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: c"LaunchBackground".as_ptr()];
        let color: *mut AnyObject = msg_send![class!(UIColor), colorNamed: name];
        if color.is_null() {
            return;
        }
        let () = msg_send![webview, setBackgroundColor: color];
        let parent: *mut AnyObject = msg_send![webview, superview];
        if let Some(parent) = parent.as_ref() {
            let () = msg_send![parent, setBackgroundColor: color];
        }
    }
}
