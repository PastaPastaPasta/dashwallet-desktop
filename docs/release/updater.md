# Updates (PK-03)

DashPay Desktop can update itself from a signed feed on this repository's GitHub Releases. It is off unless all three of
these allow it:

1. **The build.** Only a stable release build has the feed enabled. `rust/crates/dw-app/tauri.conf.json`
   carries the stable release public key (`plugins.updater.pubkey`) and no endpoint, so the public key alone
   turns nothing on. On a pushed stable tag `vX.Y.Z` on `main` (`decide` job's `stable_tag`), `release.yml`
   passes `DW_ENABLE_UPDATER=1` to `ci/github/tauri-build.sh`, which merges `rust/crates/dw-app/tauri.updater.conf.json`
   (adding the feed URL) with `bundle.createUpdaterArtifacts: false` so CI builds unsigned with zero private keys.
   The stable updater private key lives **only** with the release signer locally (never in CI); `ci/release/sign-updater.sh`
   signs the final Linux AppImage, signed Windows installer, and signed macOS `.app.tar.gz` with
   `pnpm tauri signer sign --app-version <VERSION>` to produce `latest.json` ([`SIGNING.md`](SIGNING.md)).
   A release candidate (`vX.Y.Z-rc.N`, and its rehearsal `vX.Y.Z-signcheck.N`) built by `release.yml` embeds the
   candidate feed instead ([the release-candidate track](#the-release-candidate-track)). Every other build (main,
   pull requests, dry runs, dev, local) has no feed: no updater plugin at all, and Settings ▸ About says that this
   build does not update itself and links to the releases page.
2. **The install.** The Flatpak bundle has no update source and a .deb or .rpm installed from a file has no package
   repository, so the user installs the next one by hand from the releases page, which Settings links to. A macOS app
   run from the disk image or from a translocated path cannot replace itself: Settings asks the user to move it to
   Applications first. Any app under `/Volumes/` counts as the disk image, so one installed on a writable external
   drive is asked to move too; that is the conservative choice. The AppImage, the Windows installer (NSIS) and the
   macOS app in a writable folder update themselves.
3. **The user.** Settings ▸ About ▸ Updates has "Check for updates automatically", off by default, and a "Check for
   updates" button. Nothing is fetched until the user turns the setting on (which checks once then) or presses the
   button. On a release candidate it also has "Get release candidates", off by default, and the card always says
   which track checks read.

A found update is only shown, with its version and **Release notes**, which opens that release's page
(`…/releases/tag/vX.Y.Z` on this repository). It is downloaded, its signature checked and installed when the user
clicks **Download and install**, and the app restarts when the user clicks **Restart now**, through the normal quit
path: the engine locks and flushes the wallets first. Only the steps that close the engine wait while a payment is
being sent, a wallet mixes, a Dash Platform step runs or DashPay Desktop is still starting: Restart everywhere, and on
Windows Install. On macOS and Linux the download and install run alongside mixing.

On Windows the installer must replace the running app, so the one button is **Install and restart**; the engine is
shut down the same way before the installer starts. The busy check runs at the click and again once the download is
done, just before the engine closes. If something started meanwhile, the download is kept and the card says the
update is ready to install, with why it waits. If the installer then fails to start, DashPay Desktop shows its window
again (Tauri hid it, and removed the tray icon, before the installer ran) and asks for a restart, over every screen.

An AppImage is updated in place: the new release replaces the file at the same path and keeps its name, because
desktop entries, shortcuts and the link handler's entry point at that path. Its restart starts the new file with the
AppImage runtime's variables (`APPIMAGE`, `APPDIR`, `OWD`, `ARGV0`) and every entry on the old image's mount (the
bundle's hooks add them to `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`, `PATH` and others) removed, in the directory the app
was started from, and without inheriting any descriptor (the runtime passes the app the pipe its mount lives by; the app marks it
close-on-exec at start, so a browser it opens does not hold the mount either), so
the old image is unmounted once the old process ends (`shell::appimage::restart`). The update
that installs this version still restarts the old way: its restart is the previous version's.

What is checked (`rust/crates/dw-app/src/updates.rs`):

- The signature, against the public key built into the app. Each artifact is signed by the Tauri CLI, and the
  signature names the version it was signed for (`requireSignedVersion`). A feed that pairs a newer version number
  with an older signed build is refused, and so is a signature that names no version.
- On the stable track only a stable version newer than the running one is offered; on the release-candidate track
  only a release candidate `X.Y.Z-rc.N` newer than the running one, never a stable version: the candidate key is
  CI's, so it must not be able to mint what looks like a stable release (#1929, L1). Any other pre-release, a version
  with build metadata, or an older or equal version is not offered, and nothing can downgrade the app.
- On the release-candidate track the package must come from the candidate's own release on this repository,
  `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download/v<version>/<file>`: the feed's URLs are
  not signed, so a check that names any other host, tag or path fails (`app.update_check`). On both tracks a download
  that announces or sends more than 512 MiB (`MAX_DOWNLOAD`, about four times the largest bundle) is given up
  (`app.update_download`): the package is held in memory until it is verified. The running version is the version `release.yml` stamped
  into the build (`1.0.0-rc.6`) when it has the app's `X.Y.Z`: a candidate's bundles all say `X.Y.Z`, so comparing
  with the bundle's version would never offer it the next candidate, nor `X.Y.Z` itself.
- The feed is `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/latest/download/latest.json`. GitHub's
  "latest" is the newest full release, never a pre-release. `ci/github/release-feed.sh` writes `latest.json` for
  `vX.Y.Z` tags only, and `release-publish.sh` refuses one anywhere else. When the feed answers 404 (the Latest release
  has no `latest.json`), the app says that no update information is published. Any other failed answer (a 403, a 5xx,
  a proxy's refusal) says that the update server could not be reached. The plugin reports both the same way, so the
  app asks the feed URL once more for its status in that case only.
- The check gives up after 30 s and a download after 60 s without data, so a stalled connection never blocks the
  next check.
- The request carries no wallet data and no identifier: it is the static URL, the updater's user agent and an
  `Accept` header. The status request after a failed check is the same URL with neither header. GitHub sees the IP
  address and the time.

## The stable updater key (local-only, Dash Core detached-sigs model)

- **No stable updater private key lives in GitHub Actions.** The stable updater key is held only locally by the
  release signer and used by `ci/release/sign-updater.sh` (`pnpm tauri signer sign --app-version <VERSION>`) after
  macOS and Windows code-signing completes; see [`SIGNING.md`](SIGNING.md).
- The currently committed public key in `rust/crates/dw-app/tauri.conf.json` is minisign key ID `ED322B963B527B21`
  (the earlier key ID `7A4629E8E5438F3C` is dead: never use it). Because `ED322B963B527B21` was originally uploaded
  to the GitHub `release` environment during PK-03 setup, **rotate it before 1.0**: remove
  `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` from GitHub Actions, generate a fresh
  local-only stable updater key pair, commit its public key to `tauri.conf.json` (and update `RELEASE_KEY_ID` in
  `rust/crates/dw-app/src/updates_tests.rs`), and keep an encrypted offline backup.
- If the private key is lost or has to be rotated, the app must be re-keyed: a new key pair, its public key in
  `tauri.conf.json`, and a new signed release. Copies installed before the re-keyed release trust only the old key,
  so their users install that release by hand once.
- A signed stable release gains `latest.json` and `dashpay-desktop-X.Y.Z-macos-universal.app.tar.gz` (plus
  `SHA256SUMS.asc`), and `latest.json` + `.app.tar.gz` are listed in `SHA256SUMS`. The AppImage and the Windows
  installer are their own updates, so their minisign signatures live only in `latest.json`.
- Final stable tags (`vX.Y.Z`) fail closed automatically: `release.yml` holds back unsigned binaries and
  `release-publish.sh` refuses any final `vX.Y.Z` release missing verified attached signatures (`SHA256SUMS.asc`,
  `latest.json` + `.app.tar.gz`, and `signed-manifest.json` with all 11 hashes and pinned identities) unless
  `DW_ALLOW_UNSIGNED_STABLE=1` is explicitly set. Release candidates (`vX.Y.Z-rc.N`) never require the stable
  signing and never touch the stable feed; their own feed is signed by a different key, below.

Copies installed before the first signed release have no updater: their users install that release by hand once.

## The release-candidate track

Testers can follow the release candidates from inside the app. The track has its own feed and its own key, so
nothing signed for a candidate can reach a copy that did not ask for candidates, and the stable key never leaves
the release signer.

- **The key.** A minisign key pair of its own, key ID `62E35E5FD661FA21`. Its public key is pinned in
  `rust/crates/dw-app/dashpay-desktop-rc-updater.pub`; it is not the stable key (`ED322B963B527B21` in
  `tauri.conf.json`) nor the dead `7A4629E8E5438F3C`. `tauri-build.sh`, `sign-rc-feed.sh` and `release-publish.sh`
  each refuse a pinned candidate key that is the stable one (`verify-minisign.py --distinct-from-tauri`), and the app
  turns every feed off if the stable key it was built with equals the candidate key. The private key and its password
  are the `release-signing` environment's secrets `DASHPAY_DESKTOP_RC_UPDATER_KEY` and
  `DASHPAY_DESKTOP_RC_UPDATER_KEY_PASSWORD`, and are kept in the owner's secret store
  (`dashpay-desktop-rc-updater-key`, `dashpay-desktop-rc-updater-key-password`). Nowhere else.
- **The build.** On a candidate tag whose macOS dmg CI signs (`decide`'s `rc_feed`), `release.yml` passes
  `DW_RC_UPDATER=1` to `tauri-build.sh`, which merges `rust/crates/dw-app/tauri.candidate.conf.json`: the candidate
  feed as the only endpoint, with no private key in the build. The app sees from that endpoint that it is a
  candidate, and verifies whatever the track serves with the pinned candidate key, never with the stable one.
  `gh variable set DW_RC_UPDATER --body 0 --repo PastaPastaPasta/dashwallet-desktop` turns this off: candidates are
  built without a feed again.
- **The choice.** A candidate's Settings ▸ About ▸ Updates has "Get release candidates", off by default and saved
  in the UI settings (`updateChannel`, `stable` unless set). While it is off the candidate checks nothing: its build
  has no stable feed, so the card says so and links to the releases page. Turned on, checks read the candidate feed.
  Turned off again, the found candidate is dropped and nothing older is offered: the copy stays on its candidate
  until the user installs the stable release by hand. A stable build ignores the choice: it reads only the stable
  feed, with only the stable key. The card doesn't let the choice change while an update downloads or installs; dw-app
  installs only an update found on the track that is chosen at the click.
- **The feed.** `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download/dashpay-desktop-rc-feed/latest.json`
  (`CANDIDATE_FEED_URL` in `updates.rs`): the only asset of the prerelease `dashpay-desktop-rc-feed`, which is never
  Latest, so the stable feed (`/releases/latest/`) can never serve it. Its `latest.json` names the newest candidate,
  and its URLs are that candidate's own release assets: the AppImage, the NSIS installer and the notarized macOS
  app archive (`dashpay-desktop-X.Y.Z-rc.N-macos-universal.app.tar.gz`, packed by `ci/release/pack-notarized-app.sh`
  from the signed, stapled dmg). The Flatpak and the .deb don't update themselves on any track.
- **The signing job.** `release.yml`'s `dashpay-desktop-rc-feed` job, in the `release-signing` environment, builds
  nothing and installs nothing, like `macos-sign`: it downloads the Linux and Windows `dist` artifacts and the
  notarized app archive, and `ci/release/sign-rc-feed.sh` signs each with the candidate key (Python 3 standard
  library only, `ci/release/minisign-sign.py`; each signature names the version, `requireSignedVersion`), writes
  `latest.json` and verifies it against the pinned public key. The key is in the environment of that one step only.
- **Publishing.** `release-publish.sh` verifies the feed again against the pinned candidate key and the candidate's
  exact asset URLs, adds `latest.json` and the app archive to the candidate's release (10 assets), then points the
  rolling `dashpay-desktop-rc-feed` release at it: only when its version is newer than the one there, so a re-run of
  an older tag never moves the track back. A re-run over a candidate release that is already complete re-signs
  rebuilt files, so the rolling feed then takes that release's own `latest.json`, whose signatures match the files it
  kept. Candidates with a feed publish one at a time (one concurrency group; GitHub cancels a pending one when a third
  arrives, and that tag's run is then re-run by hand), and the rolling release must still be a prerelease. A candidate signed on the detached path (`DW_SIGN_RC=1`), a signed dispatch and a rehearsal publish
  no feed; a rehearsal still signs with the candidate key, and no copy is ever offered a `-signcheck.N` version.
- **Later.** Moving testers from the candidate track to the stable release automatically needs the stable feed in
  1.0; until then a candidate installs 1.0 by hand.

## Trying it locally

A with-key build needs no secret from CI: use a throwaway key and delete everything it made afterwards.

```sh
cd apps/desktop
pnpm tauri signer generate --ci -p '' -w /tmp/throwaway.key
# Put the content of /tmp/throwaway.key.pub in tauri.conf.json for this build only; do not commit it, and put the
# release key back afterwards.
TAURI_SIGNING_PRIVATE_KEY="$(cat /tmp/throwaway.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD='' \
  ../../ci/github/tauri-build.sh --bundles appimage
ls ../../rust/target/release/bundle/appimage/   # the AppImage and its .sig
```

Without the key, `pnpm tauri build` builds as before, makes no `.sig` files, and Settings ▸ About says this build
does not update itself.
