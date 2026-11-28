//! Links for an AppImage (U-01 D26). A downloaded AppImage installs no
//! desktop entry, so nothing tells the desktop that it opens `dash:`,
//! `pay:`, `dashwallet:` and `dashpay:` links: a site's "Open in DashPay"
//! did nothing. Each launch of an AppImage claims the schemes that no other
//! app handles, explicitly or through its desktop entry: it writes a hidden
//! entry for the AppImage file that names only those, and makes it their
//! default (`xdg-mime`). A link a browser opens then starts the AppImage or
//! reaches the running one.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::links::SCHEMES;

/// The entry's file name: without the space of the bundle's
/// `Dash Wallet.desktop`, which xdg-utils' generic lookup splits (D21).
pub const ENTRY: &str = "dash-wallet-appimage.desktop";

/// The link to the AppImage that the entry runs when the AppImage's own
/// path needs quoting: xdg-utils without a desktop environment takes a
/// quoted Exec's first word with the quote and finds no program.
const LINK: &str = ".dash-wallet.AppImage";

/// A path the entry can run unquoted.
fn plain(path: &str) -> bool {
    !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._+-".contains(&b))
}

/// The entry that opens links with `program`, claiming `schemes`; `None`
/// for a path the desktop-entry format cannot carry (not UTF-8, or a
/// control character).
pub fn entry(program: &Path, schemes: &[&str]) -> Option<String> {
    let path = program.to_str()?;
    if path.chars().any(char::is_control) {
        return None;
    }
    let exec = if plain(path) {
        path.to_owned()
    } else {
        // Exec quoting first (`"`, `` ` ``, `$` and `\` escaped inside a
        // quoted argument), then the string escape of the value (`\`
        // doubled), and `%` doubled so that it is no field code.
        let mut quoted = String::from("\"");
        for c in path.chars() {
            match c {
                '"' | '`' | '$' => quoted.push_str(&format!("\\\\{c}")),
                '\\' => quoted.push_str("\\\\\\\\"),
                '%' => quoted.push_str("%%"),
                _ => quoted.push(c),
            }
        }
        quoted.push('"');
        quoted
    };
    let mime: String = schemes
        .iter()
        .map(|s| format!("x-scheme-handler/{s};"))
        .collect();
    Some(format!(
        "[Desktop Entry]\nType=Application\nName=Dash Wallet\nExec={exec} %u\n\
         Terminal=false\nNoDisplay=true\nMimeType={mime}\n"
    ))
}

/// The default handler of `scheme`'s links, `""` for none.
fn default_handler(scheme: &str) -> io::Result<String> {
    let out = Command::new("xdg-mime")
        .args(["query", "default", &format!("x-scheme-handler/{scheme}")])
        .stderr(Stdio::null())
        .output()?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// Registers `appimage` in `applications` (the user's
/// `$XDG_DATA_HOME/applications`) for the schemes whose handler is none or
/// this entry, asked before the entry changes. With none, the entry goes.
pub fn register(appimage: &Path, applications: &Path) -> io::Result<()> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "AppImage path");
    entry(appimage, &[]).ok_or_else(invalid)?;
    let mut claimed = Vec::new();
    for scheme in SCHEMES {
        let current = default_handler(scheme)?;
        if current.is_empty() || current == ENTRY {
            claimed.push(scheme);
        }
    }
    let file = applications.join(ENTRY);
    if claimed.is_empty() {
        if file.exists() {
            std::fs::remove_file(&file)?;
            let _ = quiet(Command::new("update-desktop-database").arg(applications));
        }
        return Ok(());
    }
    std::fs::create_dir_all(applications)?;
    let program = match appimage.to_str() {
        Some(path) if plain(path) => appimage.to_owned(),
        _ => {
            let link = applications.join(LINK);
            let _ = std::fs::remove_file(&link);
            symlink(appimage, &link)?;
            link
        }
    };
    let text = entry(&program, &claimed).ok_or_else(invalid)?;
    if std::fs::read_to_string(&file).ok().as_deref() != Some(text.as_str()) {
        let tmp = applications.join(format!(".{ENTRY}.{}.tmp", std::process::id()));
        if let Err(e) = std::fs::write(&tmp, &text).and_then(|()| std::fs::rename(&tmp, &file)) {
            let _ = std::fs::remove_file(&tmp);
            return Err(e);
        }
        let _ = quiet(Command::new("update-desktop-database").arg(applications));
    }
    for scheme in claimed {
        let mime = format!("x-scheme-handler/{scheme}");
        quiet(Command::new("xdg-mime").args(["default", ENTRY, &mime]))?;
    }
    Ok(())
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(not(unix))]
fn symlink(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

fn quiet(cmd: &mut Command) -> io::Result<()> {
    cmd.stdout(Stdio::null()).stderr(Stdio::null()).status()?;
    Ok(())
}

/// The AppImage this process runs from: `$APPIMAGE`, an absolute path to a
/// file, when the executable lies inside `$APPDIR`, where the AppImage
/// runtime mounted it. Both variables pass to child processes, so a program
/// another AppImage started has them too and is not registered.
pub fn current(
    appimage: Option<PathBuf>,
    appdir: Option<PathBuf>,
    exe: Option<PathBuf>,
) -> Option<PathBuf> {
    let (appimage, appdir, exe) = (appimage?, appdir?, exe?);
    (appimage.is_absolute()
        && appimage.is_file()
        && appdir.is_absolute()
        && exe.starts_with(&appdir))
    .then_some(appimage)
}

/// [`register`] for this launch, off the main thread, when it runs as an
/// AppImage ([`current`]).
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
    fn the_entry_claims_the_schemes_given_and_passes_the_link() {
        let e = entry(
            Path::new("/home/a/Apps/dash-wallet_1.0.AppImage"),
            &["dash", "dashpay"],
        )
        .unwrap();
        assert!(e.contains("\nExec=/home/a/Apps/dash-wallet_1.0.AppImage %u\n"));
        assert!(e.contains("\nNoDisplay=true\n"));
        assert!(e.contains("\nMimeType=x-scheme-handler/dash;x-scheme-handler/dashpay;\n"));
    }

    /// A path that needs quoting keeps its reserved characters through both
    /// escapes of the desktop-entry format, and `%` is no field code.
    #[test]
    fn a_path_that_needs_quoting_is_escaped() {
        let e = entry(Path::new(r#"/h/my "$x" `y` \z 100%.AppImage"#), &["dash"]).unwrap();
        let exec = e.lines().find(|l| l.starts_with("Exec=")).unwrap();
        assert_eq!(
            exec,
            r#"Exec="/h/my \\"\\$x\\" \\`y\\` \\\\z 100%%.AppImage" %u"#
        );
    }

    #[test]
    fn a_path_with_a_control_character_is_not_registered() {
        assert_eq!(entry(Path::new("/h/a\nExec=evil"), &["dash"]), None);
        let dir = tempfile::tempdir().unwrap();
        assert!(register(Path::new("/h/a\nb"), dir.path()).is_err());
        assert!(!dir.path().join(ENTRY).exists());
    }

    #[test]
    fn only_an_executable_inside_its_appdir_is_an_appimage() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Dash.AppImage");
        std::fs::write(&file, "").unwrap();
        let mount = PathBuf::from("/tmp/.mount_DashAB12");
        let inside = Some(mount.join("usr/bin/dash-wallet"));
        let c = |appimage: Option<&Path>, appdir: Option<&Path>, exe: Option<PathBuf>| {
            current(appimage.map(Into::into), appdir.map(Into::into), exe)
        };
        assert_eq!(
            c(Some(&file), Some(&mount), inside.clone()),
            Some(file.clone())
        );
        // Inherited from another AppImage: this executable is elsewhere.
        assert_eq!(
            c(
                Some(&file),
                Some(&mount),
                Some("/usr/bin/dash-wallet".into())
            ),
            None
        );
        assert_eq!(c(Some(&file), None, inside.clone()), None);
        assert_eq!(
            c(
                Some(Path::new("Dash.AppImage")),
                Some(&mount),
                inside.clone()
            ),
            None
        );
        assert_eq!(c(Some(dir.path()), Some(&mount), inside.clone()), None);
        assert_eq!(c(None, Some(&mount), inside), None);
    }
}
