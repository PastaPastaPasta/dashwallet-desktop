#!/usr/bin/env bash
# #2107 repro (GitHub macOS runner only; never on a developer's Mac): creates a wallet on regtest
# with no network, opens Send and gives it a QR code each way, checking after each that the app
# is still running. MODE image: Image (cancel the dialog), then Image (choose a file); MODE
# others: paste an image, then Camera.
#
#   ci/qr-image-repro/macos.sh APP OUT MODE
set -uo pipefail

app="$1"
out="$2"
mode="$3"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$out"
bin="${RUNNER_TEMP:-$out}/qr-repro-bin"
mkdir -p "$bin"
swiftc -O -o "$bin/ax" "$here/ax.swift" || exit 1
swiftc -O -o "$bin/window-id" "$here/../github/macos-window-id.swift" || exit 1
ax="$bin/ax"
echo "accessibility trusted: $("$ax" trusted)"

addr=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["firstAddress"])' "$here/../rc-smoke/testnet-restore.json")
qr="$out/qr.png"
python3 -m pip install --quiet --break-system-packages 'qrcode[pil]==8.2' >/dev/null 2>&1 || python3 -m pip install --quiet 'qrcode[pil]==8.2'
python3 -I -c 'import qrcode,sys; qrcode.make(sys.argv[1]).save(sys.argv[2])' "$addr" "$qr" || exit 1
ls -la "$qr"

pass="qr repro ${GITHUB_RUN_ID:-local} pass!"
data="${RUNNER_TEMP:-$out}/dw-qr-data-$mode"
rm -rf "$data"; mkdir -m 700 -p "$data"
exe="$app/Contents/MacOS/$(defaults read "$app/Contents/Info.plist" CFBundleExecutable)"
# NET=testnet: the real testnet, syncing while the dialog is up; else regtest with no network.
if [[ "${NET:-offline}" == testnet ]]; then
  args=(--datadir "$data" --network testnet)
else
  args=(--datadir "$data" --network regtest --no-platform --dapi https://127.0.0.1:1)
fi
[[ "${RELAUNCH:-0}" == 1 ]] || args+=(--window-size 1280x800)
launch_app() {
# LAUNCH=open: through LaunchServices, as Finder or the Dock starts it; else run directly.
if [[ "${LAUNCH:-exec}" == open ]]; then
  open -n -a "$app" --stdout "$out/app.log" --stderr "$out/app.err.log" --env RUST_BACKTRACE=1 --env DW_LOG=info --args "${args[@]}"
  pid=""
  for _ in $(seq 40); do pid="$(pgrep -n -f "^$exe" || true)"; [[ -n "$pid" ]] && break; sleep 0.5; done
  [[ -n "$pid" ]] || { echo "no process for $exe"; exit 1; }
else
  RUST_BACKTRACE=1 DW_LOG=info "$exe" "${args[@]}" >>"$out/app.log" 2>&1 &
  pid=$!
fi
  echo "launched $exe (pid $pid)"
}
launch_app

: >"$out/steps.tsv"
shot() {
  n=$(( $(cat "$out/.n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$out/.n"
  local f; f="$out/$(printf '%02d' "$n")-$1.png"
  screencapture -x "$f" 2>/dev/null || true
  echo "$(basename "$f")"
}
fails=0
step() {
  local name="$1"; shift
  local t0=$SECONDS log="$out/step-$name.log"
  if "$@" >"$log" 2>&1; then
    local s; s=$(shot "$name")
    printf '%s\tPASS\t%s\t%s\t%s\n' "$name" "$((SECONDS - t0))" "$(tail -n 1 "$log" | tr '\t\n' '  ')" "$s" >>"$out/steps.tsv"
    echo "PASS $name: $(tail -n 1 "$log")"
    return 0
  fi
  local s; s=$(shot "$name-failed")
  "$ax" dump "$pid" "$out/ax-$name.txt" >/dev/null 2>&1 || true
  printf '%s\tFAIL\t%s\t%s\t%s\n' "$name" "$((SECONDS - t0))" "$(tail -n 3 "$log" | tr '\t\n' '  ')" "$s" >>"$out/steps.tsv"
  echo "FAIL $name:"; tail -n 20 "$log"
  fails=$((fails + 1))
  return 1
}
alive() { kill -0 "$pid" 2>/dev/null || { echo "the app exited"; return 1; }; }
# Alive for SECS seconds.
stays_alive() { for _ in $(seq "$1"); do alive || return 1; sleep 1; done; echo "process $pid alive after $1 s"; }

first_launch() {
  for _ in $(seq 180); do [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] && break; alive || return 1; sleep 1; done
  osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $pid) to true" >/dev/null 2>&1 || true
  "$ax" wait "$pid" '^(DashPay Desktop is an early release|Welcome to DashPay Desktop)$' 120 || return 1
  if "$ax" wait "$pid" '^DashPay Desktop is an early release$' 3 >/dev/null 2>&1; then "$ax" press "$pid" '^I understand$' 30 || return 1; fi
  "$ax" wait "$pid" '^Create a new wallet$' 60 || return 1
  echo "Welcome"
}
create_wallet() {
  "$ax" press "$pid" '^Create a new wallet$' 30 || return 1
  "$ax" wait "$pid" '^Choose a passphrase$' 60 || return 1
  "$ax" set "$pid" secure:0 "$pass" || return 1
  "$ax" set "$pid" secure:1 "$pass" || return 1
  "$ax" press "$pid" '^Continue$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Your recovery phrase$' 90 || return 1
  sleep 1
  words=(); while IFS= read -r w; do words+=("$w"); done < <("$ax" texts "$pid" '^[a-z]{3,8}$' | LC_ALL=C grep -E '^[a-z]{3,8}$')
  [[ ${#words[@]} -eq 12 ]] || { echo "read ${#words[@]} phrase words, not 12"; return 1; }
  "$ax" press "$pid" '^I have written down my recovery phrase$' 30 || return 1
  "$ax" press "$pid" '^Continue$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Verify your recovery phrase$' 60 || return 1
  sleep 1
  slots=(); while IFS= read -r w; do slots+=("$w"); done < <("$ax" texts "$pid" '^Word [0-9]+$')
  [[ ${#slots[@]} -ge 1 ]] || { echo "no verify slots"; return 1; }
  for s in "${slots[@]}"; do
    i=$(( ${s#Word } - 1 ))
    "$ax" press "$pid" "^${words[$i]}\$" 20 AXButton >/dev/null || return 1
    sleep 0.5
  done
  "$ax" wait "$pid" '^Your wallet is ready$' 120 || return 1
  "$ax" press "$pid" '^Open wallet$' 30 || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  echo "wallet created and open"
}
relaunch_unlock() {
  osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $pid) to true" >/dev/null 2>&1 || true
  osascript -e 'tell application "System Events" to keystroke "q" using {command down}' >/dev/null 2>&1 || kill "$pid"
  for _ in $(seq 60); do alive >/dev/null 2>&1 || break; sleep 1; done
  alive >/dev/null 2>&1 && { kill "$pid"; sleep 5; }
  launch_app
  for _ in $(seq 120); do [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] && break; alive || return 1; sleep 1; done
  "$ax" wait "$pid" '^Unlock' 120 || return 1
  "$ax" set "$pid" secure:0 "$pass" || return 1
  "$ax" press "$pid" '^Unlock' 30 AXButton || return 1
  "$ax" wait "$pid" '^Receive$' 90 || return 1
  echo "relaunched (pid $pid) and unlocked"
}
go_fullscreen() {
  "$ax" fullscreen "$pid" || return 1
  sleep 4
  echo "window in full screen"
}
open_send() {
  if [[ "${DISCREET:-0}" == 1 ]]; then "$ax" press "$pid" '^Hide balance' 20 AXCheckBox || return 1; fi
  "$ax" press "$pid" '^(Send|Pay)$' 30 || return 1
  "$ax" wait "$pid" '^Image$' 60 || return 1
  echo "Send form with the scan sources"
}
filled() {
  for _ in $(seq 20); do
    "$ax" dump "$pid" "$out/.fill.txt" >/dev/null 2>&1
    grep -q "$addr" "$out/.fill.txt" && { echo "recipient filled with the QR's address"; return 0; }
    sleep 1
  done
  echo "the QR's address is not on screen"; return 1
}
clear_recipient() {
  "$ax" press "$pid" '^(Clear|Remove)' 3 AXButton >/dev/null 2>&1 || true
  "$ax" set "$pid" field:0 "x" >/dev/null 2>&1 || true
  "$ax" key "$pid" 51 >/dev/null 2>&1 || true
}
paste_image() {
  "$ax" clip-png "$pid" "$qr" || return 1
  "$ax" set "$pid" field:0 "x" >/dev/null || return 1
  "$ax" key "$pid" 51 >/dev/null
  "$ax" key "$pid" 9 cmd || return 1
  stays_alive 5 || return 1
  filled
}
camera() {
  "$ax" buttons "$pid" '^Camera$' | grep -q . || { echo "no Camera button on this runner (no camera listed)"; return 0; }
  "$ax" press "$pid" '^Camera$' 10 AXButton || return 1
  stays_alive 10 || return 1
  "$ax" key "$pid" 53 >/dev/null
  "$ax" press "$pid" '^(Close|Cancel)$' 5 AXButton >/dev/null 2>&1 || true
  stays_alive 3
}
image_cancel() {
  "$ax" press "$pid" '^Image$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Open QR Code Image$' 20 >/dev/null || { stays_alive 1; return 1; }
  stays_alive "${DWELL:-2}" || return 1
  "$ax" sheet-press "$pid" '^Cancel$' 30 || { stays_alive 1; return 1; }
  stays_alive 3 || return 1
  "$ax" dump "$pid" "$out/ax-after-cancel.txt" >/dev/null
  grep -q "AXSheet" "$out/ax-after-cancel.txt" && { echo "the dialog is still open"; return 1; }
  "$ax" press "$pid" '^Image$' 20 AXButton >/dev/null || { echo "Image did not come back"; return 1; }
  "$ax" sheet-press "$pid" '^Cancel$' 30 >/dev/null || return 1
  stays_alive 5 || return 1
  "$ax" wait "$pid" '^Image$' 10 >/dev/null || return 1
  echo "dialog shown and cancelled twice; process $pid alive"
}
image_choose() {
  cp "$qr" "$HOME/Documents/qr-2107.png"; cp "$qr" "$HOME/Desktop/qr-2107.png"
  "$ax" press "$pid" '^Image$' 30 AXButton || return 1
  "$ax" sheet-press "$pid" '^Cancel$' 30 >/dev/null || return 1
  "$ax" press "$pid" '^Image$' 30 AXButton || return 1
  sleep 3
  "$ax" dump "$pid" "$out/ax-choose-dialog.txt" >/dev/null
  if "$ax" sheet-select "$pid" '^qr-2107' 15; then
    sleep 1
  else
    osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $pid) to true" -e 'delay 1' \
      -e 'tell application "System Events" to keystroke "g" using {command down, shift down}' -e 'delay 2' \
      -e "tell application \"System Events\" to keystroke \"$HOME/Documents/qr-2107.png\"" -e 'delay 1' \
      -e 'tell application "System Events" to key code 36' -e 'delay 2' || true
  fi
  "$ax" sheet-press "$pid" '^Open$' 10 || osascript -e 'tell application "System Events" to key code 36' || true
  stays_alive 5 || return 1
  filled
}
image_photos() {
  "$ax" press "$pid" '^Image$' 30 AXButton || return 1
  "$ax" sheet-select "$pid" '^Photos$' 20 || { stays_alive 1; return 1; }
  stays_alive 15 || return 1
  "$ax" dump "$pid" "$out/ax-photos.txt" >/dev/null
  "$ax" sheet-press "$pid" '^Cancel$' 20 >/dev/null || return 1
  stays_alive 3 || return 1
  echo "Media ▸ Photos shown in the dialog; process $pid alive"
}

step first-launch first_launch || { kill "$pid" 2>/dev/null; exit 1; }
step create-wallet create_wallet || { kill "$pid" 2>/dev/null; exit 1; }
if [[ "${RELAUNCH:-0}" == 1 ]]; then step relaunch relaunch_unlock || { kill "$pid" 2>/dev/null; exit 1; }; fi
if [[ "${FULLSCREEN:-0}" == 1 ]]; then step fullscreen go_fullscreen; fi
step open-send open_send || { kill "$pid" 2>/dev/null; exit 1; }
if [[ "$mode" == image ]]; then
  step image-cancel image_cancel
  alive >/dev/null && step image-choose image_choose
  alive >/dev/null && step image-photos image_photos
else
  step paste-image paste_image
  clear_recipient
  alive >/dev/null && step camera camera
fi
step still-running bash -c "kill -0 $pid && echo 'process $pid alive'"
alive >/dev/null || { wait "$pid"; echo "app exit status $?" | tee "$out/exit-status.txt"; }

kill "$pid" 2>/dev/null || true
sleep 3
{
  echo "| step | result | s | detail | screenshot |"
  echo "|---|---|---|---|---|"
  awk -F'\t' '{gsub(/\|/,"/",$4); print "| "$1" | "$2" | "$3" | "$4" | "$5" |"}' "$out/steps.tsv"
} >"$out/summary.md"
cat "$out/summary.md"
[[ $fails -eq 0 ]]
