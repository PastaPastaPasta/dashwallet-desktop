#!/usr/bin/env bash
# Tauri's generated files are build outputs. Date them before the build so
# Cargo does not compile dw-app again on the next invocation.
set -euo pipefail
shopt -s nullglob
generated=("${CARGO_TARGET_DIR:-target}"/debug/build/dw-app-*/out)
[[ -d crates/dw-app/permissions ]] && generated+=(crates/dw-app/permissions)
(( ${#generated[@]} == 0 )) || find "${generated[@]}" -exec touch -d @0 {} +
