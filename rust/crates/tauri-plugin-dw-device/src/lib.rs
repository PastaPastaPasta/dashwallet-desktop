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

