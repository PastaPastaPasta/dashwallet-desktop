#!/usr/bin/env bash
# The layout sweep (e2e/layout-sweep.spec.ts): every screen and sheet of the fixture build at
# 1024×700, 1280×820 and 1920×1080, light and dark, in the pinned Playwright image; with
# DW_SWEEP_SIDEBAR=open,collapsed also with the sidebar collapsed, where the shell can collapse it. Writes <dir>/sidebar-<open|collapsed>/<theme>/<state>@<size>.png, a .json of
# edge metrics beside each, and <dir>/index.html, a contact sheet of every shot.
#
#   scripts/layout-sweep.sh /tmp/sweep
#   DW_SWEEP_ONLY='^(home|receive)$' DW_SWEEP_SIDEBAR=open scripts/layout-sweep.sh /tmp/sweep
set -euo pipefail
out=${1:?usage: scripts/layout-sweep.sh <output dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/.."
status=0
DW_SWEEP_DIR="$out" scripts/e2e-docker.sh --project=chromium --workers="${DW_SWEEP_WORKERS:-4}" e2e/layout-sweep.spec.ts || status=$?
node scripts/layout-sweep-index.mjs "$out"
exit "$status"
