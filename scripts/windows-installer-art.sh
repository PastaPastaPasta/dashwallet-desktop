#!/usr/bin/env bash
# Rebuilds the Windows installer's art (tauri.conf.json bundle.windows.nsis) from the app icon and the
# Inter font in packaging/windows/fonts (SIL Open Font License, OFL.txt there):
#   installer-sidebar.bmp  164x314, the Welcome and Finish pages' side panel
#   installer-header.bmp   150x57, the other pages' header (left of the title)
# NSIS takes 24-bit BMPs at these sizes. Needs ImageMagick 7 (`magick`).
#
#   scripts/windows-installer-art.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
icon="$root/rust/crates/dw-app/icons/icon.png"
font_bold="$root/packaging/windows/fonts/Inter-Bold.ttf"
font_medium="$root/packaging/windows/fonts/Inter-Medium.ttf"
out="$root/rust/crates/dw-app/windows"
blue='#008DE4'
deep='#0063B1'

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# BMP3, 24-bit, no colour profile or timestamps: the same input gives the same bytes with the same
# ImageMagick and FreeType (the committed files: ImageMagick 7.1.2-18).
bmp() { magick "$1" -background white -alpha remove -alpha off -type TrueColor -strip -define bmp:format=bmp3 "BMP3:$2"; }

# The icon with its colours swapped (a white tile, a blue D) for the blue panel: each pixel is a mix of
# the icon's blue and white, so blue + white - pixel is the same mix the other way round.
magick "$icon" -channel R -fx '1-u' -channel G -fx '(141+255)/255-u' -channel B -fx '(228+255)/255-u' \
  +channel -resize 76x76 "$work/mark-white.png"

magick -size 164x314 "gradient:$blue-$deep" "$work/panel.png"
magick "$work/panel.png" \
  "$work/mark-white.png" -gravity north -geometry +0+58 -composite \
  -fill white -font "$font_bold" -pointsize 21 -annotate +0+150 'DashPay' \
  -fill 'rgba(255,255,255,0.82)' -font "$font_medium" -pointsize 15 -annotate +0+178 'Desktop' \
  "$work/sidebar.png"
bmp "$work/sidebar.png" "$out/installer-sidebar.bmp"

magick -size 150x57 xc:white \
  \( "$icon" -resize 38x38 \) -gravity west -geometry +12+0 -composite \
  -fill "$blue" -font "$font_bold" -pointsize 15 -gravity west -annotate +58-7 'DashPay' \
  -fill '#4A5361' -font "$font_medium" -pointsize 11 -annotate +58+10 'Desktop' \
  "$work/header.png"
bmp "$work/header.png" "$out/installer-header.bmp"

magick identify "$out/installer-sidebar.bmp" "$out/installer-header.bmp"
