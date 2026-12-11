//! DashPay's OS shims on Android and iOS: everything the official Tauri
//! plugins do not cover, in one place (docs/mobile.md, "Native shell").
//!
//! - Rust: [`DwDevice`], reached through [`DwDeviceExt::dw_device`]. Each
//!   call forwards to the Kotlin or Swift method of the same name. On the
//!   desktop every call is [`Error::Unsupported`].
//! - Android: `android/src/main/java/DevicePlugin.kt` (`org.dash.wallet.device`).
//! - iOS: `ios/Sources/DevicePlugin.swift`.
//!
//! The renderer never calls this plugin: dw-app's `api::device` commands do,
//! so every call has one grant and one generated TypeScript wrapper.
//!
//! Another concern (the secure store) lives beside this one as its own
//! plugin: its own Rust module with an `init`, its own Kotlin and Swift
//! class, registered in dw-app's `shell::mobile` next to [`init`].

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginApi, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime};

#[cfg(mobile)]
mod mobile;
pub mod secure_store;

/// The plugin's name (`plugin:dw-device`); the Android class and the iOS
/// binding register under it.
pub const NAME: &str = "dw-device";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// This build or device has no such shim (every call on the desktop).
    #[error("unsupported on this device")]
    Unsupported,
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[cfg(mobile)]
    #[error(transparent)]
    Invoke(#[from] tauri::plugin::mobile::PluginInvokeError),
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Serialize)]
struct PingArgs<'a> {
    value: &'a str,
}

#[derive(Debug, Deserialize)]
struct PingReply {
    value: String,
}

/// What the device has, as the native side sees it.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeInfo {
    /// A vibrator (Android) or a phone's Taptic Engine (iOS).
    pub haptics: bool,
    pub camera: bool,
    /// The OS text size against its default (Android's font scale, iOS's
    /// Dynamic Type); 0 when the native side did not say.
    #[serde(default)]
    pub text_scale: f32,
}

/// An appearance the user chose ([`DwDevice::set_theme`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Theme {
    Light,
    Dark,
}

/// A launcher shortcut (Android's dynamic shortcuts, iOS's home-screen
/// quick actions): its title in the user's language, and the link it opens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LauncherShortcut {
    /// Stable id; also the icon's name (`ic_shortcut_<id>` on Android).
    pub id: String,
    pub title: String,
    pub url: String,
}

/// A file for the share sheet.
#[derive(Debug, Clone)]
pub struct ShareFile {
    /// The name the target app sees; only its last component is used.
    pub name: String,
    pub mime_type: String,
    pub data: Vec<u8>,
}

/// What [`DwDevice::share`] hands the share sheet.
#[derive(Debug, Clone, Default)]
pub struct Share {
    pub title: Option<String>,
    pub text: Option<String>,
    pub url: Option<String>,
    pub file: Option<ShareFile>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareArgs {
    title: Option<String>,
    text: Option<String>,
    url: Option<String>,
    path: Option<String>,
    mime_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ForegroundReply {
    active: bool,
}

#[derive(Debug, Deserialize)]
struct ShareReply {
    outcome: String,
}

/// The native side of the plugin.
pub struct DwDevice<R: Runtime> {
    #[cfg(mobile)]
    handle: tauri::plugin::PluginHandle<R>,
    #[cfg(not(mobile))]
    _app: AppHandle<R>,
}

impl<R: Runtime> DwDevice<R> {
    /// Sends `value` to the native side and back: proves the bridge is up.
    pub fn ping(&self, value: &str) -> Result<String> {
        self.call::<PingReply>("ping", PingArgs { value })
            .map(|r| r.value)
    }

    /// What the device has.
    pub fn info(&self) -> Result<NativeInfo> {
        self.call("info", ())
    }

    /// Whether the app is in the foreground and active now (Android: the
    /// activity is resumed; iOS: the application state is `.active`).
    pub fn foreground(&self) -> Result<bool> {
        self.call::<ForegroundReply>("foreground", ())
            .map(|r| r.active)
    }

    /// The app's appearance for the native window (`None`: the system's):
    /// Android's night mode (the window background and, from Android 12,
    /// the launch screen on the next start), iOS's interface style.
    pub fn set_theme(&self, theme: Option<Theme>) -> Result<()> {
        let theme = match theme {
            Some(Theme::Light) => "light",
            Some(Theme::Dark) => "dark",
            None => "system",
        };
        self.call::<serde_json::Value>("setTheme", serde_json::json!({ "theme": theme }))
            .map(drop)
    }

    /// The ids of the notifications tapped before [`Self::on_notification_tap`]
    /// listened (the one that launched the app), once (Android). On iOS none:
    /// the call puts the plugin's tap handling in place, and every tap from
    /// then on reaches the listener.
    pub fn launch_notifications(&self) -> Result<Vec<i32>> {
        #[derive(Deserialize)]
        struct Reply {
            ids: Vec<i32>,
        }
        self.call::<Reply>("launchNotification", ()).map(|r| r.ids)
    }

    /// Calls `tapped` with the id of each of the app's notifications tapped
    /// while it runs. tauri-plugin-notification's own event does not carry
    /// the notification on Android, and its iOS side crashes on one an
    /// earlier process posted (`NotificationTaps` in DevicePlugin.swift).
    /// `tapped` runs on the platform's main
    /// thread: it must not wait for anything that needs that thread (a
    /// plugin call, a path lookup).
    #[cfg(mobile)]
    pub fn on_notification_tap(&self, tapped: impl Fn(i32) + Send + Sync + 'static) -> Result<()> {
        use tauri::ipc::{Channel, InvokeResponseBody};
        #[derive(Serialize)]
        struct Listener {
            event: &'static str,
            handler: Channel<serde_json::Value>,
        }
        #[derive(Deserialize)]
        struct Tap {
            id: i32,
        }
        let handler = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body
                && let Ok(tap) = serde_json::from_str::<Tap>(&json)
            {
                tapped(tap.id);
            }
            Ok(())
        });
        self.handle.run_mobile_plugin::<()>(
            "registerListener",
            Listener {
                event: "notificationTap",
                handler,
            },
        )?;
        Ok(())
    }

    /// Replaces the app's launcher shortcuts.
    pub fn set_shortcuts(&self, shortcuts: &[LauncherShortcut]) -> Result<()> {
        self.call::<serde_json::Value>(
            "setShortcuts",
            serde_json::json!({ "shortcuts": shortcuts }),
        )
        .map(drop)
    }

    /// The system bars' icons: light (`true`, for a dark app) or dark.
    pub fn set_status_bar(&self, light_icons: bool) -> Result<()> {
        let style = if light_icons { "light" } else { "dark" };
        self.call::<serde_json::Value>("setStatusBar", serde_json::json!({ "style": style }))
            .map(drop)
    }

    /// iOS: lifts the copy of the launch screen the plugin keeps over the
    /// window while the renderer starts (`DevicePlugin.launchDone`).
    pub fn launch_done(&self) -> Result<()> {
        self.call::<serde_json::Value>("launchDone", serde_json::json!({}))
            .map(drop)
    }

    /// Keeps the window out of screenshots and recordings (Android:
    /// `FLAG_SECURE`), or covers it whenever the app is not active (the app
    /// switcher's snapshot) and while the screen is captured (iOS, which
    /// cannot block a screenshot). Returns once the window has it.
    pub fn set_secure(&self, on: bool) -> Result<()> {
        self.call::<serde_json::Value>("setSecure", serde_json::json!({ "on": on }))
            .map(drop)
    }

    /// The share sheet. `true` when the user picked a target. A file is
    /// written to the cache's `share/` directory first (the only place the
    /// Android file provider serves), replacing what an earlier share left.
    pub fn share(&self, share: Share, cache_dir: &std::path::Path) -> Result<bool> {
        let mut path = None;
        let mut mime_type = None;
        if let Some(file) = share.file {
            let dir = cache_dir.join("share");
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir)?;
            let name = std::path::Path::new(&file.name)
                .file_name()
                .ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "no file name")
                })?;
            let target = dir.join(name);
            std::fs::write(&target, &file.data)?;
            path = Some(target.to_string_lossy().into_owned());
            mime_type = Some(file.mime_type);
        }
        let reply: ShareReply = self.call(
            "share",
            ShareArgs {
                title: share.title,
                text: share.text,
                url: share.url,
                path,
                mime_type,
            },
        )?;
        Ok(reply.outcome == "shared")
    }

    /// Runs the native method `method` with `args`.
    #[cfg(mobile)]
    fn call<T: DeserializeOwned>(&self, method: &str, args: impl Serialize) -> Result<T> {
        Ok(self.handle.run_mobile_plugin(method, args)?)
    }

    #[cfg(not(mobile))]
    fn call<T: DeserializeOwned>(&self, _method: &str, _args: impl Serialize) -> Result<T> {
        Err(Error::Unsupported)
    }
}

/// [`DwDevice`] from any Tauri handle.
pub trait DwDeviceExt<R: Runtime> {
    fn dw_device(&self) -> &DwDevice<R>;
}

impl<R: Runtime, T: Manager<R>> DwDeviceExt<R> for T {
    fn dw_device(&self) -> &DwDevice<R> {
        self.state::<DwDevice<R>>().inner()
    }
}

/// The plugin, for `tauri::Builder::plugin`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new(NAME)
        .setup(|app, api| {
            app.manage(native(app, api)?);
            Ok(())
        })
        .build()
}

#[cfg(mobile)]
fn native<R: Runtime>(
    _app: &AppHandle<R>,
    api: PluginApi<R, ()>,
) -> std::result::Result<DwDevice<R>, Box<dyn std::error::Error>> {
    Ok(DwDevice {
        handle: mobile::register(api)?,
    })
}

#[cfg(not(mobile))]
fn native<R: Runtime>(
    app: &AppHandle<R>,
    _api: PluginApi<R, ()>,
) -> std::result::Result<DwDevice<R>, Box<dyn std::error::Error>> {
    Ok(DwDevice { _app: app.clone() })
}
