#!/usr/bin/env bash
# tauri-build.sh on Windows: a release candidate's NSIS bundle carries the full version (Apps &
# features, and the installer's upgrade check), a stable release and a dev build keep tauri.conf.json's.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir "$work/bin"
cat > "$work/bin/pnpm" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$TAURI_TEST_ARGS"
SH
printf '#!/bin/sh\necho MINGW64_NT-10.0-26100\n' > "$work/bin/uname"
chmod +x "$work/bin/pnpm" "$work/bin/uname"

bundle_version() {
  rm -f "$work/tauri-args"
  env PATH="$work/bin:$PATH" TAURI_TEST_ARGS="$work/tauri-args" DW_BUILD_VERSION="$1" \
    DW_ENABLE_UPDATER=0 DW_RC_UPDATER=0 TAURI_SIGNING_PRIVATE_KEY= "$here/tauri-build.sh" --bundles nsis >/dev/null || return 1
  [[ $(head -3 "$work/tauri-args" | paste -sd' ') == 'tauri build --bundles' ]] || return 1
  jq -Rrs '[split("\n")[] | select(startswith("{")) | fromjson | .version // empty] | first // "tauri.conf.json"' "$work/tauri-args"
}

for case in 1.0.0-rc.8=1.0.0-rc.8 1.0.0-rc.12=1.0.0-rc.12 1.0.0=tauri.conf.json \
  1.0.0-dev.57.g1a2b3c4=tauri.conf.json 0.0.0-rel1=tauri.conf.json; do
  got=$(bundle_version "${case%%=*}") || { echo "DW_BUILD_VERSION=${case%%=*}: tauri-build.sh did not run pnpm tauri build" >&2; exit 1; }
  [[ "$got" == "${case#*=}" ]] || { echo "DW_BUILD_VERSION=${case%%=*}: NSIS version $got, expected ${case#*=}" >&2; exit 1; }
  printf 'NSIS bundle version for %s: %s\n' "${case%%=*}" "$got"
done
