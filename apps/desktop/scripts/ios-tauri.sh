#!/usr/bin/env bash
# Runs the Tauri CLI against rust/crates/dw-app (as scripts/tauri.mjs does) with
# a node that starts and rustup's cargo first in PATH (docs/mobile.md, iOS). ios-build.sh and the Xcode
# project's "Build Rust Code" phase (rust/crates/dw-app/gen/apple/project.yml)
# both call it, so no node path is fixed at `tauri ios init` time.
#
#   scripts/ios-tauri.sh <tauri args>   e.g. ios build, ios xcode-script …
#   scripts/ios-tauri.sh --which-node   prints the node it would use
#
# Xcode starts build phases with a short PATH, and a Homebrew rustc there
# ignores rust/rust-toolchain.toml. node is the first that starts of
# $NODE_BINARY, the PATH, and the usual install locations.
set -euo pipefail

desktop=$(cd "$(dirname "$0")/.." && pwd)
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"

candidates=()
[ -n "${NODE_BINARY:-}" ] && candidates+=("$NODE_BINARY")
command -v node >/dev/null 2>&1 && candidates+=("$(command -v node)")
candidates+=("$HOME/.volta/bin/node" "$HOME/.local/share/mise/shims/node" "$HOME/.asdf/shims/node")
for dir in "$HOME"/.nvm/versions/node/*/bin; do candidates+=("$dir/node"); done

node=
for c in "${candidates[@]}"; do
  if [ -x "$c" ] && "$c" -e 0 >/dev/null 2>&1; then node=$c; break; fi
done
[ -n "$node" ] || { echo "error: no working node; set NODE_BINARY (tried: ${candidates[*]})" >&2; exit 1; }

if [ "${1:-}" = --which-node ]; then echo "$node"; exit 0; fi
cli="$desktop/node_modules/@tauri-apps/cli/tauri.js"
[ -f "$cli" ] || { echo "error: the Tauri CLI is missing; run pnpm install in $desktop" >&2; exit 1; }
# Unlike tauri.mjs this keeps the working directory: the Xcode phase runs in
# gen/apple, where cargo finds rust/rust-toolchain.toml.
export TAURI_APP_PATH="$desktop/../../rust/crates/dw-app" TAURI_FRONTEND_PATH="$desktop"
# The iOS library is a staticlib only for this build (scripts/mobile-cargo/cargo).
export PATH="$desktop/scripts/mobile-cargo:$PATH"
exec "$node" "$cli" "$@"
