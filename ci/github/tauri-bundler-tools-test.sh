#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/cache/tauri"
export XDG_CACHE_HOME="$work/cache" PATH="$work/bin:$PATH"

cat > "$work/bin/node" <<'STUB'
#!/usr/bin/env sh
echo 2.13.0
STUB
cat > "$work/bin/curl" <<'STUB'
#!/usr/bin/env sh
echo "Unexpected download: $*" >&2
exit 1
STUB
chmod +x "$work/bin/node" "$work/bin/curl"

cat > "$work/bin/sha256sum" <<'STUB'
#!/usr/bin/env sh
if [ "$1" = "$XDG_CACHE_HOME/tauri/$BAD_TOOL" ]; then
  exec /usr/bin/sha256sum "$@"
fi
case "$1" in
  *AppRun-x86_64) echo f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f ;;
  *linuxdeploy-07333c6-x86_64.AppImage) echo 36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62 ;;
  *linuxdeploy-plugin-appimage.AppImage) echo 31e9f25d8f6169cd27cf443facf36232f95a47dd890b007adcda375cacc1b098 ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$work/bin/sha256sum"

tools=(
  AppRun-x86_64
  linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage
  linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage
)
for path in "${tools[@]}"; do
  file="$XDG_CACHE_HOME/tauri/$path"
  mkdir -p "$(dirname "$file")"
  echo 'bundler tool' > "$file"
done
for path in "${tools[@]}"; do
  if BAD_TOOL="$path" "$here/tauri-appimage-tools.sh" > "$work/log" 2>&1; then
    echo "The AppImage preflight accepted a corrupt $path" >&2
    exit 1
  fi
  grep -qF "SHA-256 mismatch for $path" "$work/log"
  grep -qF "delete $XDG_CACHE_HOME/tauri/$path" "$work/log"
done
BAD_TOOL= "$here/tauri-appimage-tools.sh"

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
