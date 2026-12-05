#!/usr/bin/env bash
# Test of scripts/sign-stable-release.sh: a throwaway GnuPG home and keys (a release key that signs with a subkey, as
# the owner's does, and a backup key that signs with its primary), temp pinned files (DW_RELEASE_KEY_ASC,
# DW_RELEASE_BACKUP_KEY_ASC, DW_SIGNING_IDENTITIES), fake payloads and a fake `gh` for the release. Touches no real
# keyring and no network.
#
#   scripts/sign-stable-release-test.sh
# shellcheck disable=SC2016,SC2034 # check() takes expressions as strings, which read rc
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
script=$here/sign-stable-release.sh
work=$(mktemp -d /tmp/dwsst.XXXXXX)
export GNUPGHOME=$work/gnupg
mkdir -m 700 "$GNUPGHOME"
cleanup() {
  gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

if ! command -v sha256sum >/dev/null 2>&1; then # macOS
  mkdir -p "$work/shim"
  printf '#!/usr/bin/env bash\nexec shasum -a 256 "$@"\n' > "$work/shim/sha256sum"
  chmod +x "$work/shim/sha256sum"
  export PATH="$work/shim:$PATH"
fi

pass=0
fail=0
check() { # name, expression
  if eval "$2"; then
    echo "ok   $1"
    pass=$((pass + 1))
  else
    echo "FAIL $1"
    sed 's/^/     | /' "$work/run.out" 2>/dev/null || true
    fail=$((fail + 1))
  fi
}

gen_key() { # uid [usage] -> fingerprint
  gpg --batch --quiet --passphrase '' --quick-gen-key "$1" ed25519 "${2:-sign}" never 2>/dev/null
  gpg --with-colons --list-keys "$1" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }'
}
fpr=$(gen_key 'Release Test <release@example.invalid>' cert)
gpg --batch --quiet --passphrase '' --quick-add-key "$fpr" ed25519 sign never 2>/dev/null
backup=$(gen_key 'Backup Test <backup@example.invalid>')
other=$(gen_key 'Other Test <other@example.invalid>')
ci=$(gen_key 'CI Test <ci@example.invalid>')
gpg --armor --export-options export-minimal --export "$fpr" > "$work/release-key.asc"
gpg --armor --export-options export-minimal --export "$backup" > "$work/release-backup-key.asc"
gpg --export "$fpr" "$backup" > "$work/pinned.gpg"
ids() { # pgp_fingerprint pgp_backup_fingerprint ci_pgp_fingerprint -> identities file path
  local f="$work/ids-$1-$2-$3.json"
  jq -n --arg p "$1" --arg b "$2" --arg c "$3" \
    '{schema: 1, pgp_fingerprint: $p, ci_pgp_fingerprint: $c, apple_team_id: "TESTTEAM01"} + (if $b == "" then {} else {pgp_backup_fingerprint: $b} end)' > "$f"
  echo "$f"
}
good_ids=$(ids "$fpr" "$backup" "$ci")

v=1.2.3
linux=dashpay-desktop-$v-linux-x86_64.AppImage
windows=dashpay-desktop-$v-windows-x64-setup.exe
macos=dashpay-desktop-$v-macos-universal.app.tar.gz
dist() { # dir key-to-sign-SHA256SUMS: the release's files, SHA256SUMS over them and the other bundles
  mkdir -p "$1"
  printf 'appimage %s\n' "$v" > "$1/$linux"
  printf 'nsis installer %s\n' "$v" > "$1/$windows"
  head -c 3000 /dev/urandom > "$1/$macos"
  printf 'dmg\n' > "$1/dashpay-desktop-$v-macos-universal.dmg"
  (cd "$1" && sha256sum dashpay-desktop-* | LC_ALL=C sort -k2 > SHA256SUMS)
  gpg --batch --quiet --local-user "$2" --armor --detach-sign --output "$1/SHA256SUMS.asc" "$1/SHA256SUMS"
}
dist "$work/good" "$fpr"

run() { # out-dir args... ; sets rc
  rc=0
  DW_RELEASE_KEY_ASC=${KEY_ASC:-$work/release-key.asc} DW_RELEASE_BACKUP_KEY_ASC=${BACKUP_ASC:-$work/release-backup-key.asc} \
    DW_SIGNING_IDENTITIES=${IDS:-$good_ids} \
    "$script" --version "$v" --out "$1" "${@:2}" > "$work/run.out" 2>&1 || rc=$?
}
manifest_ok() { # dir dist-dir [signer primary]
  local m="$1/stable-update.json" p="https://github.com/o/r/releases/download/v$v/" want=${3:-$fpr}
  gpgv --keyring "$work/pinned.gpg" --status-fd 1 "$m.asc" "$m" 2>/dev/null | grep -q "VALIDSIG .* 00 $want\$" &&
    jq -e --arg p "$p" --arg v "$v" --arg l "$linux" --arg w "$windows" --arg mc "$macos" \
      --arg ls "$(sha256sum "$2/$linux" | cut -d' ' -f1)" --arg ms "$(sha256sum "$2/$macos" | cut -d' ' -f1)" \
      --arg ws "$(sha256sum "$2/$windows" | cut -d' ' -f1)" --argjson lz "$(wc -c < "$2/$linux")" \
      --argjson wz "$(wc -c < "$2/$windows")" --argjson mz "$(wc -c < "$2/$macos")" '
      keys_unsorted == ["schema", "product", "channel", "version", "released", "expires", "platforms"]
      and .schema == 1 and .product == "dashpay-desktop" and .channel == "stable" and .version == $v
      and (.platforms | keys_unsorted) == ["linux-x86_64-appimage", "windows-x86_64-nsis", "darwin-aarch64-app", "darwin-x86_64-app"]
      and .platforms["linux-x86_64-appimage"] == {url: ($p + $l), sha256: $ls, size: $lz}
      and .platforms["windows-x86_64-nsis"] == {url: ($p + $w), sha256: $ws, size: $wz}
      and .platforms["darwin-aarch64-app"] == .platforms["darwin-x86_64-app"]
      and .platforms["darwin-aarch64-app"] == {url: ($p + $mc), sha256: $ms, size: $mz}
      and (.expires | fromdate) - (.released | fromdate) == 180 * 86400
      and (.released | fromdate) <= now + 5' "$m" >/dev/null
}

# --- the good case, from a local directory
run "$work/out-good" --dir "$work/good" --repo o/r --no-upload
check "good: writes stable-update.json and its signature by the release key (its signing subkey)" \
  '[[ $rc -eq 0 ]] && manifest_ok "$work/out-good" "$work/good" && [[ $(ls "$work/out-good" | wc -l) -eq 2 ]] &&
   gpgv --keyring "$work/pinned.gpg" --status-fd 1 "$work/out-good/stable-update.json.asc" "$work/out-good/stable-update.json" 2>/dev/null | grep -q "VALIDSIG" &&
   ! gpgv --keyring "$work/pinned.gpg" --status-fd 1 "$work/out-good/stable-update.json.asc" "$work/out-good/stable-update.json" 2>/dev/null | grep -q "VALIDSIG $fpr "'
run "$work/out-backup" --dir "$work/good" --repo o/r --no-upload --backup
check "--backup: signed by the backup key, which the app also accepts" \
  '[[ $rc -eq 0 ]] && manifest_ok "$work/out-backup" "$work/good" "$backup"'
IDS=$(ids "$fpr" "" "$ci") run "$work/out-nobackup" --dir "$work/good" --repo o/r --no-upload
check "no backup pinned: the release key alone still signs" '[[ $rc -eq 0 ]] && manifest_ok "$work/out-nobackup" "$work/good"'
IDS=$(ids "$fpr" "" "$ci") run "$work/out-bad" --dir "$work/good" --no-upload --backup
check "--backup with no backup pinned is refused" '[[ $rc -ne 0 ]] && grep -q "pgp_backup_fingerprint is not pinned" "$work/run.out"'
check "good: the signature is ASCII-armored" 'head -1 "$work/out-good/stable-update.json.asc" | grep -qx -- "-----BEGIN PGP SIGNATURE-----"'

run "$work/out-days" --dir "$work/good" --repo o/r --no-upload --expires-days 366
check "--expires-days 366: expires 366 days after released" \
  '[[ $rc -eq 0 ]] && jq -e "(.expires | fromdate) - (.released | fromdate) == 366 * 86400" "$work/out-days/stable-update.json" >/dev/null'
for d in 0 367 -1 abc; do
  run "$work/out-bad" --dir "$work/good" --no-upload --expires-days "$d"
  check "--expires-days $d is refused" '[[ $rc -ne 0 ]] && grep -q "1 to 366" "$work/run.out"'
done
run "$work/out-bad" --dir "$work/good" --no-upload --version 1.2.3-rc.1
check "a release candidate version is refused" '[[ $rc -ne 0 ]] && grep -q "stable X.Y.Z" "$work/run.out"'

# --- refusals over the release's files
dist "$work/other-signed" "$other"
run "$work/out-bad" --dir "$work/other-signed" --no-upload
check "SHA256SUMS signed by another key is refused" \
  '[[ $rc -ne 0 && ! -e "$work/out-bad/stable-update.json" ]] && grep -q "does not verify against the pinned" "$work/run.out"'

dist "$work/ci-signed" "$ci"
run "$work/out-bad" --dir "$work/ci-signed" --no-upload
check "SHA256SUMS signed by CI's key is refused" '[[ $rc -ne 0 ]] && grep -q "does not verify against the pinned" "$work/run.out"'
dist "$work/backup-signed" "$backup"
run "$work/out-bad" --dir "$work/backup-signed" --no-upload
check "SHA256SUMS signed by the backup key is refused (SHA256SUMS.asc is the release key's alone)" \
  '[[ $rc -ne 0 && ! -e "$work/out-bad/stable-update.json" ]] && grep -q "does not verify against the pinned release key" "$work/run.out"'

dist "$work/tampered" "$fpr"
printf 'x' >> "$work/tampered/$windows"
run "$work/out-bad" --dir "$work/tampered" --no-upload
check "a payload whose hash is not the one in SHA256SUMS is refused" \
  '[[ $rc -ne 0 && ! -e "$work/out-bad/stable-update.json" ]] && grep -q "$windows has SHA-256" "$work/run.out"'

dist "$work/sums-edited" "$fpr"
printf 'x' >> "$work/sums-edited/$windows"
(cd "$work/sums-edited" && sha256sum dashpay-desktop-* | LC_ALL=C sort -k2 > SHA256SUMS)
run "$work/out-bad" --dir "$work/sums-edited" --no-upload
check "a SHA256SUMS changed after it was signed is refused" '[[ $rc -ne 0 ]] && grep -q "does not verify" "$work/run.out"'

dist "$work/unlisted" "$fpr"
grep -v "$macos" "$work/unlisted/SHA256SUMS" > "$work/unlisted/S" && mv "$work/unlisted/S" "$work/unlisted/SHA256SUMS"
gpg --batch --quiet --yes --local-user "$fpr" --armor --detach-sign --output "$work/unlisted/SHA256SUMS.asc" "$work/unlisted/SHA256SUMS"
run "$work/out-bad" --dir "$work/unlisted" --no-upload
check "a payload SHA256SUMS does not list is refused" '[[ $rc -ne 0 ]] && grep -q "must list $macos" "$work/run.out"'

dist "$work/twice" "$fpr"
line=$(grep "$macos" "$work/twice/SHA256SUMS")
echo "$line" >> "$work/twice/SHA256SUMS"
gpg --batch --quiet --yes --local-user "$fpr" --armor --detach-sign --output "$work/twice/SHA256SUMS.asc" "$work/twice/SHA256SUMS"
run "$work/out-bad" --dir "$work/twice" --no-upload
check "a payload SHA256SUMS lists twice is refused" '[[ $rc -ne 0 ]] && grep -q "exactly once" "$work/run.out"'

dist "$work/missing" "$fpr"
rm "$work/missing/$linux"
run "$work/out-bad" --dir "$work/missing" --no-upload
check "a missing payload is refused" '[[ $rc -ne 0 ]] && grep -q "missing, empty or symlinked" "$work/run.out"'

# --- refusals over the pinned key
KEY_ASC="$here/../docs/release/release-key.asc" BACKUP_ASC="$here/../docs/release/release-backup-key.asc" \
  IDS="$here/../docs/release/signing-identities.json" run "$work/out-bad" --dir "$work/good" --no-upload
check "the committed pins load, and a SHA256SUMS signed by a test key does not verify against them" \
  '[[ $rc -ne 0 ]] && grep -q "does not verify against the pinned release key" "$work/run.out"'
jq '.pgp_fingerprint = "REPLACE_WITH_40_HEX_PRIMARY_PGP_FINGERPRINT"' "$good_ids" > "$work/ids-placeholder.json"
IDS=$work/ids-placeholder.json run "$work/out-bad" --dir "$work/good" --no-upload
check "a placeholder pgp_fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "pgp_fingerprint is not pinned" "$work/run.out"'
printf '# REPLACE_WITH_ARMORED_PGP_PUBLIC_KEY_FOR_RELEASE_SIGNING\n' > "$work/placeholder.asc"
KEY_ASC=$work/placeholder.asc run "$work/out-bad" --dir "$work/good" --no-upload
check "a placeholder release-key.asc with a pinned fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "holds no armored public key" "$work/run.out"'
BACKUP_ASC=$work/placeholder.asc run "$work/out-bad" --dir "$work/good" --no-upload
check "a placeholder release-backup-key.asc with a pinned backup fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "holds no armored public key" "$work/run.out"'
IDS=$(ids "$fpr" "$backup" "$fpr") run "$work/out-bad" --dir "$work/good" --no-upload
check "pgp_fingerprint equal to ci_pgp_fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "CI.s candidate key" "$work/run.out"'
IDS=$(ids "$fpr" "$backup" "$backup") run "$work/out-bad" --dir "$work/good" --no-upload
check "pgp_backup_fingerprint equal to ci_pgp_fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "pgp_backup_fingerprint is CI.s candidate key" "$work/run.out"'
BACKUP_ASC=$work/release-key.asc IDS=$(ids "$fpr" "$fpr" "$ci") run "$work/out-bad" --dir "$work/good" --no-upload
check "a backup that is the release key is refused" '[[ $rc -ne 0 ]] && grep -q "the backup is a key of its own" "$work/run.out"'
IDS=$(ids "$other" "$backup" "$ci") run "$work/out-bad" --dir "$work/good" --no-upload
check "a release-key.asc whose key is not pgp_fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "not the pinned $other" "$work/run.out"'
IDS=$(ids "$fpr" "$other" "$ci") run "$work/out-bad" --dir "$work/good" --no-upload
check "a release-backup-key.asc whose key is not pgp_backup_fingerprint is refused" '[[ $rc -ne 0 ]] && grep -q "not the pinned $other" "$work/run.out"'
gpg --armor --export "$fpr" "$other" > "$work/two.asc"
KEY_ASC=$work/two.asc run "$work/out-bad" --dir "$work/good" --no-upload
check "a release-key.asc with two primary keys is refused" '[[ $rc -ne 0 ]] && grep -q "exactly one primary key" "$work/run.out"'
gpg --armor --export "$backup" "$ci" > "$work/backup-ci.asc"
BACKUP_ASC=$work/backup-ci.asc run "$work/out-bad" --dir "$work/good" --no-upload
check "a release-backup-key.asc that also carries CI's key is refused" '[[ $rc -ne 0 ]] && grep -q "exactly one primary key" "$work/run.out"'

# --- download and upload through a fake gh
mkdir -p "$work/bin" "$work/rel"
cat > "$work/bin/gh" <<'FAKE'
#!/usr/bin/env bash
echo "gh $*" >> "$FAKE_LOG"
if [[ "$1" == api ]]; then echo "${FAKE_LATEST:-v1.2.3}"; exit 0; fi
[[ "$1" == release ]] || exit 2
cmd=$2; shift 2
case "$cmd" in
  view) echo "${FAKE_STATE:-false false false}" ;;
  download)
    dir=; pats=()
    while (($#)); do case "$1" in --dir) dir=$2; shift 2 ;; --pattern) pats+=("$2"); shift 2 ;; --repo) shift 2 ;; *) shift ;; esac; done
    for p in "${pats[@]}"; do [[ -f "$FAKE_REL/$p" ]] || { echo "no asset $p" >&2; exit 1; }; cp "$FAKE_REL/$p" "$dir/"; done ;;
  upload)
    while (($#)); do case "$1" in --repo) shift 2 ;; --clobber) shift ;; v*) shift ;; *) cp "$1" "$FAKE_REL/"; shift ;; esac; done
    [[ -z "${FAKE_CORRUPT:-}" ]] || printf ' ' >> "$FAKE_REL/stable-update.json" ;;
  *) exit 2 ;;
esac
FAKE
chmod +x "$work/bin/gh"
cp "$work/good"/* "$work/rel/"
export FAKE_REL=$work/rel FAKE_LOG=$work/gh.log
: > "$FAKE_LOG"
PATH="$work/bin:$PATH" run "$work/out-up" --repo o/r
check "download + upload: verifies the downloaded release, uploads both files with --clobber and reads them back" \
  '[[ $rc -eq 0 ]] && manifest_ok "$work/out-up" "$work/rel" && cmp -s "$work/out-up/stable-update.json" "$work/rel/stable-update.json" &&
   cmp -s "$work/out-up/stable-update.json.asc" "$work/rel/stable-update.json.asc" &&
   grep -q "^gh release upload v$v .*stable-update.json .*stable-update.json.asc --repo o/r --clobber$" "$FAKE_LOG"'
PATH="$work/bin:$PATH" run "$work/out-up" --repo o/r --expires-days 30
check "a re-run of the same version signs a fresh manifest with the new expiry" \
  '[[ $rc -eq 0 ]] && jq -e "(.expires | fromdate) - (.released | fromdate) == 30 * 86400" "$work/rel/stable-update.json" >/dev/null'
FAKE_CORRUPT=1 PATH="$work/bin:$PATH" run "$work/out-up" --repo o/r
check "an upload the release serves differently is reported" '[[ $rc -ne 0 ]] && grep -q "serves another stable-update.json than" "$work/run.out"'
for st in "false true false:a prerelease" "true false false:a draft" "false false true:a release that carries latest.json"; do
  FAKE_STATE=${st%%:*} PATH="$work/bin:$PATH" run "$work/out-bad" --repo o/r --no-upload
  check "${st#*:} is refused" '[[ $rc -ne 0 ]] && grep -q "a draft, a prerelease or carries latest.json" "$work/run.out"'
  FAKE_STATE=${st%%:*} PATH="$work/bin:$PATH" run "$work/out-bad" --repo o/r --dir "$work/good"
  check "${st#*:} is refused with --dir too, when uploading" '[[ $rc -ne 0 ]] && grep -q "a draft, a prerelease or carries latest.json" "$work/run.out"'
done
FAKE_LATEST=v9.9.9 PATH="$work/bin:$PATH" run "$work/out-notlatest" --repo o/r --no-upload
check "a release that is not Latest signs, with a warning" '[[ $rc -eq 0 ]] && grep -q "is not the Latest release (v9.9.9 is)" "$work/run.out"'
: > "$FAKE_LOG"
PATH="$work/bin:$PATH" run "$work/out-dirup" --repo o/r --dir "$work/good"
check "--dir with upload: local files that are the release's go up" \
  '[[ $rc -eq 0 ]] && grep -q "^gh release download v$v .*--pattern SHA256SUMS$" "$FAKE_LOG" && cmp -s "$work/out-dirup/stable-update.json" "$work/rel/stable-update.json"'
dist "$work/resigned" "$fpr"
PATH="$work/bin:$PATH" run "$work/out-bad" --repo o/r --dir "$work/resigned"
check "--dir with upload: a validly signed SHA256SUMS that is not the release's is refused" \
  '[[ $rc -ne 0 ]] && grep -q "is not the SHA256SUMS that v$v publishes" "$work/run.out"'

# --- gpg settings and keys the owner's home may have
printf 'textmode\n' > "$GNUPGHOME/gpg.conf"
run "$work/out-textmode" --dir "$work/good" --repo o/r --no-upload
check "textmode in gpg.conf still makes a binary signature, which the app requires" '[[ $rc -eq 0 ]] && manifest_ok "$work/out-textmode" "$work/good"'
rm "$GNUPGHOME/gpg.conf"
gpg --batch --quiet --passphrase '' --quick-add-key "$fpr" ed25519 sign never 2>/dev/null
run "$work/out-bad" --dir "$work/good" --repo o/r --no-upload
check "a signature by a subkey the pinned export does not have is refused after signing" \
  '[[ $rc -ne 0 ]] && grep -q "does not verify as a signature by the pinned key $fpr" "$work/run.out"'

echo "sign-stable-release-test: $pass passed, $fail failed"
((fail == 0))
