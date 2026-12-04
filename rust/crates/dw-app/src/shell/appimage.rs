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

/// The per-user launcher is distinct from the bundled desktop entry.
pub const ENTRY: &str = "dashpay-desktop-appimage.desktop";
const LEGACY_ENTRY: &str = "dash-wallet-appimage.desktop";
const LEGACY_LINK: &str = ".dash-wallet.AppImage";

/// The link to the AppImage that the entry runs when the AppImage's own
/// path needs quoting: xdg-utils without a desktop environment takes a
/// quoted Exec's first word with the quote and finds no program.
const LINK: &str = ".dashpay-desktop.AppImage";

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
        "[Desktop Entry]\nType=Application\nName=DashPay Desktop\nExec={exec} %u\n\
         Terminal=false\nNoDisplay=true\nMimeType={mime}\n"
    ))
}

/// `XDG_DATA_DIRS` without the AppImage's own directories: its GTK hook
/// puts `$APPDIR/usr/share` first, whose bundled `dashpay-desktop.desktop`
/// declares every scheme, so each would look handled already. `appdir` is
/// dropped as given and canonical. The specification's default directories
/// are kept: the hook drops `/usr/local/share` when the variable was unset.
pub fn data_dirs(dirs: Option<&std::ffi::OsStr>, appdir: &Path) -> std::ffi::OsString {
    let canonical = std::fs::canonicalize(appdir).unwrap_or_else(|_| appdir.to_owned());
    let mut kept: Vec<PathBuf> = dirs
        .map(|d| std::env::split_paths(d).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .filter(|d| {
            !d.as_os_str().is_empty() && !d.starts_with(appdir) && !d.starts_with(&canonical)
        })
        .collect();
    for default in ["/usr/local/share", "/usr/share"] {
        if !kept.iter().any(|d| d == Path::new(default)) {
            kept.push(default.into());
        }
    }
    std::env::join_paths(kept).unwrap_or_else(|_| "/usr/local/share:/usr/share".into())
}

/// No handler, or this entry. An installed .deb's `dashpay-desktop.desktop` is
/// left alone: it outlives an AppImage the user deletes.
fn ours(handler: &str) -> bool {
    matches!(handler, "" | ENTRY | LEGACY_ENTRY)
}

/// Registers `appimage` in `applications` (the user's
/// `$XDG_DATA_HOME/applications`) for the schemes with no handler but this
/// app's, asked before the entry changes. With none, the entry goes. The
/// desktop tools run with `dirs` as `XDG_DATA_DIRS` ([`data_dirs`]).
pub fn register(appimage: &Path, applications: &Path, dirs: &std::ffi::OsStr) -> io::Result<()> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "AppImage path");
    entry(appimage, &[]).ok_or_else(invalid)?;
    let tool = |name: &str| {
        let mut cmd = Command::new(name);
        cmd.env("XDG_DATA_DIRS", dirs)
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        cmd
    };
    let mut claimed = Vec::new();
    for scheme in SCHEMES {
        let out = tool("xdg-mime")
            .args(["query", "default", &format!("x-scheme-handler/{scheme}")])
            .output()?;
        if ours(String::from_utf8_lossy(&out.stdout).trim()) {
            claimed.push(scheme);
        }
    }
    let file = applications.join(ENTRY);
    let link = applications.join(LINK);
    if claimed.is_empty() {
        let _ = std::fs::remove_file(&link);
        if file.exists() {
            std::fs::remove_file(&file)?;
            let _ = quiet(tool("update-desktop-database").arg(applications));
        }
        return Ok(());
    }
    std::fs::create_dir_all(applications)?;
    let program = match appimage.to_str() {
        Some(path) if plain(path) => {
            let _ = std::fs::remove_file(&link);
            appimage.to_owned()
        }
        _ => {
            if std::fs::read_link(&link).ok().as_deref() != Some(appimage) {
                let tmp = applications.join(format!("{LINK}.{}.tmp", std::process::id()));
                let _ = std::fs::remove_file(&tmp);
                symlink(appimage, &tmp)?;
                std::fs::rename(&tmp, &link)?;
            }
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
        let _ = quiet(tool("update-desktop-database").arg(applications));
    }
    for &scheme in &claimed {
        let mime = format!("x-scheme-handler/{scheme}");
        if !tool("xdg-mime")
            .args(["default", ENTRY, &mime])
            .status()?
            .success()
        {
            return Err(io::Error::other(
                "could not set the default AppImage handler",
            ));
        }
    }
    let _ = std::fs::remove_file(applications.join(LEGACY_ENTRY));
    let _ = std::fs::remove_file(applications.join(LEGACY_LINK));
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

/// The AppImage this process runs from and its mount: `$APPIMAGE`, an
/// absolute path to a file, when the executable lies inside `$APPDIR`,
/// where the AppImage runtime mounted it. Both variables pass to child
/// processes, so a program another AppImage started has them too and is
/// not registered.
pub fn current(
    appimage: Option<PathBuf>,
    appdir: Option<PathBuf>,
    exe: Option<PathBuf>,
) -> Option<(PathBuf, PathBuf)> {
    let (appimage, appdir, exe) = (appimage?, appdir?, exe?);
    if !appdir.is_absolute() {
        return None;
    }
    let canonical = std::fs::canonicalize(&appdir).unwrap_or_else(|_| appdir.clone());
    (appimage.is_absolute() && appimage.is_file() && exe.starts_with(&canonical))
        .then_some((appimage, appdir))
}

/// [`register`] for this launch, off the main thread, when it runs as an
/// AppImage ([`current`]).
pub fn install(appimage: Option<(PathBuf, PathBuf)>) {
    let Some((appimage, appdir)) = appimage else {
        return;
    };
    let Some(applications) = dirs::data_dir().map(|d| d.join("applications")) else {
        return;
    };
    let dirs = data_dirs(std::env::var_os("XDG_DATA_DIRS").as_deref(), &appdir);
    std::thread::spawn(move || {
        if let Err(e) = register(&appimage, &applications, &dirs) {
            eprintln!("dw-app: AppImage link handler: {e}");
        }
    });
}

/// The variant of the theme the bundle's GTK hook pinned, whose
/// `GTK_THEME` this process removed ([`hook_theme`]).
static UNPINNED_DARK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

/// `Some(dark)` when `gtk_theme` is the bundle's GTK hook's: from the colour
/// scheme at launch it sets `Adwaita:dark` or `Adwaita:light`, unless the
/// user names a theme in `APPIMAGE_GTK_THEME`. While `GTK_THEME` is set GTK
/// ignores `gtk-application-prefer-dark-theme`, so the title bar and menus
/// kept the launch's scheme: a later switch to dark, and the app's own
/// theme, reached only the web view.
pub fn hook_theme(
    gtk_theme: Option<&std::ffi::OsStr>,
    user_theme: Option<&std::ffi::OsStr>,
) -> Option<bool> {
    if user_theme.is_some() {
        return None;
    }
    match gtk_theme?.to_str()? {
        "Adwaita:dark" => Some(true),
        "Adwaita:light" => Some(false),
        _ => None,
    }
}

/// Records that the hook's `GTK_THEME` was removed, with its variant.
pub fn unpinned_theme(dark: bool) {
    let _ = UNPINNED_DARK.set(dark);
}

/// On the main thread, after GTK's start: the hook's Adwaita, set as the
/// application's choice, which the desktop's theme name does not replace
/// (the bundle carries no other theme). Its dark variant follows
/// `gtk-application-prefer-dark-theme`, which Tao sets from the colour
/// scheme as it changes and the app sets from its own theme. Nothing
/// when the hook's theme was kept ([`unpinned_theme`]).
#[cfg(target_os = "linux")]
pub fn pin_gtk_theme() {
    use gtk::prelude::GtkSettingsExt;
    let Some(&dark) = UNPINNED_DARK.get() else {
        return;
    };
    let Some(settings) = gtk::Settings::default() else {
        return;
    };
    settings.set_gtk_theme_name(Some("Adwaita"));
    if dark {
        settings.set_gtk_application_prefer_dark_theme(true);
    }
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
        assert!(e.contains("\nName=DashPay Desktop\n"));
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
        assert!(register(Path::new("/h/a\nb"), dir.path(), "/usr/share".as_ref()).is_err());
        assert!(!dir.path().join(ENTRY).exists());
    }

    #[test]
    fn only_an_executable_inside_its_appdir_is_an_appimage() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Dash.AppImage");
        std::fs::write(&file, "").unwrap();
        let mount = PathBuf::from("/tmp/.mount_DashAB12");
        let inside = Some(mount.join("usr/bin/dashpay-desktop"));
        let c = |appimage: Option<&Path>, appdir: Option<&Path>, exe: Option<PathBuf>| {
            current(appimage.map(Into::into), appdir.map(Into::into), exe)
        };
        assert_eq!(
            c(Some(&file), Some(&mount), inside.clone()),
            Some((file.clone(), mount.clone()))
        );
        // Inherited from another AppImage: this executable is elsewhere.
        assert_eq!(
            c(
                Some(&file),
                Some(&mount),
                Some("/usr/bin/dashpay-desktop".into())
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

    /// The bundle's GTK hook puts `$APPDIR/usr/share` first; the desktop
    /// tools must not see it, and keep the specification's defaults.
    #[test]
    fn the_appimages_own_data_dirs_are_dropped() {
        let appdir = Path::new("/tmp/.mount_DashAB12");
        let d = |v: &str| data_dirs(Some(v.as_ref()), appdir);
        assert_eq!(
            d("/tmp/.mount_DashAB12/usr/share:/usr/share:"),
            "/usr/share:/usr/local/share"
        );
        assert_eq!(
            d("/tmp/.mount_DashAB12/usr/share:/opt/x:/usr/local/share:/usr/share"),
            "/opt/x:/usr/local/share:/usr/share"
        );
        assert_eq!(
            d("/tmp/.mount_DashAB12/usr/share"),
            "/usr/local/share:/usr/share"
        );
        assert_eq!(data_dirs(None, appdir), "/usr/local/share:/usr/share");
    }

    /// Only no handler or this entry: an installed .deb, dash-qt or any
    /// other handler stays.
    #[test]
    fn only_no_handler_or_this_entry_is_claimed() {
        assert!(ours("") && ours(ENTRY) && ours(LEGACY_ENTRY));
        for h in ["dash-qt.desktop", "Dash Wallet.desktop", "Dash"] {
            assert!(!ours(h), "{h}");
        }
    }

    /// Only the hook's own two values, and not when the user chose a theme
    /// for the AppImage.
    #[test]
    fn only_the_hooks_pinned_theme_is_removed() {
        let t = |gtk: Option<&str>, user: Option<&str>| {
            hook_theme(gtk.map(AsRef::as_ref), user.map(AsRef::as_ref))
        };
        assert_eq!(t(Some("Adwaita:dark"), None), Some(true));
        assert_eq!(t(Some("Adwaita:light"), None), Some(false));
        assert_eq!(t(Some("Adwaita:dark"), Some("Adwaita:dark")), None);
        assert_eq!(t(Some("Yaru:dark"), Some("Yaru:dark")), None);
        for other in ["Adwaita", "Adwaita-dark", "Yaru-dark", ""] {
            assert_eq!(t(Some(other), None), None, "{other}");
        }
        assert_eq!(t(None, None), None);
    }
}
