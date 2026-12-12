use std::io::{Read, Write};
use std::path::Path;
use zeroize::Zeroizing;

unsafe extern "C" {
    fn dash_touch_available() -> bool;
    fn dash_touch_derive(
        label: *const u8,
        blob: *mut u8,
        length: usize,
        capacity: usize,
        output: *mut u8,
    ) -> usize;
}

pub fn available() -> bool {
    unsafe { dash_touch_available() }
}

pub(super) fn derive(dir: &Path, label: &str, enroll: bool) -> Option<Zeroizing<[u8; 32]>> {
    let path = dir.join(format!("touch-{label}"));
    const MAX: usize = 4096;
    let mut blob = Vec::new();
    if !enroll {
        dw_fs::open_owner_only(&path)
            .ok()?
            .take(MAX as u64 + 1)
            .read_to_end(&mut blob)
            .ok()?;
        if blob.is_empty() || blob.len() > MAX {
            return None;
        }
    }
    let length = blob.len();
    blob.resize(MAX, 0);
    let mut output = Zeroizing::new([0; 32]);
    let written = unsafe {
        dash_touch_derive(
            label.as_ptr(),
            blob.as_mut_ptr(),
            length,
            MAX,
            output.as_mut_ptr(),
        )
    };
    if written == 0 || written > MAX {
        return None;
    }
    if enroll {
        let mut file = dw_fs::create_new_owner_only(&path).ok()?;
        if file
            .write_all(&blob[..written])
            .and_then(|()| file.sync_all())
            .is_err()
        {
            let _ = std::fs::remove_file(path);
            return None;
        }
    }
    Some(output)
}

pub(super) fn remove(dir: &Path, label: &str) -> bool {
    match std::fs::remove_file(dir.join(format!("touch-{label}"))) {
        Ok(()) => true,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}
