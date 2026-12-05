//! Scan with Camera (apps/desktop/src/components/cameraScan.ts): the
//! renderer reads QR codes from the camera with `getUserMedia`. The web view
//! may use the camera for the app's own pages, never the microphone or the
//! screen. The renderer opens the camera only while its scan sheet is open.
//! macOS still asks the user once (NSCameraUsageDescription, Info.plist), and
//! Windows' and the desktop's privacy settings still apply.

use tauri::plugin::TauriPlugin;
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Runtime, Webview};

/// The answer to the web view's request for `kind`; `app_page`: the request
/// comes from the app's own page (`is_app_url`).
pub fn permission(kind: PermissionKind, app_page: bool) -> PermissionResponse {
    match kind {
        PermissionKind::Camera if app_page => PermissionResponse::Allow,
        PermissionKind::Camera | PermissionKind::Microphone | PermissionKind::DisplayCapture => {
            PermissionResponse::Deny
        }
        _ => PermissionResponse::Default,
    }
}

/// [`permission`] for `webview`'s current page.
pub fn on_permission_request<R: Runtime>(
    webview: Webview<R>,
    kind: PermissionKind,
) -> PermissionResponse {
    let app_page = webview.url().is_ok_and(|url| crate::is_app_url(&url));
    permission(kind, app_page)
}

/// WebKitGTK leaves `getUserMedia` off: it is turned on as each web view is
/// created, on the main thread, before its page's first script can look for
/// `navigator.mediaDevices`. A WebKitGTK built without media streams or
/// without GStreamer's camera source still has none; the sheet says so.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("camera")
        .on_webview_ready(|webview| {
            #[cfg(all(target_os = "linux", not(test)))]
            {
                use webkit2gtk::{SettingsExt, WebViewExt};
                let set = webview.with_webview(|webview| {
                    if let Some(settings) = WebViewExt::settings(&webview.inner()) {
                        settings.set_enable_media_stream(true);
                    }
                });
                if let Err(e) = set {
                    eprintln!("dw-app: could not turn on the camera for the web view: {e}");
                }
            }
            #[cfg(not(all(target_os = "linux", not(test))))]
            let _ = webview;
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_camera_only_for_the_app_page_and_never_the_microphone_or_screen() {
        assert_eq!(
            permission(PermissionKind::Camera, true),
            PermissionResponse::Allow
        );
        assert_eq!(
            permission(PermissionKind::Camera, false),
            PermissionResponse::Deny
        );
        for app_page in [true, false] {
            assert_eq!(
                permission(PermissionKind::Microphone, app_page),
                PermissionResponse::Deny
            );
            assert_eq!(
                permission(PermissionKind::DisplayCapture, app_page),
                PermissionResponse::Deny
            );
            assert_eq!(
                permission(PermissionKind::Geolocation, app_page),
                PermissionResponse::Default
            );
            assert_eq!(
                permission(PermissionKind::ClipboardRead, app_page),
                PermissionResponse::Default
            );
        }
    }
}
