//! #263: engine code reads a wallet through `wallet_read::info_of` /
//! `info_mut_of`, never `PlatformWallet::state`, `state_mut` or
//! `state_blocking`, which panic once the wallet left the manager (a
//! removal's lock hand-over). Test code may use them.

use std::fs;
use std::path::{Path, PathBuf};

/// Matched with whitespace removed, so a call split over lines is found.
/// The acquisition is matched, not the `.await`, so a state future bound
/// first and awaited later is found too.
const PANICKING: [&str; 9] = [
    ".state()",
    ".state_mut()",
    ".state_blocking()",
    ".state_mut_blocking()",
    ".try_state()",
    ".try_state_mut()",
    "PlatformWallet::state",
    "PlatformWallet::try_state",
    "PlatformWallet::state_mut",
];

/// Files whose inherent `state()` / `state_mut()` is not a wallet read.
const OWN_STATE_FILES: [&str; 2] = [
    "governance/collateral.rs",
    "masternodes/withdrawal/background.rs",
];

fn flat(code: &str) -> String {
    (code.lines())
        .map(|line| line.split("//").next().unwrap_or(""))
        .flat_map(str::split_whitespace)
        .collect()
}

fn hits_in(flat_code: &str, own_state: bool) -> Vec<&'static str> {
    PANICKING
        .iter()
        .copied()
        .filter(|p| !(own_state && (*p == ".state()" || *p == ".state_mut()")))
        .filter(|p| flat_code.contains(p))
        .collect()
}

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            if name != "tests" && !name.ends_with("_tests") {
                sources(&path, out);
            }
        } else if name.ends_with(".rs") && name != "tests.rs" && !name.ends_with("_tests.rs") {
            out.push(path);
        }
    }
}

/// `src` without its inline `#[cfg(test)] mod … { … }` blocks.
fn without_test_modules(src: &str) -> String {
    let mut out = String::new();
    let mut lines = src.lines().peekable();
    while let Some(line) = lines.next() {
        let next_opens_module = lines.peek().is_some_and(|next| {
            let next = next.trim_start();
            (next.starts_with("mod ") || next.contains(" mod ")) && next.trim_end().ends_with('{')
        });
        if line.trim() == "#[cfg(test)]" && next_opens_module {
            let mut depth = 0i32;
            for inner in lines.by_ref() {
                depth += inner.matches('{').count() as i32 - inner.matches('}').count() as i32;
                if depth <= 0 {
                    break;
                }
            }
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

#[test]
fn engine_code_reads_wallets_fallibly() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    sources(&src, &mut files);
    assert!(files.len() > 50, "src/ not found");
    let mut hits = Vec::new();
    for file in files {
        let code = without_test_modules(&fs::read_to_string(&file).unwrap());
        let flat = flat(&code);
        let rel = (file.strip_prefix(&src).unwrap().display().to_string()).replace('\\', "/");
        let own_state = OWN_STATE_FILES.contains(&rel.as_str());
        for p in hits_in(&flat, own_state) {
            let n = flat.matches(p).count();
            hits.push(format!("{rel}: {n} × {p}"));
        }
    }
    assert!(
        hits.is_empty(),
        "a panicking wallet read (use wallet_read::info_of / info_mut_of):\n{}",
        hits.join("\n")
    );
}

#[test]
fn the_check_catches_try_state_and_a_split_await() {
    assert!(hits_in(&flat("let s = w.try_state();"), false).contains(&".try_state()"));
    assert!(hits_in(&flat("let s = w.try_state_mut();"), false).contains(&".try_state_mut()"));
    assert!(
        hits_in(
            &flat("let pending = w.state(); let s = pending.await;"),
            false
        )
        .contains(&".state()")
    );
    assert!(
        hits_in(
            &flat("let pending = w.state_mut(); let s = pending.await;"),
            false
        )
        .contains(&".state_mut()")
    );
    assert!(hits_in(&flat("fn a() { self.state().generation }"), true).is_empty());
    assert!(hits_in(&flat("let s = w.state().await;"), false).contains(&".state()"));
}

#[test]
fn the_scan_skips_test_modules_only() {
    let src = "fn a() { w.state()\n    .await; }\n#[cfg(test)]\nmod tests {\n    fn b() {\n        w.state().await;\n    }\n}\nfn c() {}\n";
    let kept = without_test_modules(src);
    assert!(kept.contains("fn a()") && kept.contains("fn c()"));
    assert_eq!(kept.matches(".state()").count(), 1);
}
