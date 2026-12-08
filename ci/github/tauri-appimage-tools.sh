#!/usr/bin/env bash
# Cache layout from tauri-bundler 2.11.0, linux/appimage/linuxdeploy.rs.
set -euo pipefail
umask 077

root=$(cd "$(dirname "$0")/../.." && pwd)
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
  local path=$1 url=$2 pin=$3 file="$tools/$1" staging actual
  staging=$file
  if [[ ! -f "$file" ]]; then
    mkdir -p "$(dirname "$file")"
    staging=$file.part
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 --max-time 120 --retry-max-time 360 -o "$staging" "$url"
  fi
  actual=$(sha256sum "$staging")
  if [[ "${actual%% *}" != "$pin" ]]; then
    echo "::error::tauri-appimage-tools: SHA-256 mismatch for $path; delete $staging and rerun" >&2
    exit 1
  fi
  if [[ "$staging" != "$file" ]]; then mv -f "$staging" "$file"; fi
  chmod u+x "$file"
}

place AppRun-x86_64 "$releases/apprun-old/AppRun-x86_64" \
  f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f
place "$linuxdeploy/$linuxdeploy.AppImage" "$releases/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage" \
  36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62
place "linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage" \
  https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage \
  31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098
