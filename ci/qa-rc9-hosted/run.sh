#!/usr/bin/env bash
set -uo pipefail
out="$RUNNER_TEMP/qa-evidence"
work="$RUNNER_TEMP/qa-work"
mkdir -p "$out" "$work"
exec > >(tee "$out/results.txt") 2>&1
repo="https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download"
app="/Applications/DashPay Desktop.app"
data="$HOME/Library/Application Support/org.dash.wallet.desktop"
volume="/Volumes/DashPay Desktop"
input="$work/input"
window="$work/window"
uname -m
sw_vers
swiftc -O ci/qa-rc9-hosted/input.swift -o "$input" || exit
swiftc -O ci/github/macos-window-id.swift -o "$window" || exit
"$input" status
sudo pmset -a displaysleep 0 || true
caffeinate -dimsu &
wake=$!
trap 'kill "$wake" 2>/dev/null || true' EXIT

snap() {
  local label=$1
  screencapture -x "$out/$label.png" || return 1
  "$input" ocr "$out/$label.png" > "$out/$label.ocr.txt" || true
}
click_text() {
  local label=$1 pattern=$2 xy
  xy=$(awk -v term="$pattern" 'BEGIN{FS="\t"} $3 ~ term {print $1, $2; exit}' "$out/$label.ocr.txt")
  [[ -n "$xy" ]] || return 1
  read -r x y <<< "$xy"
  "$input" click "$x" "$y"
}
fetch() {
  local version=$1 file="dashpay-desktop-$1-macos-universal.dmg"
  pushd "$work" >/dev/null
  curl -fsSL --retry 3 "$repo/v$version/$file" -o "$file" || return 1
  curl -fsSL --retry 3 "$repo/v$version/SHA256SUMS" |
    grep -F "  $file" | shasum -a 256 -c || return 1
  xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;" "$file"
  popd >/dev/null
}
install() {
  local version=$1 label=$2
  local dmg="$work/dashpay-desktop-$1-macos-universal.dmg"
  open -R "$dmg"
  sleep 2
  snap "$label-01-finder-download"
  "$input" key 31 cmd
  sleep 6
  if [[ ! -d "$volume/DashPay Desktop.app" ]]; then
    echo "$label: Finder keyboard mount did not complete. Trying native hdiutil for coverage."
    mkdir -p "$volume" 2>/dev/null || true
    hdiutil attach -readonly -noautoopen "$dmg" || return 1
    open "$volume"
    sleep 3
  else
    echo "$label: Finder mounted the DMG after Command-O."
  fi
  snap "$label-02-finder-dmg"
  open -R "$volume/DashPay Desktop.app"
  sleep 2
  "$input" key 8 cmd
  open /Applications
  sleep 2
  "$input" key 9 cmd
  sleep 7
  snap "$label-03-finder-copy"
  if click_text "$label-03-finder-copy" '^Replace$'; then
    sleep 7
    snap "$label-04-finder-replaced"
  fi
  if [[ ! -x "$app/Contents/MacOS/dashpay-desktop" ]] ||
     ! grep -aFq "$version" "$app/Contents/MacOS/dashpay-desktop"; then
    echo "$label: Finder copy was not confirmed. Trying ditto for command-line coverage."
    if [[ -d "$app" ]]; then mv "$app" "$work/previous-$label.app"; fi
    ditto "$volume/DashPay Desktop.app" "$app" || return 1
  else
    echo "$label: the expected build was copied by Finder."
  fi
  xattr -p com.apple.quarantine "$app" 2>/dev/null || true
  codesign --verify --deep --strict "$app" || return 1
  spctl -a -vv --type execute "$app"
  hdiutil detach "$volume" -quiet || true
}
launch() {
  local label=$1 pid= window_id=
  open -R "$app"
  sleep 2
  "$input" key 31 cmd
  sleep 5
  snap "$label-05-first-open"
  if click_text "$label-05-first-open" '^Open$'; then
    sleep 4
  fi
  pid=$(pgrep -n -f "^$app/Contents/MacOS/dashpay-desktop" || true)
  if [[ -z "$pid" ]]; then
    echo "$label: Finder launch was not confirmed. Trying native LaunchServices."
    open -a "$app" --stdout "$out/$label-stdout.txt" --stderr "$out/$label-stderr.txt"
    sleep 8
    snap "$label-06-launchservices"
    if click_text "$label-06-launchservices" '^Open$'; then sleep 4; fi
    pid=$(pgrep -n -f "^$app/Contents/MacOS/dashpay-desktop" || true)
  else
    echo "$label: Finder launched the expected installed path."
  fi
  if [[ -n "$pid" ]]; then
    echo "$label: installed app process is running"
    "$window" --list "$pid" > "$out/$label-windows.txt" || true
    window_id=$("$window" "$pid" || true)
    if [[ -n "$window_id" ]]; then screencapture -x -o -l "$window_id" "$out/$label-07-app-window.png" || true; fi
  fi
  snap "$label-08-app-screen"
  if click_text "$label-08-app-screen" '^I understand$'; then
    sleep 3
    snap "$label-09-welcome"
  fi
}
quit_app() {
  "$input" key 12 cmd
  sleep 4
  pid=$(pgrep -n -f "^$app/Contents/MacOS/dashpay-desktop" || true)
  if [[ -n "$pid" ]]; then kill "$pid"; sleep 3; fi
}
testnet() {
  mkdir -m 700 -p "$data"
  printf '%s\n' '{"network":"testnet"}' > "$data/network.json"
}

fetch 1.0.0-rc.9 && fetch 1.0.0-rc.8 || exit 1
testnet
install 1.0.0-rc.9 rc9-clean && launch rc9-clean
quit_app
[[ ! -e "$app" ]] || mv "$app" "$work/rc9-clean.app"
[[ ! -e "$data" ]] || mv "$data" "$work/rc9-clean-data"
testnet
install 1.0.0-rc.8 rc8-baseline && launch rc8-baseline
quit_app
install 1.0.0-rc.9 rc9-upgrade && launch rc9-upgrade
cat "$data/network.json"
quit_app
