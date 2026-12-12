//! The device the app runs on (`shell::device`): its facts for the
//! renderer's `app/device.ts`, and the native calls behind `device.*`.
//! Each call is `app.device_unsupported` where the device lacks it (every
//! call on the desktop) and `app.device` when the OS refused or failed.

use std::sync::Arc;

use crate::error::{AppCode, AppError};
use crate::ipc::commands;
use crate::shell::notices::ShellTexts;
use crate::shell::device::{
    BarStyle, DeviceError, DeviceInfo, HapticKind, Located, NativeDevice, NotificationPermission,
    PasteHint, PastePlace, ShareContent, ShareOutcome,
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

/// Hands a file to the OS share sheet (a phone's "save or send" for an
/// export: `save_file_as`, `backup_wallet`, `export_for_core` under
/// `cfg(mobile)`). `true` when the user picked a target.
#[cfg_attr(not(mobile), allow(dead_code))]
pub(crate) async fn share_file(
    state: &crate::state::AppState,
    name: &str,
    data: &[u8],
) -> Result<bool, AppError> {
    use ::base64::Engine as _;
    let content = ShareContent {
        title: Some(name.to_owned()),
        text: None,
        url: None,
        file: Some(crate::shell::device::ShareFile {
            name: name.to_owned(),
            mime_type: mime_type(name).to_owned(),
            data_base64: ::base64::engine::general_purpose::STANDARD.encode(data),
        }),
    };
    let outcome = native(state.shell.device(), move |d| d.share(content)).await?;
    Ok(outcome == ShareOutcome::Shared)
}

/// A file's type for the receiving app, by its extension.
fn mime_type(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).as_deref() {
        Some("csv") => "text/csv",
        Some("txt") => "text/plain",
        Some("json") => "application/json",
        Some("png") => "image/png",
        _ => "application/octet-stream",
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

#[cfg(test)]
mod tests {
    #[test]
    fn exports_carry_their_type() {
        assert_eq!(super::mime_type("DashPay history 2026-12-11.csv"), "text/csv");
        assert_eq!(super::mime_type("wallet.dwbackup"), "application/octet-stream");
        assert_eq!(super::mime_type("noext"), "application/octet-stream");
    }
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

    /// Whether the OS shows the app's notifications; with `prompt_user`,
    /// the user is first prompted if they were not prompted yet.
    #[facade()]
    fn device_notifications(state, prompt_user: bool) -> NotificationPermission {
        native(state.shell.device(), move |d| d.notifications(prompt_user)).await
    }

    /// Shows an OS notification now (a payment while the app is in the
    /// background). The renderer decides what it says and when.
    #[facade()]
    fn device_notify(state, title: String, body: String) -> () {
        native(state.shell.device(), move |d| d.notify(&title, &body, None)).await
    }

    /// The pasteboard's text (`null`: none, or the user refused). iOS 16+
    /// asks the user each time ("Allow Paste") unless the app's "Paste from
    /// Other Apps" setting allows it; iOS 15 shows a "pasted from" banner.
    /// The one-tap way is `device_paste_button`.
    #[facade()]
    fn device_paste_text(state) -> Option<String> {
        native(state.shell.device(), |d| d.paste_text()).await
    }

    /// Whether the pasteboard holds text, without reading it: no prompt,
    /// no banner. For offering Paste only when it would paste something.
    #[facade()]
    fn device_paste_hint(state) -> PasteHint {
        native(state.shell.device(), |d| d.paste_hint()).await
    }

    /// Puts the system's own Paste button (iOS 16+) over the renderer's at
    /// `place`, or removes it (`null`). One tap pastes with no prompt; the
    /// text arrives as the shell event `pasted`. `true` when it is shown.
    /// The renderer moves it whenever its button moves, and removes it when
    /// the button goes.
    #[facade()]
    fn device_paste_button(state, place: Option<PastePlace>) -> bool {
        native(state.shell.device(), move |d| d.paste_button(place)).await
    }

    /// Opens the app's page in the system settings (a permission the user
    /// refused: camera, location).
    #[facade()]
    fn device_open_app_settings(state) -> () {
        native(state.shell.device(), |d| d.open_app_settings()).await
    }

    /// Full screen brightness, and the screen kept on, while `on` (a gift
    /// card's code at a till). The user's brightness returns with `off` and
    /// whenever the app leaves the front, and comes back on return.
    #[facade()]
    fn device_set_screen_bright(state, on: bool) -> () {
        native(state.shell.device(), move |d| d.set_screen_bright(on)).await
    }

    /// Where the device is, once, behind the OS's when-in-use permission
    /// (asked the first time). `denied` leads to Settings, `unavailable` to
    /// the manual place entry.
    #[facade()]
    fn device_locate(state) -> Located {
        native(state.shell.device(), |d| d.locate()).await
    }

    /// The renderer's words, in the user's language, for what the shell
    /// shows outside the web view: the background notifications and the
    /// launcher shortcuts. Sent at start and when the language changes.
    #[facade()]
    fn device_set_texts(state, texts: ShellTexts) -> () {
        native(state.shell.device(), move |d| d.set_texts(texts)).await
    }
}
