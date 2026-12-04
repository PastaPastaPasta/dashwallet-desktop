#!/usr/bin/env bash
# release.yml: `pnpm tauri build "$@"`, optionally embedding the stable or the candidate updater endpoint.
#
# Stable signing keys never live in CI (docs/release/SIGNING.md):
#   - DW_ENABLE_UPDATER=1 (set on stable vX.Y.Z tags): merges tauri.updater.conf.json (the stable
#     feed URL; the public key is already in tauri.conf.json) with createUpdaterArtifacts=false so
#     CI builds the unsigned app with the updater enabled and zero private keys.
#   - DW_RC_UPDATER=1 (set on release candidates that get the candidate feed, decide's rc_feed): merges
#     tauri.candidate.conf.json (the candidate feed URL only; the app pins the candidate public key,
#     dashpay-desktop-rc-updater.pub, which must not be the stable key) with createUpdaterArtifacts=false.
#     The build holds no key: the dashpay-desktop-rc-feed job signs its bundles (docs/release/updater.md).
#   - TAURI_SIGNING_PRIVATE_KEY (local developer builds only, docs/release/updater.md): merges
#     tauri.updater.conf.json with createUpdaterArtifacts=true and sets UPDATER=1.
#   - Otherwise (main, dry runs, dispatches, candidates without the feed): plain build without an updater endpoint.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ -n "${DW_BUILD_VERSION:-}" ]]; then
  case $(uname -s) in
    Linux)
      rpm_config=$("$here/linux-package-version.sh" rpm-config "$DW_BUILD_VERSION")
      [[ -z "$rpm_config" ]] || set -- "$@" --config "$rpm_config"
      ;;
    MINGW* | MSYS* | CYGWIN*)
      # The NSIS installer writes the bundle version to Apps & features and semver-compares it with the
      # installed copy's, so a candidate carries its full version: 1.0.0-rc.9 upgrades 1.0.0-rc.8, and
      # 1.0.0 upgrades both. The exe's numeric file version stays X.Y.Z.0.
      if [[ "$DW_BUILD_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-rc\.[0-9]+$ ]]; then
        set -- "$@" --config "{\"version\":\"$DW_BUILD_VERSION\"}"
      fi
      ;;
  esac
fi

if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "tauri-build: local updater signing key is set: building with updater artifacts"
  [[ -z "${GITHUB_ENV:-}" ]] || echo "UPDATER=1" >> "$GITHUB_ENV"
  exec pnpm tauri build "$@" --config ../../rust/crates/dw-app/tauri.updater.conf.json
fi

if [[ "${DW_RC_UPDATER:-}" == 1 ]]; then
  [[ "${DW_ENABLE_UPDATER:-}" != 1 ]] || { echo "::error::tauri-build: DW_RC_UPDATER=1 and DW_ENABLE_UPDATER=1: a build reads one feed" >&2; exit 1; }
  tauri_conf=${TAURI_CONF:-../../rust/crates/dw-app/tauri.conf.json}
  python3 "$here/verify-minisign.py" --check-key-only \
    --pubkey "$(cat "$(dirname "$tauri_conf")/dashpay-desktop-rc-updater.pub")" --distinct-from-tauri "$tauri_conf"
  echo "tauri-build: DW_RC_UPDATER=1: embedding the candidate updater endpoint (unsigned; CI signs the feed)"
  exec pnpm tauri build "$@" \
    --config ../../rust/crates/dw-app/tauri.candidate.conf.json \
    --config '{"bundle":{"createUpdaterArtifacts":false}}'
fi

if [[ "${DW_ENABLE_UPDATER:-}" == 1 ]]; then
  tauri_conf=${TAURI_CONF:-../../rust/crates/dw-app/tauri.conf.json}
  # L1/L2/N5: Single source of truth in verify-minisign.py checks format, prime-order subgroup,
  # retired key IDs + pubkey SHA-256, and refuses pubkey overrides in any overlay or --config arg.
  check_args=(--check-key-only --pubkey-from-tauri "$tauri_conf")
  prev=
  for a in "$@"; do
    case "$prev" in
      -c|--config) check_args+=(--extra-config "$a") ;;
    esac
    case "$a" in
      --config=*) check_args+=(--extra-config "${a#--config=}") ;;
    esac
    prev=$a
  done
  python3 "$here/verify-minisign.py" "${check_args[@]}"
  echo "tauri-build: DW_ENABLE_UPDATER=1: embedding stable updater endpoint (unsigned; signed locally)"
  exec pnpm tauri build "$@" \
    --config ../../rust/crates/dw-app/tauri.updater.conf.json \
    --config '{"bundle":{"createUpdaterArtifacts":false}}'
fi

echo "tauri-build: plain build without updater endpoint"
exec pnpm tauri build "$@"
