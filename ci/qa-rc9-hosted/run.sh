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
  hdiutil detach "$volume" -quiet || hdiutil detach "$volume" -force -quiet || true
}
app_pid() {
  pgrep -n -f "^$app/Contents/MacOS/dashpay-desktop" || true
}
access() {
  local pid
  pid=$(app_pid)
  [[ -n "$pid" ]] && "$input" access "$pid"
}
click_gatekeeper() {
  local label=$1 xy
  if click_text "$label" '^Open$'; then return 0; fi
  grep -qi 'none was detected' "$out/$label.ocr.txt" || return 1
  xy=$(awk 'BEGIN{FS="\t"} $3 == "Cancel" {print $1 + 118, $2; exit}' "$out/$label.ocr.txt")
  [[ -n "$xy" ]] || return 1
  read -r x y <<< "$xy"
  "$input" click "$x" "$y"
}
click_access() {
  local role=$1 pattern=$2 xy
  access > "$work/access.txt" || return 1
  xy=$(awk -v role="$role" -v term="$pattern" 'BEGIN{FS="\t"} $1 ~ role && $4 ~ term && $2 > 0 && $3 > 0 {print $2, $3; exit}' "$work/access.txt")
  [[ -n "$xy" ]] || return 1
  read -r x y <<< "$xy"
  "$input" click "$x" "$y"
  sleep 1
}
wait_access() {
  for attempt in $(seq 1 8); do
    if click_access "$@"; then return 0; fi
    sleep 2
  done
  return 1
}
restore_fixture() {
  local secret
  secret=$(openssl rand -hex 18)
  printf '%s' "$secret" > "$work/wallet-passphrase"
  wait_access '^AXButton$' '^Restore from recovery phrase$' || return 1
  echo "Opened RC8 Restore from recovery phrase."
  access > "$out/rc8-restore-form-access.txt"
  # BIP39 all-zero public test vector, only ever used on testnet in this disposable VM.
  if ! click_access '^AX(TextField|TextArea)$' '[Rr]ecovery phrase'; then
    click_access '^AX(TextField|TextArea)$' '.*' || return 1
  fi
  printf '%s' 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' | "$input" paste
  wait_access '^AXButton$' '^Continue$' || return 1
  echo "Accepted the fixture recovery phrase."
  access > "$out/rc8-restore-options-access.txt"
  wait_access '^AXButton$' '^Restore wallet$' || return 1
  echo "Submitted the fixture restore options."
  access > "$out/rc8-protection-form-access.txt"
  wait_access '^AX(TextField|SecureTextField)$' '^New passphrase$' || return 1
  printf '%s' "$secret" | "$input" paste
  wait_access '^AX(TextField|SecureTextField)$' '^Repeat the passphrase$' || return 1
  printf '%s' "$secret" | "$input" paste
  wait_access '^AXButton$' '^Continue$' || return 1
  sleep 5
  access > "$out/rc8-after-passphrase-access.txt"
  if ! wait_access '^AXButton$' '^Open wallet$'; then
    access > "$out/rc8-fixture-stopped-access.txt"
    return 1
  fi
  echo 'Created the RC8 passphrase-protected testnet wallet through GUI input.'
  sleep 5
  snap rc8-testnet-home
  access > "$out/rc8-home-access.txt"
}
unlock_fixture() {
  if [[ ! -e "$work/wallet-passphrase" ]]; then return 1; fi
  access > "$out/rc9-before-unlock-access.txt"
  wait_access '^AX(TextField|SecureTextField)$' '[Pp]assphrase' || return 1
  "$input" paste < "$work/wallet-passphrase"
  wait_access '^AXButton$' '^Unlock$' || return 1
  sleep 5
  snap rc9-upgrade-testnet-home
  access > "$out/rc9-home-access.txt"
}
wait_launch() {
  local label=$1 pid= window_id= attempt
  for attempt in $(seq 1 10); do
    sleep 3
    snap "$label-launch-$attempt"
    if click_gatekeeper "$label-launch-$attempt"; then
      echo "$label: clicked Open in the Gatekeeper confirmation"
      continue
    fi
    pid=$(app_pid)
    [[ -n "$pid" ]] || continue
    if access > "$out/$label-accessibility.txt" && grep -q '^AXWebArea' "$out/$label-accessibility.txt"; then
      echo "$label: the app exposes a webview in the macOS accessibility tree."
      if click_access '^AXButton$' '^I understand$'; then
        echo "$label: clicked the early-release acknowledgment"
        sleep 3
        access > "$out/$label-after-acknowledgment.txt"
      fi
      snap "$label-app-screen"
      return 0
    fi
    window_id=$("$window" "$pid" || true)
    if [[ -n "$window_id" ]]; then
      echo "$label: WindowServer reports an on-screen app window (ID $window_id)"
      screencapture -x -o -l "$window_id" "$out/$label-app-window.png" || true
      snap "$label-app-screen"
      if click_text "$label-app-screen" '^I understand$'; then
        sleep 3
        snap "$label-welcome"
      fi
      return 0
    fi
  done
  if [[ -n "$pid" ]]; then "$window" --list "$pid" > "$out/$label-windows.txt" || true; fi
  return 1
}
launch() {
  local label=$1
  open -R "$app"
  sleep 2
  "$input" key 31 cmd
  if wait_launch "$label-finder"; then return 0; fi
  echo "$label: waiting on the first launch yielded no captured window. Sending a normal reopen."
  open -a "$app" --stdout "$out/$label-stdout.txt" --stderr "$out/$label-stderr.txt"
  if wait_launch "$label-reopen"; then return 0; fi
  echo "$label: the normal window could not be confirmed. Trying a smaller requested window."
  quit_app
  open -a "$app" --stdout "$out/$label-small-stdout.txt" --stderr "$out/$label-small-stderr.txt" --args --window-size 980x680
  wait_launch "$label-small"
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
if install 1.0.0-rc.8 rc8-baseline && launch rc8-baseline; then
  restore_fixture || echo 'The hosted runner could not complete the RC8 wallet fixture through GUI input.'
fi
quit_app
if install 1.0.0-rc.9 rc9-upgrade && launch rc9-upgrade; then
  unlock_fixture || echo 'The hosted runner could not confirm wallet unlock after the RC9 upgrade.'
fi
cat "$data/network.json"
quit_app
