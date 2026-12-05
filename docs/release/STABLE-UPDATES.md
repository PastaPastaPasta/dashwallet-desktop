# Stable updates

Stable builds of DashPay Desktop update themselves from one signed file on the Latest GitHub release: the stable
update manifest. Only the owner's two OpenPGP keys can sign it, and both are pinned into the app at build time. CI holds
no key that the app trusts for stable updates, and no minisign key signs the stable track. Stable updates are on from
1.0. The release-candidate track keeps its own CI key and feed ([`updater.md`](updater.md)).

## The keys

| Key | Fingerprint | Pinned in | Signs |
| --- | --- | --- | --- |
| Release key | `29590362EC878A81FD3C202B52527BEDABE87984` (RSA 4096; signing subkey `D7E6BFBF42F2156438576D82B5675DB01F917CFA`, Ed25519) | `docs/release/release-key.asc`, `pgp_fingerprint` | `SHA256SUMS.asc` and the stable update manifest |
| Backup key | `60ACF70BF712645049EE6F15EFEAF16686225F64` (RSA 2048 on an offline YubiKey; signs with its primary) | `docs/release/release-backup-key.asc`, `pgp_backup_fingerprint` | the stable update manifest, when the release key cannot |

The app accepts a manifest signed by either key: by its primary key or by a signing subkey, as long as the key is
valid, not expired and not revoked in the export pinned in that build. `SHA256SUMS.asc` is the release key's alone. The
backup key never signs it, and `release-attach.sh` accepts only the release key there.

**Expiry.** The release key's primary key and its signing subkey expire on 2028-08-16. An installed copy knows only the
key export pinned in its own build, so extending the expiry on the owner's machine is not enough. Well before
2028-08-16, extend it, re-run `ci/release/pin-release-keys.sh --pgp-fpr 29590362EC878A81FD3C202B52527BEDABE87984`,
merge the refreshed `release-key.asc`, and publish a release built from it. Copies still on an older build after
that date can be updated only through a manifest signed with the backup key, or by a manual reinstall.

## The manifest

A stable build (`DW_ENABLE_UPDATER=1`) reads two assets of the Latest release:

- `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/latest/download/stable-update.json`
- `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/latest/download/stable-update.json.asc`, an
  ASCII-armored detached signature (`gpg --detach-sign --armor`) by one of the pinned keys.

```json
{
  "schema": 1,
  "product": "dashpay-desktop",
  "channel": "stable",
  "version": "1.0.1",
  "released": "2026-12-05T17:00:00Z",
  "expires": "2027-06-03T17:00:00Z",
  "platforms": {
    "linux-x86_64-appimage": {"url": "https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download/v1.0.1/dashpay-desktop-1.0.1-linux-x86_64.AppImage", "sha256": "…", "size": 123},
    "windows-x86_64-nsis": {"url": "…/v1.0.1/dashpay-desktop-1.0.1-windows-x64-setup.exe", "sha256": "…", "size": 123},
    "darwin-aarch64-app": {"url": "…/v1.0.1/dashpay-desktop-1.0.1-macos-universal.app.tar.gz", "sha256": "…", "size": 123},
    "darwin-x86_64-app": {"url": "…/v1.0.1/dashpay-desktop-1.0.1-macos-universal.app.tar.gz", "sha256": "…", "size": 123}
  }
}
```

`released` is the time the manifest was signed and `expires` is when it stops being valid. Both are RFC 3339 UTC
with whole seconds and a trailing `Z`. Each `sha256` and `size` describes the exact file at its URL. The AppImage, the
NSIS installer and the notarized macOS app archive are the files a release already lists in `SHA256SUMS`.
`scripts/sign-stable-release.sh` writes the manifest, so it is never written by hand.

## What the app refuses

The app refuses the update, and offers nothing, when any of these is true:

- the signature does not verify against one of the two keys pinned at build time;
- the manifest has a field that is not in the format above, or any field is missing;
- `product` is not `dashpay-desktop`, `channel` is not `stable`, or `version` is not a plain `X.Y.Z`;
- `released` is more than one hour in the future, the manifest has expired, `expires` is not after `released`,
  or `expires` is more than 366 days after `released`;
- a URL does not start with exactly `https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download/vX.Y.Z/`
  for the manifest's own version, or a URL names something other than one file;
- a size is 0 or larger than 1 GiB;
- the downloaded file's size or SHA-256 differs from the manifest;
- the version is not newer than the running one;
- `plugins.updater.pubkey` in `tauri.conf.json` is not empty, meaning a minisign key was put back. In that case the app
  reads no feed at all;
- a pinned fingerprint is CI's key (`ci_pgp_fingerprint`).

## Pinning the keys

Both keys are pinned in this repository. To pin a key again (a refreshed export after an expiry change, or a new
key), run this on the machine that holds the key, then merge the result through a pull request:

```sh
ci/release/pin-release-keys.sh --pgp-fpr <release key fingerprint> [--pgp-backup-fpr <backup key fingerprint>]
```

It exports public keys only. It refuses CI's key, any key that carries CI's key or shares key material with it, a key
that cannot sign, and a backup that is the release key. Builds from that commit onward trust what was pinned.

## Every stable release

1. Publish `vX.Y.Z` as usual ([`SIGNING.md`](SIGNING.md)). The release carries the bundles, the SBOMs, the notarized
   `dashpay-desktop-X.Y.Z-macos-universal.app.tar.gz`, `SHA256SUMS` and `SHA256SUMS.asc`. It carries no `latest.json`:
   `sign-checksums.sh`, `release-attach.sh` and `release-publish.sh` all refuse one on a stable release.
2. On the owner's machine, from a checkout of the tag:

   ```sh
   scripts/sign-stable-release.sh --version X.Y.Z            # signs with the release key
   scripts/sign-stable-release.sh --version X.Y.Z --backup   # or with the backup key
   ```

   The script:
   - checks the pinned keys;
   - refuses a release that is a draft, a prerelease or carries `latest.json`, and warns when it is not Latest;
   - downloads the three payloads, `SHA256SUMS` and `SHA256SUMS.asc`;
   - verifies `SHA256SUMS.asc` with `gpgv` against the release key alone, and each payload against `SHA256SUMS`;
   - writes the manifest (180 days to expiry by default, `--expires-days N` for up to 366) and signs it, as a binary
     SHA-256 signature whatever the local `gpg.conf` says;
   - verifies the result against the two pinned keys as the app does, warns when the signing key's pinned export
     expires before the manifest, uploads `stable-update.json` and `stable-update.json.asc` with
     `--clobber`, and reads both back.

   Add `--dir DIR` to use files you already have (when uploading, its `SHA256SUMS` must be the release's own),
   `--no-upload` to only sign, and `--out DIR` to keep the pair. The manifest's `released` is this machine's clock:
   check that it is right, as copies refuse a manifest released more than an hour in their future.
3. Check that the Latest release now lists both files.

Until step 2 runs, installed copies find no manifest on the Latest release and report that no update information is
published. They do not fall back to anything else. 0.3.0 and older copies read `latest.json` with a retired minisign
key. No stable release carries one again, so those copies are never offered an update and must install 1.0 by hand.

## Refreshing before expiry

An expired manifest offers nothing, so refresh it before `expires`. Re-run step 2 with the same version: the new
manifest has a new `released`, a new `expires` and a new signature, and replaces the old pair on the release.

This works only while the repository setting "Immutable releases" stays off (the `continuous` release also needs it
off, see [`CHECKLIST.md`](CHECKLIST.md)). If it is ever turned on, a published release's assets cannot be added to or
replaced. The manifest then has to be on the release before it is published, and a refresh needs a point release.
Choose `--expires-days` with that in mind.

## Key loss or rotation

Installed copies trust only the keys pinned in their build. Nothing in the manifest can introduce a new key.

- **Rotation.** Pin the new key (`pin-release-keys.sh`), publish a release built from that commit, and sign its manifest
  with a key that the installed copies already trust. Copies that install it trust the new key from then on.
- **Loss of one key.** Sign manifests with the other key, and use the next release to pin a replacement.
- **Loss of both keys.** Copies installed before the loss can no longer be updated. Pin new keys, publish a release,
  and tell users to install it by hand from the releases page.
- **Compromise.** Revoke the key and ship a release, signed with the other key, that pins a replacement. Until a copy
  installs that release, it accepts any manifest the compromised key signs, but only for downloads from this
  repository's releases.
