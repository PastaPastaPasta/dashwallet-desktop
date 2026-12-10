//! Scans memory for secret byte patterns as it is freed.
//!
//! A test binary installs [`InspectingAlloc`] as its `#[global_allocator]`
//! (or routes another allocator's frees through [`scan_freed`]) and runs the
//! code under test inside [`watch`]. Every buffer freed while the watch is on
//! is searched for each pattern before it goes back to the system allocator.
//!
//! One atomic word holds both the watch flag and the number of scans in
//! flight, so a scan either starts while the flag is set and is counted, or
//! sees the flag cleared and does nothing. [`watch`] rewrites the pattern
//! table only after clearing the flag and seeing the count reach zero.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::UnsafeCell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

const MAX_NEEDLES: usize = 8;
const MAX_NEEDLE_LEN: usize = 256;
const WATCH: usize = 1 << (usize::BITS - 1);

struct Table {
    count: usize,
    lens: [usize; MAX_NEEDLES],
    bytes: [[u8; MAX_NEEDLE_LEN]; MAX_NEEDLES],
}

struct SharedTable(UnsafeCell<Table>);

// SAFETY: `watch` writes the table only while `STATE == 0` (no watch, no scan
// in flight), and `scan_freed` reads it only between a successful increment of
// `STATE` with `WATCH` set and the matching decrement. Both sides go through
// the single `STATE` word, so the accesses never overlap and are ordered by
// its acquire/release operations.
unsafe impl Sync for SharedTable {}

static STATE: AtomicUsize = AtomicUsize::new(0);
static WATCH_LOCK: Mutex<()> = Mutex::new(());
static TABLE: SharedTable = SharedTable(UnsafeCell::new(Table {
    count: 0,
    lens: [0; MAX_NEEDLES],
    bytes: [[0; MAX_NEEDLE_LEN]; MAX_NEEDLES],
}));
static HITS: [AtomicUsize; MAX_NEEDLES] = [const { AtomicUsize::new(0) }; MAX_NEEDLES];

/// Makes every byte of `ptr..ptr + len` an initialized value.
///
/// A freed buffer may hold bytes nobody wrote, and reading those as `u8` is
/// undefined behaviour. The compiler must assume an `asm!` block that is given
/// the pointer may have written any initialized bytes behind it; the block
/// emits no instructions, so what the scan then reads is what the hardware
/// holds.
///
/// # Safety
/// `ptr..ptr + len` must lie inside one live allocation that nothing else is
/// accessing.
#[inline(always)]
unsafe fn freeze(ptr: *mut u8, len: usize) {
    // SAFETY: the empty template touches no registers, flags or stack.
    unsafe {
        std::arch::asm!(
            "/* {0} {1} */",
            in(reg) ptr,
            in(reg) len,
            options(nostack, preserves_flags)
        );
    }
}

/// Counts each watched pattern found in `ptr..ptr + len`, if a watch is on.
///
/// # Safety
/// `ptr..ptr + len` must be an allocation the caller is about to free, with no
/// other access to it until this returns.
pub unsafe fn scan_freed(ptr: *mut u8, len: usize) {
    if len == 0 {
        return;
    }
    let mut state = STATE.load(Ordering::Relaxed);
    loop {
        if state & WATCH == 0 {
            return;
        }
        match STATE.compare_exchange_weak(state, state + 1, Ordering::Acquire, Ordering::Relaxed) {
            Ok(_) => break,
            Err(now) => state = now,
        }
    }
    // SAFETY: the caller owns the buffer; `freeze` makes its bytes readable.
    let haystack = unsafe {
        freeze(ptr, len);
        std::slice::from_raw_parts(ptr, len)
    };
    // SAFETY: the increment above read `WATCH` set, so `watch` cannot touch the
    // table until this scan's decrement below.
    let table = unsafe { &*TABLE.0.get() };
    let patterns = table.lens.iter().zip(&table.bytes).take(table.count);
    for ((&n, bytes), hits) in patterns.zip(&HITS) {
        let needle = &bytes[..n];
        if haystack.windows(n).any(|w| w == needle) {
            hits.fetch_add(1, Ordering::Relaxed);
        }
    }
    STATE.fetch_sub(1, Ordering::Release);
}

/// Runs `f` with the watch on and returns the label and hit count of every
/// pattern found in a buffer freed meanwhile, by any thread.
///
/// Callers that share a test binary must also serialize their test bodies, so
/// one test's frees do not land in another's watch.
pub fn watch<'a>(needles: &[(&'a str, &[u8])], f: impl FnOnce()) -> Vec<(&'a str, usize)> {
    assert!(needles.len() <= MAX_NEEDLES, "too many patterns");
    assert!(
        needles
            .iter()
            .all(|(_, n)| !n.is_empty() && n.len() <= MAX_NEEDLE_LEN),
        "pattern length must be 1..={MAX_NEEDLE_LEN}"
    );
    let _exclusive = WATCH_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(STATE.load(Ordering::Acquire), 0);
    {
        // SAFETY: `STATE == 0` and `WATCH_LOCK` is held: no scan can start
        // until the store below sets `WATCH`.
        let table = unsafe { &mut *TABLE.0.get() };
        table.count = needles.len();
        for (i, (_, bytes)) in needles.iter().enumerate() {
            table.lens[i] = bytes.len();
            table.bytes[i][..bytes.len()].copy_from_slice(bytes);
            HITS[i].store(0, Ordering::Relaxed);
        }
    }
    STATE.store(WATCH, Ordering::Release);

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));

    STATE.fetch_and(!WATCH, Ordering::AcqRel);
    while STATE.load(Ordering::Acquire) != 0 {
        std::hint::spin_loop();
    }
    if let Err(payload) = result {
        std::panic::resume_unwind(payload);
    }
    needles
        .iter()
        .enumerate()
        .filter_map(|(i, (label, _))| {
            let n = HITS[i].load(Ordering::Relaxed);
            (n > 0).then_some((*label, n))
        })
        .collect()
}

/// The system allocator, with every free scanned by [`scan_freed`].
pub struct InspectingAlloc;

// SAFETY: every call forwards to `System` with the caller's arguments; the
// scan only reads the buffer being freed.
unsafe impl GlobalAlloc for InspectingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe {
            scan_freed(ptr, layout.size());
            System.dealloc(ptr, layout);
        }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if STATE.load(Ordering::Relaxed) & WATCH == 0 {
            return unsafe { System.realloc(ptr, layout, new_size) };
        }
        // Move by hand so the old buffer is scanned before it is freed.
        let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
            return std::ptr::null_mut();
        };
        let new_ptr = unsafe { System.alloc(new_layout) };
        if !new_ptr.is_null() {
            unsafe {
                std::ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
                self.dealloc(ptr, layout);
            }
        }
        new_ptr
    }
}
