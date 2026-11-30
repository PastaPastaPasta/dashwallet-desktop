#!/usr/bin/env bash
# Pin the release signer's public keys in this checkout (docs/release/SIGNER-CHECKLIST-1.0.md). It reads
# public keys only, writes nothing secret, and changes nothing until every check has passed.
#
#   ci/release/pin-release-keys.sh [--pgp-fpr <40-hex primary fingerprint>] [--updater-pub <stable-updater.key.pub>]
#
# --pgp-fpr       exports that key's public part from the local GnuPG keyring into docs/release/release-key.asc
#                 and sets pgp_fingerprint in docs/release/signing-identities.json. The key must be able to sign,
#                 and it must not be, or carry, CI's candidate key (ci_pgp_fingerprint).
# --updater-pub   the .pub file `tauri signer generate` wrote. Its key replaces plugins.updater.pubkey in
#                 rust/crates/dw-app/tauri.conf.json and RELEASE_KEY_ID / RELEASE_KEY in
#                 rust/crates/dw-app/src/updates_tests.rs. A retired key is refused (ci/github/verify-minisign.py).
set -euo pipefail

pgp_fpr=
updater_pub=
while (($#)); do
  case "$1" in
    --pgp-fpr) pgp_fpr=${2:?}; shift 2 ;;
    --updater-pub) updater_pub=${2:?}; shift 2 ;;
    *) echo "pin-release-keys: unknown option: $1" >&2; exit 1 ;;
  esac
done

die() { echo "pin-release-keys: $*" >&2; exit 1; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
ids="$root/docs/release/signing-identities.json"
key_asc="$root/docs/release/release-key.asc"
ci_key_asc="$root/docs/release/ci-release-key.asc"
conf="$root/rust/crates/dw-app/tauri.conf.json"
tests="$root/rust/crates/dw-app/src/updates_tests.rs"

[[ -n "$pgp_fpr$updater_pub" ]] || die "pass --pgp-fpr, --updater-pub, or both"
command -v jq >/dev/null 2>&1 || die "jq is required"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [[ -n "$pgp_fpr" ]]; then
  pgp_fpr=$(tr -d ' ' <<<"$pgp_fpr" | tr '[:lower:]' '[:upper:]')
  [[ "$pgp_fpr" =~ ^[0-9A-F]{40}$ ]] || die "--pgp-fpr must be the 40-hex primary fingerprint"
  ci_fpr=$(jq -r '.ci_pgp_fingerprint // "" | ascii_upcase' "$ids")
  [[ "$pgp_fpr" != "$ci_fpr" ]] || die "$pgp_fpr is CI's candidate key (ci_pgp_fingerprint); the release key is a key of its own"
  gpg --armor --export-options export-minimal --export "$pgp_fpr" > "$work/release-key.asc"
  [[ -s "$work/release-key.asc" ]] || die "no public key $pgp_fpr in the local GnuPG keyring"
  ! grep -q 'PRIVATE KEY' "$work/release-key.asc" || die "the export holds a private key; refusing"
  gpg --show-keys --with-colons "$work/release-key.asc" > "$work/colons"
  [[ $(awk -F: '$1 == "pub"' "$work/colons" | wc -l | tr -d ' ') == 1 ]] || die "the export holds more than one primary key"
  primary=$(awk -F: '$1 == "pub" { p = 1; next } p && $1 == "fpr" { print toupper($10); exit }' "$work/colons")
  [[ "$primary" == "$pgp_fpr" ]] || die "exported primary key is $primary, not $pgp_fpr (pass the primary key's fingerprint)"
  awk -F: '$1 == "pub" { print $12 }' "$work/colons" | grep -q S || die "$pgp_fpr has no usable signing key (expired, revoked, or no [S] subkey)"
  ! awk -F: '$1 == "fpr" { print toupper($10) }' "$work/colons" | grep -qx "$ci_fpr" ||
    die "$pgp_fpr carries CI's candidate key as a subkey; CI must never hold a key that verifies as the release key"
  # The same key material under another creation time has another fingerprint but the same keygrip.
  grep -qx -- '-----BEGIN PGP PUBLIC KEY BLOCK-----' "$ci_key_asc" 2>/dev/null ||
    die "cannot read CI's candidate public key $ci_key_asc to compare key material"
  gpg --show-keys --with-colons --with-keygrip "$ci_key_asc" | awk -F: '$1 == "grp" { print $10 }' | sort -u > "$work/ci.grp"
  [[ -s "$work/ci.grp" ]] || die "no keygrip in $ci_key_asc"
  gpg --show-keys --with-colons --with-keygrip "$work/release-key.asc" | awk -F: '$1 == "grp" { print $10 }' | sort -u > "$work/release.grp"
  [[ -z "$(comm -12 "$work/ci.grp" "$work/release.grp")" ]] ||
    die "$pgp_fpr shares key material with CI's candidate key (docs/release/ci-release-key.asc)"
  jq --arg f "$pgp_fpr" '.pgp_fingerprint = $f' "$ids" > "$work/ids.json"
fi

if [[ -n "$updater_pub" ]]; then
  [[ -f "$updater_pub" && ! -L "$updater_pub" ]] || die "--updater-pub not found: $updater_pub"
  case "$updater_pub" in *.pub) ;; *) die "--updater-pub must be the .pub file, never the private key file" ;; esac
  new_pub=$(tr -d ' \r\n' < "$updater_pub")
  python3 - "$new_pub" > "$work/updater" <<'PY' || die "--updater-pub is not a minisign public key written by tauri signer generate"
import base64, re, sys
text = base64.b64decode(sys.argv[1], validate=True).decode("ascii")
m = re.fullmatch(r"untrusted comment: minisign public key: ([0-9A-F]{16})\n(RW[A-Za-z0-9+/]{54})\n", text)
if not m:
    sys.exit(1)
raw = base64.b64decode(m.group(2))
if len(raw) != 42 or raw[:2] != b"Ed" or raw[2:10][::-1].hex().upper() != m.group(1):
    sys.exit(1)
print(m.group(1))
print(m.group(2))
PY
  { read -r new_id; read -r new_key; } < "$work/updater"
  python3 "$root/ci/github/verify-minisign.py" --pubkey "$new_pub" --check-key-only >/dev/null
  old_pub=$(jq -r '.plugins.updater.pubkey' "$conf")
  [[ "$old_pub" != "$new_pub" ]] || die "tauri.conf.json already pins this key"
  python3 - "$conf" "$tests" "$old_pub" "$new_pub" "$new_id" "$new_key" "$work" <<'PY'
import re, sys
from pathlib import Path
conf, tests, old_pub, new_pub, new_id, new_key, work = sys.argv[1:]
c = Path(conf).read_text()
if c.count(f'"pubkey": "{old_pub}"') != 1:
    sys.exit("pin-release-keys: plugins.updater.pubkey is not where expected in tauri.conf.json")
Path(work, "tauri.conf.json").write_text(c.replace(f'"pubkey": "{old_pub}"', f'"pubkey": "{new_pub}"'))
t = Path(tests).read_text()
subs = [
    (r'/// The release public key, minisign key ID [0-9A-F]{16}\.', f'/// The release public key, minisign key ID {new_id}.'),
    (r'const RELEASE_KEY_ID: &str = "[0-9A-F]{16}";', f'const RELEASE_KEY_ID: &str = "{new_id}";'),
    (r'const RELEASE_KEY: &str = "RW[A-Za-z0-9+/]{54}";', f'const RELEASE_KEY: &str = "{new_key}";'),
]
for pattern, repl in subs:
    t, n = re.subn(pattern, repl, t)
    if n != 1:
        sys.exit(f"pin-release-keys: expected one match of {pattern!r} in updates_tests.rs, found {n}")
Path(work, "updates_tests.rs").write_text(t)
PY
  # Beside its real siblings, so verify-minisign.py's check for a pubkey in an overlay config sees them.
  mkdir "$work/conf"
  cp "$work/tauri.conf.json" "$work/conf/"
  for sib in "$(dirname "$conf")"/tauri.*.conf.json; do [[ ! -f "$sib" ]] || cp "$sib" "$work/conf/"; done
  python3 "$root/ci/github/verify-minisign.py" --pubkey-from-tauri "$work/conf/tauri.conf.json" --check-key-only >/dev/null
fi

# Every check passed: write.
if [[ -n "$pgp_fpr" ]]; then
  cp "$work/release-key.asc" "$key_asc"
  cp "$work/ids.json" "$ids"
  echo "pin-release-keys: pinned release PGP key $pgp_fpr (docs/release/release-key.asc, signing-identities.json)"
fi
if [[ -n "$updater_pub" ]]; then
  cp "$work/tauri.conf.json" "$conf"
  cp "$work/updates_tests.rs" "$tests"
  echo "pin-release-keys: pinned stable updater key $new_id (tauri.conf.json, updates_tests.rs)"
fi
