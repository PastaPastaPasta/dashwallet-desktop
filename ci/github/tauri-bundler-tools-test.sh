#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/cache/tauri"
export XDG_CACHE_HOME="$work/cache" PATH="$work/bin:$PATH"
# shellcheck source=appimage-runtime.pin
. "$here/appimage-runtime.pin"
export APPIMAGE_RUNTIME_SHA256
runtime_rel="appimage-runtime-$APPIMAGE_RUNTIME_VERSION/runtime-x86_64"

cat > "$work/bin/node" <<'STUB'
#!/usr/bin/env sh
echo 2.13.0
STUB
cat > "$work/bin/curl" <<'STUB'
#!/usr/bin/env sh
out=
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then out=$2; shift 2; continue; fi
  shift
done
case "$out" in
  *linuxdeploy-plugin-appimage*) ;;
  *) echo "Unexpected download: $out" >&2; exit 1 ;;
esac
case "${FAKE_PLUGIN_CURL:-fail}" in
  good) printf '%s\n' 'verified plugin' > "$out" ;;
  bad) printf '%s\n' 'mismatched plugin' > "$out" ;;
  *) echo "Simulated download failure" >&2; exit 22 ;;
esac
STUB
chmod +x "$work/bin/node" "$work/bin/curl"

cat > "$work/bin/sha256sum" <<'STUB'
#!/usr/bin/env sh
if [ "$1" = "$XDG_CACHE_HOME/tauri/$BAD_TOOL" ]; then
  exec /usr/bin/sha256sum "$@"
fi
case "$1" in
  *AppRun-x86_64) echo f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f ;;
  */appimage-runtime-*/runtime-x86_64) echo "$APPIMAGE_RUNTIME_SHA256" ;;
  *linuxdeploy-07333c6-x86_64.AppImage) echo 36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62 ;;
  *linuxdeploy-plugin-appimage.AppImage*)
    if [ "$(cat "$1")" = 'verified plugin' ] || [ "$(cat "$1")" = 'bundler tool' ]; then
      echo 31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098
    else
      exec /usr/bin/sha256sum "$@"
    fi ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/sha256sum"

required_tools=(
  "$runtime_rel"
  AppRun-x86_64
  linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage
)
plugin_rel="linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage"
plugin_file="$XDG_CACHE_HOME/tauri/$plugin_rel"
for path in "${required_tools[@]}" "$plugin_rel"; do
  file="$XDG_CACHE_HOME/tauri/$path"
  mkdir -p "$(dirname "$file")"
  echo 'bundler tool' > "$file"
done
for path in "${required_tools[@]}"; do
  if BAD_TOOL="$path" "$here/tauri-appimage-tools.sh" > "$work/log" 2>&1; then
    echo "The AppImage preflight accepted a corrupt $path" >&2
    exit 1
  fi
  grep -qF "SHA-256 mismatch for $path" "$work/log"
  grep -qF "delete $XDG_CACHE_HOME/tauri/$path" "$work/log"
done
BAD_TOOL="" "$here/tauri-appimage-tools.sh" > "$work/out"
[ "$(cat "$work/out")" = "LDAI_RUNTIME_FILE=$XDG_CACHE_HOME/tauri/$runtime_rel" ]

# The pinned runtime is required: a failed download fails the preflight and prints no LDAI_RUNTIME_FILE,
# so the plugin never falls back to downloading the mutable `continuous` runtime.
rm -f "$XDG_CACHE_HOME/tauri/$runtime_rel"
if BAD_TOOL="" "$here/tauri-appimage-tools.sh" > "$work/out" 2> "$work/log"; then
  echo "The AppImage preflight succeeded without the pinned runtime" >&2
  exit 1
fi
if [ -s "$work/out" ] || [ -e "$XDG_CACHE_HOME/tauri/$runtime_rel" ] || [ -e "$XDG_CACHE_HOME/tauri/$runtime_rel.part" ]; then
  echo "The AppImage preflight left a runtime or LDAI_RUNTIME_FILE after a failed download" >&2
  exit 1
fi
echo 'bundler tool' > "$XDG_CACHE_HOME/tauri/$runtime_rel"

# The mutable continuous AppImage plugin is optional: download failure or SHA-256 mismatch
# falls back to linuxdeploy's built-in plugin via a non-executable placeholder.
assert_placeholder() {
  local file=$1
  if [ ! -f "$file" ]; then
    echo "Expected placeholder file at $file" >&2
    exit 1
  fi
  if [ -s "$file" ]; then
    echo "Expected empty placeholder at $file" >&2
    exit 1
  fi
  if [ -x "$file" ]; then
    echo "Expected non-executable placeholder at $file" >&2
    exit 1
  fi
  if [ -e "$file.part" ]; then
    echo "Unexpected staging file left at $file.part" >&2
    exit 1
  fi
}

rm -f "$plugin_file"
BAD_TOOL="" FAKE_PLUGIN_CURL=fail "$here/tauri-appimage-tools.sh" > "$work/log" 2>&1
grep -qF "falling back to linuxdeploy's built-in plugin" "$work/log"
assert_placeholder "$plugin_file"

rm -f "$plugin_file"
BAD_TOOL="" FAKE_PLUGIN_CURL=bad "$here/tauri-appimage-tools.sh" > "$work/log" 2>&1
grep -qF "SHA-256 mismatch for $plugin_rel" "$work/log"
grep -qF "falling back to linuxdeploy's built-in plugin" "$work/log"
assert_placeholder "$plugin_file"

rm -f "$plugin_file"
BAD_TOOL="" FAKE_PLUGIN_CURL=good "$here/tauri-appimage-tools.sh" > "$work/log" 2>&1
if [ ! -s "$plugin_file" ]; then
  echo "Expected non-empty verified plugin at $plugin_file" >&2
  exit 1
fi
if [ ! -x "$plugin_file" ]; then
  echo "Expected executable verified plugin at $plugin_file" >&2
  exit 1
fi

cat > "$work/bin/cygpath" <<'STUB'
#!/usr/bin/env sh
[ "$1" = -u ] || exit 1
printf '%s\n' "$2"
STUB
chmod +x "$work/bin/cygpath"
export LOCALAPPDATA="$work/local" PINNED_CACHE_DIR="$work/nsis-cache"
mkdir -p "$PINNED_CACHE_DIR"
echo "corrupt archive" > "$PINNED_CACHE_DIR/nsis-3.13.zip"
if "$here/tauri-nsis-tools.sh" > "$work/log" 2>&1; then
  echo "The NSIS preflight accepted a corrupt archive" >&2
  exit 1
fi
grep -qF "sha256 mismatch for nsis-3.13.zip; delete $PINNED_CACHE_DIR/nsis-3.13.zip" "$work/log"

grep -Eq '^nsis_sha256=[0-9a-f]{64}$' "$here/tauri-nsis-tools.sh"
grep -Eq 'fetch "nsis-\$nsis_version.zip" "\$nsis_url" sha256 "\$nsis_sha256"' "$here/tauri-nsis-tools.sh"
grep -qF 'ci/github/tauri-appimage-tools.sh' "$root/.github/workflows/release.yml"
echo "Tauri bundler preflight rejects corrupt binaries"
