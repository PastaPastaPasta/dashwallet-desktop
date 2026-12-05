#!/usr/bin/env bash
# release.yml, macos-sign job (release candidates; docs/release/RC-SIGNING.md): signs the CI-built .dmg's
# DashPay Desktop.app with CI's Developer ID Application identity, notarizes and staples it, then rebuilds the .dmg
# in place under the same name and signs, notarizes and staples that too. Windows and Linux are not touched.
# The identity and the API key come from ci/release/ci-signing-keys.sh apple.
#
#   ci/release/sign-macos-dmg.sh --dmg <path> --identity "Developer ID Application: ..." \
#     --api-key-path <p8> --api-key-id <id> --api-issuer <uuid>
set -euo pipefail
umask 022

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# The hardened runtime's entitlements (the camera, for Scan with Camera); re-signing without them drops them.
entitlements="$here/../../rust/crates/dw-app/Entitlements.plist"

dmg=
identity=
api_key_path=
api_key_id=
api_issuer=
while (($#)); do
  case "$1" in
    --dmg) dmg=${2:?}; shift 2 ;;
    --identity) identity=${2:?}; shift 2 ;;
    --api-key-path) api_key_path=${2:?}; shift 2 ;;
    --api-key-id) api_key_id=${2:?}; shift 2 ;;
    --api-issuer) api_issuer=${2:?}; shift 2 ;;
    *) echo "sign-macos-dmg: unknown option: $1" >&2; exit 1 ;;
  esac
done

die() { echo "::error::sign-macos-dmg: $*" >&2; exit 1; }

[[ "$(uname -s)" == Darwin ]] || die "must run on macOS"
[[ -f "$entitlements" ]] || die "missing $entitlements"
[[ -f "$dmg" && ! -L "$dmg" && "$dmg" == *.dmg ]] || die "--dmg is not a .dmg file: ${dmg:-<unset>}"
[[ "$identity" == "Developer ID Application: "* ]] || die "--identity must be a Developer ID Application identity"
[[ -f "$api_key_path" && -n "$api_key_id" && -n "$api_issuer" ]] ||
  die "--api-key-path, --api-key-id and --api-issuer are required"
notary_auth=(--key "$api_key_path" --key-id "$api_key_id" --issuer "$api_issuer")

notarize_and_staple() {
  local target=$1 submit_file=$2 label=$3
  local out rc=0 status sub_id
  out=$(mktemp)
  xcrun notarytool submit "$submit_file" "${notary_auth[@]}" --wait --timeout 60m --output-format json | tee "$out" || rc=$?
  status=$(jq -r '.status // empty' "$out" 2>/dev/null || true)
  sub_id=$(jq -r '.id // empty' "$out" 2>/dev/null || true)
  rm -f "$out"
  if [[ $rc -ne 0 || "$status" != Accepted ]]; then
    [[ -z "$sub_id" ]] || xcrun notarytool log "$sub_id" "${notary_auth[@]}" || true
    die "notarization of $label failed (exit=$rc, status=${status:-unknown}, id=${sub_id:-unknown})"
  fi
  xcrun stapler staple "$target"
  xcrun stapler validate "$target"
}

assess_app() {
  local app=$1 out
  codesign --verify --deep --strict --verbose=2 "$app"
  out=$(spctl --assess --type execute -vv "$app" 2>&1) || die "Gatekeeper rejects $app: $out"
  echo "$out"
  grep -q 'source=Notarized Developer ID' <<<"$out" || die "$app is not assessed as Notarized Developer ID"
  xcrun stapler validate "$app"
}

# The signed app's entitlements grant the camera (Scan with Camera): the key, set to <true/>.
has_camera_entitlement() {
  local ents re='<key>com\.apple\.security\.device\.camera</key>[[:space:]]*<true/>'
  ents=$(codesign -d --entitlements - --xml "$1" 2>/dev/null) || return 1
  [[ $ents =~ $re ]]
}

work=$(mktemp -d)
mnt="$work/mnt"
cleanup() {
  [[ ! -d "$mnt" ]] || hdiutil detach "$mnt" -quiet >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$mnt" "$work/src"

hdiutil attach "$dmg" -mountpoint "$mnt" -nobrowse -readonly -quiet
[[ -d "$mnt/DashPay Desktop.app" ]] || die "$dmg holds no DashPay Desktop.app"
ditto "$mnt/DashPay Desktop.app" "$work/src/DashPay Desktop.app"
hdiutil detach "$mnt" -quiet

app="$work/src/DashPay Desktop.app"
main_exe="$app/Contents/MacOS/dashpay-desktop"
[[ -f "$main_exe" ]] || die "DashPay Desktop.app has no Contents/MacOS/dashpay-desktop"
xattr -crs "$app"

echo "sign-macos-dmg: codesigning DashPay Desktop.app with $identity"
while IFS= read -r -d '' f; do
  if [[ "$(file -b "$f")" == *Mach-O* ]]; then
    codesign --force --options runtime --timestamp --sign "$identity" "$f"
  fi
done < <(find "$app/Contents" -type f ! -path "$main_exe" -print0)
codesign --force --options runtime --timestamp --entitlements "$entitlements" --sign "$identity" "$main_exe"
codesign --force --options runtime --timestamp --entitlements "$entitlements" --sign "$identity" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
has_camera_entitlement "$app" || die "the signed app lacks the camera entitlement"

echo "sign-macos-dmg: notarizing and stapling DashPay Desktop.app"
ditto -c -k --keepParent "$app" "$work/dashpay-desktop-app.zip"
notarize_and_staple "$app" "$work/dashpay-desktop-app.zip" "DashPay Desktop.app"
assess_app "$app"

echo "sign-macos-dmg: rebuilding, signing, notarizing and stapling ${dmg##*/}"
ln -s /Applications "$work/src/Applications"
signed_dmg="$work/${dmg##*/}"
hdiutil create -volname "DashPay Desktop" -srcfolder "$work/src" -ov -format UDZO "$signed_dmg"
codesign --force --timestamp --sign "$identity" "$signed_dmg"
codesign --verify --verbose=2 "$signed_dmg"
notarize_and_staple "$signed_dmg" "$signed_dmg" "${dmg##*/}"
spctl --assess --type open --context context:primary-signature -vv "$signed_dmg"

echo "sign-macos-dmg: checking the app inside the signed .dmg"
hdiutil attach "$signed_dmg" -mountpoint "$mnt" -nobrowse -readonly -quiet
assess_app "$mnt/DashPay Desktop.app"
archs=$(lipo -archs "$mnt/DashPay Desktop.app/Contents/MacOS/dashpay-desktop")
echo "sign-macos-dmg: architectures: $archs"
[[ " $archs " == *" x86_64 "* && " $archs " == *" arm64 "* ]] || die "the signed app is not universal (x86_64 and arm64): $archs"
hdiutil detach "$mnt" -quiet

mv -f "$signed_dmg" "$dmg"
echo "sign-macos-dmg: done: $dmg"
