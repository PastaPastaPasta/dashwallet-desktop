#!/usr/bin/env bash
# Cache layout from tauri-bundler 2.11.0, linux/appimage/linuxdeploy.rs.
# Also fetches the pinned AppImage type-2 runtime (appimage-runtime.pin) and prints
# LDAI_RUNTIME_FILE=<path> on stdout, for $GITHUB_ENV: without it, either AppImage plugin
# downloads the mutable `continuous` runtime with no digest check.
set -euo pipefail
umask 077

root=$(cd "$(dirname "$0")/../.." && pwd)
# shellcheck source=appimage-runtime.pin
. "$root/ci/github/appimage-runtime.pin"
cli_version=2.13.0
installed=$(node -p "require(process.argv[1]).version" "$root/apps/desktop/node_modules/@tauri-apps/cli/package.json")
if [[ "$installed" != "$cli_version" || "$(uname -m)" != x86_64 ]]; then
  echo "::error::tauri-appimage-tools: update the tool pins for Tauri CLI $installed on $(uname -m)" >&2
  exit 1
fi

tools="${XDG_CACHE_HOME:?}/tauri"
releases=https://github.com/tauri-apps/binary-releases/releases/download
linuxdeploy=linuxdeploy-07333c6-x86_64

place() {
  local mode=$1 path=$2 url=$3 pin=$4 file="$tools/$2" staging actual
  mkdir -p "$(dirname "$file")"
  staging=$file
  if [[ ! -f "$file" ]]; then
    staging=$file.part
    if ! curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 --max-time 300 --retry-max-time 900 -o "$staging" "$url"; then
      rm -f "$staging"
      if [[ "$mode" == optional ]]; then
        echo "::warning::tauri-appimage-tools: download of $path failed; falling back to linuxdeploy's built-in plugin" >&2
        : > "$file"
        chmod 0600 "$file"
        return 0
      fi
      exit 1
    fi
  fi
  actual=$(sha256sum "$staging")
  if [[ "${actual%% *}" != "$pin" ]]; then
    if [[ "$mode" == optional ]]; then
      if [[ "$staging" != "$file" ]]; then rm -f "$staging"; fi
      echo "::warning::tauri-appimage-tools: SHA-256 mismatch for $path; falling back to linuxdeploy's built-in plugin" >&2
      : > "$file"
      chmod 0600 "$file"
      return 0
    fi
    echo "::error::tauri-appimage-tools: SHA-256 mismatch for $path; delete $staging and rerun" >&2
    exit 1
  fi
  if [[ "$staging" != "$file" ]]; then mv -f "$staging" "$file"; fi
  chmod u+x "$file"
}

runtime=appimage-runtime-$APPIMAGE_RUNTIME_VERSION/runtime-x86_64
place required "$runtime" "$APPIMAGE_RUNTIME_URL" "$APPIMAGE_RUNTIME_SHA256"
place required AppRun-x86_64 "$releases/apprun-old/AppRun-x86_64" \
  f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f
place required "$linuxdeploy/$linuxdeploy.AppImage" "$releases/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage" \
  36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62
# Optional: tauri-bundler skips its own unverified download when the cache path exists,
# and linuxdeploy ignores non-executable plugin entries and falls back to its built-in plugin.
place optional "linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage" \
  https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage \
  31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098

printf 'LDAI_RUNTIME_FILE=%s\n' "$tools/$runtime"
