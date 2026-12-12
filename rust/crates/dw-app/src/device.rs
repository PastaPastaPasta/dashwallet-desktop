use dw_vault::DeviceAuth;
use std::sync::Arc;

pub(crate) fn provider() -> Option<Arc<dyn DeviceAuth>> {
    #[cfg(any(windows, target_os = "macos"))]
    if !cfg!(any(test, feature = "selftest"))
        && (!cfg!(debug_assertions) || std::env::var("DW_TEST_DEVICE_AUTH").as_deref() == Ok("1"))
    {
        return Some(Arc::new(Native));
    }
    None
}

#[cfg(any(windows, target_os = "macos"))]
struct Native;

#[cfg(any(windows, target_os = "macos"))]
impl DeviceAuth for Native {
    fn available(&self) -> bool {
        dw_desktop::device::available()
    }

    fn derive(
        &self,
        dir: &std::path::Path,
        label: &str,
        enroll: bool,
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, dw_vault::VaultError> {
        dw_desktop::device::derive(dir, label, enroll)
            .ok_or(dw_vault::VaultError::QuickUnlockUnavailable)
    }

    fn remove(&self, dir: &std::path::Path, label: &str) -> Result<(), dw_vault::VaultError> {
        dw_desktop::device::remove(dir, label)
            .then_some(())
            .ok_or(dw_vault::VaultError::QuickUnlockUnavailable)
    }
}
