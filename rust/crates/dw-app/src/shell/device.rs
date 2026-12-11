//! The device the app runs on, for the renderer's `app/device.ts`: what it
//! is and what it can do ([`DeviceInfo`]), and the native calls behind
//! `device.*` (`api::device`).
//!
//! On the desktop the answers are this build's own facts and every native
//! call is unsupported. On Android and iOS `shell::mobile` installs a
//! [`NativeDevice`] backed by the official plugins and our own
//! `tauri-plugin-dw-device`. Adding a call: a method here with a default of
//! [`unsupported`], its implementation in `shell::mobile`, a command in
//! `api::device` and its wrapper in `app/device.ts`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The OS the app runs on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DeviceOs {
    Macos,
    Windows,
    Linux,
    Android,
    Ios,
}

impl DeviceOs {
    pub const fn current() -> Self {
        if cfg!(target_os = "android") {
            DeviceOs::Android
        } else if cfg!(target_os = "ios") {
            DeviceOs::Ios
        } else if cfg!(target_os = "macos") {
            DeviceOs::Macos
        } else if cfg!(windows) {
            DeviceOs::Windows
        } else {
            DeviceOs::Linux
        }
    }
}

/// What this build, on this device, can do. Each flag is true only when
/// the call behind it works here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCapabilities {
    /// `device_haptic` gives a feel.
    pub haptics: bool,
    /// `device_share` opens the OS share sheet.
    pub share: bool,
    /// The official barcode scanner plugin is there and the device has a
    /// camera (`plugin:barcode-scanner|scan`, from `app/device.ts` only).
    pub native_scan: bool,
    /// The OS has a back gesture or button that reaches the renderer's history.
    pub system_back: bool,
    /// `shell_sync`'s `secretShown` really keeps the screen out of
    /// screenshots, recordings and the app switcher.
    pub screen_protection: bool,
    /// The OS can show the app's notifications (`device_notifications`,
    /// `device_notify`).
    pub notifications: bool,
    /// `device_open_maps` opens the OS's maps app.
    pub maps: bool,
    /// A file manager the app can show a folder in, and paths the user
    /// browses (a computer).
    pub file_manager: bool,
    /// The app can start with the user's session.
    pub launch_at_login: bool,
    /// A screen region to read a QR code from (a computer's).
    pub screen_capture: bool,
    /// The app updates itself (otherwise an app store does).
    pub self_update: bool,
    /// The web view reads clipboard text on request (Paste beside a field):
    /// WKWebView shows the system Paste bubble. Absent where the shell does not
    /// know, so the renderer asks the web view itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paste_text: Option<bool>,
}

/// What `device_info` answers.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub os: DeviceOs,
    /// A phone or tablet build.
    pub mobile: bool,
    pub capabilities: DeviceCapabilities,
    /// The OS text size against its default, where it is not 1 (a phone's
    /// accessibility setting, which its web view does not apply itself).
    #[ts(optional)]
    pub text_scale: Option<f32>,
}

impl DeviceInfo {
    /// This build without a native device: the desktop's facts.
    pub fn desktop() -> Self {
        let os = DeviceOs::current();
        DeviceInfo {
            os,
            mobile: cfg!(mobile),
            text_scale: None,
            capabilities: DeviceCapabilities {
                screen_protection: matches!(os, DeviceOs::Macos | DeviceOs::Windows),
                file_manager: cfg!(desktop),
                launch_at_login: cfg!(desktop),
                screen_capture: cfg!(desktop),
                self_update: cfg!(desktop),
                ..DeviceCapabilities::default()
            },
        }
    }
}

/// A feel for `device_haptic`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum HapticKind {
    Selection,
    Light,
    Success,
    Warning,
    Error,
}

/// What `device_share` hands the share sheet: text, a link, a file, or
/// several of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShareContent {
    #[ts(optional)]
    pub title: Option<String>,
    #[ts(optional)]
    pub text: Option<String>,
    #[ts(optional)]
    pub url: Option<String>,
    #[ts(optional)]
    pub file: Option<ShareFile>,
}

/// A file for the share sheet (a CSV, a QR image).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShareFile {
    /// The name the receiving app sees.
    pub name: String,
    pub mime_type: String,
    /// The bytes, base64.
    pub data_base64: String,
}

/// How the share sheet closed, as far as the OS tells.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ShareOutcome {
    Shared,
    Cancelled,
}

/// The system bars' icons: `light` icons for a dark app, `dark` for a light one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BarStyle {
    Light,
    Dark,
}

/// The OS's answer about notifications.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NotificationPermission {
    Granted,
    Denied,
    /// Not asked yet: `device_notifications(true)` asks.
    Prompt,
}

/// Why a native call did not run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceError {
    /// Not on this build or device.
    Unsupported,
    /// The OS refused or the call failed.
    Failed(String),
}

pub type DeviceResult<T> = Result<T, DeviceError>;

pub fn unsupported<T>() -> DeviceResult<T> {
    Err(DeviceError::Unsupported)
}

/// The native side of `device.*`. Calls block (a mobile plugin call waits
/// for the main thread); `api::device` runs them off the async runtime.
pub trait NativeDevice: Send + Sync {
    fn info(&self) -> DeviceInfo;
    fn haptic(&self, _kind: HapticKind) -> DeviceResult<()> {
        unsupported()
    }
    fn share(&self, _content: ShareContent) -> DeviceResult<ShareOutcome> {
        unsupported()
    }
    fn set_status_bar(&self, _style: BarStyle) -> DeviceResult<()> {
        unsupported()
    }
    /// Opens the maps app at `query` (an address or `lat,lon`).
    fn open_maps(&self, _query: &str) -> DeviceResult<()> {
        unsupported()
    }
    /// Notifications' state; asks the OS first when `ask` and not yet asked.
    fn notifications(&self, _ask: bool) -> DeviceResult<NotificationPermission> {
        unsupported()
    }
    /// The app is in front and active (shell::notices, the background
    /// Auto-Lock); the desktop's window always counts as in front.
    fn foreground(&self) -> bool {
        true
    }
    /// Shows a notification now; a tap on it opens `target`.
    fn notify(
        &self,
        _title: &str,
        _body: &str,
        _target: Option<&super::OpenTarget>,
    ) -> DeviceResult<()> {
        unsupported()
    }
    /// The renderer's first frame worth showing is up: a launch screen the
    /// shell keeps over the window goes (iOS).
    fn launch_done(&self) {}

    /// Keeps the renderer's words for what the shell shows outside the web
    /// view (notifications, launcher shortcuts).
    fn set_texts(&self, _texts: super::notices::ShellTexts) -> DeviceResult<()> {
        Ok(())
    }
}

/// The desktop: its facts, no native calls.
pub struct Desktop;

impl NativeDevice for Desktop {
    fn info(&self) -> DeviceInfo {
        DeviceInfo::desktop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_desktop_reports_its_own_build() {
        let info = Desktop.info();
        assert_eq!(info.os, DeviceOs::current());
        assert!(!info.mobile);
        let caps = info.capabilities;
        assert!(
            caps.file_manager && caps.self_update && caps.launch_at_login && caps.screen_capture
        );
        assert!(!caps.haptics && !caps.share && !caps.native_scan && !caps.system_back);
        assert_eq!(
            caps.screen_protection,
            cfg!(any(target_os = "macos", windows))
        );
        assert_eq!(
            Desktop.haptic(HapticKind::Light),
            Err(DeviceError::Unsupported)
        );
    }

    #[test]
    fn info_serialises_for_the_renderer() {
        let json = serde_json::to_value(DeviceInfo {
            os: DeviceOs::Android,
            mobile: true,
            text_scale: Some(1.3),
            capabilities: DeviceCapabilities {
                native_scan: true,
                ..Default::default()
            },
        })
        .unwrap();
        assert_eq!(json["os"], "android");
        assert_eq!(json["capabilities"]["nativeScan"], true);
        assert_eq!(json["capabilities"]["fileManager"], false);
    }
}
