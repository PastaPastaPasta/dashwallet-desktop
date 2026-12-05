#!/usr/bin/env bash
# Sign the stable update manifest of a published release with one of the owner's OpenPGP keys
# (docs/release/STABLE-UPDATES.md). The owner runs it on their own machine, after release vX.Y.Z is published with
# its final signed assets. Stable builds read stable-update.json and stable-update.json.asc from the Latest release
# and trust only the two keys pinned at build time: the release key (docs/release/release-key.asc, pgp_fingerprint)
# and the backup key (docs/release/release-backup-key.asc, pgp_backup_fingerprint).
#
#   scripts/sign-stable-release.sh --version X.Y.Z [--backup] [--repo PastaPastaPasta/dashwallet-desktop] [--dir DIR]
#     [--expires-days N] [--no-upload] [--out DIR]
#
# --backup        sign with the backup key (pgp_backup_fingerprint, docs/release/release-backup-key.asc) instead of
#                 the release key (pgp_fingerprint); the app accepts either
# --dir           read the payloads, SHA256SUMS and SHA256SUMS.asc from DIR instead of downloading them
# --expires-days  days until the manifest expires, 1 to 366 (default 180); a re-run with the same version
#                 signs a fresh manifest and so refreshes the expiry
# --no-upload     sign and verify only; do not upload to the release
# --out           where to keep stable-update.json and stable-update.json.asc (default: a new temp dir)
#
# Steps: check the pinned keys; get the AppImage, the NSIS installer, the macOS app archive, SHA256SUMS and
# SHA256SUMS.asc; verify SHA256SUMS.asc with gpgv against the release key alone (as release-attach.sh does) and
# each payload against SHA256SUMS; write the manifest; sign it from the local GnuPG keyring; verify it against the two
# pinned keys as the app does; upload both files with --clobber and compare what the release then serves byte for byte.
# DW_RELEASE_KEY_ASC, DW_RELEASE_BACKUP_KEY_ASC and DW_SIGNING_IDENTITIES replace the pinned files, for
# scripts/sign-stable-release-test.sh.
set -euo pipefail
umask 022

version=
repo=PastaPastaPasta/dashwallet-desktop
dir=
expires_days=180
upload=1
out=
backup=0
while (($#)); do
  case "$1" in
    --version) version=${2:?}; shift 2 ;;
    --repo) repo=${2:?}; shift 2 ;;
    --dir) dir=${2:?}; shift 2 ;;
    --expires-days) expires_days=${2:?}; shift 2 ;;
    --no-upload) upload=0; shift ;;
    --backup) backup=1; shift ;;
    --out) out=${2:?}; shift 2 ;;
    *) echo "sign-stable-release: unknown option: $1" >&2; exit 1 ;;
  esac
done

die() { echo "sign-stable-release: $*" >&2; exit 1; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
key_asc=${DW_RELEASE_KEY_ASC:-$root/docs/release/release-key.asc}
backup_asc=${DW_RELEASE_BACKUP_KEY_ASC:-$root/docs/release/release-backup-key.asc}
ids=${DW_SIGNING_IDENTITIES:-$root/docs/release/signing-identities.json}

[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version must be a stable X.Y.Z: ${version:-<unset>}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--repo must be owner/name"
if [[ ! "$expires_days" =~ ^[1-9][0-9]{0,2}$ ]] || ((expires_days > 366)); then die "--expires-days must be 1 to 366"; fi
[[ -z "$dir" || ( -d "$dir" && ! -L "$dir" ) ]] || die "--dir is not a directory: $dir"
for tool in gpg gpgv jq; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done
if ((upload)) || [[ -z "$dir" ]]; then command -v gh >/dev/null 2>&1 || die "gh is required"; fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# A short path keeps gpg's sockets under macOS's 104-byte limit.
work=$(mktemp -d /tmp/dwstable.XXXXXX)
tmp_home="$work/gnupg"
mkdir -m 700 "$tmp_home"
cleanup() {
  GNUPGHOME=$tmp_home gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# gpg with a throwaway home, for reading public keys: nothing here touches the owner's keyring.
gpgt() { GNUPGHOME=$tmp_home gpg --batch --no-tty --quiet "$@"; }

# 1. The pinned keys: real armored public keys, each with one primary key equal to its pin, none of them CI's key.
[[ -f "$ids" && ! -L "$ids" ]] || die "missing $ids"
fpr=$(jq -r '.pgp_fingerprint // "" | ascii_upcase' "$ids")
backup_fpr=$(jq -r '.pgp_backup_fingerprint // "" | ascii_upcase' "$ids")
ci_fpr=$(jq -r '.ci_pgp_fingerprint // "" | ascii_upcase' "$ids")
# check_key ASC FPR NAME: refuses anything but the pinned public key FPR; writes $work/NAME.gpg for gpgv.
check_key() {
  local asc=$1 want=$2 name=$3 got
  [[ "$want" =~ ^[0-9A-F]{40}$ ]] || die "$name is not pinned in $ids (got '$want'): run ci/release/pin-release-keys.sh first"
  [[ "$want" != "$ci_fpr" ]] || die "$name is CI's candidate key (ci_pgp_fingerprint); the release keys are keys of their own"
  [[ -f "$asc" && ! -L "$asc" ]] || die "missing $asc"
  grep -qx -- '-----BEGIN PGP PUBLIC KEY BLOCK-----' "$asc" || die "$asc holds no armored public key: run ci/release/pin-release-keys.sh first"
  ! grep -q 'PRIVATE KEY' "$asc" || die "$asc holds a private key"
  gpgt --with-colons --show-keys "$asc" > "$work/$name.colons" 2>/dev/null || die "cannot read $asc"
  [[ $(awk -F: '$1 == "pub"' "$work/$name.colons" | wc -l | tr -d ' ') == 1 ]] || die "$asc must hold exactly one primary key"
  got=$(awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print toupper($10); exit }' "$work/$name.colons")
  [[ "$got" == "$want" ]] || die "$asc holds primary key ${got:-<none>}, not the pinned $want"
  ! awk -F: '$1 == "fpr" { print toupper($10) }' "$work/$name.colons" | grep -qx -- "$ci_fpr" || die "$asc carries CI's candidate key $ci_fpr"
  gpgt --dearmor --output "$work/$name.gpg" "$asc" || die "cannot dearmor $asc"
}
check_key "$key_asc" "$fpr" pgp_fingerprint
cp "$work/pgp_fingerprint.gpg" "$work/manifest.gpg"
if [[ -n "$backup_fpr" ]] || ((backup)); then
  check_key "$backup_asc" "$backup_fpr" pgp_backup_fingerprint
  [[ "$backup_fpr" != "$fpr" ]] || die "pgp_backup_fingerprint is pgp_fingerprint; the backup is a key of its own"
  cat "$work/pgp_backup_fingerprint.gpg" >> "$work/manifest.gpg"
fi
signer=$fpr
((!backup)) || signer=$backup_fpr

# gpgv SIG DATA KEYRING STRICT ALLOWED-PRIMARY...: a good, unexpired, unrevoked signature by a key in KEYRING (primary
# or subkey) whose primary is one of ALLOWED-PRIMARY. STRICT=1 also requires what the app requires of a manifest
# signature: a binary signature (class 00) over SHA-256, SHA-384, SHA-512, SHA3-256 or SHA3-512 (gpg's ids 8, 9, 10,
# 12, 14). Prints the primary fingerprint.
verify_pinned() {
  local sig=$1 data=$2 keyring=$3 strict=$4 status="$work/gpgv.status" rc=0 sig_primary p
  shift 4
  gpgv --keyring "$keyring" --status-fd 3 "$sig" "$data" 3>"$status" >/dev/null 2>"$work/gpgv.err" || rc=$?
  if ((rc)) || grep -qE '^\[GNUPG:\] (REVKEYSIG|KEYREVOKED|EXPKEYSIG|EXPSIG|BADSIG|ERRSIG)( |$)' "$status" ||
    ! grep -qE '^\[GNUPG:\] GOODSIG( |$)' "$status"; then
    cat "$work/gpgv.err" >&2
    return 1
  fi
  [[ $(grep -cE '^\[GNUPG:\] VALIDSIG ' "$status") == 1 ]] || return 1
  sig_primary=$(awk '$2 == "VALIDSIG" { print toupper($12) }' "$status")
  if ((strict)); then
    awk '$2 == "VALIDSIG" && $11 == "00" && ($10 == "8" || $10 == "9" || $10 == "10" || $10 == "12" || $10 == "14") { ok = 1 }
      END { exit !ok }' "$status" || { echo "sign-stable-release: not a binary SHA-2/SHA-3 signature: $(grep VALIDSIG "$status")" >&2; return 1; }
  fi
  for p in "$@"; do
    [[ "$sig_primary" != "$p" ]] || { echo "$sig_primary"; return 0; }
  done
  return 1
}

# 2. The release's files.
tag=v$version
linux=dashpay-desktop-$version-linux-x86_64.AppImage
windows=dashpay-desktop-$version-windows-x64-setup.exe
macos=dashpay-desktop-$version-macos-universal.app.tar.gz
payloads=("$linux" "$windows" "$macos")
names=("${payloads[@]}" SHA256SUMS SHA256SUMS.asc)
[[ "$repo" == PastaPastaPasta/dashwallet-desktop ]] ||
  echo "sign-stable-release: WARNING: --repo $repo: the app accepts only URLs on PastaPastaPasta/dashwallet-desktop" >&2
# The release as GitHub serves it: published, not a prerelease, without latest.json. Checked whenever the script
# downloads from it or uploads to it.
if ((upload)) || [[ -z "$dir" ]]; then
  state=$(gh release view "$tag" --repo "$repo" --json isDraft,isPrerelease,assets \
    --jq '"\(.isDraft) \(.isPrerelease) \([.assets[].name] | index("latest.json") != null)"') ||
    die "cannot read release $tag of $repo"
  [[ "$state" == "false false false" ]] ||
    die "release $tag is a draft, a prerelease or carries latest.json (draft prerelease latest.json: $state); a stable release is none of these"
  latest=$(gh api "repos/$repo/releases/latest" --jq .tag_name) || latest=
  [[ "$latest" == "$tag" ]] ||
    echo "sign-stable-release: WARNING: $tag is not the Latest release (${latest:-unknown} is): installed copies read only the Latest release's manifest" >&2
fi
if [[ -n "$dir" ]]; then
  src=$dir
else
  src="$work/release"
  mkdir "$src"
  pattern_args=()
  for n in "${names[@]}"; do pattern_args+=(--pattern "$n"); done
  echo "sign-stable-release: downloading ${#names[@]} files of $tag from $repo"
  gh release download "$tag" --repo "$repo" --dir "$src" "${pattern_args[@]}" || die "cannot download the files of $tag"
fi
for n in "${names[@]}"; do
  [[ -f "$src/$n" && ! -L "$src/$n" && -s "$src/$n" ]] || die "missing, empty or symlinked $src/$n"
done

# 3. SHA256SUMS: signed by the pinned key, and each payload listed once with its hash.
verify_pinned "$src/SHA256SUMS.asc" "$src/SHA256SUMS" "$work/pgp_fingerprint.gpg" 0 "$fpr" >/dev/null ||
  die "SHA256SUMS.asc does not verify against the pinned release key $fpr alone"
if [[ -n "$dir" ]] && ((upload)); then
  # Local files go up only when they are the release's: its own SHA256SUMS must be the one here.
  mkdir "$work/published"
  gh release download "$tag" --repo "$repo" --dir "$work/published" --pattern SHA256SUMS ||
    die "cannot download SHA256SUMS of $tag to compare with $dir"
  cmp -s "$work/published/SHA256SUMS" "$src/SHA256SUMS" ||
    die "$dir/SHA256SUMS is not the SHA256SUMS that $tag publishes; sign from the release's own files (drop --dir)"
fi
# Bash 3.2 (macOS) has no associative arrays: shas[i] and sizes[i] belong to payloads[i].
shas=()
sizes=()
max_size=1073741824
for n in "${payloads[@]}"; do
  want=$(awk -v f="$n" '$2 == f || $2 == "*" f { print $1 }' "$src/SHA256SUMS")
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "SHA256SUMS must list $n exactly once with a lowercase SHA-256"
  got=$(sha256_of "$src/$n")
  [[ "$got" == "$want" ]] || die "$n has SHA-256 $got, but SHA256SUMS says $want"
  s=$(wc -c < "$src/$n" | tr -d ' ')
  ((s > 0 && s <= max_size)) || die "$n is $s bytes; the app takes 1 byte to 1 GiB"
  shas+=("$got")
  sizes+=("$s")
done
echo "sign-stable-release: SHA256SUMS.asc verifies against the release key $fpr and the 3 payloads match it"

# 4. The manifest.
if [[ -n "$out" ]]; then
  mkdir -p "$out"
else
  out=$(mktemp -d)
fi
out=$(cd "$out" && pwd)
manifest="$out/stable-update.json"
asc="$out/stable-update.json.asc"
rm -f "$manifest" "$asc"
prefix="https://github.com/$repo/releases/download/$tag/"
now=$(date -u +%s)
jq -n --arg v "$version" --argjson now "$now" --argjson days "$expires_days" --arg p "$prefix" \
  --arg lu "$linux" --arg ls "${shas[0]}" --argjson lz "${sizes[0]}" \
  --arg wu "$windows" --arg ws "${shas[1]}" --argjson wz "${sizes[1]}" \
  --arg mu "$macos" --arg ms "${shas[2]}" --argjson mz "${sizes[2]}" \
  '{schema: 1, product: "dashpay-desktop", channel: "stable", version: $v,
    released: ($now | todate), expires: ($now + $days * 86400 | todate),
    platforms: {
      "linux-x86_64-appimage": {url: ($p + $lu), sha256: $ls, size: $lz},
      "windows-x86_64-nsis": {url: ($p + $wu), sha256: $ws, size: $wz},
      "darwin-aarch64-app": {url: ($p + $mu), sha256: $ms, size: $mz},
      "darwin-x86_64-app": {url: ($p + $mu), sha256: $ms, size: $mz}}}' > "$manifest"

# 5. Sign with the chosen pinned key (its primary or signing subkey) from the owner's own GnuPG home.
echo "sign-stable-release: signing $manifest with $signer"
gpg --local-user "$signer" --digest-algo SHA256 --no-textmode --armor --detach-sign --output "$asc" "$manifest" ||
  die "gpg could not sign with $signer (is its secret key, or its card, here?)"

# 6. Verify what was written: the signature, then every field the app checks.
verify_pinned "$asc" "$manifest" "$work/manifest.gpg" 1 "$signer" >/dev/null ||
  die "stable-update.json.asc does not verify as a signature by the pinned key $signer"
check_manifest() { # $1: the manifest
  jq -e --arg v "$version" --arg p "$prefix" --argjson now "$(date -u +%s)" --argjson max "$max_size" \
    --arg lu "$linux" --arg ls "${shas[0]}" --argjson lz "${sizes[0]}" \
    --arg wu "$windows" --arg ws "${shas[1]}" --argjson wz "${sizes[1]}" \
    --arg mu "$macos" --arg ms "${shas[2]}" --argjson mz "${sizes[2]}" '
    def t: test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$");
    def entry($u; $s; $z): (keys == ["sha256", "size", "url"]) and .url == ($p + $u) and .sha256 == $s
      and .size == $z and .size > 0 and .size <= $max;
    (keys == ["channel", "expires", "platforms", "product", "released", "schema", "version"])
    and .schema == 1 and .product == "dashpay-desktop" and .channel == "stable" and .version == $v
    and (.released | t) and (.expires | t)
    and (.released | fromdate) <= $now + 3600 and (.expires | fromdate) > $now
    and (.released | fromdate) < (.expires | fromdate)
    and (.expires | fromdate) <= (.released | fromdate) + 366 * 86400
    and (.platforms | keys) == ["darwin-aarch64-app", "darwin-x86_64-app", "linux-x86_64-appimage", "windows-x86_64-nsis"]
    and (.platforms["linux-x86_64-appimage"] | entry($lu; $ls; $lz))
    and (.platforms["windows-x86_64-nsis"] | entry($wu; $ws; $wz))
    and (.platforms["darwin-aarch64-app"] | entry($mu; $ms; $mz))
    and (.platforms["darwin-x86_64-app"] | entry($mu; $ms; $mz))' "$1" >/dev/null
}
check_manifest "$manifest" || die "$manifest does not hold what the app accepts"
echo "sign-stable-release: verified $manifest and its signature by $signer (expires $(jq -r .expires "$manifest"))"
# The app refuses a signature once its key has expired, whatever the manifest says.
signer_colons=pgp_fingerprint.colons
((!backup)) || signer_colons=pgp_backup_fingerprint.colons
key_expires=$(awk -F: '$1 == "pub" { print $7; exit }' "$work/$signer_colons")
if [[ -n "$key_expires" ]] && ((key_expires < $(jq '.expires | fromdate' "$manifest"))); then
  echo "sign-stable-release: WARNING: the pinned export of $signer expires $(jq -rn --argjson t "$key_expires" '$t | todate'), before the manifest does: installed copies stop accepting it then (docs/release/STABLE-UPDATES.md, the keys)" >&2
fi

# 7. Upload, then read both files back from the release.
if ((upload)); then
  echo "sign-stable-release: uploading stable-update.json and stable-update.json.asc to $tag"
  gh release upload "$tag" "$manifest" "$asc" --repo "$repo" --clobber || die "upload to $tag failed"
  mkdir "$work/back"
  gh release download "$tag" --repo "$repo" --dir "$work/back" --pattern stable-update.json --pattern stable-update.json.asc ||
    die "cannot download the uploaded files back from $tag"
  for f in stable-update.json stable-update.json.asc; do
    cmp -s "$out/$f" "$work/back/$f" || die "$tag serves another $f than was uploaded"
  done
  echo "sign-stable-release: $tag serves the signed manifest"
fi
echo "sign-stable-release: done; files in $out"
