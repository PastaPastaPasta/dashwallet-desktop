//! Links for an AppImage (U-01 D26). A downloaded AppImage installs no
//! desktop entry, so nothing tells the desktop that it opens `dash:`,
//! `pay:`, `dashwallet:` and `dashpay:` links: a site's "Open in DashPay"
//! did nothing. Each launch of an AppImage writes a hidden entry for the
//! AppImage file into the user's applications directory and makes it the
//! handler of each scheme that no other app handles (`xdg-mime`), so a link
//! a browser opens starts the AppImage or reaches the running one.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::links::SCHEMES;

/// The entry's file name: without the space of the bundle's
/// `Dash Wallet.desktop`, which xdg-utils' generic lookup splits (D21).
pub const ENTRY: &str = "dash-wallet-appimage.desktop";

/// The entry that opens links with `appimage`; `None` for a path the
/// desktop-entry format cannot carry (not UTF-8, or a control character).
pub fn entry(appimage: &Path) -> Option<String> {
    let path = appimage.to_str()?;
    if path.chars().any(char::is_control) {
        return None;
    }
    // Exec quoting first (`"`, `` ` ``, `$` and `\` escaped inside a quoted
    // argument), then the string escape of the value (`\` doubled), and `%`
    // doubled so that it is no field code.
    let mut exec = String::new();
    for c in path.chars() {
        match c {
            '"' | '`' | '$' => exec.push_str(&format!("\\\\{c}")),
            '\\' => exec.push_str("\\\\\\\\"),
            '%' => exec.push_str("%%"),
            _ => exec.push(c),
        }
    }
    let mime: String = SCHEMES
        .iter()
        .map(|s| format!("x-scheme-handler/{s};"))
        .collect();
    Some(format!(
        "[Desktop Entry]\nType=Application\nName=Dash Wallet\nExec=\"{exec}\" %u\n\
         Icon=dash-wallet\nTerminal=false\nNoDisplay=true\nMimeType={mime}\n"
    ))
}

/// Registers `appimage` in `applications` (the user's
/// `$XDG_DATA_HOME/applications`): writes [`ENTRY`] when it changed and
/// claims each scheme that has no handler yet.
pub fn register(appimage: &Path, applications: &Path) -> io::Result<()> {
    let text = entry(appimage)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "AppImage path"))?;
    std::fs::create_dir_all(applications)?;
    let file = applications.join(ENTRY);
    if std::fs::read_to_string(&file).ok().as_deref() != Some(text.as_str()) {
        let tmp = applications.join(format!(".{ENTRY}.{}.tmp", std::process::id()));
        std::fs::write(&tmp, &text)?;
        std::fs::rename(&tmp, &file)?;
        let _ = quiet(Command::new("update-desktop-database").arg(applications));
    }
    for scheme in SCHEMES {
        let mime = format!("x-scheme-handler/{scheme}");
        let current = Command::new("xdg-mime")
            .args(["query", "default", &mime])
            .stderr(Stdio::null())
            .output()?;
        if String::from_utf8_lossy(&current.stdout).trim().is_empty() {
            quiet(Command::new("xdg-mime").args(["default", ENTRY, &mime]))?;
        }
    }
    Ok(())
}

fn quiet(cmd: &mut Command) -> io::Result<()> {
    cmd.stdout(Stdio::null()).stderr(Stdio::null()).status()?;
    Ok(())
}

/// [`register`] for this launch, off the main thread, when it runs as an
/// AppImage (`$APPIMAGE` names its file).
pub fn install(appimage: Option<PathBuf>) {
    let Some(appimage) = appimage else { return };
    let Some(applications) = dirs::data_dir().map(|d| d.join("applications")) else {
        return;
    };
    std::thread::spawn(move || {
        if let Err(e) = register(&appimage, &applications) {
            eprintln!("dw-app: AppImage link handler: {e}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_entry_claims_every_scheme_and_passes_the_link() {
        let e = entry(Path::new("/home/a/Apps/dash-wallet.AppImage")).unwrap();
        assert!(e.contains("\nExec=\"/home/a/Apps/dash-wallet.AppImage\" %u\n"));
        assert!(e.contains("\nNoDisplay=true\n"));
        assert!(e.contains(
            "\nMimeType=x-scheme-handler/dash;x-scheme-handler/pay;\
             x-scheme-handler/dashwallet;x-scheme-handler/dashpay;\n"
        ));
    }

    /// A path keeps its reserved characters through both escapes of the
    /// desktop-entry format, and `%` is no field code.
    #[test]
    fn the_exec_path_is_escaped() {
        let e = entry(Path::new(r#"/h/my "$x" `y` \z 100%.AppImage"#)).unwrap();
        let exec = e.lines().find(|l| l.starts_with("Exec=")).unwrap();
        assert_eq!(
            exec,
            r#"Exec="/h/my \\"\\$x\\" \\`y\\` \\\\z 100%%.AppImage" %u"#
        );
    }

    #[test]
    fn a_path_with_a_control_character_is_not_registered() {
        assert_eq!(entry(Path::new("/h/a\nExec=evil")), None);
        let dir = tempfile::tempdir().unwrap();
        assert!(register(Path::new("/h/a\nb"), dir.path()).is_err());
        assert!(!dir.path().join(ENTRY).exists());
    }
}
