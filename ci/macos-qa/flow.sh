#!/usr/bin/env bash
# Regression QA of an installed release on testnet, macOS (GitHub-hosted runner only; never on a
# developer's Mac). Starts the installed .app's binary and drives it through the Accessibility API
# (ax.swift). Steps run in order; a step whose prerequisite failed is skipped, and the others still run.
#
#   ci/macos-qa/flow.sh APP OUT
#
# DW_QA_THEME (light or dark), DW_QA_ONLY (a regex of step names to run), DW_QA_UPDATE_TO with
# DW_QA_UPDATE_INSTALL=1 (install that newer version in the app after the update check), and
# DW_QA_SYNC_S (how long to wait for sync).
#
# Writes OUT/NN-<step>.png, OUT/ax-<step>.txt (the window tree, phrase-like text redacted),
# OUT/step-<step>.log, OUT/app.log (DW_LOG=info), OUT/steps.tsv and OUT/summary.md. Recovery
# phrase screens are never captured: the app also hides its window from capture while one is open.
set -uo pipefail

app="$1"
out="$2"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$out"
bin="${RUNNER_TEMP:-$out}/macos-qa-bin"
mkdir -p "$bin"
swiftc -O -o "$bin/ax" "$here/ax.swift" || exit 1
swiftc -O -o "$bin/window-id" "$here/../github/macos-window-id.swift" || exit 1
ax="$bin/ax"
sync_s="${DW_QA_SYNC_S:-1500}"
fixture="$here/../rc-smoke/testnet-restore.json"

phrase=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["phrase"])' "$fixture")
height=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["scanHeight"])' "$fixture")
pass="qa ${GITHUB_RUN_ID:-local} pass!"

echo "accessibility trusted: $("$ax" trusted)"
sw_vers | tee "$out/macos.txt"

data="${RUNNER_TEMP:-$out}/dw-qa-data"
rm -rf "$data"; mkdir -m 700 -p "$data"
exe="$app/Contents/MacOS/$(defaults read "$app/Contents/Info.plist" CFBundleExecutable)"
DW_LOG=info "$exe" --datadir "$data" --network testnet --window-size 1280x860 --theme "${DW_QA_THEME:-light}" >"$out/app.log" 2>&1 &
pid=$!
echo "launched $exe (pid $pid)"

: >"$out/steps.tsv"
# Bash 3.2 (macOS): no associative arrays; each step's result is a file.
mkdir -p "$out/.result"
result_of() { cat "$out/.result/$1" 2>/dev/null; }
shot() {
  local n; n=$(( $(cat "$out/.n" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$out/.n"
  local f; f="$out/$(printf '%02d' "$n")-$1.png"
  local w; w=$("$bin/window-id" "$pid" 2>/dev/null || true)
  if [[ -n "$w" ]] && screencapture -x -o -l "$w" "$f" 2>/dev/null; then :; else screencapture -x "$f" || true; fi
  basename "$f"
}
alive() { kill -0 "$pid" 2>/dev/null || { echo "the app exited"; return 1; }; }
# step NAME NEEDS FUNCTION: runs FUNCTION unless a step in NEEDS (comma-separated) did not pass.
# The function's last output line is the detail.
step() {
  local name="$1" needs="$2"; shift 2
  local IFS=','
  for need in $needs; do
    [[ -z "$need" || "$(result_of "$need")" == PASS ]] && continue
    echo SKIP >"$out/.result/$name"
    printf '%s\tSKIP\t0\tneeds %s\t\n' "$name" "$need" >>"$out/steps.tsv"
    echo "SKIP $name: needs $need"
    return 1
  done
  unset IFS
  # first-launch and still-running always run; a step's prerequisites must be in DW_QA_ONLY too.
  if [[ -n "${DW_QA_ONLY:-}" && $name != first-launch && $name != still-running && ! "$name" =~ ^(${DW_QA_ONLY})$ ]]; then
    echo SKIP >"$out/.result/$name"
    printf '%s\tSKIP\t0\tnot in this run\t\n' "$name" >>"$out/steps.tsv"
    return 1
  fi
  local t0=$SECONDS log="$out/step-$name.log" r=PASS
  echo "::group::$name"
  if "$@" >"$log" 2>&1 && alive >>"$log"; then :; else r=FAIL; fi
  cat "$log"; echo "::endgroup::"
  local s; s=$(shot "$name$([[ $r == FAIL ]] && echo -failed)")
  "$ax" dump "$pid" "$out/ax-$name.txt" >/dev/null 2>&1 || true
  echo "$r" >"$out/.result/$name"
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$r" "$((SECONDS - t0))" "$(tail -n 2 "$log" | tr '\t\n' '  ')" "$s" >>"$out/steps.tsv"
  echo "$r $name: $(tail -n 1 "$log")"
  [[ $r == PASS ]]
}
home() {
  "$ax" key "$pid" 53 >/dev/null 2>&1; sleep 0.5
  "$ax" press "$pid" '^Home$' 30 >/dev/null || return 1
  "$ax" wait "$pid" '^Receive$' 60 >/dev/null
}
settings_tab() {
  "$ax" press "$pid" '^Settings$' 30 >/dev/null || return 1
  "$ax" press "$pid" "^$1\$" 30 >/dev/null
}
system_prompts() {
  "$ax" syswindows "$pid" | grep -i -E 'coreautha|SecurityAgent|LocalAuthentication|UserNotificationCenter|universalAccessAuthWarn|loginwindow' || true
}

# ------------------------------------------------------------------------------------------ steps
first_launch() {
  for _ in $(seq 180); do [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] && break; alive || return 1; sleep 1; done
  "$bin/window-id" "$pid" >/dev/null || { echo "no window after 180 s"; return 1; }
  "$ax" wait "$pid" '^(DashPay Desktop is an early release|Welcome to DashPay Desktop)$' 120 || return 1
  echo "window $("$bin/window-id" "$pid"); first screen up"
}
welcome() {
  if "$ax" wait "$pid" '^DashPay Desktop is an early release$' 3 >/dev/null 2>&1; then "$ax" press "$pid" '^I understand$' 30 || return 1; fi
  "$ax" wait "$pid" '^Create a new wallet$' 60 || return 1
  "$ax" wait "$pid" '^Use a hardware wallet$' 10 || return 1
  echo "Welcome: Create, Restore and Use a hardware wallet offered"
}
trezor_no_device() {
  "$ax" press "$pid" '^Use a hardware wallet$' 30 || return 1
  "$ax" wait "$pid" '^Connect your Trezor Model T$' 30 || return 1
  "$ax" press "$pid" '^Show first address on Trezor$' 30 AXButton || return 1
  local msg
  msg=$("$ax" wait "$pid" '^(No Trezor found|Close other wallet apps|The Trezor disconnected|DashPay could not verify)' 90) || return 1
  echo "error shown: $msg"
  "$ax" wait "$pid" '^Show first address on Trezor$' 30 >/dev/null || { echo "the connect button did not come back"; return 1; }
  [[ -z "$(system_prompts)" ]] || { echo "a system prompt appeared: $(system_prompts)"; return 1; }
  "$ax" press "$pid" '^Back$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Create a new wallet$' 30 || return 1
  echo "no device: \"$msg\"; back to Welcome"
}
create_wallet() {
  "$ax" press "$pid" '^Create a new wallet$' 30 || return 1
  "$ax" wait "$pid" '^Choose a passphrase$' 60 || return 1
  # Mismatched entries are refused first.
  "$ax" set "$pid" secure:0 "$pass" || return 1
  "$ax" set "$pid" secure:1 "${pass}x" || return 1
  "$ax" press "$pid" '^Continue$' 30 AXButton || return 1
  "$ax" wait "$pid" '^The supplied passphrases do not match\.$' 15 || { echo "no mismatch error"; return 1; }
  "$ax" set "$pid" secure:0 "$pass" || return 1
  "$ax" set "$pid" secure:1 "$pass" || return 1
  "$ax" press "$pid" '^Continue$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Your recovery phrase$' 90 >/dev/null || return 1
  sleep 1
  words=(); while IFS= read -r w; do words+=("$w"); done < <("$ax" texts "$pid" '^[a-z]{3,8}$' | LC_ALL=C grep -E '^[a-z]{3,8}$')
  [[ ${#words[@]} -eq 12 ]] || { echo "read ${#words[@]} phrase words, not 12"; return 1; }
  "$ax" press "$pid" '^I have saved my recovery phrase somewhere safe$' 30 >/dev/null || return 1
  "$ax" press "$pid" '^Continue$' 30 AXButton >/dev/null || return 1
  "$ax" wait "$pid" '^Verify your recovery phrase$' 60 >/dev/null || return 1
  sleep 1
  slots=(); while IFS= read -r w; do slots+=("$w"); done < <("$ax" texts "$pid" '^Word [0-9]+$')
  [[ ${#slots[@]} -ge 1 ]] || { echo "no verify slots"; return 1; }
  for s in "${slots[@]}"; do
    i=$(( ${s#Word } - 1 ))
    "$ax" press "$pid" "^${words[$i]}\$" 20 AXButton >/dev/null 2>&1 || { echo "could not choose the word for $s"; return 1; }
    sleep 0.5
  done
  words=()
  "$ax" wait "$pid" '^Your wallet is ready$' 120 || return 1
  echo "mismatch refused; 12-word phrase; ${#slots[@]} words verified; wallet created"
}
open_created() {
  "$ax" press "$pid" '^Open wallet$' 30 || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  echo "Home of the created wallet"
}
quick_unlock() {
  settings_tab Security || return 1
  "$ax" wait "$pid" '^Quick unlock$' 30 || return 1
  local t
  if t=$("$ax" wait "$pid" '^Not available on this computer\.' 15); then
    echo "Quick unlock: $t"
  else
    echo "no 'not available' text; buttons: $("$ax" buttons "$pid" 'Touch ID|quick unlock' | tr '\n' ';')"
    return 1
  fi
  if "$ax" buttons "$pid" '^(Turn on|Use) Touch ID$' | grep -q .; then echo "a Touch ID button is offered without biometrics"; return 1; fi
  sleep 3
  local p; p=$(system_prompts)
  [[ -z "$p" ]] || { echo "a system prompt appeared: $p"; return 1; }
  echo "Quick unlock shows not available, no Touch ID button, no system prompt"
}
auto_lock() {
  settings_tab Security || return 1
  "$ax" select "$pid" '1 minute|5 minutes|Never|Lock automatically' '^1 minute$' '1' || return 1
  "$ax" press "$pid" '^Home$' 30 >/dev/null || return 1
  echo "idle for up to 100 s"
  "$ax" wait "$pid" '^Unlock wallet$' 100 || { echo "not locked 100 s after choosing 1 minute"; return 1; }
  [[ -z "$(system_prompts)" ]] || { echo "a system prompt appeared at lock: $(system_prompts)"; return 1; }
  "$ax" set "$pid" secure:0 "wrong ${pass}" || return 1
  "$ax" press "$pid" '^Unlock$' 30 AXButton || return 1
  "$ax" wait "$pid" '^The passphrase entered for the wallet decryption was incorrect\.' 30 || { echo "no wrong-passphrase error"; return 1; }
  "$ax" set "$pid" secure:0 "$pass" || return 1
  "$ax" press "$pid" '^Unlock$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  settings_tab Security >/dev/null && "$ax" select "$pid" '1 minute' '^Never$' 'N' >/dev/null 2>&1 || echo "could not set auto-lock back to Never"
  echo "locked after 1 minute idle; wrong passphrase refused; unlocked"
}
updates() {
  settings_tab About || return 1
  "$ax" wait "$pid" '^Updates$' 30 || return 1
  local r
  if r=$("$ax" wait "$pid" '^This release candidate does not update itself' 5 2>/dev/null); then
    echo "before opting in: $r"
    "$ax" press "$pid" '^Get release candidates$' 30 AXCheckBox || return 1
    sleep 2
  fi
  "$ax" press "$pid" '^Check for updates$' 60 AXButton || return 1
  r=$("$ax" wait "$pid" '^(DashPay Desktop is up to date\.|DashPay Desktop .* is available\.|DashPay Desktop could not reach|No update information|This build of DashPay Desktop does not update itself|DashPay Desktop is running from the disk image|The update did not pass)' 120) || return 1
  [[ "$r" == "DashPay Desktop is up to date." || "$r" == *"is available."* ]] || { echo "update check result: $r"; return 1; }
  echo "update check with release candidates on: $r"
}
# Opt-in (DW_QA_UPDATE_INSTALL=1, on an older release): download the update the check found,
# install it and restart into it; the relaunched app must be the newer build.
update_install() {
  local want="${DW_QA_UPDATE_TO:?}"
  "$ax" wait "$pid" "^DashPay Desktop ${want//./\\.} is available\\.\$" 30 || return 1
  # Where the sidebar's update button is: it becomes Restart to update once the update is installed.
  # The runner's screen is narrower than the window: bring its left edge on screen.
  "$ax" move "$pid" 0 30
  sleep 1
  local at; at=$("$ax" frame "$pid" '^Update available$' 2>/dev/null || true)
  echo "sidebar update button at ${at:-?}"
  "$ax" press "$pid" '^Download and install$' 30 AXButton || return 1
  local r
  r=$("$ax" wait "$pid" '^(DashPay Desktop .* is downloaded and ready to install\.|DashPay Desktop .* is installed\.|The update (could not|did not))' 600) || return 1
  echo "after download: $r"
  [[ "$r" == DashPay* ]] || return 1
  shot update-downloaded >/dev/null
  local old=$pid
  if ! "$ax" press "$pid" '^(Install and restart|Restart now|Restart to update)$' 30 AXButton; then
    echo "the app's accessibility tree after the install (this tool trusted: $("$ax" trusted 2>&1)):"
    "$ax" probe "$pid"
    [[ -n "$at" ]] || return 1
    # The sidebar button opens the Updates card; its Restart now button restarts. Found by OCR.
    echo "clicking Restart to update at $at"
    "$ax" click $at || return 1
    sleep 2
    local screen="$out/update-restart-screen.png" xy
    screencapture -x "$screen"
    xy=$("$ax" ocr "$screen" '^Restart now$') || return 1
    echo "clicking Restart now at $xy"
    "$ax" click $xy || return 1
    sleep 1
    "$ax" click $xy >/dev/null
  fi
  for _ in $(seq 60); do kill -0 "$old" 2>/dev/null || break; sleep 1; done
  kill -0 "$old" 2>/dev/null && { echo "the app did not close to install"; return 1; }
  local new=""
  for _ in $(seq 120); do new=$(pgrep -n -f "^$exe" || true); [[ -n "$new" ]] && break; sleep 1; done
  [[ -n "$new" ]] || { echo "the app did not open again within 120 s"; return 1; }
  pid=$new
  echo "relaunched as pid $pid: $(ps -o args= -p "$pid" | cut -c1-200)"
  grep -a -q -F "$want" "$exe" || { echo "the installed binary does not carry $want"; return 1; }
  codesign --verify --deep --strict "$app" 2>&1 || return 1
  spctl --assess --type execute -vv "$app" 2>&1 | head -n 3
  for _ in $(seq 120); do [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] && break; sleep 1; done
  [[ -n "$("$bin/window-id" "$pid" 2>/dev/null)" ]] || { echo "the relaunched app shows no window"; return 1; }
  sleep 10
  local seen
  if seen=$("$ax" wait "$pid" '^(Unlock wallet|Receive|Welcome to DashPay Desktop|DashPay Desktop is an early release)$' 60 2>&1); then
    echo "relaunched app shows: $seen"
  else
    echo "no accessibility read of the relaunched app (this tool trusted: $("$ax" trusted 2>&1)): $seen"
    "$ax" probe "$pid"
  fi
  echo "updated in place to $want and relaunched with a window"
}
restore_wallet() {
  # After an update relaunch the app starts locked.
  if "$ax" wait "$pid" '^Unlock wallet$' 3 >/dev/null 2>&1; then
    "$ax" set "$pid" secure:0 "$pass" || return 1
    "$ax" press "$pid" '^Unlock$' 30 AXButton || return 1
    "$ax" wait "$pid" '^Receive$' 60 >/dev/null || return 1
  fi
  home || true
  settings_tab Wallets || return 1
  "$ax" press "$pid" '^Add wallet' 30 || return 1
  "$ax" press "$pid" '^Restore from recovery phrase$' 30 || return 1
  if "$ax" wait "$pid" '^Unlock wallet$' 5 >/dev/null 2>&1; then
    "$ax" set "$pid" secure:0 "$pass" || return 1
    "$ax" press "$pid" '^Unlock$' 30 AXButton || return 1
  fi
  "$ax" wait "$pid" '^Restore a wallet$' 60 || return 1
  "$ax" set "$pid" textarea:0 "$phrase" >/dev/null || return 1
  "$ax" press "$pid" '^Advanced options$' 60 || return 1
  "$ax" press "$pid" '^A block height$' 30 || return 1
  "$ax" set "$pid" 'field:Block height' "$height" || return 1
  "$ax" press "$pid" '^Restore wallet$' 30 AXButton || return 1
  "$ax" wait "$pid" '^Your wallet is ready$' 180 || return 1
  "$ax" press "$pid" '^Open wallet$' 30 || return 1
  "$ax" wait "$pid" '^Receive$' 60 || return 1
  echo "restored from height $height"
}
synced_balance() {
  echo "waiting up to ${sync_s}s for Up to date and a balance"
  local t0=$SECONDS
  "$ax" wait "$pid" '^(Up to date|Synced)$' "$sync_s" || { echo "not up to date after ${sync_s}s"; return 1; }
  local b
  b=$("$ax" wait "$pid" '^(0[.,]0*[1-9]|[1-9])[0-9]*([.,][0-9]+)? t?DASH' 300) || { echo "up to date but no non-zero balance shown"; return 1; }
  echo "up to date after $((SECONDS - t0)) s; balance $b"
}
receive() {
  "$ax" press "$pid" '^Receive$' 30 || return 1
  local a=""
  for _ in $(seq 90); do
    a=$("$ax" texts "$pid" '^y[1-9A-HJ-NP-Za-km-z]{33}$' | head -n 1)
    [[ -n "$a" ]] && break
    sleep 1
  done
  [[ -n "$a" ]] || { echo "no testnet address shown"; return 1; }
  echo "$a" >"$out/.receive-address"
  "$ax" wait "$pid" "^QR code of " 30 >/dev/null || { echo "address $a but no QR code"; return 1; }
  echo "testnet address $a with its QR code"
}
send() {
  local to; to=$(cat "$out/.receive-address")
  "$ax" press "$pid" '^Send$' 30 || return 1
  "$ax" press "$pid" '^Send to an address' 10 >/dev/null 2>&1 || true
  "$ax" set "$pid" 'field:Dash address|^Send to' "$to" || return 1
  "$ax" set "$pid" 'field:^Amount' 0.01 || return 1
  "$ax" press "$pid" '^Review$' 120 AXButton || { echo "Review never enabled"; return 1; }
  "$ax" wait "$pid" '^Confirm payment$' 60 || return 1
  "$ax" press "$pid" '^Send$' 60 AXButton@last || return 1
  if "$ax" wait "$pid" '^Enter your passphrase to send this payment\.$' 5 >/dev/null 2>&1; then
    "$ax" set "$pid" secure:0 "$pass" || return 1
    "$ax" press "$pid" '^Send$' 30 AXButton@last || return 1
  fi
  local r
  r=$("$ax" wait "$pid" '^(Payment sent|Payment not sent|Payment status unknown)$' 180) || return 1
  [[ "$r" == "Payment sent"* ]] || { echo "result: $r"; return 1; }
  "$ax" press "$pid" '^Done$' 30 AXButton@last >/dev/null || return 1
  "$ax" gone "$pid" '^Payment sent$' 30 >/dev/null || return 1
  echo "0.01 tDASH sent to own address $to: Payment sent"
}
activity() {
  "$ax" press "$pid" '^Activity$' 30 || return 1
  sleep 3
  "$ax" texts "$pid" '.' | grep -i -E 'tDASH|sent|received|internal|yourself|today' | head -n 12
  "$ax" buttons "$pid" 'tDASH' | head -n 6
  "$ax" wait "$pid" '^Today$' 30 >/dev/null || { echo "no payment today in Activity"; return 1; }
  echo "Activity lists today's payment"
}
shielded_receive() {
  "$ax" press "$pid" '^Receive$' 30 || return 1
  "$ax" press "$pid" '^Shielded$' 30 || return 1
  local r
  r=$("$ax" wait "$pid" '^(Your Shielded address|This version of DashPay Desktop doesn.t show a Shielded address)' 90) || return 1
  echo "Receive ▸ Shielded: $r"
}
shield() {
  home || return 1
  "$ax" press "$pid" '^Transfer$' 30 || return 1
  "$ax" wait "$pid" '^Transfer$' 30 >/dev/null || return 1
  if ! "$ax" wait "$pid" '^To: Shielded' 3 >/dev/null 2>&1; then
    "$ax" press "$pid" '^To:' 30 || return 1
    "$ax" press "$pid" '^Shielded' 30 || return 1
  fi
  local off
  if off=$("$ax" wait "$pid" '^This version of DashPay Desktop doesn.t move funds into Shielded' 5 2>/dev/null); then
    echo "shielding is off in this build: $off"; return 0
  fi
  "$ax" set "$pid" 'field:^Amount' 0.01 || return 1
  "$ax" press "$pid" '^Continue$' 180 AXButton@last || { echo "Continue never enabled"; return 1; }
  "$ax" press "$pid" '^Confirm' 120 AXButton@last || return 1
  if "$ax" wait "$pid" '^Passphrase$' 5 >/dev/null 2>&1; then
    "$ax" set "$pid" secure:0 "$pass" || return 1
    "$ax" press "$pid" '^(Confirm|Unlock|Continue)' 30 AXButton || return 1
  fi
  local r
  r=$("$ax" wait "$pid" '(was added to Shielded|Added to Shielded|On its way|failed|could not|couldn.t)' 900) || return 1
  echo "shield 0.01: $r"
  local ok='added|Added|On its way'
  [[ "$r" =~ $ok ]] || return 1
  "$ax" texts "$pid" 'was added to Shielded'
  "$ax" press "$pid" '^Done$' 30 AXButton@last >/dev/null || return 1
  echo "shield 0.01: $r"
}
# Home after the shield: the balance rows and any unfinished transfer, over 3 minutes.
after_shield() {
  home || return 1
  local i
  for i in 1 2 3 4 5 6; do
    sleep 30
    echo "--- after $((i * 30)) s"
    "$ax" texts "$pid" '(tDASH|Unfinished|not applied|locked to add|Shielded|Core|Syncing|Up to date)' | head -n 20
    "$ax" buttons "$pid" '(tDASH|Finish)' | head -n 5
    "$ax" texts "$pid" 'not applied yet' | grep -q . || break
  done
  shot after-shield-home >/dev/null
  if "$ax" texts "$pid" 'not applied yet' | grep -q .; then echo "still unfinished after $((i * 30)) s: $("$ax" texts "$pid" 'not applied yet' | head -n 1)"; return 1; fi
  echo "no unfinished transfer after $((i * 30)) s"
}

step first-launch "" first_launch || { kill "$pid" 2>/dev/null; exit 1; }
step welcome first-launch welcome
step trezor-no-device welcome trezor_no_device
step create-wallet welcome create_wallet
step created-home create-wallet open_created
step quick-unlock created-home quick_unlock
step auto-lock created-home auto_lock
step updates created-home updates
[[ "${DW_QA_UPDATE_INSTALL:-}" == 1 ]] && step update-install updates update_install
step restore-wallet created-home restore_wallet
step synced-balance restore-wallet synced_balance
step receive restore-wallet receive
step send synced-balance,receive send
step activity send activity
step shielded-receive restore-wallet shielded_receive
step shield synced-balance shield
step after-shield shield after_shield
step still-running first-launch alive

kill "$pid" 2>/dev/null || true
sleep 2
{
  echo "| step | result | s | detail | screenshot |"
  echo "|---|---|---|---|---|"
  awk -F'\t' '{gsub(/\|/,"/",$4); print "| "$1" | "$2" | "$3" | "$4" | "$5" |"}' "$out/steps.tsv"
} >"$out/summary.md"
cat "$out/summary.md"
! grep -q $'\tFAIL\t' "$out/steps.tsv"
