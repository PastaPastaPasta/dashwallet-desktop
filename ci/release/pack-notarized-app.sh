#!/usr/bin/env bash
# release.yml, macos-sign job (release candidates with the candidate update feed; docs/release/updater.md): packs
# the notarized, stapled DashPay Desktop.app out of the signed .dmg into the updater's app archive, then unpacks
# that archive as the updater will and checks that what comes out is still the notarized app Gatekeeper accepts.
#
#   ci/release/pack-notarized-app.sh <signed .dmg> <out .app.tar.gz>
#
# The archive is ci/github/macos-detached-sig.py pack-app's deterministic tar.gz, as a stable release's.
set -euo pipefail
umask 022

dmg=${1:?usage: pack-notarized-app.sh <signed .dmg> <out .app.tar.gz>}
out=${2:?usage: pack-notarized-app.sh <signed .dmg> <out .app.tar.gz>}

die() { echo "::error::pack-notarized-app: $*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || die "must run on macOS"
[[ -f "$dmg" && ! -L "$dmg" && "$dmg" == *.dmg ]] || die "not a .dmg file: $dmg"
[[ "$out" == *-macos-universal.app.tar.gz ]] || die "the archive must be named *-macos-universal.app.tar.gz: $out"

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
mnt="$work/mnt"
cleanup() {
  [[ ! -d "$mnt" ]] || hdiutil detach "$mnt" -quiet >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$mnt" "$work/app" "$work/unpacked"

hdiutil attach "$dmg" -mountpoint "$mnt" -nobrowse -readonly -quiet
[[ -d "$mnt/DashPay Desktop.app" ]] || die "$dmg holds no DashPay Desktop.app"
ditto "$mnt/DashPay Desktop.app" "$work/app/DashPay Desktop.app"
hdiutil detach "$mnt" -quiet

mkdir -p "$(dirname "$out")"
python3 "$here/../github/macos-detached-sig.py" pack-app "$work/app/DashPay Desktop.app" "$out"

tar -xzf "$out" -C "$work/unpacked"
app="$work/unpacked/DashPay Desktop.app"
[[ -d "$app" && "$(find "$work/unpacked" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" == 1 ]] ||
  die "the archive must hold exactly DashPay Desktop.app"
codesign --verify --deep --strict --verbose=2 "$app"
assessment=$(spctl --assess --type execute -vv "$app" 2>&1) || die "Gatekeeper rejects the unpacked app: $assessment"
echo "$assessment"
grep -q 'source=Notarized Developer ID' <<<"$assessment" || die "the unpacked app is not assessed as Notarized Developer ID"
xcrun stapler validate "$app"
echo "pack-notarized-app: $out ($(shasum -a 256 "$out" | cut -d' ' -f1))"
