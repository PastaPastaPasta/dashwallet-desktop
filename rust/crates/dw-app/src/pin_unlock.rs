//! The app PIN of a phone wallet (docs/design/MOBILE-UNLOCK.md, "App PIN").
//!
//! A PIN wallet is a device-protected vault: its passphrase is the hex of a
//! random 32-byte secret S ([`DeviceSecret`]). The PIN releases S:
//!
//! - S is sealed with AES-256-GCM under Argon2id(PIN, per-seal salt), the
//!   slot's label as associated data, and the sealed bytes are kept in the
//!   secure store under a device-bound key (Android Keystore, iOS Keychain
//!   `ThisDeviceOnly`). Neither the blob without the device nor the device
//!   without the PIN opens it.
//! - A wrong PIN never reaches the vault (the seal refuses it first), so
//!   this module counts attempts itself: an [`AttemptRecord`] in the secure
//!   store, written with one more failure *before* a PIN is tried and reset
//!   only by a right one. Waits follow the vault throttle's schedule
//!   ([`dw_vault::throttle_wait_secs`]) on a clock that counts from boot, so
//!   neither a restart nor a wall-clock change shortens one; at
//!   [`PIN_MAX_ATTEMPTS`] the PIN and biometric items are destroyed, but
//!   only when every wallet's recovery phrase was backed up ([`Cap`]).
//! - A store error is never read as a destroyed PIN: a `KeyLost` read is
//!   checked against the store's own key state first.
//!
//! Nothing here stores, logs or returns the PIN; every copy of it, the
//! derived key and S is zeroed on drop.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use zeroize::Zeroizing;

use crate::device_unlock::{DeviceKeyState, DeviceSecret, DeviceStoreError, SECRET_LEN};

/// Digits in a PIN.
pub const PIN_LENGTH: usize = 6;
/// Failed PINs before the PIN and biometric items are destroyed, on a wallet
/// whose recovery phrase was backed up ([`Cap`]).
pub const PIN_MAX_ATTEMPTS: u32 = 10;
/// Argon2id cost of one PIN try: 64 MiB, 3 passes, one lane.
const KDF_M_KIB: u32 = 64 * 1024;
const KDF_T: u32 = 3;
const SEAL_VERSION: u8 = 1;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
/// version ‖ salt ‖ nonce ‖ AES-GCM(S) with its tag.
pub const SEALED_LEN: usize = 1 + SALT_LEN + NONCE_LEN + SECRET_LEN + TAG_LEN;
const RECORD_VERSION: u8 = 1;
/// version ‖ failures (u32 BE) ‖ has-last ‖ boot id (16) ‖ ms since boot (u64 BE).
pub const RECORD_LEN: usize = 1 + 4 + 1 + 16 + 8;

/// A PIN as typed: exactly [`PIN_LENGTH`] ASCII digits.
pub fn well_formed(pin: &str) -> bool {
    pin.len() == PIN_LENGTH && pin.bytes().all(|b| b.is_ascii_digit())
}

fn key_of(pin: &[u8], salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, DeviceStoreError> {
    let params = Params::new(KDF_M_KIB, KDF_T, 1, Some(32))
        .map_err(|e| DeviceStoreError::Failed(format!("pin kdf params: {e}")))?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(pin, salt, key.as_mut())
        .map_err(|e| DeviceStoreError::Failed(format!("pin kdf: {e}")))?;
    Ok(key)
}

fn random<const N: usize>() -> Result<[u8; N], DeviceStoreError> {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out)
        .map_err(|e| DeviceStoreError::Failed(format!("no randomness: {e}")))?;
    Ok(out)
}

/// S sealed under `pin` for the slot `label`.
pub fn seal(
    pin: &str,
    secret: &DeviceSecret,
    label: &str,
) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError> {
    let salt: [u8; SALT_LEN] = random()?;
    let nonce: [u8; NONCE_LEN] = random()?;
    let key = key_of(pin.as_bytes(), &salt)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref())
        .map_err(|e| DeviceStoreError::Failed(format!("pin seal: {e}")))?;
    let sealed = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: secret.bytes(),
                aad: label.as_bytes(),
            },
        )
        .map_err(|_| DeviceStoreError::Failed("pin seal".into()))?;
    let mut out = Zeroizing::new(Vec::with_capacity(SEALED_LEN));
    out.push(SEAL_VERSION);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Why a seal did not open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// The PIN is wrong (or the blob was made for another label).
    Wrong,
    /// The bytes are not a seal of this version (truncated, damaged).
    Malformed,
    Failed(String),
}

/// S from a seal made by [`seal`] for `label`.
pub fn open(pin: &str, sealed: &[u8], label: &str) -> Result<DeviceSecret, OpenError> {
    if sealed.len() != SEALED_LEN || sealed[0] != SEAL_VERSION {
        return Err(OpenError::Malformed);
    }
    let salt = &sealed[1..1 + SALT_LEN];
    let nonce = &sealed[1 + SALT_LEN..1 + SALT_LEN + NONCE_LEN];
    let body = &sealed[1 + SALT_LEN + NONCE_LEN..];
    let key = key_of(pin.as_bytes(), salt).map_err(|e| OpenError::Failed(e.to_string()))?;
    let cipher =
        Aes256Gcm::new_from_slice(key.as_ref()).map_err(|e| OpenError::Failed(e.to_string()))?;
    let secret = cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: body,
                aad: label.as_bytes(),
            },
        )
        .map_err(|_| OpenError::Wrong)?;
    DeviceSecret::from_key(Zeroizing::new(secret)).map_err(|e| OpenError::Failed(e.message))
}

/// A point on the clock waits run on: time since boot, which a wall-clock
/// change does not move and which restarts (with a new id) at a reboot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BootInstant {
    pub boot_id: [u8; 16],
    pub since_boot_ms: u64,
}

pub trait BootClock: Send + Sync {
    fn now(&self) -> Result<BootInstant, DeviceStoreError>;
}

/// The device's boot clock: Linux/Android `CLOCK_BOOTTIME` and
/// `/proc/sys/kernel/random/boot_id`; Darwin `CLOCK_MONOTONIC` (it counts
/// sleep) and `kern.bootsessionuuid`.
pub struct SystemBootClock;

/// The boot id a reading carries when the device's boot id could not be read
/// (docs/design/MOBILE-UNLOCK.md, "App PIN": a "new boot"). Its time is the
/// boot clock's.
pub const NO_BOOT_ID: [u8; 16] = [0xFB; 16];
/// The boot id when the boot clock itself could not be read: its time is
/// this process's monotonic clock, from the first reading.
pub const NO_BOOT_CLOCK: [u8; 16] = [0xFC; 16];

/// A stand-in reading's boot id.
pub fn is_fallback(boot_id: &[u8; 16]) -> bool {
    *boot_id == NO_BOOT_ID || *boot_id == NO_BOOT_CLOCK
}

impl SystemBootClock {
    /// The device's boot clock as it reads, or why it can't be read. Auto-Lock
    /// takes this one: an unreadable clock locks.
    pub fn read(&self) -> Result<BootInstant, DeviceStoreError> {
        Ok(BootInstant {
            boot_id: boot_id()?,
            since_boot_ms: since_boot_ms()?,
        })
    }
}

/// A reading that always exists, for PIN waits: a part that can't be read is
/// replaced by a stand-in whose id says so ([`NO_BOOT_ID`],
/// [`NO_BOOT_CLOCK`]). [`AttemptRecord::wait_secs`] counts such a reading
/// against a different one as no time passed, so a failing clock only
/// lengthens a wait and never makes the wallet unusable.
pub fn reading(
    boot_id: Result<[u8; 16], DeviceStoreError>,
    since_boot_ms: Result<u64, DeviceStoreError>,
    process_ms: impl FnOnce() -> u64,
) -> BootInstant {
    match (boot_id, since_boot_ms) {
        (Ok(boot_id), Ok(since_boot_ms)) => BootInstant {
            boot_id,
            since_boot_ms,
        },
        (Err(_), Ok(since_boot_ms)) => BootInstant {
            boot_id: NO_BOOT_ID,
            since_boot_ms,
        },
        (_, Err(_)) => BootInstant {
            boot_id: NO_BOOT_CLOCK,
            since_boot_ms: process_ms(),
        },
    }
}

fn process_ms() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    let start = *START.get_or_init(std::time::Instant::now);
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

impl BootClock for SystemBootClock {
    fn now(&self) -> Result<BootInstant, DeviceStoreError> {
        let boot = boot_id();
        let since = since_boot_ms();
        if let Err(e) = boot.as_ref().map(|_| ()).and(since.as_ref().map(|_| ())) {
            tracing::warn!(error = %e, "the boot clock is not readable: PIN waits count as from a new boot");
        }
        Ok(reading(boot, since, process_ms))
    }
}

fn uuid_bytes(text: &str) -> Result<[u8; 16], DeviceStoreError> {
    let hex: String = text.trim().chars().filter(|c| *c != '-').collect();
    let bytes = hex::decode(hex).map_err(|e| DeviceStoreError::Failed(format!("boot id: {e}")))?;
    bytes
        .try_into()
        .map_err(|_| DeviceStoreError::Failed("boot id: not 16 bytes".into()))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn boot_id() -> Result<[u8; 16], DeviceStoreError> {
    let text = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map_err(|e| DeviceStoreError::Failed(format!("boot id: {e}")))?;
    uuid_bytes(&text)
}

#[cfg(target_vendor = "apple")]
fn boot_id() -> Result<[u8; 16], DeviceStoreError> {
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    let name = c"kern.bootsessionuuid";
    // SAFETY: `buf` and `len` describe a writable buffer; the name is NUL-terminated.
    let rc = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 {
        return Err(DeviceStoreError::Failed(format!(
            "boot id: {}",
            std::io::Error::last_os_error()
        )));
    }
    let text = std::str::from_utf8(&buf[..len])
        .map_err(|_| DeviceStoreError::Failed("boot id: not text".into()))?;
    uuid_bytes(text.trim_end_matches('\0'))
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
fn boot_id() -> Result<[u8; 16], DeviceStoreError> {
    Err(DeviceStoreError::Failed(
        "no boot clock on this platform".into(),
    ))
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn since_boot_ms() -> Result<u64, DeviceStoreError> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const CLOCK: libc::clockid_t = libc::CLOCK_BOOTTIME;
    #[cfg(target_vendor = "apple")]
    const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC;
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `ts` is a valid out-pointer for the call.
    if unsafe { libc::clock_gettime(CLOCK, &mut ts) } != 0 {
        return Err(DeviceStoreError::Failed(format!(
            "boot clock: {}",
            std::io::Error::last_os_error()
        )));
    }
    Ok(u64::try_from(ts.tv_sec).unwrap_or(0) * 1000
        + u64::try_from(ts.tv_nsec).unwrap_or(0) / 1_000_000)
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
fn since_boot_ms() -> Result<u64, DeviceStoreError> {
    Err(DeviceStoreError::Failed(
        "no boot clock on this platform".into(),
    ))
}

/// Failed PINs in a row, and when the last one was counted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct AttemptRecord {
    pub failures: u32,
    pub last: Option<BootInstant>,
}

impl AttemptRecord {
    pub fn encode(&self) -> Zeroizing<Vec<u8>> {
        let mut out = Zeroizing::new(Vec::with_capacity(RECORD_LEN));
        out.push(RECORD_VERSION);
        out.extend_from_slice(&self.failures.to_be_bytes());
        match self.last {
            Some(at) => {
                out.push(1);
                out.extend_from_slice(&at.boot_id);
                out.extend_from_slice(&at.since_boot_ms.to_be_bytes());
            }
            None => out.extend_from_slice(&[0u8; 1 + 16 + 8]),
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Option<Self> {
        if bytes.len() != RECORD_LEN || bytes[0] != RECORD_VERSION {
            return None;
        }
        let failures = u32::from_be_bytes(bytes[1..5].try_into().ok()?);
        let last = match bytes[5] {
            0 => None,
            1 => Some(BootInstant {
                boot_id: bytes[6..22].try_into().ok()?,
                since_boot_ms: u64::from_be_bytes(bytes[22..30].try_into().ok()?),
            }),
            _ => return None,
        };
        Some(Self { failures, last })
    }

    /// Seconds before the next PIN may be tried. The wait counts on the
    /// boot clock from the last failure; after a reboot it counts from
    /// boot, so a restart never shortens it. A boot clock that went
    /// backwards on the same id counts as a reboot. A stand-in reading
    /// ([`is_fallback`]) against a different one counts no time at all.
    pub fn wait_secs(&self, now: BootInstant) -> u64 {
        let wait_ms = dw_vault::throttle_wait_secs(self.failures).saturating_mul(1000);
        let Some(last) = self.last else {
            return 0;
        };
        let elapsed = if last.boot_id == now.boot_id {
            now.since_boot_ms
                .checked_sub(last.since_boot_ms)
                .unwrap_or(now.since_boot_ms)
        } else if is_fallback(&last.boot_id) || is_fallback(&now.boot_id) {
            0
        } else {
            now.since_boot_ms
        };
        wait_ms.saturating_sub(elapsed).div_ceil(1000)
    }

    pub fn attempts_left(&self) -> u32 {
        PIN_MAX_ATTEMPTS.saturating_sub(self.failures)
    }

    /// The record as `cap` reads it: under [`Cap::Waits`] it holds no more
    /// failures than the longest wait's.
    pub fn under(mut self, cap: Cap) -> Self {
        if cap == Cap::Waits {
            self.failures = self.failures.min(WAITS_CAP);
        }
        self
    }
}

/// Bytes of the install mark: random, kept in a file that backups leave out
/// (docs/design/MOBILE-UNLOCK.md, "App PIN items (iOS)" 7a).
pub const MARK_LEN: usize = 16;

/// `record` as stored: followed by this install's mark, so a record that a
/// restored backup brings back, with the mark it was written under, no
/// longer matches.
pub fn bind_record(record: &[u8], mark: &[u8; MARK_LEN]) -> Zeroizing<Vec<u8>> {
    let mut out = Zeroizing::new(Vec::with_capacity(record.len() + MARK_LEN));
    out.extend_from_slice(record);
    out.extend_from_slice(mark);
    out
}

/// The record in `stored` when it was written under `mark`, or one from
/// before the mark ([`RECORD_LEN`] bytes, bound at the next attempt). Any
/// other mark or length is `None`, which reads as tampering.
pub fn unbind_record<'a>(stored: &'a [u8], mark: &[u8; MARK_LEN]) -> Option<&'a [u8]> {
    match stored.len() {
        RECORD_LEN => Some(stored),
        n if n == RECORD_LEN + MARK_LEN && stored[RECORD_LEN..] == mark[..] => {
            Some(&stored[..RECORD_LEN])
        }
        _ => None,
    }
}

/// The record a PIN slot falls back to when its own is missing or damaged
/// while the seal exists: someone removed it, so only the last three
/// attempts remain.
pub fn tampered_record(now: BootInstant) -> AttemptRecord {
    AttemptRecord {
        failures: PIN_MAX_ATTEMPTS.saturating_sub(3),
        last: Some(now),
    }
}

/// What the attempt gate needs from the secure store: the device-bound
/// items of one PIN slot.
pub trait PinItems {
    fn read_record(&self) -> Result<Option<Zeroizing<Vec<u8>>>, DeviceStoreError>;
    /// Durable before it returns: a PIN is tried only after this.
    fn write_record(&self, record: &[u8]) -> Result<(), DeviceStoreError>;
    fn read_seal(&self) -> Result<Zeroizing<Vec<u8>>, DeviceStoreError>;
    /// What the store says of the seal's entry and key, asked whenever a
    /// read says `KeyLost`: only `Missing` and `Invalidated` are believed.
    fn seal_state(&self) -> Result<DeviceKeyState, DeviceStoreError>;
    /// The same for the attempt record's entry.
    fn record_state(&self) -> Result<DeviceKeyState, DeviceStoreError>;
    /// The PIN, record and biometric items: the last attempt failed.
    fn destroy(&self) -> Result<(), DeviceStoreError>;
}

/// What the last failure may do (docs/design/MOBILE-UNLOCK.md, "App PIN").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    /// Every wallet's recovery phrase was backed up: the [`PIN_MAX_ATTEMPTS`]th
    /// failure destroys the PIN and biometric items.
    Destroys,
    /// A wallet's phrase was never backed up: nothing is destroyed; past the
    /// cap every attempt waits the longest wait.
    Waits,
}

/// Why a PIN attempt released nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinRefusal {
    /// Counted; `attempts_left` before the items are destroyed.
    Wrong { attempts_left: u32 },
    /// Not counted: the wait after earlier failures runs.
    Wait { secs: u64 },
    /// The last attempt failed (now or before), or the seal's entry is
    /// verifiably gone or damaged: the items are gone, the biometric item
    /// with them.
    Destroyed,
    /// The store says the seal's key was permanently invalidated (on Android,
    /// the screen lock was removed): the PIN can never open it again. Nothing
    /// is deleted; the biometric item may still open the wallet.
    Invalidated,
    /// The store failed; nothing was tried after the record failed to write.
    Store(DeviceStoreError),
}

/// A read that said `KeyLost`, checked against the store's own state of the
/// seal: a store that fails, or one that says the key is lost while its state
/// says present, is a store failure, never a destroyed PIN.
fn lost_seal(items: &dyn PinItems, why: String) -> PinRefusal {
    match items.seal_state() {
        Ok(DeviceKeyState::Missing) => PinRefusal::Destroyed,
        Ok(DeviceKeyState::Invalidated) => PinRefusal::Invalidated,
        Ok(DeviceKeyState::Present) => PinRefusal::Store(DeviceStoreError::Failed(format!(
            "the store refused a seal it holds: {why}"
        ))),
        Err(e) => PinRefusal::Store(e),
    }
}

/// The most failures a record holds under [`Cap::Waits`]: the longest wait.
const WAITS_CAP: u32 = PIN_MAX_ATTEMPTS - 1;

/// The record as it stands: a missing or damaged one reads as tampering
/// while the seal exists, and as destroyed once the seal is gone too. The
/// tampered record is written back, so its wait runs from the first time it
/// was seen rather than from every read.
pub fn current_record(
    items: &dyn PinItems,
    clock: &dyn BootClock,
) -> Result<AttemptRecord, PinRefusal> {
    let now = clock.now().map_err(PinRefusal::Store)?;
    match items.read_record() {
        Ok(Some(bytes)) => {
            if let Some(record) = AttemptRecord::decode(&bytes) {
                return Ok(record);
            }
        }
        Ok(None) => {}
        // Believed only when the store's state agrees the entry is gone (or
        // its key is, which the seal's check below says).
        Err(DeviceStoreError::KeyLost(why)) => match items.record_state() {
            Ok(DeviceKeyState::Missing | DeviceKeyState::Invalidated) => {}
            Ok(DeviceKeyState::Present) => {
                return Err(PinRefusal::Store(DeviceStoreError::Failed(format!(
                    "the store refused a record it holds: {why}"
                ))));
            }
            Err(e) => return Err(PinRefusal::Store(e)),
        },
        Err(e) => return Err(PinRefusal::Store(e)),
    }
    match items.read_seal() {
        Ok(_) => {
            let record = tampered_record(now);
            items
                .write_record(&record.encode())
                .map_err(PinRefusal::Store)?;
            Ok(record)
        }
        Err(DeviceStoreError::KeyLost(why)) => Err(lost_seal(items, why)),
        Err(e) => Err(PinRefusal::Store(e)),
    }
}

/// One PIN attempt. The caller holds the store's one-at-a-time lock, so no
/// two attempts read the same count.
///
/// 1. At the cap: destroy, refuse ([`Cap::Destroys`]). During a wait:
///    refuse, count nothing.
/// 2. Write the record with one more failure (durably).
/// 3. Open the seal. Right: reset the record and return S. Wrong: refuse,
///    destroying the items if that was the last attempt under
///    [`Cap::Destroys`]; under [`Cap::Waits`] the count stops at the longest
///    wait and nothing is destroyed.
pub fn attempt(
    items: &dyn PinItems,
    clock: &dyn BootClock,
    pin: &str,
    label: &str,
    cap: Cap,
) -> Result<DeviceSecret, PinRefusal> {
    let now = clock.now().map_err(PinRefusal::Store)?;
    let record = current_record(items, clock)?.under(cap);
    if cap == Cap::Destroys && record.failures >= PIN_MAX_ATTEMPTS {
        let _ = items.destroy();
        return Err(PinRefusal::Destroyed);
    }
    let wait = record.wait_secs(now);
    if wait > 0 {
        return Err(PinRefusal::Wait { secs: wait });
    }
    let counted = AttemptRecord {
        failures: match cap {
            Cap::Destroys => record.failures + 1,
            Cap::Waits => (record.failures + 1).min(WAITS_CAP),
        },
        last: Some(now),
    };
    items
        .write_record(&counted.encode())
        .map_err(PinRefusal::Store)?;
    let sealed = match items.read_seal() {
        Ok(sealed) => sealed,
        Err(DeviceStoreError::KeyLost(why)) => return Err(lost_seal(items, why)),
        Err(e) => return Err(PinRefusal::Store(e)),
    };
    match open(pin, &sealed, label) {
        Ok(secret) => {
            if let Err(e) = items.write_record(&AttemptRecord::default().encode()) {
                tracing::warn!(error = %e, "the PIN attempt record was not reset");
            }
            Ok(secret)
        }
        Err(OpenError::Wrong) | Err(OpenError::Malformed)
            if cap == Cap::Destroys && counted.failures >= PIN_MAX_ATTEMPTS =>
        {
            if let Err(e) = items.destroy() {
                tracing::warn!(error = %e, "the PIN items were not all destroyed");
            }
            Err(PinRefusal::Destroyed)
        }
        Err(OpenError::Wrong) => Err(PinRefusal::Wrong {
            attempts_left: match cap {
                Cap::Destroys => counted.attempts_left(),
                Cap::Waits => u32::MAX,
            },
        }),
        Err(OpenError::Malformed) => {
            if let Err(e) = items.destroy() {
                tracing::warn!(error = %e, "a damaged PIN seal was not removed");
            }
            Err(PinRefusal::Destroyed)
        }
        Err(OpenError::Failed(why)) => Err(PinRefusal::Store(DeviceStoreError::Failed(why))),
    }
}
