//! Auto-Lock's clock for time away from a phone app (docs/design/MOBILE-UNLOCK.md, "Auto-lock").
//!
//! Time away is measured on the boot clock ([`crate::pin_unlock::SystemBootClock`]): it counts
//! sleep and the user cannot set it. The wall clock is kept only as a second witness: one that
//! went backwards locks. A clock that cannot be read locks too (fail closed).

use crate::pin_unlock::BootInstant;

/// A system surface over the app (a Face ID prompt, a permission alert, Control Center; on
/// Android a window over the app with no `Resumed`) is not time away up to this long, or the
/// Auto-Lock setting if longer.
pub const COVERED_LIMIT_SECS: u64 = 180;

/// When the user left: the boot clock (`None` when it could not be read) and the wall clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Left {
    pub boot: Option<BootInstant>,
    pub wall_ms: u64,
}

/// The same two clocks now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Now {
    pub boot: Option<BootInstant>,
    pub wall_ms: u64,
}

/// Milliseconds away by the boot clock, when both readings are on the same boot.
pub fn away_ms(left: &Left, now: &Now) -> Option<u64> {
    match (left.boot, now.boot) {
        (Some(l), Some(n)) if l.boot_id == n.boot_id => {
            n.since_boot_ms.checked_sub(l.since_boot_ms)
        }
        _ => None,
    }
}

/// Whether the vault locks: `limit_secs` is the Auto-Lock setting (`None`: Never); `covered`
/// counts the time as a system surface over the app rather than time away, with its allowance.
/// Locks when the boot clock was unreadable either time, the phone rebooted, the boot clock
/// went backwards, the wall clock went backwards, or the time reached the limit.
pub fn locks(left: &Left, now: &Now, limit_secs: Option<u64>, covered: bool) -> bool {
    let Some(limit) = limit_secs else {
        return false;
    };
    let limit = if covered {
        limit.max(COVERED_LIMIT_SECS)
    } else {
        limit
    };
    if now.wall_ms < left.wall_ms {
        return true;
    }
    match away_ms(left, now) {
        Some(ms) => ms >= limit.saturating_mul(1000),
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOOT: [u8; 16] = [7; 16];

    fn at(boot_ms: u64, wall_ms: u64) -> (Option<BootInstant>, u64) {
        (
            Some(BootInstant {
                boot_id: BOOT,
                since_boot_ms: boot_ms,
            }),
            wall_ms,
        )
    }

    fn left(boot_ms: u64, wall_ms: u64) -> Left {
        let (boot, wall_ms) = at(boot_ms, wall_ms);
        Left { boot, wall_ms }
    }

    fn now(boot_ms: u64, wall_ms: u64) -> Now {
        let (boot, wall_ms) = at(boot_ms, wall_ms);
        Now { boot, wall_ms }
    }

    const DAY: u64 = 86_400_000;
    const MINUTE: Option<u64> = Some(60);
    const IMMEDIATELY: Option<u64> = Some(1);

    #[test]
    fn a_short_leave_stays_unlocked_and_one_past_the_limit_locks() {
        let l = left(10_000, 50 * DAY);
        assert!(!locks(&l, &now(40_000, 50 * DAY + 30_000), MINUTE, false));
        assert!(locks(&l, &now(70_000, 50 * DAY + 60_000), MINUTE, false));
    }

    #[test]
    fn the_wall_clock_set_back_locks_even_after_a_short_leave() {
        // The review's case: away a few seconds, the date set back a day.
        let l = left(10_000, 50 * DAY);
        assert!(locks(&l, &now(15_000, 49 * DAY), MINUTE, false));
        assert!(locks(&l, &now(15_000, 49 * DAY), IMMEDIATELY, false));
    }

    #[test]
    fn the_wall_clock_set_forward_does_not_shorten_or_lengthen_the_count() {
        let l = left(10_000, 50 * DAY);
        assert!(!locks(&l, &now(20_000, 52 * DAY), MINUTE, false));
        assert_eq!(away_ms(&l, &now(20_000, 52 * DAY)), Some(10_000));
    }

    #[test]
    fn a_long_sleep_counts_because_the_boot_clock_counts_sleep() {
        let l = left(10_000, 50 * DAY);
        assert!(locks(
            &l,
            &now(10_000 + 3_600_000, 50 * DAY + 3_600_000),
            MINUTE,
            false
        ));
    }

    #[test]
    fn a_reboot_locks() {
        let l = left(10_000_000, 50 * DAY);
        let n = Now {
            boot: Some(BootInstant {
                boot_id: [8; 16],
                since_boot_ms: 20_000_000,
            }),
            wall_ms: 50 * DAY + 1_000,
        };
        assert!(locks(&l, &n, MINUTE, false));
    }

    #[test]
    fn a_boot_clock_that_went_backwards_locks() {
        let l = left(10_000_000, 50 * DAY);
        assert!(locks(&l, &now(5_000, 50 * DAY + 1_000), MINUTE, false));
    }

    #[test]
    fn an_unreadable_boot_clock_locks_either_time() {
        let readable = left(10_000, 50 * DAY);
        let unreadable_now = Now {
            boot: None,
            wall_ms: 50 * DAY + 1_000,
        };
        assert!(locks(&readable, &unreadable_now, MINUTE, false));
        let unreadable_left = Left {
            boot: None,
            wall_ms: 50 * DAY,
        };
        assert!(locks(
            &unreadable_left,
            &now(11_000, 50 * DAY + 1_000),
            MINUTE,
            false
        ));
    }

    #[test]
    fn immediately_locks_after_a_second_away() {
        let l = left(10_000, 50 * DAY);
        assert!(!locks(&l, &now(10_400, 50 * DAY + 400), IMMEDIATELY, false));
        assert!(locks(
            &l,
            &now(11_000, 50 * DAY + 1_000),
            IMMEDIATELY,
            false
        ));
    }

    #[test]
    fn never_stays_never() {
        let l = left(10_000, 50 * DAY);
        assert!(!locks(&l, &now(10_000 + 30 * DAY, 80 * DAY), None, false));
        assert!(!locks(&l, &now(15_000, 49 * DAY), None, false));
    }

    #[test]
    fn a_system_surface_over_the_app_has_its_allowance_and_still_locks_past_it() {
        // A Face ID prompt or a share sheet's system window for two minutes: not away, also
        // with Immediately; held past three minutes it locks.
        let l = left(10_000, 50 * DAY);
        assert!(!locks(&l, &now(130_000, 50 * DAY + 120_000), MINUTE, true));
        assert!(!locks(
            &l,
            &now(130_000, 50 * DAY + 120_000),
            IMMEDIATELY,
            true
        ));
        assert!(locks(&l, &now(190_000, 50 * DAY + 180_000), MINUTE, true));
        // A setting longer than the allowance keeps its own length.
        assert!(!locks(
            &l,
            &now(250_000, 50 * DAY + 240_000),
            Some(300),
            true
        ));
        // A clock set back under a cover locks all the same.
        assert!(locks(&l, &now(20_000, 49 * DAY), MINUTE, true));
    }
}
