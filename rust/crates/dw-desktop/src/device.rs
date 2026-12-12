use std::path::Path;
use zeroize::Zeroizing;

#[cfg(target_os = "macos")]
#[path = "device/macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "device/windows.rs"]
mod platform;

pub use platform::available;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeviceError {
    Unavailable,
    AttestationUnsupported,
    AttestationFailed,
}

fn valid(label: &str) -> bool {
    label.len() == 64 && label.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn derive(dir: &Path, label: &str, enroll: bool) -> Result<Zeroizing<[u8; 32]>, DeviceError> {
    if !valid(label) {
        return Err(DeviceError::Unavailable);
    }
    #[cfg(target_os = "macos")]
    {
        platform::derive(dir, label, enroll).ok_or(DeviceError::Unavailable)
    }
    #[cfg(windows)]
    platform::derive(dir, label, enroll)
}

pub fn remove(dir: &Path, label: &str) -> bool {
    valid(label) && platform::remove(dir, label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires an enrolled device and interactive user consent"]
    fn native_round_trip() {
        if std::env::var("DW_TEST_DEVICE_AUTH").as_deref() != Ok("1") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let label = format!(
            "{:064x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        assert!(available());
        let initial = derive(dir.path(), &label, true).expect("enroll");
        let opened = derive(dir.path(), &label, false);
        assert!(remove(dir.path(), &label));
        assert!(opened.is_ok_and(|key| key == initial));
        assert!(derive(dir.path(), &label, false).is_err());
    }
}
