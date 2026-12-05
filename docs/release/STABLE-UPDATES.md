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

The manifest is signed before the release exists and is published with it. The repository has "Immutable releases"
on ([`SIGNING.md`](SIGNING.md#repository-settings)), so nothing can be added to a release, or replaced on it, once it
is published.

1. Sign the release as usual on the owner's machine ([`SIGNING.md`](SIGNING.md) Steps 3 to 6). After
   `sign-checksums.sh` the final files are in `$OUT/dist` (the AppImage, the NSIS installer, `SHA256SUMS`,
   `SHA256SUMS.asc`) and `$OUT/feed` (the notarized app archive).
2. Make and sign the manifest from those files, into the detached signatures:

   ```sh
   scripts/sign-stable-release.sh --version X.Y.Z --dir "$OUT/dist" --dir "$OUT/feed" --out "$SIGS/stable"
   # or, to sign with the backup key: add --backup
   ```

   The script uses no network. It:
   - checks the pinned keys;
   - verifies `SHA256SUMS.asc` with `gpgv` against the release key alone, and each payload against `SHA256SUMS`;
   - writes the manifest, with `expires` 366 days after `released` unless `--expires-days N` says less;
   - signs it as a binary SHA-256 signature, whatever the local `gpg.conf` says;
   - verifies the result against the two pinned keys as the app does;
   - warns when the signing key's pinned export expires before the manifest does.

   The manifest's `released` comes from this machine's clock. Check that the clock is right: copies refuse a manifest
   released more than an hour in their future.
3. `push-detached-sigs.sh` stores `stable/stable-update.json` and `stable/stable-update.json.asc` with the other
   detached signatures.
4. `release-publish-signed.yml` publishes. `release-attach.sh` does these checks before it attaches anything:
   - the pair is required on a stable release and refused on a candidate;
   - the signature must be one binary SHA-2 or SHA-3 signature by the release key (primary or signing subkey) or by
     the backup key's primary;
   - the manifest must have exactly the fields above, this version's URLs, and the payload hashes of the signed
     `SHA256SUMS`;
   - the manifest must be current.

   Once the files are attached, it checks each payload's hash and size against the manifest again.
   `release-publish.sh` then creates the release with 12 assets: the eight base files, `SHA256SUMS.asc`, the app
   archive, `stable-update.json` and `stable-update.json.asc`. No stable release carries `latest.json`: `sign-checksums.sh`,
   `release-attach.sh` and `release-publish.sh` refuse one.

0.3.0 and older copies read `latest.json` with a key that is no longer trusted. No stable release carries `latest.json`,
so those copies are never offered an update and their users install 1.0 by hand.

## Expiry and refresh

An expired manifest offers nothing. A published release cannot change, so a manifest is never replaced: the only
refresh is a new release (a point release `X.Y.(Z+1)`) with a new manifest. This is why the default expiry is 366 days,
the most the app accepts. Ship a point release before the Latest release's manifest expires. Otherwise installed
copies report that no update information is published, and they keep running the version they have.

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
