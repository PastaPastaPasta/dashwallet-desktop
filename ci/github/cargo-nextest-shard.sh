#!/usr/bin/env bash
set -euo pipefail
shard=$1
total=$2
shift 2

cargo nextest run --locked --no-run "$@"
../ci/github/stamp-tauri-generated.sh
if [[ "$shard" == 1 ]]; then
  python3 ../ci/github/nextest-inventory.py "$@"
fi
cargo nextest run --locked --partition "hash:$shard/$total" --no-tests=pass "$@"
