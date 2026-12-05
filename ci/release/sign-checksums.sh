#!/usr/bin/env bash
# Local final SHA256SUMS + PGP detached signature step (runs on the release signer's Mac with his
# real PGP key).
#
# Writes SHA256SUMS over all 8 final release files (5 bundles, 2 SBOMs and the macOS .app.tar.gz the stable
# update manifest names), signs it into SHA256SUMS.asc with `gpg --detach-sign --armor`, and verifies the
# signature against --gpg-key. A stable release has no latest.json; one in --feed-dir is refused. For a release
# candidate (--version X.Y.Z-rc.N) SHA256SUMS lists the 7 bundles and SBOMs and --feed-dir is ignored.
#
#   ci/release/sign-checksums.sh \
#     --version <X.Y.Z> \
#     --dist-dir <dir> \
#     --feed-dir <dir> \
#     --sigs-dir <dir> \
#     --gpg-key <PRIMARY_FINGERPRINT_OR_KEY_ID> \
#     [--passphrase-fd <n>]
#
# --passphrase-fd is for release-sign.yml, where nobody can type: gpg reads the key's passphrase from that
# file descriptor and never opens a pinentry.
set -euo pipefail

version=
dist_dir=
feed_dir=
sigs_dir=
gpg_key=
passphrase_fd=

while (($#)); do
  case "$1" in
    --version) version=${2:?}; shift 2 ;;
    --dist-dir) dist_dir=${2:?}; shift 2 ;;
    --feed-dir) feed_dir=${2:?}; shift 2 ;;
    --sigs-dir) sigs_dir=${2:?}; shift 2 ;;
    --gpg-key) gpg_key=${2:?}; shift 2 ;;
    --passphrase-fd) passphrase_fd=${2:?}; shift 2 ;;
    *) echo "sign-checksums: unknown option: $1" >&2; exit 1 ;;
  esac
done

die() { echo "sign-checksums: $*" >&2; exit 1; }

[[ -n "$version" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || die "--version must be X.Y.Z or X.Y.Z-rc.N"
rc=0
[[ "$version" != *-rc.* ]] || rc=1
[[ -d "$dist_dir" ]] || die "--dist-dir must exist"
((rc)) || [[ -d "$feed_dir" ]] || die "--feed-dir must exist"
[[ -n "$sigs_dir" && -n "$gpg_key" ]] || die "--sigs-dir and --gpg-key are required"
[[ -z "$passphrase_fd" || "$passphrase_fd" =~ ^[0-9]+$ ]] || die "--passphrase-fd must be a file descriptor number"
((rc)) || [[ ! -e "$feed_dir/latest.json" ]] ||
  die "$feed_dir/latest.json: a stable release carries no latest.json (docs/release/STABLE-UPDATES.md); remove it"

sha256_line() {
  local dir=$1 name=$2
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum "$name")
  else
    (cd "$dir" && shasum -a 256 "$name")
  fi
}

# L3: Re-verify all 5 unchanged CI files against unsigned.SHA256SUMS before hashing and PGP-signing.
unsigned_sums="$sigs_dir/unsigned.SHA256SUMS"
[[ -f "$unsigned_sums" && ! -L "$unsigned_sums" ]] || die "missing $unsigned_sums (run ci/release/fetch-unsigned.sh first)"
unchanged_ci=(
  "dashpay-desktop-$version-linux-amd64.deb"
  "dashpay-desktop-$version-linux-x86_64.AppImage"
  "dashpay-desktop-$version-linux-x86_64.flatpak"
  "dashpay-desktop-$version-sbom-npm.cdx.json"
  "dashpay-desktop-$version-sbom-rust.cdx.json"
)
for name in "${unchanged_ci[@]}"; do
  [[ -f "$dist_dir/$name" && ! -L "$dist_dir/$name" ]] || die "missing or symlink $dist_dir/$name"
  want_sha=$(awk -v f="$name" '$2 == f { print $1; exit }' "$unsigned_sums")
  [[ "$want_sha" =~ ^[0-9a-f]{64}$ ]] || die "$name not listed in $unsigned_sums"
  got_sha=$(sha256_line "$dist_dir" "$name" | awk '{print $1}')
  [[ "$got_sha" == "$want_sha" ]] ||
    die "$name changed since fetch (got $got_sha != expected $want_sha in $unsigned_sums)"
done

mkdir -p "$sigs_dir"
sums="$sigs_dir/SHA256SUMS"
asc="$sigs_dir/SHA256SUMS.asc"
: > "$sums"

dist_names=(
  "dashpay-desktop-$version-linux-amd64.deb"
  "dashpay-desktop-$version-linux-x86_64.AppImage"
  "dashpay-desktop-$version-linux-x86_64.flatpak"
  "dashpay-desktop-$version-macos-universal.dmg"
  "dashpay-desktop-$version-sbom-npm.cdx.json"
  "dashpay-desktop-$version-sbom-rust.cdx.json"
  "dashpay-desktop-$version-windows-x64-setup.exe"
)
feed_names=(
  "dashpay-desktop-$version-macos-universal.app.tar.gz"
)

for name in "${dist_names[@]}"; do
  [[ -f "$dist_dir/$name" ]] || die "missing $dist_dir/$name"
  sha256_line "$dist_dir" "$name" >> "$sums"
done
if ((!rc)); then
  for name in "${feed_names[@]}"; do
    [[ -f "$feed_dir/$name" ]] || die "missing $feed_dir/$name"
    sha256_line "$feed_dir" "$name" >> "$sums"
  done
fi
LC_ALL=C sort -k2 "$sums" -o "$sums"

rm -f "$asc"
gpg_sign=(gpg --armor --detach-sign --digest-algo SHA256 --local-user "$gpg_key")
[[ -z "$passphrase_fd" ]] || gpg_sign+=(--batch --pinentry-mode loopback --passphrase-fd "$passphrase_fd")
"${gpg_sign[@]}" --output "$asc" "$sums"
gpg --verify "$asc" "$sums"

cp "$sums" "$dist_dir/SHA256SUMS"
cp "$asc" "$dist_dir/SHA256SUMS.asc"

echo "sign-checksums: wrote and verified $sums and $asc"
cat "$sums"
