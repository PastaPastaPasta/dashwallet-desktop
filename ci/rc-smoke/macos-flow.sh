#!/usr/bin/env bash
# Installed-app release smoke on testnet, macOS (GitHub runner only; never on a developer's Mac).
# Launches the installed .app's binary and drives it through the Accessibility API (ax.swift):
# first launch ▸ Welcome ▸ create a wallet ▸ Add wallet ▸ restore the throwaway phrase of
# testnet-restore.json from its height ▸ Receive address ▸ Swap ▸ Shielded ▸ Pay to the review
# sheet once the faucet payment has synced (cancelled there; nothing is broadcast).
#
#   ci/rc-smoke/macos-flow.sh APP OUT
#
# Writes OUT/NN-<step>.png, OUT/app.log (DW_LOG=info), OUT/steps.tsv, OUT/summary.md, and an
# accessibility dump of the window on each failure. Phrase screens are never captured.
set -uo pipefail

app="$1"
out="$2"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$out"
bin="${RUNNER_TEMP:-$out}/rc-smoke-bin"
mkdir -p "$bin"
swiftc -O -o "$bin/ax" "$here/ax.swift" || exit 1
swiftc -O -o "$bin/window-id" "$here/../github/macos-window-id.swift" || exit 1
ax="$bin/ax"
sync_s="${DW_SMOKE_SYNC_S:-1200}"

phrase=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["phrase"])' "$here/testnet-restore.json")
height=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["scanHeight"])' "$here/testnet-restore.json")
payto=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["firstAddress"])' "$here/testnet-restore.json")
pass="rc smoke ${GITHUB_RUN_ID:-local} pass!"

echo "accessibility trusted: $("$ax" trusted)"

data="${RUNNER_TEMP:-$out}/dw-smoke-data"
rm -rf "$data"; mkdir -m 700 -p "$data"
exe="$app/Contents/MacOS/$(defaults read "$app/Contents/Info.plist" CFBundleExecutable)"
DW_LOG=info "$exe" --datadir "$data" --network testnet --window-size 1280x800 --theme "${DW_SMOKE_THEME:-light}" >"$out/app.log" 2>&1 &
pid=$!
echo "launched $exe (pid $pid)"

n=0
: >"$out/steps.tsv"
shot() {
  n=$(( $(cat "$out/.n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$out/.n"
  local f; f="$out/$(printf '%02d' "$n")-$1.png"
  caffeinate -u -t 1 >/dev/null 2>&1 || true
  local w; w=$("$bin/window-id" "$pid" 2>/dev/null || true)
  if [[ -n "$w" ]] && screencapture -x -o -l "$w" "$f" 2>/dev/null; then :; else screencapture -x "$f" || true; fi
  echo "$(basename "$f")"
}
fails=0
# step NAME FUNCTION: runs FUNCTION; its last output line is the detail.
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
skip() { printf '%s\tSKIP\t0\t%s\t\n' "$1" "$2" >>"$out/steps.tsv"; echo "SKIP $1: $2"; }
alive() { kill -0 "$pid" 2>/dev/null || { echo "the app exited"; return 1; }; }

first_launch() {
  for _ in $(seq 180); do [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] && break; alive || return 1; sleep 1; done
  "$bin/window-id" "$pid" >/dev/null || { echo "no window after 180 s"; return 1; }
  osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $pid) to true" >/dev/null 2>&1 || true
  "$ax" wait "$pid" '^(DashPay Desktop is an early release|Welcome to DashPay Desktop)$' 120 || return 1
  echo "window $("$bin/window-id" "$pid"); first screen up"
}
dismiss_notice() {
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
  echo "12-word phrase, ${#slots[@]} words verified, wallet created"
}
open_created() {
  "$ax" press "$pid" '^Open wallet$' 30 || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  echo "Overview of the created wallet"
}
restore_wallet() {
  "$ax" press "$pid" '^Settings$' 30 || return 1
  "$ax" press "$pid" '^Wallets$' 30 || return 1
  "$ax" press "$pid" '^Add wallet' 30 || return 1
  "$ax" press "$pid" '^Restore from recovery phrase$' 30 || return 1
  if "$ax" wait "$pid" '^Unlock wallet$' 5 >/dev/null 2>&1; then
    "$ax" set "$pid" secure:0 "$pass" || return 1
    "$ax" press "$pid" '^Unlock$' 30 AXButton || return 1
  fi
  "$ax" wait "$pid" '^Restore a wallet$' 60 || return 1
  "$ax" set "$pid" textarea:0 "$phrase" >/dev/null || return 1
  "$ax" press "$pid" '^Continue$' 60 AXButton || return 1
  "$ax" wait "$pid" '^Restore options$' 60 || return 1
  "$ax" press "$pid" '^A block height' 30 || return 1
  "$ax" set "$pid" 'field:Block height' "$height" || return 1
  shot restore-options >/dev/null
  "$ax" press "$pid" '^Restore wallet$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Your wallet is ready$' 180 || return 1
  "$ax" press "$pid" '^Open wallet$' 30 || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  echo "restored from height $height"
}
receive_address() {
  "$ax" press "$pid" '^Receive$' 30 || return 1
  for _ in $(seq 90); do
    a=$("$ax" texts "$pid" '^y[1-9A-HJ-NP-Za-km-z]{33}$' | head -n 1)
    [[ -n "$a" ]] && { echo "testnet address $a"; return 0; }
    sleep 1
  done
  echo "no testnet address shown"; return 1
}
swap() {
  "$ax" press "$pid" '^Swap$' 30 || return 1
  "$ax" wait "$pid" '^(Swap is available on Mainnet only\.|Buy Dash|Sell Dash|Loading markets…)$' 60 || return 1
  sleep 3; alive || return 1
  echo "Swap rendered: $("$ax" wait "$pid" '^(Swap is available on Mainnet only\.|Buy Dash|Sell Dash)$' 30)"
}
shielded() {
  "$ax" press "$pid" '^Receive$' 30 || return 1
  if "$ax" press "$pid" '^Shielded$' 20 AXButton; then
    "$ax" wait "$pid" '^Your Shielded address$' 60 || return 1
    sleep 3
    echo "Receive ▸ Shielded rendered"
  else
    "$ax" press "$pid" '^Home$' 30 || return 1
    "$ax" press "$pid" '^Transfer$' 30 || return 1
    "$ax" wait "$pid" 'Shielded' 60 || return 1
    sleep 2
    echo "Receive ▸ Shielded not enabled yet; Home ▸ Transfer sheet rendered"
  fi
}
send_form() {
  "$ax" press "$pid" '^Pay$' 30 || return 1
  "$ax" wait "$pid" '^(Pay to|Pay to an address)$' 60 || return 1
  echo "Pay form open"
}
send_review() {
  "$ax" set "$pid" 'field:Dash address|Pay to' "$payto" || "$ax" set "$pid" field:0 "$payto" || return 1
  "$ax" set "$pid" 'field:^Amount' 0.01 || "$ax" set "$pid" field:1 0.01 || return 1
  echo "waiting up to ${sync_s}s for the synced balance to enable Review"
  "$ax" press "$pid" '^Review$' "$sync_s" AXButton || { echo "Review never enabled: the restored wallet showed no spendable balance within ${sync_s}s"; return 1; }
  "$ax" wait "$pid" '^Confirm payment$' 120 || return 1
  echo "review sheet (Confirm payment) shown"
}

step first-launch first_launch || { kill "$pid" 2>/dev/null; exit 1; }
step welcome dismiss_notice || { kill "$pid" 2>/dev/null; exit 1; }
if step create-wallet create_wallet; then step created-overview open_created; else skip created-overview "create failed"; fi
step restore-wallet restore_wallet
step receive-address receive_address
step swap-dex swap
step shielded shielded
osascript -e "tell application \"System Events\" to key code 53" >/dev/null 2>&1 || true
step send-form send_form
step send-review send_review
"$ax" press "$pid" '^Cancel$' 10 AXButton >/dev/null 2>&1 || true
step still-running bash -c "kill -0 $pid && echo 'process $pid alive'"

kill "$pid" 2>/dev/null || true
sleep 2
{
  echo "| step | result | s | detail | screenshot |"
  echo "|---|---|---|---|---|"
  awk -F'\t' '{gsub(/\|/,"/",$4); print "| "$1" | "$2" | "$3" | "$4" | "$5" |"}' "$out/steps.tsv"
} >"$out/summary.md"
cat "$out/summary.md"
[[ $fails -eq 0 ]]
