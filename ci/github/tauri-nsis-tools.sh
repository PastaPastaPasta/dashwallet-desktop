#!/usr/bin/env bash
# GitHub Actions (Windows, before `tauri build --bundles nsis`): put the NSIS toolset where the
# Tauri bundler looks for it, %LOCALAPPDATA%\tauri\NSIS, so the bundler finds every required file
# and skips its own download. The bundler fetches both files once, with no retry, and a bad
# response fails the build with "hash mismatch of downloaded file".
#
# URLs, SHA-1 pins, required files and layout are tauri-bundler 2.10.6's (the version
# @tauri-apps/cli 2.12.6 pins), src/bundle/windows/nsis/mod.rs: NSIS_URL/NSIS_SHA1, NSIS_EXE_SHA1,
# NSIS_TAURI_UTILS_URL/NSIS_TAURI_UTILS_SHA1, NSIS_REQUIRED_FILES, get_and_extract_nsis. The tools
# directory is dirs::cache_dir()/tauri, since tauri.conf.json leaves bundle.useLocalToolsDir off.
# A CLI bump needs these checked against its bundler; until then this script fails.
#
# With PINNED_CACHE_DIR set, the downloads are read from there when the Actions cache restored
# them, and downloaded into it otherwise. Every file is checked against its pin on every use, and
# nothing that fails its pin is ever placed.
set -euo pipefail

cli_version=2.12.6
nsis_version=3.13
nsis_url=https://github.com/tauri-apps/binary-releases/releases/download/nsis-$nsis_version/nsis-$nsis_version.zip
nsis_sha1=db14f8af2ea346b786c6ae19343f61aaf5e09b8e
# The bundler re-downloads the whole toolset unless NSIS.exe has this SHA-1 (NSIS_EXE_SHA1).
nsis_exe_sha1=6d45d4e8ccf18fe1fdac9164058f356102a2ecf2
utils_url=https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.5.3/nsis_tauri_utils.dll
utils_sha1=75197fee3c6a814fe035788d1c34ead39349b860
required=(
  makensis.exe
  Bin/makensis.exe
  Stubs/lzma-x86-unicode
  Stubs/lzma_solid-x86-unicode
  Plugins/x86-unicode/additional/nsis_tauri_utils.dll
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
nsis="$tools/NSIS"
cache=$(cygpath -u "${PINNED_CACHE_DIR:-${RUNNER_TEMP:?}/tauri-nsis}")
mkdir -p "$cache"

sha1() { local h; h=$(sha1sum < "$1"); echo "${h%% *}"; }

# fetch NAME URL SHA1: $cache/NAME from the Actions cache when it matches SHA1, else downloaded
# (curl retries failed requests; a failed or mismatched download is tried twice more).
fetch() {
  local file="$cache/$1" actual attempt
  if [[ -f "$file" && "$(sha1 "$file")" == "$3" ]]; then
    echo "tauri-nsis-tools: $1 from the Actions cache, SHA-1 matches the pin"
    return
  fi
  rm -f "$file"
  for attempt in 1 2 3; do
    (( attempt == 1 )) || sleep 5
    if ! curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 -o "$file.part" "$2"; then
      echo "::warning::tauri-nsis-tools: download of $1 from $2 failed (attempt $attempt)"
      continue
    fi
    actual=$(sha1 "$file.part")
    if [[ "$actual" == "$3" ]]; then
      mv "$file.part" "$file"
      echo "tauri-nsis-tools: $1 downloaded from $2 (attempt $attempt), SHA-1 matches the pin"
      return
    fi
    rm -f "$file.part"
    echo "::warning::tauri-nsis-tools: SHA-1 mismatch for $1 from $2 (attempt $attempt): $actual, pinned $3"
  done
  echo "::error::tauri-nsis-tools: $1 from $2 : no download in three attempts matched its pinned SHA-1 $3" >&2
  exit 1
}

fetch "nsis-$nsis_version.zip" "$nsis_url" "$nsis_sha1"
fetch nsis_tauri_utils.dll "$utils_url" "$utils_sha1"

rm -rf "$nsis" "$tools/nsis-$nsis_version"
mkdir -p "$tools"
# Windows' own tar (bsdtar) reads zip archives; Git Bash's GNU tar does not.
"$(cygpath -u "${SYSTEMROOT:?}")/System32/tar.exe" -xf "$(cygpath -w "$cache/nsis-$nsis_version.zip")" -C "$(cygpath -w "$tools")"
mv "$tools/nsis-$nsis_version" "$nsis"
mkdir -p "$nsis/Plugins/x86-unicode/additional"
cp "$cache/nsis_tauri_utils.dll" "$nsis/Plugins/x86-unicode/additional/nsis_tauri_utils.dll"

for f in "${required[@]}"; do
  [[ -f "$nsis/$f" ]] || { echo "::error::tauri-nsis-tools: $nsis/$f is missing after extraction" >&2; exit 1; }
done
[[ "$(sha1 "$nsis/NSIS.exe")" == "$nsis_exe_sha1" ]] || { echo "::error::tauri-nsis-tools: $nsis/NSIS.exe does not match the bundler's NSIS_EXE_SHA1 $nsis_exe_sha1" >&2; exit 1; }
echo "tauri-nsis-tools: NSIS $nsis_version and nsis_tauri_utils 0.5.3 in $(cygpath -w "$nsis"), all ${#required[@]} required files present"
