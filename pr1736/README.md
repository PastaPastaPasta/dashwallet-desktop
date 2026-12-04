# PR #1736 evidence: Tauri 2.13 stack (head 2b1e1187bd0553aa6cb2081fb82bb3f29268cebf)

- "prb": the AppImage from release dispatch run 47282782738 at 2b1e118 (sha256 1217b287…5afd).
- "rc9": v1.0.0-rc.9 = main a67f8eed5 (Tauri 2.12.3), the published AppImage (SHA256SUMS checked).
- Local KVM VMs (virtio-vga, no 3D): Fedora 43 Workstation (GNOME 49, WebKitGTK 2.54.2) and
  Ubuntu 24.04.5 desktop (GNOME 46, WebKitGTK 2.52.6), Wayland sessions, fresh app data per run.
- kill: SIGKILL of the WebKitWebProcess after the first "startup shell" mark; "after" is ~7 s after the reload.
- eglfail: __EGL_VENDOR_LIBRARY_FILENAMES=/nonexistent.json, so the web process aborts before drawing.
- ci-*: the release workflow's own launch screenshots. The macOS and Windows runners capture no window
  in rc.9's tag run either (ci-*-rc9.png); the logs show the renderer's "startup shell" mark.
