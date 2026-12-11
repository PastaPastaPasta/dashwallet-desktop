//! The device the app runs on (`shell::device`): its facts for the
//! renderer's `app/device.ts`, and the native calls behind `device.*`.
//! Each call is `app.device_unsupported` where the device lacks it (every
//! call on the desktop) and `app.device` when the OS refused or failed.

use std::sync::Arc;

use crate::error::{AppCode, AppError};
use crate::ipc::commands;
use crate::shell::device::{
    BarStyle, DeviceError, DeviceInfo, HapticKind, NativeDevice, NotificationPermission,
    ShareContent, ShareOutcome,
};

pub(crate) const EXCLUDED: &[(&str, &str)] = &[];

impl From<DeviceError> for AppError {
    fn from(e: DeviceError) -> Self {
        match e {
            DeviceError::Unsupported => AppError::new(
                AppCode::DeviceUnsupported,
                "not available on this device",
            ),
            DeviceError::Failed(why) => AppError::new(AppCode::Device, why),
        }
    }
}

/// Runs a blocking native call off the async runtime.
async fn native<T: Send + 'static>(
    device: Arc<dyn NativeDevice>,
    call: impl FnOnce(&dyn NativeDevice) -> Result<T, DeviceError> + Send + 'static,
) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(move || call(&*device))
        .await
        .map_err(|e| AppError::new(AppCode::Device, e.to_string()))?
        .map_err(Into::into)
}

commands! {
    /// What the device is and what this build can do on it: the OS,
    /// whether it is a phone, and a flag per native call that works here.
    #[facade()]
    fn device_info(state) -> DeviceInfo {
        Ok(state.shell.device().info())
    }

    /// A short feel (a tap, a success, an error).
    #[facade()]
    fn device_haptic(state, kind: HapticKind) -> () {
        native(state.shell.device(), move |d| d.haptic(kind)).await
    }

    /// The OS share sheet with `content`; answers once it closed.
    #[facade()]
    fn device_share(state, content: ShareContent) -> ShareOutcome {
        if content.text.is_none() && content.url.is_none() && content.file.is_none() {
            return Err(AppError::new(AppCode::Device, "nothing to share"));
        }
        native(state.shell.device(), move |d| d.share(content)).await
    }

    /// The system bars' icon colour, to follow the app's theme.
    #[facade()]
    fn device_set_status_bar(state, style: BarStyle) -> () {
        native(state.shell.device(), move |d| d.set_status_bar(style)).await
    }

    /// Opens the OS maps app at `query` (an address, or `lat,lon`).
    #[facade()]
    fn device_open_maps(state, query: String) -> () {
        native(state.shell.device(), move |d| d.open_maps(&query)).await
    }

    /// Whether the OS shows the app's notifications; with `ask`, asks the
    /// user first if they were not asked yet.
    #[facade()]
    fn device_notifications(state, ask: bool) -> NotificationPermission {
        native(state.shell.device(), move |d| d.notifications(ask)).await
    }

    /// Shows an OS notification now (a payment while the app is in the
    /// background). The renderer decides what it says and when.
    #[facade()]
    fn device_notify(state, title: String, body: String) -> () {
        native(state.shell.device(), move |d| d.notify(&title, &body)).await
    }
}
