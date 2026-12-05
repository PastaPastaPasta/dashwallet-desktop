#!/usr/bin/env bash
# Regenerate the README product-page screenshots from the deterministic fixture.
# Uses e2e-docker.sh's pinned Playwright image so captures stay reproducible across releases.
set -euo pipefail
cd "$(dirname "$0")/.."
out="../../docs/screenshots/readme"
rm -rf "$out"
mkdir -p "$out"
DW_README_SHOTS=1 bash scripts/e2e-docker.sh --project=chromium e2e/readme-screenshots.spec.ts

if command -v pngquant >/dev/null 2>&1; then
  pngquant --quality=75-92 --speed 1 --ext .png --force "$out"/*.png
elif command -v oxipng >/dev/null 2>&1; then
  oxipng -o 4 --strip safe "$out"/*.png
else
  echo "readme-screenshots: install pngquant or oxipng to optimize PNG size" >&2
fi
