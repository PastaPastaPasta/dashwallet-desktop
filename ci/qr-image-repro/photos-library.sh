#!/usr/bin/env bash
# Gives the runner's user a System Photo Library holding one image (the runner has none), as a
# real Mac has: Photos.app makes it on its first launch. Best effort; prints what it did.
set -uo pipefail
ax="$1"; img="$2"
open -a Photos
pid=""
for _ in $(seq 60); do pid=$(pgrep -x Photos || true); [[ -n "$pid" ]] && break; sleep 1; done
[[ -n "$pid" ]] || { echo "Photos did not start"; exit 0; }
echo "Photos pid $pid"
for _ in $(seq 6); do
  "$ax" press "$pid" '^(Continue|Get Started|Not Now|OK|Use as System Photo Library)$' 10 AXButton 2>&1 || true
  sleep 3
done
osascript -e "tell application \"Photos\" to import {POSIX file \"$img\"} skip check duplicates true" 2>&1 || echo "import through AppleScript failed"
sleep 5
osascript -e 'tell application "Photos" to count of media items' 2>&1 || true
ls -la "$HOME/Pictures" 2>&1
defaults read com.apple.Photos 2>/dev/null | head -20
osascript -e 'tell application "Photos" to quit' 2>&1 || kill "$pid"
sleep 3
