// No console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // SAFETY: first in `main`, while the process has one thread.
    #[cfg(target_os = "linux")]
    unsafe {
        dw_app::webkit_renderer_defaults();
        dw_app::gtk_theme_defaults();
    };
    dw_app::run();
}
