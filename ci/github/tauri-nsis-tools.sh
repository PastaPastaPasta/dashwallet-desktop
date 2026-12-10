#!/usr/bin/env bash
# GitHub Actions (Windows, before `tauri build --bundles nsis`): put the NSIS toolset and the
# nsis_tauri_utils plugin where the Tauri bundler looks for them, under %LOCALAPPDATA%\tauri, so the
# bundler finds them and skips its own downloads. The bundler fetches each file once, with no retry,
# and a bad response fails the build with "hash mismatch of downloaded file".
#
# URLs, pins and layout are tauri-bundler 2.11.0's (the version @tauri-apps/cli 2.13.0 pins),
# src/bundle/windows/nsis/mod.rs: NSIS_CACHE_DIRECTORY, NSIS_URL, NSIS_EXE_SHA1,
# NSIS_PLUGINS (url, sha256, dll_sha256), get_and_extract_nsis and prepare_nsis_plugins. The tools
# directory is dirs::cache_dir()/tauri, since tauri.conf.json leaves bundle.useLocalToolsDir off.
# A CLI bump needs these checked against its bundler; until then this script fails.
#
# This bundler uses a `makensis.exe` on PATH before its own toolset (NsisToolchain::detect), so the
# script exports NSIS_PATH, which it reads first, to the pinned toolset for the later steps.
#
# With PINNED_CACHE_DIR set, the downloads are read from there when the Actions cache restored
# them, and downloaded into it otherwise. Every file is checked against its pin on every use, and
# nothing that fails its pin is ever placed.
set -euo pipefail

cli_version=2.13.0
nsis_version=3.13
nsis_url=https://github.com/tauri-apps/binary-releases/releases/download/nsis-$nsis_version/nsis-$nsis_version.zip
nsis_sha256=ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8
# The bundler re-downloads the whole toolset unless NSIS.exe has this SHA-1 (NSIS_EXE_SHA1).
nsis_exe_sha1=6d45d4e8ccf18fe1fdac9164058f356102a2ecf2
utils_version=0.6.1
utils_url=https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v$utils_version/nsis_tauri_utils.zip
utils_sha256=83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96
# The extracted DLLs the bundler checks before it downloads the plugin again (dll_sha256).
utils_dlls=(
  x86-unicode:fc918620b9b0cf5166bf2d341e961c60a10b27161f668225e6bff41e5371a8b9
  x86-ansi:f4987cf181a1b52dcdce0fc0ce5e1674bee9b6d10bda9bfd69e136b36d517014
  amd64-unicode:5dc24f5ceb783d7e90bfbe62548cfbb059b1cb9ad7618cbdbfa28fa5d3b992d6
)
required=(
  makensis.exe
  Bin/makensis.exe
  Stubs/lzma-x86-unicode
  Stubs/lzma_solid-x86-unicode
  Include/MUI2.nsh
  Include/FileFunc.nsh
  Include/x64.nsh
  Include/nsDialogs.nsh
  Include/WinMessages.nsh
  Include/Win/COM.nsh
  Include/Win/Propkey.nsh
  Include/Win/RestartManager.nsh
)

root=$(cd "$(dirname "$0")/../.." && pwd)
# The CLI that runs, read with node: jq.exe on Windows writes CRLF.
installed=$(node -p "require(process.argv[1]).version" "$root/apps/desktop/node_modules/@tauri-apps/cli/package.json")
if [[ "$installed" != "$cli_version" ]]; then
  echo "::error::tauri-nsis-tools: @tauri-apps/cli is $installed, the pins here are tauri-bundler's for CLI $cli_version; update them from the new bundler's src/bundle/windows/nsis/mod.rs" >&2
  exit 1
fi

tools="$(cygpath -u "${LOCALAPPDATA:?}")/tauri"
nsis="$tools/NSIS-$nsis_version"
plugin="$tools/NSIS-plugins/nsis_tauri_utils-$utils_version"
cache=$(cygpath -u "${PINNED_CACHE_DIR:-${RUNNER_TEMP:?}/tauri-nsis}")
mkdir -p "$cache"

sha1() { local h; h=$(sha1sum < "$1"); echo "${h%% *}"; }
sha256() { local h; h=$(sha256sum < "$1"); echo "${h%% *}"; }

# fetch NAME URL ALGO HASH: $cache/NAME from the Actions cache when it matches HASH, else downloaded
# (curl retries failed requests; a failed or mismatched download is tried twice more).
fetch() {
  local file="$cache/$1" actual attempt
  if [[ -f "$file" ]]; then
    if [[ "$("$3" "$file")" != "$4" ]]; then
      echo "::error::tauri-nsis-tools: $3 mismatch for $1; delete $file and rerun" >&2
      exit 1
    fi
    echo "tauri-nsis-tools: $1 from the Actions cache, $3 matches the pin"
    return
  fi
  for attempt in 1 2 3; do
    (( attempt == 1 )) || sleep 5
    if ! curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 --max-time 120 --retry-max-time 360 -o "$file.part" "$2"; then
      echo "::warning::tauri-nsis-tools: download of $1 from $2 failed (attempt $attempt)"
      continue
    fi
    actual=$("$3" "$file.part")
    if [[ "$actual" == "$4" ]]; then
      mv "$file.part" "$file"
      echo "tauri-nsis-tools: $1 downloaded from $2 (attempt $attempt), $3 matches the pin"
      return
    fi
    rm -f "$file.part"
    echo "::warning::tauri-nsis-tools: $3 mismatch for $1 from $2 (attempt $attempt): $actual, pinned $4"
  done
  echo "::error::tauri-nsis-tools: $1 from $2 : no download in three attempts matched its pinned $3 $4" >&2
  exit 1
}

fetch "nsis-$nsis_version.zip" "$nsis_url" sha256 "$nsis_sha256"
fetch "nsis_tauri_utils-$utils_version.zip" "$utils_url" sha256 "$utils_sha256"

# Windows' own tar (bsdtar) reads zip archives; Git Bash's GNU tar does not.
unzip() { "$(cygpath -u "${SYSTEMROOT:?}")/System32/tar.exe" -xf "$(cygpath -w "$1")" -C "$(cygpath -w "$2")"; }

# Extract beside, not into, $tools: on a case-insensitive disk nsis-X and NSIS-X are one directory,
# and newer Git Bash mv refuses that case-only rename as a move into itself.
stage="$tools/.nsis-extract"
rm -rf "$nsis" "$tools/nsis-$nsis_version" "$stage" "$plugin"
mkdir -p "$stage" "$plugin"
unzip "$cache/nsis-$nsis_version.zip" "$stage"
mv "$stage/nsis-$nsis_version" "$nsis"
rmdir "$stage"
unzip "$cache/nsis_tauri_utils-$utils_version.zip" "$plugin"

for f in "${required[@]}"; do
  [[ -f "$nsis/$f" ]] || { echo "::error::tauri-nsis-tools: $nsis/$f is missing after extraction" >&2; exit 1; }
done
[[ "$(sha1 "$nsis/NSIS.exe")" == "$nsis_exe_sha1" ]] || { echo "::error::tauri-nsis-tools: $nsis/NSIS.exe does not match the bundler's NSIS_EXE_SHA1 $nsis_exe_sha1" >&2; exit 1; }
for entry in "${utils_dlls[@]}"; do
  dll="$plugin/Plugins/${entry%%:*}/nsis_tauri_utils.dll"
  [[ -f "$dll" && "$(sha256 "$dll")" == "${entry#*:}" ]] || { echo "::error::tauri-nsis-tools: $dll is missing or does not match the bundler's dll_sha256" >&2; exit 1; }
done
echo "NSIS_PATH=$(cygpath -w "$nsis")" >> "${GITHUB_ENV:?}"
echo "tauri-nsis-tools: NSIS $nsis_version in $(cygpath -w "$nsis") (NSIS_PATH) and nsis_tauri_utils $utils_version in $(cygpath -w "$plugin"), all pins match"
