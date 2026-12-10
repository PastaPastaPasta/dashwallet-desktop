#!/usr/bin/env bash
set -euo pipefail

: "${RUNNER_TEMP:?}" "${GITHUB_PATH:?}"
openssl_root=${1:-$(brew --prefix openssl@4)}
if [[ ! -f "$openssl_root/include/openssl/ssl.h" ]]; then
  printf 'OpenSSL headers not found under %s\n' "$openssl_root" >&2
  exit 1
fi
gpg --version | sed -n '1,2p'

version=2.16
sha256=ed22d02c600db04d3559c4c5dd2834c31e6acbbdebcadd34dca40806f8abf62c
archive="osslsigncode-$version.tar.gz"
work=$(mktemp -d "$RUNNER_TEMP/osslsigncode.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
curl --fail --silent --show-error --location --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 --max-time 300 --retry-max-time 900 --output "$archive" \
  "https://github.com/mtrojnar/osslsigncode/releases/download/$version/$archive"
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 -c -
tar -xzf "$archive"

cmake -S "osslsigncode-$version" -B build -DCMAKE_BUILD_TYPE=Release \
  -DOPENSSL_ROOT_DIR="$openssl_root"
cmake --build build --target osslsigncode --parallel 2
bin=$(mktemp -d "$RUNNER_TEMP/signing-tools.XXXXXXXX")
install -m 0755 build/osslsigncode "$bin/osslsigncode"
"$bin/osslsigncode" --version
printf '%s\n' "$bin" >> "$GITHUB_PATH"
