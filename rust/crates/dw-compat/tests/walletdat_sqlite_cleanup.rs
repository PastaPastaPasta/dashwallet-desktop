#![cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
//! Verifies that wiping the in-memory wallet.dat export database leaves no
//! copy of a record in memory SQLite frees.
//!
//! SQLite's own allocations do not go through Rust's global allocator, so this
//! binary routes them through an allocator whose frees `heap_probe` scans.
//! `sqlite3_config` must run before SQLite initializes, hence a binary of its
//! own with a single test.

use std::alloc::{GlobalAlloc, Layout, System};
use std::ffi::{c_int, c_void};

use dw_compat::walletdat::wipe_in_memory_db;
use dw_testutil::heap_probe;
use rusqlite::ffi;

const HEADER: usize = 16;

fn layout(size: usize) -> Layout {
    Layout::from_size_align(HEADER + size, HEADER).unwrap()
}

unsafe extern "C" fn x_malloc(n: c_int) -> *mut c_void {
    let Ok(size) = usize::try_from(n) else {
        return std::ptr::null_mut();
    };
    unsafe {
        let base = System.alloc(layout(size));
        if base.is_null() {
            return std::ptr::null_mut();
        }
        base.cast::<usize>().write(size);
        base.add(HEADER).cast()
    }
}

unsafe fn size_of_block(p: *mut c_void) -> usize {
    unsafe { p.cast::<u8>().sub(HEADER).cast::<usize>().read() }
}

unsafe extern "C" fn x_free(p: *mut c_void) {
    if p.is_null() {
        return;
    }
    unsafe {
        let size = size_of_block(p);
        heap_probe::scan_freed(p.cast(), size);
        System.dealloc(p.cast::<u8>().sub(HEADER), layout(size));
    }
}

unsafe extern "C" fn x_realloc(p: *mut c_void, n: c_int) -> *mut c_void {
    unsafe {
        let new = x_malloc(n);
        if !new.is_null() && !p.is_null() {
            let keep = size_of_block(p).min(usize::try_from(n).unwrap_or(0));
            std::ptr::copy_nonoverlapping(p.cast::<u8>(), new.cast::<u8>(), keep);
            x_free(p);
        }
        new
    }
}

unsafe extern "C" fn x_size(p: *mut c_void) -> c_int {
    if p.is_null() {
        return 0;
    }
    unsafe { size_of_block(p) as c_int }
}

unsafe extern "C" fn x_roundup(n: c_int) -> c_int {
    (n + 7) & !7
}

unsafe extern "C" fn x_init(_: *mut c_void) -> c_int {
    ffi::SQLITE_OK
}

unsafe extern "C" fn x_shutdown(_: *mut c_void) {}

#[test]
fn wiping_the_export_database_frees_no_copy_of_a_record() {
    let methods = ffi::sqlite3_mem_methods {
        xMalloc: Some(x_malloc),
        xFree: Some(x_free),
        xRealloc: Some(x_realloc),
        xSize: Some(x_size),
        xRoundup: Some(x_roundup),
        xInit: Some(x_init),
        xShutdown: Some(x_shutdown),
        pAppData: std::ptr::null_mut(),
    };
    // SAFETY: nothing in this binary has touched SQLite yet, and SQLite copies
    // the method table before the call returns.
    let rc = unsafe { ffi::sqlite3_config(ffi::SQLITE_CONFIG_MALLOC, &raw const methods) };
    assert_eq!(rc, ffi::SQLITE_OK);

    let secret: Vec<u8> = (0..600u32)
        .map(|i| (i.wrapping_mul(131) ^ 0xa5) as u8)
        .collect();
    let needle = &secret[100..356];
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE main (key BLOB PRIMARY KEY, value BLOB NOT NULL);")
        .unwrap();
    let tx = conn.unchecked_transaction().unwrap();
    for i in 0..20u8 {
        tx.execute(
            "INSERT INTO main (key, value) VALUES (?1, ?2)",
            rusqlite::params![vec![i], secret.as_slice()],
        )
        .unwrap();
    }
    tx.commit().unwrap();

    // The probe sees SQLite's frees.
    let seen = heap_probe::watch(&[("record", needle)], || unsafe {
        let p = ffi::sqlite3_malloc(needle.len() as c_int).cast::<u8>();
        assert!(!p.is_null());
        std::ptr::copy_nonoverlapping(needle.as_ptr(), p, needle.len());
        ffi::sqlite3_free(p.cast());
    });
    assert_eq!(seen, [("record", 1)]);

    let leaked = heap_probe::watch(&[("record", needle)], || {
        wipe_in_memory_db(&conn).unwrap();
    });
    assert!(
        leaked.is_empty(),
        "SQLite freed a copy of a wiped record: {leaked:?}"
    );

    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM main", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 0);
    let image = conn.serialize(rusqlite::MAIN_DB).unwrap();
    assert!(
        !image.windows(needle.len()).any(|w| w == needle),
        "the wiped database still holds the record"
    );
}
